// Custodia de certificados de las organizaciones (.p12/.pfx). Cifrado de sobre: una clave de datos
// aleatoria cifra el PKCS#8 con AES-256-GCM; la clave de datos se envuelve con KMS (nube) o con la
// SECRET_KEY local (desarrollo). La clave privada nunca sale por la API y solo se descifra en memoria
// para firmar.
import { createCipheriv, createDecipheriv, randomBytes, X509Certificate } from "node:crypto";
import forge from "node-forge";
import { LocalKeyProvider, type SignatureProvider } from "@calasign/pdf";
import type { TenantCertificate } from "@calasign/shared";
import { config } from "../config";
import type { Db } from "../infra/db";
import { AppError, badRequest, notFound } from "../lib/errors";
import { kmsForKey } from "../infra/kms";

const CUSTODY_PURPOSE = "calasign-tenant-certificate";
import { decrypt, encrypt, iso } from "../lib/util";

export interface ParsedP12 {
  keyPkcs8Pem: string;
  chainPem: string;
  leaf: X509Certificate;
  chainLength: number;
  keyAlgorithm: string;
}

/**
 * Tope de iteraciones de las derivaciones de clave de un .p12 (MAC, bolsa de la clave, bolsa de certificados). El
 * contador viene en el archivo y node-forge lo ejecuta en JavaScript sin ceder el hilo (~2,3 µs por iteración): un
 * archivo de 1,4 KB con el contador en 2.000 millones bloqueaba la API más de una hora. OpenSSL y Windows exportan con
 * 2.000 a 10.000; keytool, hasta 100.000. Con 300.000, lo peor es ~0,7 s por derivación.
 */
const MAX_P12_ITERATIONS = 300_000;

class P12TooManyIterations extends Error {}

/**
 * Corre `fn` con las derivaciones de clave de forge acotadas a MAX_P12_ITERATIONS. forge no ofrece un tope: se
 * envuelven, sólo durante la llamada (es sincrónica), las tres funciones por las que pasa pkcs12FromAsn1
 * (la del MAC, la del PBE propio de PKCS#12 y PBKDF2 para PBES2: son las tres asignaciones de abajo).
 */
function withP12IterationCap<T>(fn: () => T): T {
  const f = forge as unknown as {
    pkcs12: { generateKey: (...a: unknown[]) => unknown };
    pbe: { generatePkcs12Key: (...a: unknown[]) => unknown };
    pkcs5: { pbkdf2: (...a: unknown[]) => unknown };
  };
  const orig = { mac: f.pkcs12.generateKey, pbe: f.pbe.generatePkcs12Key, pbkdf2: f.pkcs5.pbkdf2 };
  const capped =
    (g: (...a: unknown[]) => unknown, iterArg: number) =>
    (...a: unknown[]) => {
      const iter = Number(a[iterArg]);
      if (!(iter <= MAX_P12_ITERATIONS)) throw new P12TooManyIterations();
      return g(...a);
    };
  // generatePkcs12Key(password, salt, id, iter, n, md) · pbkdf2(password, salt, iter, dkLen, md)
  f.pkcs12.generateKey = capped(orig.mac, 3);
  f.pbe.generatePkcs12Key = capped(orig.pbe, 3);
  f.pkcs5.pbkdf2 = capped(orig.pbkdf2, 2);
  try {
    return fn();
  } finally {
    f.pkcs12.generateKey = orig.mac;
    f.pbe.generatePkcs12Key = orig.pbe;
    f.pkcs5.pbkdf2 = orig.pbkdf2;
  }
}

/** Abre un .p12/.pfx, encuentra la clave y su certificado, y ordena la cadena (hoja → raíz). */
export function parseP12(p12: Buffer, password: string): ParsedP12 {
  let p: forge.pkcs12.Pkcs12Pfx;
  try {
    p = withP12IterationCap(() => forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(forge.util.createBuffer(p12.toString("binary"))), false, password));
  } catch (e) {
    if (e instanceof P12TooManyIterations) {
      throw badRequest(
        "invalid_p12",
        `El archivo pide más de ${MAX_P12_ITERATIONS} iteraciones para derivar sus claves: exportalo de nuevo con las opciones por defecto`,
      );
    }
    const msg = String((e as Error).message ?? e);
    if (/mac|password|invalid/i.test(msg))
      throw badRequest("invalid_p12_password", "No se pudo abrir el archivo: la contraseña es incorrecta o el archivo está dañado");
    throw badRequest("invalid_p12", "El archivo no es un .p12/.pfx válido");
  }
  const keyBags = [
    ...(p.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] ?? []),
    ...(p.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] ?? []),
  ];
  const key = keyBags.find((b) => b.key)?.key as forge.pki.rsa.PrivateKey | undefined;
  if (!key) throw badRequest("p12_without_key", "El archivo no contiene una clave privada RSA (solo se aceptan claves RSA)");
  const certs = (p.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? [])
    .map((b) => b.cert)
    .filter((c): c is forge.pki.Certificate => !!c);
  if (!certs.length) throw badRequest("p12_without_cert", "El archivo no contiene certificados");
  const leafForge = certs.find((c) => (c.publicKey as forge.pki.rsa.PublicKey).n?.equals?.(key.n));
  if (!leafForge) throw badRequest("p12_key_mismatch", "Ningún certificado del archivo corresponde a la clave privada");

  // Cadena: hoja y luego, en orden, cada emisor presente en el archivo.
  const ordered = [leafForge];
  let cur = leafForge;
  for (let i = 0; i < 8; i++) {
    if (cur.isIssuer(cur)) break;
    // forge: a.isIssuer(b) = "b emitió a".
    const issuer = certs.find((c) => c !== cur && !ordered.includes(c) && cur.isIssuer(c));
    if (!issuer) break;
    ordered.push(issuer);
    cur = issuer;
  }
  const toPem = (c: forge.pki.Certificate) => forge.pki.certificateToPem(c).replace(/\r\n/g, "\n");
  const keyPkcs8Pem = forge.pki.privateKeyInfoToPem(forge.pki.wrapRsaPrivateKey(forge.pki.privateKeyToAsn1(key))).replace(/\r\n/g, "\n");
  const leaf = new X509Certificate(toPem(leafForge));
  return { keyPkcs8Pem, chainPem: ordered.map(toPem).join(""), leaf, chainLength: ordered.length, keyAlgorithm: `RSA-${key.n.bitLength()}` };
}

// ───────────── Cifrado de sobre ─────────────

let kmsP: Promise<{ m: typeof import("@aws-sdk/client-kms"); c: import("@aws-sdk/client-kms").KMSClient }> | null = null;
const kms = () => (kmsP ??= import("@aws-sdk/client-kms").then((m) => ({ m, c: new m.KMSClient({ region: config.storage.region }) })));

/** A quién pertenece la clave: va en el AAD de AES-GCM (v2) y, con el KMS de la plataforma, en su contexto. */
export interface CustodyContext {
  tenantId: string;
  certificateId: string;
}

const aad = (ctx: CustodyContext) => Buffer.from(`${CUSTODY_PURPOSE}|${ctx.tenantId}|${ctx.certificateId}`, "utf8");

/**
 * Contexto de cifrado de KMS. BYOK (v1 y v2): propósito y organización, lo que permite la política recomendada para la
 * clave del cliente (kms:EncryptionContextKeys = purpose, tenant; docs/DATOS.md): el certificado queda atado solo por
 * el AAD de AES-GCM. KMS de la plataforma: v2 con organización y certificado; v1, solo el propósito.
 * `legacyByokV2`: claves BYOK v2 escritas con el certificado también en el contexto (se siguen abriendo).
 */
function kmsContext(
  version: "v1" | "v2",
  ctx: { tenantId: string; certificateId?: string },
  byok: boolean,
  legacyByokV2 = false,
): Record<string, string> {
  if (byok)
    return legacyByokV2 && version === "v2"
      ? { purpose: CUSTODY_PURPOSE, tenant: ctx.tenantId, certificate: ctx.certificateId ?? "" }
      : { purpose: CUSTODY_PURPOSE, tenant: ctx.tenantId };
  if (version === "v2") return { purpose: CUSTODY_PURPOSE, tenant: ctx.tenantId, certificate: ctx.certificateId ?? "" };
  return { purpose: CUSTODY_PURPOSE };
}

/** KMS rechazó el texto cifrado (p. ej. el contexto no coincide). */
const isInvalidCiphertext = (e: unknown) => /InvalidCiphertext/.test(`${(e as Error)?.name ?? ""} ${(e as Error)?.message ?? e}`);

/**
 * Cifra el PKCS#8 (formato v2): AES-256-GCM con AAD = propósito|organización|certificado, y la clave de datos envuelta
 * con KMS (contexto con organización y certificado), la clave BYOK de la organización (contexto con propósito y
 * organización) o la SECRET_KEY local. Una
 * clave copiada a otra fila (otra organización u otro certificado) no se abre.
 */
export async function sealKey(
  plain: string,
  ctx: CustodyContext,
  byok?: { tenantId: string; keyArn: string } | null,
): Promise<{ ciphertext: string; wrapped: string; method: "local" | "kms" | "kms-byok"; keyArn?: string }> {
  const dataKey = randomBytes(32);
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", dataKey, iv);
  c.setAAD(aad(ctx));
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  const ciphertext = `v2.${iv.toString("base64url")}.${enc.toString("base64url")}.${c.getAuthTag().toString("base64url")}`;
  if (byok) {
    // BYOK: la clave de datos se envuelve con la clave KMS de la organización (contexto atado a la organización).
    try {
      const r = await kmsForKey(byok.keyArn).encrypt({
        KeyId: byok.keyArn,
        Plaintext: dataKey,
        EncryptionContext: kmsContext("v2", { ...ctx, tenantId: byok.tenantId }, true),
      });
      return { ciphertext, wrapped: Buffer.from(r.CiphertextBlob).toString("base64"), method: "kms-byok", keyArn: byok.keyArn };
    } catch (e) {
      throw new AppError(503, "byok_key_unavailable", "La clave de cifrado de tu organización (BYOK) no está disponible", {
        cause: String((e as Error)?.message ?? e).slice(0, 300),
      });
    } finally {
      dataKey.fill(0);
    }
  }
  try {
    if (config.evidence.custodyKmsKeyId) {
      const { m, c: client } = await kms();
      const r = await client.send(
        new m.EncryptCommand({ KeyId: config.evidence.custodyKmsKeyId, Plaintext: dataKey, EncryptionContext: kmsContext("v2", ctx, false) }),
      );
      return { ciphertext, wrapped: Buffer.from(r.CiphertextBlob!).toString("base64"), method: "kms" };
    }
    // Local: la clave de datos envuelta lleva el mismo contexto adelante (se controla al abrirla).
    return { ciphertext, wrapped: encrypt(`${aad(ctx).toString("utf8")}|${dataKey.toString("base64")}`), method: "local" };
  } finally {
    // La clave de datos no queda en memoria aunque KMS falle.
    dataKey.fill(0);
  }
}

export interface SealedKeyRow {
  id?: string;
  tenant_id?: string;
  key_ciphertext: string;
  key_wrapped: string;
  key_wrap_method: string;
  key_wrap_key_arn?: string | null;
}

/** Formato de la clave guardada: v2 (contexto con organización y certificado) o v1 (anterior). */
export const keyFormat = (row: Pick<SealedKeyRow, "key_ciphertext">) => (String(row.key_ciphertext).startsWith("v2.") ? "v2" : "v1");

export async function openKey(row: SealedKeyRow): Promise<string> {
  return (await openKeyDetailed(row)).keyPem;
}

/** Abre la clave e informa si la clave de datos se abrió con el contexto BYOK anterior (con el certificado). */
async function openKeyDetailed(row: SealedKeyRow): Promise<{ keyPem: string; legacyContext: boolean }> {
  const version = keyFormat(row);
  let legacyContext = false;
  const ctx = { tenantId: row.tenant_id ?? "", certificateId: row.id ?? "" };
  if (version === "v2" && (!row.tenant_id || !row.id)) throw new Error("falta la organización o el certificado de la clave");
  let dataKey: Buffer;
  if (row.key_wrap_method === "kms-byok") {
    const unwrap = (legacy: boolean) =>
      kmsForKey(row.key_wrap_key_arn!).decrypt({
        CiphertextBlob: Buffer.from(row.key_wrapped, "base64"),
        KeyId: row.key_wrap_key_arn!,
        EncryptionContext: kmsContext(version, ctx, true, legacy),
      });
    try {
      let r;
      try {
        r = await unwrap(false);
      } catch (e) {
        // Claves BYOK v2 guardadas con el certificado en el contexto (antes de sacarlo): se prueban con ese contexto.
        if (version !== "v2" || !isInvalidCiphertext(e)) throw e;
        r = await unwrap(true);
        legacyContext = true;
      }
      dataKey = Buffer.from(r.Plaintext);
    } catch (e) {
      throw new AppError(503, "byok_key_unavailable", "La clave de cifrado de tu organización (BYOK) no está disponible", {
        cause: String((e as Error)?.message ?? e).slice(0, 300),
      });
    }
  } else if (row.key_wrap_method === "kms") {
    const { m, c } = await kms();
    const r = await c.send(
      new m.DecryptCommand({ CiphertextBlob: Buffer.from(row.key_wrapped, "base64"), EncryptionContext: kmsContext(version, ctx, false) }),
    );
    dataKey = Buffer.from(r.Plaintext!);
  } else if (version === "v2") {
    const opened = decrypt(row.key_wrapped);
    const prefix = `${aad(ctx).toString("utf8")}|`;
    if (!opened.startsWith(prefix)) throw new Error("la clave no corresponde a esta organización o certificado");
    dataKey = Buffer.from(opened.slice(prefix.length), "base64");
  } else {
    dataKey = Buffer.from(decrypt(row.key_wrapped), "base64");
  }
  try {
    const [v, iv, enc, tag] = row.key_ciphertext.split(".");
    if (v !== "v1" && v !== "v2") throw new Error("formato de clave desconocido");
    const authTag = Buffer.from(tag ?? "", "base64url");
    if (authTag.length !== 16) throw new Error("etiqueta de cifrado inválida");
    const d = createDecipheriv("aes-256-gcm", dataKey, Buffer.from(iv, "base64url"), { authTagLength: 16 });
    if (v === "v2") d.setAAD(aad(ctx));
    d.setAuthTag(authTag);
    return { keyPem: Buffer.concat([d.update(Buffer.from(enc, "base64url")), d.final()]).toString("utf8"), legacyContext };
  } finally {
    // También si el descifrado falla (texto alterado, formato desconocido).
    dataKey.fill(0);
  }
}

/** Certificados cuya migración a v2 (o al contexto BYOK nuevo) falló: no se reintenta hasta la hora (por proceso). */
const upgradeFailedUntil = new Map<string, number>();
const UPGRADE_RETRY_MS = 60 * 60_000;

/**
 * Clave en el formato anterior (v1): se vuelve a cifrar en v2 con el mismo método (BYOK con la misma clave del cliente)
 * después de abrirla. Si falla (KMS caído, la política de la clave del cliente no lo permite), queda como estaba y no se
 * reintenta en cada firma (cada intento sumaba una llamada a KMS): se vuelve a probar pasada una hora.
 * También las claves BYOK v2 que se abrieron con el contexto anterior (con el certificado; `legacyContext`): se vuelven
 * a cifrar con {purpose, tenant}, el contexto que permite la política kms:EncryptionContextKeys de docs/DATOS.md (con
 * esa política aplicada, el contexto anterior ya no se puede abrir).
 */
async function upgradeKey(db: Db, row: any, keyPem: string, legacyContext = false) {
  if ((keyFormat(row) !== "v1" && !legacyContext) || !row.id || !row.tenant_id) return;
  const until = upgradeFailedUntil.get(row.id);
  if (until && until > Date.now()) return;
  try {
    const byok = row.key_wrap_method === "kms-byok" && row.key_wrap_key_arn ? { tenantId: row.tenant_id, keyArn: row.key_wrap_key_arn } : null;
    if (row.key_wrap_method === "kms" && !config.evidence.custodyKmsKeyId) return;
    const sealed = await sealKey(keyPem, { tenantId: row.tenant_id, certificateId: row.id }, byok);
    await db.query(
      `UPDATE tenant_certificates SET key_ciphertext = $2, key_wrapped = $3, key_wrap_method = $4
        WHERE id = $1 AND key_ciphertext = $5 AND deleted_at IS NULL`,
      [row.id, sealed.ciphertext, sealed.wrapped, sealed.method, row.key_ciphertext],
    );
    upgradeFailedUntil.delete(row.id);
  } catch {
    if (upgradeFailedUntil.size > 10_000) upgradeFailedUntil.clear();
    upgradeFailedUntil.set(row.id, Date.now() + UPGRADE_RETRY_MS);
  }
}

// ───────────── Acceso ─────────────

export const toTenantCertificate = (r: any): TenantCertificate => ({
  id: r.id,
  name: r.name,
  subject: r.subject,
  issuer: r.issuer,
  commonName: r.common_name,
  serialNumber: r.serial_number,
  notBefore: iso(r.not_before)!,
  notAfter: iso(r.not_after)!,
  sha256: r.sha256,
  keyAlgorithm: r.key_algorithm,
  usages: r.usages,
  chainLength: (String(r.chain_pem).match(/BEGIN CERTIFICATE/g) ?? []).length,
  createdAt: iso(r.created_at)!,
  lastUsedAt: iso(r.last_used_at),
  expired: new Date(r.not_after) < new Date(),
});

export async function loadTenantCertificate(db: Db, tenantId: string, id: string, usage?: "xml" | "pdf_seal") {
  const row = await db.one<any>(`SELECT * FROM tenant_certificates WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`, [id, tenantId]);
  if (!row) throw notFound("Certificado");
  if (usage && !row.usages.includes(usage))
    throw badRequest("certificate_usage", `El certificado no está habilitado para ${usage === "xml" ? "firma XML" : "sello de PDF"}`);
  if (new Date(row.not_after) < new Date()) throw badRequest("certificate_expired", "El certificado está vencido");
  return row;
}

/** SignatureProvider con la clave del certificado de la organización (se descifra en memoria). */
export async function tenantCertificateProvider(db: Db, row: any): Promise<SignatureProvider & { level: "advanced" }> {
  const { keyPem, legacyContext } = await openKeyDetailed(row);
  await upgradeKey(db, row, keyPem, legacyContext);
  const p = new LocalKeyProvider(`tenant-certificate:${row.id}`, keyPem, row.chain_pem);
  await db.query(`UPDATE tenant_certificates SET last_used_at = now() WHERE id = $1`, [row.id]);
  return Object.assign(p, { level: "advanced" as const });
}
