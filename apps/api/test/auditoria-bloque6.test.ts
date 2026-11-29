// Auditoría, fase 2, bloque 6 (resto de la API): entradas de terceros que bloqueaban el hilo o vinculaban mal.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "calasign-auditoria-b6-"));
delete process.env.DATABASE_URL;

const line = (id: string, text: string) => ({ id, text, x: 10, y: 10, width: 100, height: 10 });
const doc = (lines: unknown[]) => ({ id: "d", name: "x.pdf", pages: [{ page: 0, width: 600, height: 800, lines }] }) as never;
const timed = <T>(run: () => T) => {
  const t = performance.now();
  const value = run();
  return { value, ms: performance.now() - t };
};

describe("IA: heurísticas sobre el texto de un PDF", () => {
  it("F2-62: un rótulo larguísimo debajo de una línea en blanco no bloquea el hilo (antes: 50.000 «:» eran 3,8 s)", async () => {
    const { heuristicFieldSuggestions } = await import("../src/modules/ai/heuristics");
    const r = timed(() => heuristicFieldSuggestions(doc([line("p1-l1", "__________"), line("p1-l2", "firma" + ":".repeat(50_000) + "x")])));
    expect(r.ms).toBeLessThan(500);
    // Un bloque de firma normal se sigue detectando, con su rótulo.
    const ok = heuristicFieldSuggestions(doc([line("p1-l1", "__________"), line("p1-l2", "Firma del cliente:  ")]));
    expect(ok[0]).toMatchObject({ type: "signature", label: "Firma del cliente" });
  });

  it("F2-65: los montos del proveedor simulado no son cuadráticos sobre una corrida de dígitos (antes: 50.000 eran 7,9 s)", async () => {
    const { mockMetadata } = await import("../src/modules/ai/heuristics");
    const r = timed(() => mockMetadata([doc([line("p1-l1", "1".repeat(50_000) + " x")])]));
    expect(r.ms).toBeLessThan(500);
    const m = mockMetadata([doc([line("p1-l1", "Precio total: USD 1.500,00 por mes")])]);
    expect(m.metadata.amounts).toEqual([expect.objectContaining({ value: 1500, currency: "USD" })]);
  });
});

describe("conectores: correos en los atributos de un CLM", () => {
  it("F2-63: un valor hostil de 40 KB no bloquea (antes: 3,4 s) y los correos válidos se siguen tomando", async () => {
    const { peopleFromAttributes } = await import("../src/modules/connectors/providers");
    const r = timed(() => peopleFromAttributes({ counterpartySignerEmail: "a@" + ".".repeat(40_000) + "@" }));
    expect(r.value).toEqual([]);
    expect(r.ms).toBeLessThan(300);
    expect(peopleFromAttributes({ counterpartySignerEmail: " ana@x.test ", counterpartySignerName: "Ana" })).toEqual([
      expect.objectContaining({ name: "Ana", email: "ana@x.test" }),
    ]);
  });
});

describe("ERP: búsqueda por número de identificación", () => {
  it("F2-64: una identificación sin letras ni números no consulta al ERP ni vincula el primer cliente de la lista", async () => {
    const { encrypt } = await import("../src/lib/util");
    const { CrmConn, findByIdentification } = await import("../src/modules/crm/providers");
    const real = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      seen.push(String(url));
      return new Response(JSON.stringify([{ id: 777, name: "OTRO CLIENTE", identification: "900123456" }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const conn = new CrmConn(
        {
          id: "x",
          provider: "alegra",
          auth_type: "token",
          credentials_enc: encrypt(JSON.stringify({ email: "a@b.co", token: "t" })),
          config: {},
        } as never,
        null as never,
      );
      for (const id of ["...", "—", "-", "  "]) expect(await findByIdentification(conn, "contact", id)).toBeNull();
      expect(seen).toEqual([]);
      expect(await findByIdentification(conn, "contact", "900.123.456")).toBe("777");
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain("identification=900123456");
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("motor de plantillas: números escritos por una persona", () => {
  it("F2-66: 80.000 dígitos seguidos de «-» no bloquean el hilo (antes: 7,8 s; se llega sin sesión por un workflow público)", async () => {
    const { parseLocaleNumber } = await import("@calasign/shared");
    const r = timed(() => parseLocaleNumber("9".repeat(80_000) + "-"));
    expect(r.value).toBeNull();
    expect(r.ms).toBeLessThan(200);
    // Mismo criterio que antes para lo que sí es un número.
    expect(parseLocaleNumber("12")).toBe(12);
    expect(parseLocaleNumber("-12")).toBe(-12);
    expect(parseLocaleNumber("1.")).toBe(1);
    expect(parseLocaleNumber(".5", "en")).toBe(0.5);
    expect(parseLocaleNumber("12-")).toBeNull();
    expect(parseLocaleNumber("US$ 1.234,56")).toBe(1234.56);
  });
});
