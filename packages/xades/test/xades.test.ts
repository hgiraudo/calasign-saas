import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DOMImplementation } from "@xmldom/xmldom";
import { SignedXml } from "xml-crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LocalKeyProvider } from "@calasign/pdf";
import { startLab, type LabPki, type LabServer } from "@calasign/pdf/lab";
import { DIAN_POLICY_V2, MAX_REFERENCES, signXml, signatureCertificates, verifyXml, XmlParseError, type XmlProfile } from "../src";

const VERIFIER = fileURLToPath(new URL("./verify_xmldsig.py", import.meta.url));

/**
 * Verificación independiente con libxml2 (lxml del sistema, o XMLDSIG_PYTHONPATH). Sin lxml devuelve null y el test
 * sigue con las otras dos; con XMLDSIG_REQUIRED=1 (lo pone qa.sh) falla: sin eso nunca corrió en ninguna máquina
 * del 17-Oct al 12-Nov-2026 y el QA daba verde igual. También falla si el verificador se cae con el XML firmado.
 */
function independent(xml: string): { valid: boolean; references?: { uri: string; valid: boolean }[]; error?: string } | null {
  const dir = mkdtempSync(join(tmpdir(), "xmldsig-"));
  const file = join(dir, "doc.xml");
  writeFileSync(file, xml);
  try {
    const out = execFileSync("python3", [VERIFIER, file], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PYTHONPATH: process.env.XMLDSIG_PYTHONPATH ?? "" },
    });
    return JSON.parse(out);
  } catch (e) {
    if (process.env.XMLDSIG_REQUIRED === "1") {
      const stderr = String((e as { stderr?: unknown }).stderr ?? "")
        .trim()
        .split("\n")
        .at(-1);
      throw new Error(`verificador libxml2 (verify_xmldsig.py): ${stderr || (e as Error).message} — instalar python3-lxml`);
    }
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const UBL_INVOICE = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2" xmlns:sts="dian:gov:co:facturaelectronica:Structures-2-1">
  <ext:UBLExtensions>
    <ext:UBLExtension><ext:ExtensionContent><sts:DianExtensions><sts:SoftwareProvider><sts:ProviderID>900123456</sts:ProviderID></sts:SoftwareProvider></sts:DianExtensions></ext:ExtensionContent></ext:UBLExtension>
    <ext:UBLExtension><ext:ExtensionContent/></ext:UBLExtension>
  </ext:UBLExtensions>
  <cbc:UBLVersionID>UBL 2.1</cbc:UBLVersionID>
  <cbc:ID>SETP990000001</cbc:ID>
  <cbc:IssueDate>2026-10-17</cbc:IssueDate>
  <cac:LegalMonetaryTotal><cbc:PayableAmount currencyID="COP">119000.00</cbc:PayableAmount></cac:LegalMonetaryTotal>
</Invoice>`;

const ECF = `<?xml version="1.0" encoding="utf-8"?>
<ECF><Encabezado><Version>1.0</Version><IdDoc><TipoeCF>31</TipoeCF><eNCF>E310000000001</eNCF></IdDoc><Emisor><RNCEmisor>101000000</RNCEmisor><RazonSocialEmisor>Empresa Ñandú SRL</RazonSocialEmisor></Emisor><Totales><MontoTotal>1180.00</MontoTotal></Totales></Encabezado><FechaHoraFirma>17-10-2026 10:00:00</FechaHoraFirma></ECF>`;

// Factura UBL 2.1 de Perú (SUNAT): la firma va en el primer ExtensionContent vacío y su Id es cac:Signature/cbc:ID.
const SUNAT_INVOICE = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2">
  <ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent/></ext:UBLExtension></ext:UBLExtensions>
  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:CustomizationID>2.0</cbc:CustomizationID>
  <cbc:ID>F001-00000123</cbc:ID>
  <cbc:IssueDate>2026-10-17</cbc:IssueDate>
  <cbc:InvoiceTypeCode listID="0101">01</cbc:InvoiceTypeCode>
  <cbc:DocumentCurrencyCode>PEN</cbc:DocumentCurrencyCode>
  <cac:Signature><cbc:ID>SignSUNAT</cbc:ID><cac:SignatoryParty><cac:PartyIdentification><cbc:ID>20123456789</cbc:ID></cac:PartyIdentification></cac:SignatoryParty><cac:DigitalSignatureAttachment><cac:ExternalReference><cbc:URI>#SignSUNAT</cbc:URI></cac:ExternalReference></cac:DigitalSignatureAttachment></cac:Signature>
  <cac:AccountingSupplierParty><cac:Party><cac:PartyLegalEntity><cbc:RegistrationName>Empresa Ñandú S.A.C.</cbc:RegistrationName></cac:PartyLegalEntity></cac:Party></cac:AccountingSupplierParty>
  <cac:LegalMonetaryTotal><cbc:PayableAmount currencyID="PEN">1180.00</cbc:PayableAmount></cac:LegalMonetaryTotal>
</Invoice>`;

let pki: LabPki;
let server: LabServer;
let signer: LocalKeyProvider;

beforeAll(async () => {
  ({ pki, server } = await startLab());
  const id = await pki.issue("Empresa Facturadora S.A.S.");
  signer = new LocalKeyProvider("xml", id.keyPem, id.certPem + pki.intermediate.certPem + pki.root.certPem);
}, 60_000);
afterAll(async () => server?.close());

describe("firma XML", () => {
  const cases: [XmlProfile, string][] = [
    ["dgii-ecf", ECF],
    ["dian-fe", UBL_INVOICE],
    ["xades-bes", ECF],
    ["xades-epes", UBL_INVOICE],
  ];
  for (const [profile, xml] of cases) {
    it(`${profile}: firma y verifica (propio, xml-crypto y libxml2)`, async () => {
      const signed = await signXml(xml, signer, { profile, policy: profile === "xades-epes" ? DIAN_POLICY_V2 : undefined });
      const own = verifyXml(signed);
      expect(own.errors).toEqual([]);
      expect(own.valid).toBe(true);
      if (profile === "dgii-ecf") expect(own.xades).toBeNull();
      else expect(own.xades?.signingCertificateMatches).toBe(true);
      if (profile === "dian-fe") {
        expect(own.xades?.policyIdentifier).toBe(DIAN_POLICY_V2.identifier);
        expect(own.xades?.signerRole).toBe("supplier");
        expect(own.xades?.signingTime).toMatch(/-05:00$/);
        // La firma quedó dentro del ExtensionContent vacío.
        expect(signed).toMatch(/<ext:ExtensionContent><ds:Signature /);
        expect(own.references).toHaveLength(3);
      }

      // xml-crypto como segundo verificador (misma canonicalización, otra lógica de referencias).
      const sx = new SignedXml({
        publicCert: Buffer.from(own.signer ? (await signer.certificateChain())[0] : [])
          .toString("base64")
          .replace(/(.{64})/g, "$1\n")
          .replace(/^/, "-----BEGIN CERTIFICATE-----\n")
          .concat("\n-----END CERTIFICATE-----\n"),
      });
      const sigNode = new (await import("@xmldom/xmldom")).DOMParser()
        .parseFromString(signed, "text/xml")
        .getElementsByTagNameNS("http://www.w3.org/2000/09/xmldsig#", "Signature")[0];
      sx.loadSignature(sigNode as unknown as Node);
      const xc = sx.checkSignature(signed);
      const ind = independent(signed);
      if (!xc) console.log("XMLCRYPTO", profile, JSON.stringify(ind), (sx as any).validationErrors ?? "");
      expect(xc).toBe(true);
      if (ind) {
        expect(ind.error).toBeUndefined();
        expect(ind.valid).toBe(true);
      } else {
        console.warn("verificador libxml2 no disponible (definir XMLDSIG_PYTHONPATH con lxml)");
      }

      // Alterar un dato firmado rompe la verificación.
      const tampered = signed.replace(/119000\.00|1180\.00/, "999999.00");
      expect(verifyXml(tampered).valid).toBe(false);
    });
  }

  it("sunat-cpe: XMLDSig RSA-SHA1 en el primer ExtensionContent, Id de cac:Signature (propio, xml-crypto y libxml2)", async () => {
    const signed = await signXml(SUNAT_INVOICE, signer, { profile: "sunat-cpe" });
    const own = verifyXml(signed);
    expect(own.errors).toEqual([]);
    expect(own.valid).toBe(true);
    expect(own.xades).toBeNull();
    expect(signed).toMatch(/<ext:ExtensionContent><ds:Signature [^>]*Id="SignSUNAT"/);
    expect(signed).toContain('SignatureMethod Algorithm="http://www.w3.org/2000/09/xmldsig#rsa-sha1"');
    expect(signed).toContain('DigestMethod Algorithm="http://www.w3.org/2000/09/xmldsig#sha1"');
    expect(own.references).toHaveLength(1);

    const pem = Buffer.from((await signer.certificateChain())[0])
      .toString("base64")
      .replace(/(.{64})/g, "$1\n");
    const sx = new SignedXml({ publicCert: `-----BEGIN CERTIFICATE-----\n${pem}\n-----END CERTIFICATE-----\n` });
    const sigNode = new (await import("@xmldom/xmldom")).DOMParser()
      .parseFromString(signed, "text/xml")
      .getElementsByTagNameNS("http://www.w3.org/2000/09/xmldsig#", "Signature")[0];
    sx.loadSignature(sigNode as unknown as Node);
    expect(sx.checkSignature(signed)).toBe(true);
    const ind = independent(signed);
    if (ind) expect(ind.valid).toBe(true);

    expect(verifyXml(signed.replace("1180.00", "9999.00")).valid).toBe(false);
  });

  it("sunat-cpe: admite RSA-SHA256 si el OSE lo acepta, y exige un ExtensionContent vacío", async () => {
    const signed = await signXml(SUNAT_INVOICE, signer, { profile: "sunat-cpe", signatureAlgorithm: "rsa-sha256" });
    expect(verifyXml(signed).valid).toBe(true);
    expect(signed).toContain("xmldsig-more#rsa-sha256");
    const sinExtension = SUNAT_INVOICE.replace(
      "<ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent/></ext:UBLExtension></ext:UBLExtensions>",
      "",
    );
    await expect(signXml(sinExtension, signer, { profile: "sunat-cpe" })).rejects.toThrow(/ExtensionContent/);
  });

  it("sunat-cpe: un cbc:ID con comillas o & se escapa en el Id de la firma", async () => {
    const xml = SUNAT_INVOICE.replace("<cbc:ID>SignSUNAT</cbc:ID>", '<cbc:ID>Sign"A&amp;B</cbc:ID>');
    const signed = await signXml(xml, signer, { profile: "sunat-cpe" });
    expect(signed).toContain('Id="Sign&quot;A&amp;B"');
    const own = verifyXml(signed);
    expect(own.errors).toEqual([]);
    expect(own.valid).toBe(true);
    const ind = independent(signed);
    if (ind) expect(ind.valid).toBe(true);
  });

  it("dian-fe: sin un ExtensionContent vacío no firma en la raíz (la DIAN lo rechazaría)", async () => {
    const sinLugar = UBL_INVOICE.replace("<ext:UBLExtension><ext:ExtensionContent/></ext:UBLExtension>", "");
    expect(sinLugar).not.toBe(UBL_INVOICE);
    await expect(signXml(sinLugar, signer, { profile: "dian-fe" })).rejects.toThrow(/ExtensionContent/);
  });

  it("una ds:Signature sin SignedInfo es inválida, no un error", () => {
    const r = verifyXml(
      '<a><ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:SignatureValue>AA==</ds:SignatureValue></ds:Signature></a>',
    );
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/SignedInfo/);
  });

  it("un Id repetido (signature wrapping) invalida la verificación", async () => {
    const signed = await signXml(UBL_INVOICE, signer, { profile: "dian-fe" });
    expect(verifyXml(signed).valid).toBe(true);
    const m = /<xades:SignedProperties Id="([^"]+)"/.exec(signed);
    expect(m).toBeTruthy();
    // Se agrega en el documento un elemento con el mismo Id que SignedProperties.
    const wrapped = signed.replace("<cbc:UBLVersionID>", `<cbc:Note Id="${m![1]}">otra cosa</cbc:Note><cbc:UBLVersionID>`);
    const r = verifyXml(wrapped);
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/Id repetido/);
  });

  it("un SignedProperties sin firmar agregado en otro ds:Object no reemplaza las propiedades firmadas", async () => {
    const signed = await signXml(UBL_INVOICE, signer, { profile: "dian-fe" });
    const real = verifyXml(signed);
    expect(real.valid).toBe(true);
    // Se agrega, antes del ds:Object real, uno con propiedades falsas (sin Id: ninguna referencia lo cubre).
    const forged = signed.replace(
      "<ds:Object>",
      `<ds:Object><xades:QualifyingProperties><xades:SignedProperties><xades:SignedSignatureProperties><xades:SigningTime>1999-01-01T00:00:00Z</xades:SigningTime></xades:SignedSignatureProperties></xades:SignedProperties></xades:QualifyingProperties></ds:Object><ds:Object>`,
    );
    const r = verifyXml(forged);
    expect(r.xades?.signingTime).toBe(real.xades?.signingTime);
    expect(r.valid).toBe(false);
  });

  it("XAdES-EPES sin política es un error", async () => {
    await expect(signXml(ECF, signer, { profile: "xades-epes" })).rejects.toThrow(/política/);
  });
});

// Auditoría (28-Nov-2026): entradas hostiles a verifyXml / signXml. Todo llega por POST /v1/xml/verify y /v1/xml/sign.
describe("XML hostil", () => {
  const DS = "http://www.w3.org/2000/09/xmldsig#";
  /** Un documento con relleno y una ds:Signature con `refs` referencias iguales (sin firmar: sólo importa el costo). */
  const conReferencias = (fillerBytes: number, refs: number, uri: string, transforms = "") =>
    `<a>${"<b>x</b>".repeat(Math.floor(fillerBytes / 8))}<ds:Signature xmlns:ds="${DS}"><ds:SignedInfo>${`<ds:Reference URI="${uri}">${transforms}</ds:Reference>`.repeat(
      refs,
    )}</ds:SignedInfo></ds:Signature></a>`;
  const medir = <T>(f: () => T): { ms: number; r: T } => {
    const t0 = performance.now();
    const r = f();
    return { ms: performance.now() - t0, r };
  };

  it('muchas referencias URI="" no vuelven a parsear el documento por cada una: inválida y rápido', () => {
    // Antes: 100 KB con 60 referencias tardaba varios segundos (200 KB con 200, 39,7 s).
    const { ms, r } = medir(() => verifyXml(conReferencias(100_000, 60, "")));
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/demasiadas referencias/);
    expect(ms).toBeLessThan(1500);
  });

  it('muchas referencias URI="#x" no recorren el documento por cada una: inválida y rápido', () => {
    const { ms, r } = medir(() => verifyXml(conReferencias(200_000, 2000, "#x")));
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/demasiadas referencias/);
    expect(ms).toBeLessThan(1500);
  });

  it('dentro del tope, más de una referencia URI="" es inválida (el documento se canonicaliza una sola vez)', () => {
    const { ms, r } = medir(() => verifyXml(conReferencias(200_000, 16, "")));
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/más de una referencia URI=""/);
    expect(ms).toBeLessThan(1500);
  });

  it("el tope es exacto: 16 referencias se evalúan, 17 no", () => {
    const en = verifyXml(conReferencias(8, MAX_REFERENCES, "#x"));
    expect(en.valid).toBe(false);
    expect(en.references).toHaveLength(MAX_REFERENCES);
    expect(en.errors.join(" ")).not.toMatch(/demasiadas referencias/);
    const pasado = verifyXml(conReferencias(8, MAX_REFERENCES + 1, "#x"));
    expect(pasado.references).toEqual([]);
    expect(pasado.errors).toEqual(["demasiadas referencias en ds:SignedInfo (17, máximo 16)"]);
  });

  it("las referencias por Id usan un índice armado una sola vez (Id, ID e id; un Id repetido se sigue rechazando)", () => {
    // Antes: cada referencia recorría el documento entero (16 referencias sobre 5,5 MB: 22 s).
    const proto = Object.getPrototypeOf(new DOMImplementation().createDocument(null, "a", null)) as Document;
    const spy = vi.spyOn(proto, "getElementsByTagName");
    try {
      const xml = conReferencias(800, 16, "#x").replace("<b>x</b>", '<b ID="x">x</b><c id="x"/>');
      const r = verifyXml(xml);
      expect(r.valid).toBe(false);
      expect(r.references).toHaveLength(16);
      expect(r.errors.filter((e) => e === 'Id repetido en el documento: "#x"')).toHaveLength(16);
      expect(spy.mock.calls.filter(([name]) => name === "*")).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("una firma legítima (3 referencias) sigue verificando", async () => {
    const signed = await signXml(UBL_INVOICE, signer, { profile: "dian-fe" });
    const r = verifyXml(signed);
    expect(r.errors).toEqual([]);
    expect(r.valid).toBe(true);
    expect(r.references).toHaveLength(3);
    expect(r.references.every((x) => x.valid)).toBe(true);
  });

  it("un XML mal formado no escribe su contenido en la consola y da un error tipado", async () => {
    const spies = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log")];
    try {
      // Advertencias y errores no fatales de xmldom (atributo sin comillas, etiqueta sin cerrar): antes iban a console.error.
      const leve = verifyXml(`<Factura><Cliente nombre="Juana Ejemplo" dni=30111222 >x</Cliente></Factura`);
      expect(leve.valid).toBe(false);
      // Error fatal (atributo repetido): la verificación responde inválida con motivo y la firma falla con XmlParseError.
      const fatal = `<Factura><Cliente dni="30111222" dni="30111223">x</Cliente></Factura>`;
      const r = verifyXml(fatal);
      expect(r.valid).toBe(false);
      expect(r.errors).toEqual(["XML mal formado"]);
      expect(signatureCertificates(fatal)).toEqual([]);
      await expect(signXml(fatal, signer, { profile: "xades-bes" })).rejects.toBeInstanceOf(XmlParseError);
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  it("un certificado Ed25519 en KeyInfo da firma inválida con motivo, no una excepción", () => {
    // Certificado autofirmado de laboratorio (CN=x), sólo la parte pública.
    const ed25519 =
      "MIIBLDCB36ADAgECAhQSX/rNYEXu6RV7AJcYTsrRf7/l6DAFBgMrZXAwDDEKMAgGA1UEAwwBeDAeFw0yNjExMjkwMTA2MDFaFw0yNjExMzAwMTA2MDFaMAwxCjAIBgNVBAMMAXgwKjAFBgMrZXADIQA5qIb8Co9LnKYK27tgi1SZm4aEdbH3y1pp80K8UkaRQaNTMFEwHQYDVR0OBBYEFDAUDMbB9+NnyBRNJOWj5zCAaDjLMB8GA1UdIwQYMBaAFDAUDMbB9+NnyBRNJOWj5zCAaDjLMA8GA1UdEwEB/wQFMAMBAf8wBQYDK2VwA0EAH75MJylKJqBmJqVBnz9VUMIVkb6KzOyq5fWoQBXRJtdvfhBjJP/LZKRqNeWmpxcB+WdNtJ3f+tJbTeUCe9cEDA==";
    const xml = `<a><ds:Signature xmlns:ds="${DS}"><ds:SignedInfo><ds:Reference URI=""><ds:DigestValue>x</ds:DigestValue></ds:Reference></ds:SignedInfo><ds:SignatureValue>AAAA</ds:SignatureValue><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${ed25519}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></ds:Signature></a>`;
    const r = verifyXml(xml);
    expect(r.valid).toBe(false);
    expect(r.signatureValid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/solo se verifican firmas RSA/);
    expect(r.signer?.subject).toBe("CN=x");
  });
});
