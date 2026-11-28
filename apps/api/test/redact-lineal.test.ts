// El enmascarado de correos corre sobre cada línea de log (la URL de cada pedido, los errores de los jobs). Con la
// expresión /[A-Za-z0-9._%+-]+@…/g el costo era cuadrático en el largo de una corrida sin "@": una URL de 15 KB (lo
// que acepta Node) bloqueaba el proceso ~0,5 s por pedido, sin autenticación, y un error de 60.000 caracteres, 11 s.
import { describe, expect, it } from "vitest";
import { maskEmails, redactUrl, sanitizeLogValue } from "../src/lib/redact";
import { scrubPii } from "../src/notifications/outbound";

/** Las expresiones anteriores, como referencia: el resultado tiene que ser idéntico. */
const OLD_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const oldMaskEmails = (s: string) => s.replace(OLD_EMAIL, (m) => m.replace(/([^@]{0,2})[^@]*/, "$1***"));

/** Generador determinístico (mulberry32): el test no depende de Math.random. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ms = (f: () => unknown) => {
  const t = performance.now();
  f();
  return performance.now() - t;
};

describe("enmascarado de correos: costo lineal", () => {
  // Con el código anterior cada caso tardaba varios segundos; el techo de 1 s deja margen para una máquina cargada.
  const BUDGET_MS = 1000;
  it("una corrida larga sin @ no bloquea el proceso (maskEmails, sanitizeLogValue, scrubPii)", () => {
    const s = "a.".repeat(20_000);
    expect(ms(() => expect(maskEmails(s)).toBe(s))).toBeLessThan(BUDGET_MS);
    expect(ms(() => sanitizeLogValue({ err: s }))).toBeLessThan(BUDGET_MS);
    expect(ms(() => expect(scrubPii(s)).toBe(s))).toBeLessThan(BUDGET_MS);
  });
  it("una corrida larga con @ y sin dominio válido, y muchos @ seguidos", () => {
    const sinDominio = "a".repeat(40_000) + "@";
    expect(ms(() => expect(maskEmails(sinDominio)).toBe(sinDominio))).toBeLessThan(BUDGET_MS);
    const dominioLargo = "a@" + "a".repeat(40_000);
    expect(ms(() => expect(maskEmails(dominioLargo)).toBe(dominioLargo))).toBeLessThan(BUDGET_MS);
    const arrobas = "a@".repeat(20_000);
    expect(ms(() => expect(maskEmails(arrobas)).toBe(arrobas))).toBeLessThan(BUDGET_MS);
  });
  it("la URL más larga que acepta Node (~16 KB) se redacta en milisegundos", () => {
    expect(ms(() => redactUrl("/" + "a.".repeat(7500)))).toBeLessThan(BUDGET_MS / 10);
    expect(ms(() => redactUrl("/v1/verify?x=" + "a.".repeat(7500)))).toBeLessThan(BUDGET_MS / 10);
    expect(ms(() => redactUrl("/a".repeat(7500)))).toBeLessThan(BUDGET_MS / 10);
  });
});

describe("enmascarado de correos: mismo resultado que la expresión anterior", () => {
  it("cada carácter ASCII imprimible, solo y en medio de la parte local (los bordes de [A-Za-z0-9._%+-])", () => {
    for (let c = 32; c < 127; c++) {
      const ch = String.fromCharCode(c);
      for (const s of [`${ch}@example.com`, `ab${ch}cd@example.com`, `${ch}${ch}@example.com x`]) {
        expect(maskEmails(s), JSON.stringify(s)).toBe(oldMaskEmails(s));
      }
    }
  });
  it("casos de borde", () => {
    for (const s of [
      "",
      "@",
      "a@b",
      "a@b.c",
      "a@b.co",
      "a@b.co.",
      "a@b.co.uk",
      "a@b.co-1",
      "a@b.c0m",
      "a@.com",
      "a@b..com",
      "a@-b.com",
      "@b.com",
      "a@b@c.com",
      "a@b.com@c.org",
      "a@b.comc@d.org",
      "ana@example.com,bo@example.org",
      "ana@example.com bo@example.org",
      "ana@example.comana@example.com",
      "x%+_-.y@Sub-Dom.example.COM.",
      "Key (email)=(ana.perez@example.com) already exists",
      "<ana@example.com>",
      "mailto:ana@example.com?subject=a@b.cd",
    ]) {
      expect(maskEmails(s), JSON.stringify(s)).toBe(oldMaskEmails(s));
    }
  });
  it("5.000 textos al azar sobre el alfabeto que importa", () => {
    const next = rng(20261128);
    const alphabet = ["a", "b", "Z", "1", ".", ".", "@", "@", "-", "_", "%", "+", " ", "/", "c", "o", "m"];
    for (let i = 0; i < 5000; i++) {
      const len = 1 + Math.floor(next() * 40);
      let s = "";
      for (let j = 0; j < len; j++) s += alphabet[Math.floor(next() * alphabet.length)];
      expect(maskEmails(s), JSON.stringify(s)).toBe(oldMaskEmails(s));
    }
  });
  it("scrubPii sigue enmascarando correos y teléfonos", () => {
    expect(scrubPii("550 ana.perez@example.com rechazado, llamar al +54 9 11 5555-1234")).toBe(
      "550 an***@example.com rechazado, llamar al +549***34",
    );
  });
});
