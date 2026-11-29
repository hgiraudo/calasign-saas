// Auditoría, fase 2, bloque 4 (docs/AUDIT.md §2.5): validación de firmas y firma incremental.
//  - Un OCSP "good" cuyo CertID nombra a otro emisor no tapa una revocación.
//  - Un sello de documento sin EKU timeStamping no deja la cadena como "de confianza".
//  - Los textos del diccionario de firma (nombre, motivo, lugar) no pueden romperlo ni inyectarle claves.
//  - Un certificado con cientos de URLs de OCSP/CRL no genera cientos de pedidos.
//  - Un /DSS con "certificados" enormes no ocupa el hilo del validador público.
//  - Al llevar un sello a B-LT, un OCSP que no dice nada del certificado no se incrusta ni lo da por cubierto (F2-46).
//  - RSA-PSS con SHA-1 se marca como algoritmo débil, y un firmante cuyo keyUsage no permite firmar lleva un aviso (F2-50).
import "reflect-metadata";
import { KeyObject, constants, createHash, createPrivateKey, sign as nodeSign, webcrypto } from "node:crypto";
import * as x509 from "@peculiar/x509";
import { PDFDocument } from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";
import {
  LocalKeyProvider,
  addCadesSignatureIncremental,
  addDssIncremental,
  addSignatureIncremental,
  applyLtv,
  buildSignedAttributes,
  readPdfSignatures,
  validatePdf,
} from "../src/index";
import { sealPdfDocument } from "../src/finalize";
import { createLabPki, type LabPki } from "../src/lab";
import { OIDS, asn1js, fetchCrl, fetchOcsp, hash, parseCert, pkijs, serialHex, statusFromOcsp, toAB } from "../src/pki";

type Identity = { certDer: Uint8Array; key: CryptoKey };
let pki: LabPki;
let base: Uint8Array;

beforeAll(async () => {
  x509.cryptoProvider.set(webcrypto as unknown as Crypto);
  pki = await createLabPki("http://127.0.0.1:9");
  const doc = await PDFDocument.create();
  doc.addPage([300, 300]);
  base = await doc.save({ useObjectStreams: false });
}, 120_000);

/** Respuesta OCSP "good" para `target`, firmada por `responder`, con el CertID calculado como si el emisor fuera `certIdIssuer`. */
async function ocspGood(target: Uint8Array, certIdIssuer: Uint8Array, responder: Identity): Promise<Uint8Array> {
  const resp = parseCert(responder.certDer);
  const req = new pkijs.OCSPRequest();
  await req.createForCertificate(parseCert(target), { hashAlgorithm: "SHA-1", issuerCertificate: parseCert(certIdIssuer) });
  const basic = new pkijs.BasicOCSPResponse();
  basic.tbsResponseData.responderID = resp.subject;
  basic.tbsResponseData.producedAt = new Date();
  const single = new pkijs.SingleResponse();
  single.certID = req.tbsRequest.requestList[0].reqCert;
  single.certStatus = new asn1js.Primitive({ idBlock: { tagClass: 3, tagNumber: 0 }, lenBlockLength: 1 } as never);
  single.thisUpdate = new Date(Date.now() - 60_000);
  single.nextUpdate = new Date(Date.now() + 86_400_000);
  basic.tbsResponseData.responses.push(single);
  basic.certs = [resp];
  await basic.sign(responder.key, "SHA-256");
  const r = new pkijs.OCSPResponse();
  r.responseStatus.valueBlock.valueDec = 0;
  r.responseBytes = new pkijs.ResponseBytes({
    responseType: OIDS.basicOcsp,
    response: new asn1js.OctetString({ valueHex: basic.toSchema().toBER(false) }),
  });
  return new Uint8Array(r.toSchema().toBER(false));
}

describe("OCSP: el CertID tiene que ser del emisor del certificado consultado", () => {
  it("un OCSP 'good' firmado por el propio revocado (o por otro titular de la misma CA) no tapa la CRL que lo revoca", async () => {
    const victim = await pki.issue("Firmante Revocado");
    const mallory = await pki.issue("Otro Titular");
    const provider = new LocalKeyProvider("x", victim.keyPem, victim.certPem + pki.intermediate.certPem + pki.root.certPem);
    const signed = await addCadesSignatureIncremental(base, provider, { fieldName: "F1" });
    const ca = new x509.X509Certificate(toAB(pki.intermediate.certDer));
    const crl = await x509.X509CrlGenerator.create({
      issuer: ca.subject,
      thisUpdate: new Date(Date.now() - 60_000),
      nextUpdate: new Date(Date.now() + 7 * 86_400_000),
      entries: [{ serialNumber: serialHex(parseCert(victim.certDer)), revocationDate: new Date(Date.now() - 3_600_000), reason: 1 }],
      signingKey: pki.intermediate.key,
      signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    });
    const crlDer = new Uint8Array(crl.rawData);
    const cert = parseCert(victim.certDer);
    const issuer = parseCert(pki.intermediate.certDer);

    for (const forger of [victim, mallory]) {
      // El CertID lleva el serial de la víctima y, como "emisor", al propio certificado que firma la respuesta.
      const forged = await ocspGood(victim.certDer, forger.certDer, forger);
      expect(await statusFromOcsp(forged, cert, issuer, new Date())).toBeNull();
      const v = await validatePdf(await addDssIncremental(signed, { certs: [], ocsps: [forged], crls: [crlDer] }), {
        trustAnchors: [pki.root.certDer],
      });
      expect(v.signatures[0].chain.entries[0].revocation).toMatchObject({ status: "revoked", source: "dss-crl" });
      expect(v.signatures[0].chain.revoked).toBe(true);
      expect(v.summary).toMatchObject({ anyRevoked: true, allTrusted: false });
    }
    // Control: la respuesta de la CA emisora, con el CertID correcto, sigue valiendo.
    const real = await ocspGood(victim.certDer, pki.intermediate.certDer, { certDer: pki.intermediate.certDer, key: pki.intermediate.key });
    expect(await statusFromOcsp(real, cert, issuer, new Date())).toMatchObject({ status: "good", source: "ocsp" });
  }, 120_000);
});

/** Token RFC 3161 sobre `content`, firmado por `id` (no por una TSA), con la fecha que se elija. */
async function fakeToken(id: Identity, extra: Uint8Array[], content: Uint8Array, genTime: Date): Promise<Uint8Array> {
  const c = parseCert(id.certDer);
  const tst = new pkijs.TSTInfo({
    version: 1,
    policy: "1.2.3.4",
    serialNumber: new asn1js.Integer({ value: 7 }),
    genTime,
    ordering: false,
    messageImprint: new pkijs.MessageImprint({
      hashAlgorithm: new pkijs.AlgorithmIdentifier({ algorithmId: OIDS.sha256 }),
      hashedMessage: new asn1js.OctetString({ valueHex: toAB(hash("sha256", content)) }),
    }),
  });
  const tstDer = new Uint8Array(tst.toSchema().toBER(false));
  const sd = new pkijs.SignedData({
    version: 3,
    encapContentInfo: new pkijs.EncapsulatedContentInfo({ eContentType: OIDS.tstInfo, eContent: new asn1js.OctetString({ valueHex: toAB(tstDer) }) }),
    signerInfos: [
      new pkijs.SignerInfo({
        version: 1,
        sid: new pkijs.IssuerAndSerialNumber({ issuer: c.issuer, serialNumber: c.serialNumber }),
        signedAttrs: new pkijs.SignedAndUnsignedAttributes({
          type: 0,
          attributes: [
            new pkijs.Attribute({ type: OIDS.contentType, values: [new asn1js.ObjectIdentifier({ value: OIDS.tstInfo })] }),
            new pkijs.Attribute({ type: OIDS.messageDigest, values: [new asn1js.OctetString({ valueHex: toAB(hash("sha256", tstDer)) })] }),
          ],
        }),
      }),
    ],
    certificates: [c, ...extra.map(parseCert)],
  });
  await sd.sign(id.key, 0, "SHA-256");
  const s = sd.toSchema(true) as unknown as { valueBlock: { value: unknown[] } };
  s.valueBlock.value[2] = new asn1js.Sequence({
    value: [
      new asn1js.ObjectIdentifier({ value: OIDS.tstInfo }),
      new asn1js.Constructed({ idBlock: { tagClass: 3, tagNumber: 0 }, value: [new asn1js.OctetString({ valueHex: toAB(tstDer) })] }),
    ],
  });
  return new Uint8Array(new pkijs.ContentInfo({ contentType: OIDS.signedData, content: s as never }).toSchema().toBER(false));
}

describe("sello de documento (DocTimeStamp)", () => {
  it("firmado con un certificado de persona (sin EKU timeStamping): íntegro, pero ni el sello ni su cadena son de confianza", async () => {
    const persona = await pki.issue("Persona Cualquiera");
    const seal = new LocalKeyProvider("x", pki.seal.keyPem, pki.sealChainPem);
    const signed = await addCadesSignatureIncremental(base, seal, { fieldName: "F1" });
    const when = new Date(Date.now() - 40 * 60_000);
    const out = await addSignatureIncremental(signed, {
      type: "DocTimeStamp",
      fieldName: "TS1",
      signatureLength: 12_000,
      sign: (content) => fakeToken(persona, [pki.intermediate.certDer], content, when),
    });
    const v = await validatePdf(out, { trustAnchors: [pki.root.certDer] });
    const ts = v.signatures.find((s) => s.kind === "document_timestamp")!;
    expect(ts.integrity.valid).toBe(true);
    expect(ts.timestamp?.trusted).toBe(false);
    expect(ts.chain.trusted).toBe(false);
    expect(v.summary.allTrusted).toBe(false);
  }, 120_000);
});

describe("diccionario de firma: textos con paréntesis y barras", () => {
  it("un nombre con ( ) o \\ se guarda tal cual y la firma se sigue leyendo y validando", async () => {
    const seal = new LocalKeyProvider("x", pki.seal.keyPem, pki.sealChainPem);
    for (const name of ["ACME S.A.", "ACME (Sucursal Norte)", "ACME (Sucursal", "ACME :) S.A.", "ACME \\", "Ñandú & Cía. — «Sur»"]) {
      const out = await addCadesSignatureIncremental(base, seal, { fieldName: "F1", reason: "Sello electrónico", name, location: name });
      const { signatures } = await readPdfSignatures(out);
      expect(signatures, name).toHaveLength(1);
      expect(signatures[0].name, name).toBe(name);
      const v = await validatePdf(out, { trustAnchors: [pki.root.certDer] });
      expect(v.summary.allValid, name).toBe(true);
    }
  }, 120_000);

  it("un nombre armado para cerrar el string no agrega /Reason ni /M al diccionario", async () => {
    const seal = new LocalKeyProvider("x", pki.seal.keyPem, pki.sealChainPem);
    const name = "X) /Reason (Aprobado por el Banco Central) /M (D:19990101000000Z";
    const out = await addCadesSignatureIncremental(base, seal, { fieldName: "F1", reason: "Sello electrónico", name });
    const { signatures } = await readPdfSignatures(out);
    expect(signatures[0].name).toBe(name);
    expect(signatures[0].reason).toBe("Sello electrónico");
    const tail = Buffer.from(out).toString("latin1", base.length);
    expect(tail).not.toContain("Banco Central");
    expect(tail.match(/\/Reason/g)).toHaveLength(1);
  }, 120_000);
});

describe("sello de plataforma: textos de la marca en el diccionario de firma", () => {
  it("un nombre de producto o una URL de soporte con ( ) o \\ no rompen el sello ni le agregan claves", async () => {
    const seal = new LocalKeyProvider("x", pki.seal.keyPem, pki.sealChainPem);
    for (const signerName of ["Firmas ACME", "ACME (LatAm)", "ACME (Sur", "ACME :) Firmas", "ACME \\", "X) /Reason (Aprobado por el Banco Central"]) {
      const doc = await PDFDocument.create();
      doc.addPage([300, 300]);
      const out = await sealPdfDocument(doc, {
        provider: seal,
        tsaUrl: null,
        signerName,
        location: signerName,
        contactInfo: "https://soporte.example/(ayuda",
      });
      const { signatures } = await readPdfSignatures(out);
      expect(signatures, signerName).toHaveLength(1);
      expect(signatures[0].name, signerName).toBe(signerName);
      expect(signatures[0].reason, signerName).toBe("Sello de integridad CalaSign");
      expect((await validatePdf(out, { trustAnchors: [pki.root.certDer] })).summary.allValid, signerName).toBe(true);
    }
  }, 120_000);
});

describe("revocación en línea: tope de URLs por certificado", () => {
  it("un certificado con 300 URLs de OCSP y 300 de CRL no genera más de 3 pedidos de cada tipo", async () => {
    const alg = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", publicExponent: new Uint8Array([1, 0, 1]), modulusLength: 2048 };
    const k = (await webcrypto.subtle.generateKey(alg, true, ["sign", "verify"])) as CryptoKeyPair;
    const inter = new x509.X509Certificate(toAB(pki.intermediate.certDer));
    const many = await x509.X509CertificateGenerator.create({
      serialNumber: "0a",
      subject: "CN=Muchas URLs",
      issuer: inter.subject,
      notBefore: new Date(Date.now() - 1000),
      notAfter: new Date(Date.now() + 1e9),
      signingKey: pki.intermediate.key,
      publicKey: k.publicKey,
      signingAlgorithm: alg,
      extensions: [
        new x509.AuthorityInfoAccessExtension({ ocsp: Array.from({ length: 300 }, (_, i) => `http://t${i}.atacante.example/ocsp`) }),
        new x509.CRLDistributionPointsExtension(Array.from({ length: 300 }, (_, i) => `http://t${i}.atacante.example/crl`)),
      ],
    });
    const c = parseCert(new Uint8Array(many.rawData));
    const calls: string[] = [];
    const failing = async (url: string) => {
      calls.push(url);
      throw new Error("timeout");
    };
    expect(await fetchOcsp(c, parseCert(pki.intermediate.certDer), failing as never)).toBeNull();
    expect(await fetchCrl(c, failing as never)).toBeNull();
    expect(calls.filter((u) => u.endsWith("/ocsp"))).toHaveLength(3);
    expect(calls.filter((u) => u.endsWith("/crl"))).toHaveLength(3);
  }, 120_000);
});

describe("validador público: /DSS con elementos enormes", () => {
  it("40 'certificados' de 30 KB y ~10.000 nodos ASN.1 se descartan sin parsearlos (antes: ~8 s con el hilo ocupado)", async () => {
    const blob = (i: number) => {
      const body = Buffer.alloc(9990 * 3);
      for (let k = 0; k < 9990; k++) body.set([2, 1, 1], k * 3);
      body[2] = i & 0x7f;
      body[5] = (i >> 7) & 0x7f;
      return new Uint8Array(Buffer.concat([Buffer.from([0x30, 0x82, body.length >> 8, body.length & 255]), body]));
    };
    const pdf = await addDssIncremental(base, { certs: Array.from({ length: 40 }, (_, i) => blob(i)), ocsps: [], crls: [] });
    const t0 = performance.now();
    const v = await validatePdf(pdf, { trustAnchors: [] });
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(v.summary.count).toBe(0);
  }, 120_000);
});

describe("B-LT: sólo se incrusta un OCSP que da un estado para ese certificado (F2-46)", () => {
  /** PDF firmado por `persona` y un fetcher que responde `ocsp` a toda consulta OCSP y `crl` (si hay) a la CRL de la intermedia. */
  async function scenario(ocspOf: (persona: Identity, otra: Identity) => Promise<Uint8Array>, withCrl: boolean) {
    const persona = await pki.issue("Persona LTV");
    const otra = await pki.issue("Otra LTV");
    const provider = new LocalKeyProvider("x", persona.keyPem, persona.certPem + pki.intermediate.certPem + pki.root.certPem);
    const signed = await addCadesSignatureIncremental(base, provider, { fieldName: "F1" });
    const ocsp = await ocspOf(persona, otra);
    const ca = new x509.X509Certificate(toAB(pki.intermediate.certDer));
    const crl = await x509.X509CrlGenerator.create({
      issuer: ca.subject,
      thisUpdate: new Date(Date.now() - 60_000),
      nextUpdate: new Date(Date.now() + 7 * 86_400_000),
      entries: [],
      signingKey: pki.intermediate.key,
      signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    });
    const calls: string[] = [];
    const fetcher = async (url: string) => {
      calls.push(url);
      if (url.endsWith("/ocsp")) return new Response(toAB(ocsp), { status: 200 });
      if (withCrl && url.endsWith("/crl/intermediate.crl")) return new Response(crl.rawData, { status: 200 });
      return new Response(null, { status: 404 });
    };
    const { pdf, report } = await applyLtv(signed, { level: "B-LT", extraCerts: [pki.root.certDer], fetcher });
    const v = await validatePdf(pdf, { trustAnchors: [pki.root.certDer] });
    return { report, calls, leaf: v.signatures[0].chain.entries[0].revocation };
  }
  // Respuesta "successful" firmada por otro titular, con estado "good" para el serial de ese otro: no dice nada del firmante.
  const ajena = (_p: Identity, otra: Identity) => ocspGood(otra.certDer, pki.intermediate.certDer, otra);

  it("una respuesta OCSP 'successful' que no es sobre el certificado no se incrusta: se sigue con la CRL", async () => {
    const r = await scenario(ajena, true);
    expect(r.report.ocsps).toBe(0);
    expect(r.report.crls).toBe(1);
    expect(r.calls.some((u) => u.endsWith("/crl/intermediate.crl"))).toBe(true);
    expect(r.report.missingRevocation.some((m) => m.includes("Persona LTV"))).toBe(false);
    expect(r.leaf).toMatchObject({ status: "good", source: "dss-crl" });
  }, 120_000);

  it("y si tampoco hay CRL, el certificado se informa como faltante (antes: cubierto, con un OCSP que no servía)", async () => {
    const r = await scenario(ajena, false);
    expect(r.report.ocsps).toBe(0);
    expect(r.report.crls).toBe(0);
    expect(r.report.missingRevocation.some((m) => m.includes("Persona LTV"))).toBe(true);
    expect(r.leaf.status).toBe("not_checked");
  }, 120_000);

  it("la respuesta de la CA sobre ese certificado se sigue incrustando, sin pedir la CRL", async () => {
    const r = await scenario(
      (p) => ocspGood(p.certDer, pki.intermediate.certDer, { certDer: pki.intermediate.certDer, key: pki.intermediate.key }),
      true,
    );
    expect(r.report.ocsps).toBe(1);
    expect(r.report.crls).toBe(0);
    expect(r.calls.some((u) => u.endsWith("/crl/intermediate.crl"))).toBe(false);
    expect(r.report.missingRevocation.some((m) => m.includes("Persona LTV"))).toBe(false);
    expect(r.leaf).toMatchObject({ status: "good", source: "dss-ocsp" });
  }, 120_000);
});

describe("validador: RSA-PSS con SHA-1 y uso de clave del firmante (F2-50)", () => {
  const OID_PSS = "1.2.840.113549.1.1.10";
  const OID_SHA1 = "1.3.14.3.2.26";
  const OID_MGF1 = "1.2.840.113549.1.1.8";
  const algId = (oid: string, params?: unknown) =>
    new asn1js.Sequence({ value: [new asn1js.ObjectIdentifier({ value: oid }), ...(params ? [params as never] : [])] });
  const tagged = (n: number, value: unknown) => new asn1js.Constructed({ idBlock: { tagClass: 3, tagNumber: n }, value: [value as never] });
  /** RSASSA-PSS-params: sin campos (todo por defecto: SHA-1, MGF1 con SHA-1, sal de 20) o los de `hashOid` con sal de `salt`. */
  const pssParams = (hashOid?: string, salt?: number) =>
    hashOid
      ? new asn1js.Sequence({
          value: [
            tagged(0, algId(hashOid, new asn1js.Null())),
            tagged(1, algId(OID_MGF1, algId(hashOid, new asn1js.Null()))),
            tagged(2, new asn1js.Integer({ value: salt! })),
          ],
        })
      : new asn1js.Sequence({ value: [] });

  /** Firma CAdES con RSASSA-PSS sobre los atributos firmados (el resumen del documento es siempre SHA-256). */
  async function signPss(id: { certDer: Uint8Array; keyPem: string }, hashName: "sha1" | "sha256", params: unknown): Promise<Uint8Array> {
    const chain = [id.certDer, pki.intermediate.certDer, pki.root.certDer];
    return addSignatureIncremental(base, {
      type: "Sig",
      fieldName: "F1",
      sign: async (content) => {
        const attrsDer = buildSignedAttributes(new Uint8Array(createHash("sha256").update(content).digest()), chain);
        const sig = nodeSign(hashName, attrsDer, {
          key: createPrivateKey(id.keyPem),
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: hashName === "sha1" ? 20 : 32,
        });
        const certs = chain.map(parseCert);
        const attrs = (asn1js.fromBER(toAB(attrsDer)).result as asn1js.Set).valueBlock.value.map((v) => new pkijs.Attribute({ schema: v }));
        const si = new pkijs.SignerInfo({
          version: 1,
          sid: new pkijs.IssuerAndSerialNumber({ issuer: certs[0].issuer, serialNumber: certs[0].serialNumber }),
          digestAlgorithm: new pkijs.AlgorithmIdentifier({ algorithmId: OIDS.sha256 }),
          signedAttrs: new pkijs.SignedAndUnsignedAttributes({ type: 0, attributes: attrs }),
          signatureAlgorithm: new pkijs.AlgorithmIdentifier({ algorithmId: OID_PSS, algorithmParams: params as never }),
          signature: new asn1js.OctetString({ valueHex: toAB(new Uint8Array(sig)) }),
        });
        const sd = new pkijs.SignedData({
          version: 1,
          digestAlgorithms: [new pkijs.AlgorithmIdentifier({ algorithmId: OIDS.sha256 })],
          encapContentInfo: new pkijs.EncapsulatedContentInfo({ eContentType: "1.2.840.113549.1.7.1" }),
          certificates: certs,
          signerInfos: [si],
        });
        return new Uint8Array(new pkijs.ContentInfo({ contentType: OIDS.signedData, content: sd.toSchema(true) }).toSchema().toBER(false));
      },
    });
  }

  it("RSA-PSS con SHA-1 (parámetros por defecto o explícitos): verifica, pero queda marcada como algoritmo débil", async () => {
    const p = await pki.issue("Firmante PSS SHA-1");
    for (const params of [pssParams(), pssParams(OID_SHA1, 20)]) {
      const v = await validatePdf(await signPss(p, "sha1", params), { trustAnchors: [pki.root.certDer] });
      const s = v.signatures[0];
      // El veredicto criptográfico no cambia: la firma verifica y la cadena llega a la raíz.
      expect(s.integrity).toEqual({ valid: true });
      expect(s.chain.trusted).toBe(true);
      expect(s.weakAlgorithm).toBe(true);
      expect(s.weakAlgorithmReasons).toEqual(["firma: algoritmo RSA-PSS con SHA-1"]);
      expect(v.summary).toMatchObject({ anyWeakAlgorithm: true, allValid: false, allTrusted: false });
    }
  }, 120_000);

  it("RSA-PSS con SHA-256 no se marca", async () => {
    const p = await pki.issue("Firmante PSS SHA-256");
    const v = await validatePdf(await signPss(p, "sha256", pssParams(OIDS.sha256, 32)), { trustAnchors: [pki.root.certDer] });
    expect(v.signatures[0].integrity).toEqual({ valid: true });
    expect(v.signatures[0]).toMatchObject({ weakAlgorithm: false, weakAlgorithmReasons: [] });
    expect(v.summary).toMatchObject({ anyWeakAlgorithm: false, allValid: true, allTrusted: true });
  }, 120_000);

  /** Certificado de la intermedia del laboratorio con el keyUsage dado (o sin la extensión). */
  async function issueWithKeyUsage(cn: string, usage: number | null) {
    const alg = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", publicExponent: new Uint8Array([1, 0, 1]), modulusLength: 2048 };
    const k = (await webcrypto.subtle.generateKey(alg, true, ["sign", "verify"])) as CryptoKeyPair;
    const inter = new x509.X509Certificate(toAB(pki.intermediate.certDer));
    const cert = await x509.X509CertificateGenerator.create({
      serialNumber: "0b",
      subject: `CN=${cn}`,
      issuer: inter.subject,
      notBefore: new Date(Date.now() - 60_000),
      notAfter: new Date(Date.now() + 1e9),
      signingKey: pki.intermediate.key,
      publicKey: k.publicKey,
      signingAlgorithm: alg,
      extensions: usage === null ? [] : [new x509.KeyUsagesExtension(usage, true)],
    });
    const keyPem = KeyObject.from(k.privateKey).export({ type: "pkcs8", format: "pem" }) as string;
    return new LocalKeyProvider("x", keyPem, cert.toString("pem") + "\n" + pki.intermediate.certPem + pki.root.certPem);
  }
  const validateWith = async (provider: LocalKeyProvider) =>
    validatePdf(await addCadesSignatureIncremental(base, provider, { fieldName: "F1" }), { trustAnchors: [pki.root.certDer] });

  it("firmante con keyUsage sin digitalSignature ni nonRepudiation: aviso en el informe, sin cambiar el veredicto", async () => {
    const v = await validateWith(await issueWithKeyUsage("Sólo Cifrado", x509.KeyUsageFlags.keyEncipherment));
    const s = v.signatures[0];
    expect(s.integrity).toEqual({ valid: true });
    expect(s.chain.trusted).toBe(true);
    expect(s.weakAlgorithm).toBe(false);
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings![0]).toMatch(/keyUsage/);
    expect(v.summary).toMatchObject({ allValid: true, allTrusted: true });
  }, 120_000);

  it("sin la extensión keyUsage, o con digitalSignature o nonRepudiation, no hay aviso", async () => {
    for (const usage of [null, x509.KeyUsageFlags.digitalSignature, x509.KeyUsageFlags.nonRepudiation | x509.KeyUsageFlags.keyEncipherment]) {
      const v = await validateWith(await issueWithKeyUsage("Con Uso", usage));
      expect(v.signatures[0].integrity, String(usage)).toEqual({ valid: true });
      expect(v.signatures[0].warnings, String(usage)).toBeUndefined();
    }
    // El sello del laboratorio (digitalSignature + nonRepudiation) tampoco.
    const v = await validateWith(new LocalKeyProvider("x", pki.seal.keyPem, pki.sealChainPem));
    expect(v.signatures[0].warnings).toBeUndefined();
    expect(v.summary.allTrusted).toBe(true);
  }, 120_000);
});
