// Auditoría, fase 2, bloque 7 (resto de la API): pedidos chicos que costaban filas × columnas o campos × campos.
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "calasign-auditoria-b7-"));
delete process.env.DATABASE_URL;

const timed = <T>(run: () => T) => {
  const t = performance.now();
  let value: T | undefined;
  let error: unknown;
  try {
    value = run();
  } catch (e) {
    error = e;
  }
  return { value, error, ms: performance.now() - t };
};

describe("envío masivo: CSV con muchísimas columnas", () => {
  it("F2-72: un encabezado de 1.000.000 de columnas se rechaza sin recorrer filas × columnas (antes: 100 filas eran 2,7 s; 10 MB, minutos)", async () => {
    const { csvToRows } = await import("../src/modules/bulk");
    const roles = [{ id: "r1", name: "Firmante" }];
    const r = timed(() => csvToRows("subject" + ",".repeat(1_000_000) + "\n" + "x\n".repeat(100), roles));
    expect(r.value?.rows).toEqual([]);
    expect(r.value?.fileErrors.join(" ")).toMatch(/columnas/);
    expect(r.ms).toBeLessThan(1000);
    // Un CSV normal sigue igual.
    const ok = csvToRows("subject,Firmante.name,Firmante.email\nContrato,Ana,ANA@x.test\n", roles);
    expect(ok.fileErrors).toEqual([]);
    expect(ok.rows).toEqual([{ recipients: [{ roleId: "r1", name: "Ana", email: "ana@x.test" }], prefill: {}, subject: "Contrato" }]);
  });
});

describe("lógica de campos: etiquetas número repetidas", () => {
  const field = (label: string, formula?: string) => ({ id: randomUUID(), type: "number", label, conditions: null, formula: formula ?? null });

  it("F2-73: 500 campos con la misma etiqueta y fórmulas largas no son cuadráticos (antes: 8,6 s con el sobre bloqueado)", async () => {
    const { validateLogic } = await import("../src/modules/logic");
    const formula = "{b}+".repeat(124) + "{b}";
    const r = timed(() => validateLogic([field("b"), ...Array.from({ length: 499 }, () => field("a", formula))] as never));
    expect(r.error).toBeUndefined();
    expect(r.ms).toBeLessThan(1500);
  });

  it("la regla sigue: dos campos número con la misma etiqueta y una fórmula que la usa, 400", async () => {
    const { validateLogic } = await import("../src/modules/logic");
    expect(() => validateLogic([field("Precio"), field(" precio "), field("total", "{PRECIO} * 2")] as never)).toThrow(/etiqueta/);
    // Repetida pero sin fórmula que la cite: vale.
    expect(() => validateLogic([field("Precio"), field("precio"), field("otro"), field("total", "{otro} * 2")] as never)).not.toThrow();
  });
});

describe("sobre desde plantilla: prellenado con muchísimas claves", () => {
  it("F2-74: 50.000 variantes de mayúsculas de una etiqueta contra 500 campos (antes: 3,2 s)", async () => {
    const { planFromTemplate } = await import("../src/modules/templates");
    const { EnvelopeFromTemplateInput } = await import("@calasign/shared");
    const label = "abcdefghijklmnopq";
    const roleId = randomUUID();
    const doc = randomUUID();
    const fields = Array.from({ length: 500 }, (_, i) => ({
      id: randomUUID(),
      documentId: doc,
      roleId,
      type: "text",
      page: 0,
      x: 0,
      y: 0,
      width: 0.1,
      height: 0.1,
      required: false,
      label: i === 0 ? label : `campo ${i}`,
      value: null,
      readOnly: false,
      options: null,
      min: null,
      max: null,
      conditions: null,
      formula: null,
    }));
    const loaded = {
      tpl: { template: { id: randomUUID() }, roles: [{ id: roleId, name: "Firmante", role: "signer", routingOrder: 1 }], fields },
      row: {},
      docs: [],
    } as never;
    const base = { templateId: randomUUID(), recipients: [{ roleId, name: "Ana", email: "ana@example.com" }] };
    const prefill: Record<string, string> = {};
    for (let i = 0; i < 50_000; i++) prefill[[...label].map((c, b) => ((i >> b) & 1 ? c.toUpperCase() : c)).join("")] = "x";
    const r = timed(() => planFromTemplate(loaded, EnvelopeFromTemplateInput.parse({ ...base, prefill })));
    expect(r.error).toBeUndefined();
    expect(r.ms).toBeLessThan(1000);
    // Mismas reglas que antes: por id o por etiqueta, etiqueta desconocida y valores distintos para un mismo campo.
    const plan = (p: Record<string, string>) => planFromTemplate(loaded, EnvelopeFromTemplateInput.parse({ ...base, prefill: p }));
    expect(() => plan({ "no existe": "x" })).toThrow(/No hay ningún campo/);
    expect(() => plan({ [label]: "x", [` ${label.toUpperCase()} `]: "y" })).toThrow(/mismo campo/);
    expect(() => plan({ [fields[1].id]: "x", "CAMPO 1": "x" })).not.toThrow();
  });
});
