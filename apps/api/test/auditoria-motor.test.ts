// Auditoría (28-Nov-2026), paquetes: el motor de plantillas de acuerdos y las plantillas de marca (packages/shared).
import { describe, expect, it } from "vitest";
import { fillTemplate, MAX_RENDER_CHARS, renderTemplate, TemplateSyntaxError } from "@calasign/shared";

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

describe("motor de plantillas: el presupuesto de render cubre todo lo que recorre", () => {
  it("un {{#each}} de cuerpo vacío anidado cuenta sus vueltas (antes: 43 bytes de plantilla y 4.000 elementos, 4 s; 8.000, 20 s)", () => {
    const r = timed(() => renderTemplate("{{#each a}}\n{{#each a}}\n{{/each}}\n{{/each}}", { a: new Array(4000).fill(0) }));
    expect(r.error).toBeInstanceOf(TemplateSyntaxError);
    expect((r.error as Error).message).toMatch(/demasiado grande/);
    expect(r.ms).toBeLessThan(1000);
  });

  it("una variable que recorre un arreglo de objetos y no imprime nada cuenta lo recorrido (antes: 4.000 × 40.000, 6 s)", () => {
    const r = timed(() => renderTemplate("{{a}}".repeat(4000), { a: new Array(40_000).fill({}) }));
    expect(r.error).toBeInstanceOf(TemplateSyntaxError);
    expect((r.error as Error).message).toMatch(/demasiado grande/);
    expect(r.ms).toBeLessThan(1000);
  });

  it("los usos legítimos dan lo mismo: each vacío chico, arreglo con objetos mezclados, each con cuerpo", () => {
    // Un each de cuerpo vacío sobre pocos elementos no genera nada ni falla.
    expect(renderTemplate("{{#each a}}\n{{/each}}\nfin", { a: [1, 2, 3] }).blocks).toEqual([{ type: "paragraph", runs: [{ text: "fin" }] }]);
    // Un each sobre algo que falta lo sigue informando, con o sin cuerpo.
    expect(renderTemplate("{{#each nada}}\n{{/each}}", {}).missing).toEqual(["nada"]);
    // Los objetos de un arreglo se saltean al imprimirlo, como antes.
    expect(renderTemplate("{{a}}", { a: ["uno", {}, "dos", ""] }).blocks).toEqual([{ type: "paragraph", runs: [{ text: "uno, dos" }] }]);
    // El texto de un arreglo sólo paga por lo que imprime: justo en el tope pasa (los separadores cuentan).
    const justo = new Array(MAX_RENDER_CHARS / 3).fill("x"); // "x, " por elemento, menos el último separador
    expect(renderTemplate("{{a}}", { a: justo }).blocks).toHaveLength(1);
    // Un each con cuerpo sigue costando lo mismo: 10.000 vueltas de un nodo entran en el tope de 20.000.
    const filas = renderTemplate("{{#each a as x}}\n- {{x}}\n{{/each}}", { a: new Array(10_000).fill("y") });
    expect(filas.blocks).toHaveLength(1);
    expect(filas.blocks[0]).toMatchObject({ type: "list" });
  });
});

describe("plantillas de marca (fillTemplate)", () => {
  it("sólo lee las variables propias: {{constructor}} o {{toString}} quedan vacías (antes imprimían la función heredada)", () => {
    expect(fillTemplate("[{{constructor}}|{{toString}}|{{ hasOwnProperty }}]", {})).toBe("[||]");
    expect(
      fillTemplate("Hola {{ recipientName }}: {{link}} {{reason}}{{otra}}", { recipientName: "Ana", link: "https://example.com/s/1", reason: null }),
    ).toBe("Hola Ana: https://example.com/s/1 ");
  });
});
