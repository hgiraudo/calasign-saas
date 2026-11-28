// Un .p12 dice cuántas iteraciones usar para derivar sus claves (MAC, bolsa de la clave, bolsa de certificados) y
// node-forge las ejecuta en JavaScript, sin tope y sin ceder el hilo (~2,3 µs por iteración). Un archivo de 1,4 KB con
// el contador en 2.000 millones bloqueaba la API más de una hora para todas las organizaciones (docs/AUDIT.md, F2-23).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import forge from "node-forge";
import { beforeAll, describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "calasign-p12-"));

let custody: typeof import("../src/modules/custody");
let keys: forge.pki.rsa.KeyPair;
let cert: forge.pki.Certificate;

beforeAll(async () => {
  custody = await import("../src/modules/custody");
  keys = forge.pki.rsa.generateKeyPair(1024);
  cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  const attrs = [{ name: "commonName", value: "Prueba" }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
}, 60_000);

const der = (asn1: forge.asn1.Asn1) => Buffer.from(forge.asn1.toDer(asn1).getBytes(), "binary");
const p12 = (opts: { algorithm: "3des" | "aes256"; count: number }) => forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], "clave", opts);

/** Cambia sólo el contador de iteraciones del MAC (PFX.macData.iterations): quien ataca no necesita un MAC válido. */
function withMacIterations(asn1: forge.asn1.Asn1, count: number): Buffer {
  const macData = (asn1.value as forge.asn1.Asn1[])[2];
  (macData.value as forge.asn1.Asn1[])[2] = forge.asn1.create(
    forge.asn1.Class.UNIVERSAL,
    forge.asn1.Type.INTEGER,
    false,
    forge.asn1.integerToDer(count).getBytes(),
  );
  return der(asn1);
}

const ms = (f: () => unknown) => {
  const t = performance.now();
  f();
  return performance.now() - t;
};

describe("parseP12: tope de iteraciones", () => {
  it("un .p12 normal (2.048 iteraciones, 3DES o AES-256) se abre", () => {
    for (const algorithm of ["3des", "aes256"] as const) {
      const parsed = custody.parseP12(der(p12({ algorithm, count: 2048 })), "clave");
      expect(parsed.keyAlgorithm).toBe("RSA-1024");
      expect(parsed.chainLength).toBe(1);
    }
  });

  it("contador del MAC inflado: 400 invalid_p12 sin ejecutar las iteraciones", () => {
    // Con 3.000.000 el código anterior tardaba ~7 s; con 2.000.000.000 (mismo tamaño de archivo), más de una hora.
    for (const count of [3_000_000, 2_000_000_000]) {
      const file = withMacIterations(p12({ algorithm: "3des", count: 2048 }), count);
      let err: unknown;
      const took = ms(() => {
        try {
          custody.parseP12(file, "clave");
        } catch (e) {
          err = e;
        }
      });
      expect(err).toMatchObject({ status: 400, code: "invalid_p12" });
      expect(took).toBeLessThan(1500);
    }
  });

  it("contador inflado en las bolsas (PBE de PKCS#12 con 3DES y PBKDF2 con AES): también se rechaza", () => {
    for (const algorithm of ["3des", "aes256"] as const) {
      // Armarlo cuesta lo mismo que abrirlo: 400.000 alcanza para pasar el tope sin que el test tarde. Sin macData
      // (opcional en PKCS#12), para que lo que se rechace sea el contador de las bolsas y no el del MAC.
      const asn1 = p12({ algorithm, count: 400_000 });
      (asn1.value as forge.asn1.Asn1[]).pop();
      let err: unknown;
      try {
        custody.parseP12(der(asn1), "clave");
      } catch (e) {
        err = e;
      }
      expect(err, algorithm).toMatchObject({ status: 400, code: "invalid_p12" });
    }
    // Control: sin macData y con un contador normal, se abre (el rechazo de arriba no es por la falta del MAC).
    const ok = p12({ algorithm: "aes256", count: 2048 });
    (ok.value as forge.asn1.Asn1[]).pop();
    expect(custody.parseP12(der(ok), "clave").chainLength).toBe(1);
  }, 60_000);
});
