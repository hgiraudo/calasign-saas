// Lectura acotada de una CRL. asn1js arma un árbol con un nodo por elemento y corta en 10.000: una CRL usa unos siete
// por certificado revocado, así que con 1.500 entradas ya no se podía leer (y subir el tope es armar un árbol de cientos
// de MB para una CRL de pocos MB). Acá la lista de revocados no se convierte en árbol: se recorre byte a byte, y a pkijs
// se le da la misma CRL sin esa lista (emisor, fechas, extensiones, algoritmo y firma). La firma se verifica sobre los
// bytes originales del TBSCertList, con todas sus entradas.
import * as asn1js from "asn1js";
import * as pkijs from "pkijs";

/** Tope de tamaño de una CRL (el recorrido es lineal y no reserva memoria por entrada). */
export const MAX_CRL_DER_BYTES = 64 * 1024 * 1024;

export interface RevokedEntry {
  revokedAt: string;
  /** CRLReason (2.5.29.21) de la entrada, si lo trae. */
  reason: number | null;
}

export interface ParsedCrl {
  /** La CRL sin su lista de revocados; `verify` comprueba la firma sobre el TBSCertList original. */
  crl: pkijs.CertificateRevocationList;
  /** Cantidad de entradas de la lista de revocados. */
  count: number;
  /** La entrada del certificado con ese número de serie (hex del INTEGER, como `serialHex`), o null. */
  find(serialHex: string): RevokedEntry | null;
}

interface Tlv {
  tag: number;
  /** Dónde empieza el elemento (su etiqueta), su contenido, y dónde termina. */
  at: number;
  start: number;
  end: number;
}

/** Elemento DER en `at`, dentro de `limit`. Sólo etiquetas de un byte y largos definidos. */
function tlv(b: Uint8Array, at: number, limit: number): Tlv {
  if (at + 2 > limit) throw new Error("DER truncado");
  const tag = b[at];
  if ((tag & 0x1f) === 0x1f) throw new Error("etiqueta DER de varios bytes");
  let len = b[at + 1];
  let p = at + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4 || p + n > limit) throw new Error("largo DER inválido");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + b[p++];
  }
  if (p + len > limit) throw new Error("DER truncado");
  return { tag, at, start: p, end: p + len };
}

function header(tag: number, len: number): Uint8Array {
  if (len < 0x80) return Uint8Array.of(tag, len);
  const bytes: number[] = [];
  for (let v = len; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Uint8Array.of(tag, 0x80 | bytes.length, ...bytes);
}

const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

const SEQUENCE = 0x30;
const INTEGER = 0x02;
const isTime = (tag: number) => tag === 0x17 || tag === 0x18;

/** Lee una CRL en DER. Tira un error si no tiene la forma de un CertificateList (RFC 5280 §5.1). */
export function parseCrl(der: Uint8Array): ParsedCrl {
  if (der.length > MAX_CRL_DER_BYTES) throw new Error("CRL demasiado grande");
  const top = tlv(der, 0, der.length);
  if (top.tag !== SEQUENCE) throw new Error("no es una CRL");
  const tbs = tlv(der, top.start, top.end);
  if (tbs.tag !== SEQUENCE) throw new Error("no es una CRL");
  // TBSCertList: [version] signature issuer thisUpdate [nextUpdate] [revokedCertificates] [crlExtensions].
  let p = tbs.start;
  const next = () => {
    const t = tlv(der, p, tbs.end);
    p = t.end;
    return t;
  };
  let t = next();
  if (t.tag === INTEGER) t = next();
  if (t.tag !== SEQUENCE) throw new Error("CRL sin algoritmo");
  if (next().tag !== SEQUENCE) throw new Error("CRL sin emisor");
  if (!isTime(next().tag)) throw new Error("CRL sin thisUpdate");
  let revoked: Tlv | null = null;
  if (p < tbs.end) {
    t = next();
    if (isTime(t.tag) && p < tbs.end) t = next();
    if (t.tag === SEQUENCE) revoked = t;
  }

  let small = der;
  if (revoked) {
    // La misma CRL sin la lista de revocados, para que pkijs lea el resto.
    const tbsContent = concat([der.subarray(tbs.start, revoked.at), der.subarray(revoked.end, tbs.end)]);
    const tbsSmall = concat([header(SEQUENCE, tbsContent.length), tbsContent]);
    const rest = der.subarray(tbs.end, top.end);
    small = concat([header(SEQUENCE, tbsSmall.length + rest.length), tbsSmall, rest]);
  }
  const crl = pkijs.CertificateRevocationList.fromBER(small.buffer.slice(small.byteOffset, small.byteOffset + small.byteLength) as ArrayBuffer);
  // La firma cubre el TBSCertList original, entradas incluidas.
  crl.tbsView = der.slice(tbs.at, tbs.end);

  // Las entradas tienen que ser SEQUENCE { INTEGER, ... } de punta a punta: se recorren una vez para validar la forma.
  let count = 0;
  if (revoked) {
    for (let at = revoked.start; at < revoked.end; count++) {
      const entry = tlv(der, at, revoked.end);
      if (entry.tag !== SEQUENCE || tlv(der, entry.start, entry.end).tag !== INTEGER) throw new Error("entrada de CRL inválida");
      at = entry.end;
    }
  }

  const find = (serialHex: string): RevokedEntry | null => {
    if (!revoked || serialHex.length % 2 !== 0) return null;
    const want = Buffer.from(serialHex, "hex");
    for (let at = revoked.start; at < revoked.end; ) {
      const entry = tlv(der, at, revoked.end);
      const serial = tlv(der, entry.start, entry.end);
      if (serial.end - serial.start === want.length && want.equals(der.subarray(serial.start, serial.end))) {
        const one = der.slice(entry.at, entry.end);
        const parsed = asn1js.fromBER(one.buffer as ArrayBuffer);
        if (parsed.offset === -1) throw new Error("entrada de CRL inválida");
        const r = new pkijs.RevokedCertificate({ schema: parsed.result });
        const rc = r.crlEntryExtensions?.extensions.find((e) => e.extnID === "2.5.29.21");
        return { revokedAt: r.revocationDate.value.toISOString(), reason: rc ? enumerated(rc.extnValue.valueBlock.valueHexView) : null };
      }
      at = entry.end;
    }
    return null;
  };
  return { crl, count, find };
}

/** Valor de un ENUMERATED en DER; null si no lo es. */
function enumerated(der: Uint8Array): number | null {
  try {
    const { result } = asn1js.fromBER(der.slice().buffer as ArrayBuffer);
    return result instanceof asn1js.Enumerated ? result.valueBlock.valueDec : null;
  } catch {
    return null;
  }
}
