// Auditoría, fase 2 (F2-44, decisión D-14): formas de cambiar lo que muestra un lector después de una firma que el
// detector daba por inocuas ("evidence_only"). Cada ataque se arma a mano y se comprueba primero contra pdf.js (el
// lector de la web): la revisión firmada muestra un texto y el documento completo, otro. Después, que el detector lo
// vea. Las variantes legítimas (un xref stream con predictor, un archivo híbrido) tienen que seguir pasando.
import { deflateSync } from "node:zlib";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { changesAfterRevision, extractPdfText } from "../src";
import { viewerDiffersFromPdfLib } from "../src/revisions";

/** Lo que muestra pdf.js: el texto de todas las páginas. */
async function shown(pdf: Uint8Array): Promise<string> {
  const pages = await extractPdfText(new Uint8Array(pdf));
  return pages.flatMap((p) => p.lines.map((l) => l.text)).join(" ");
}

const load = (pdf: Uint8Array) => PDFDocument.load(pdf, { updateMetadata: false, ignoreEncryption: true });

/** Archivo armado byte a byte, recordando dónde quedó cada cosa. */
class Raw {
  private parts: Buffer[] = [];
  length = 0;
  constructor(from?: Uint8Array) {
    if (from) this.add(Buffer.from(from));
  }
  add(s: string | Buffer): number {
    const b = typeof s === "string" ? Buffer.from(s, "latin1") : s;
    const at = this.length;
    this.parts.push(b);
    this.length += b.length;
    return at;
  }
  /** Objeto indirecto; devuelve el offset de su encabezado. */
  obj(num: number, body: string | Buffer, gen = 0): number {
    const at = this.add(`${num} ${gen} obj\n`);
    this.add(body);
    this.add("\nendobj\n");
    return at;
  }
  stream(num: number, dict: string, data: string | Buffer): number {
    const d = typeof data === "string" ? Buffer.from(data, "latin1") : data;
    return this.obj(
      num,
      Buffer.concat([Buffer.from(`<< ${dict} /Length ${d.length} >>\nstream\n`, "latin1"), d, Buffer.from("\nendstream", "latin1")]),
    );
  }
  /** Tabla xref con una subsección por entrada. `format` permite escribir las entradas de otra forma. */
  table(
    entries: [number, number | "f", number?][],
    trailer: string,
    format = (off: number, gen: number, kind: string) => `${String(off).padStart(10, "0")} ${String(gen).padStart(5, "0")} ${kind} \n`,
  ): number {
    const at = this.add("xref\n");
    for (const [num, off, gen] of entries) this.add(`${num} 1\n${off === "f" ? format(0, gen ?? 65535, "f") : format(off, gen ?? 0, "n")}`);
    this.add(`trailer\n<< ${trailer} >>\n`);
    return at;
  }
  /** Xref stream con /W [1 4 2] y una subsección por fila; con `predictor`, Flate con predictor PNG «Up» (12). */
  xrefStream(num: number, rows: [number, number, number, number][], dict: string, predictor = false): number {
    const raw = rows.map(([, t, a, b]) => Buffer.from([t, (a >>> 24) & 255, (a >>> 16) & 255, (a >>> 8) & 255, a & 255, (b >>> 8) & 255, b & 255]));
    const index = rows.map(([n]) => `${n} 1`).join(" ");
    let data = Buffer.concat(raw);
    let filter = "";
    if (predictor) {
      const up = raw.map((r, i) => Buffer.from([2, ...r.map((v, k) => (v - (i ? raw[i - 1][k] : 0)) & 255)]));
      data = deflateSync(Buffer.concat(up));
      filter = " /Filter /FlateDecode /DecodeParms << /Columns 7 /Predictor 12 >>";
    }
    return this.stream(num, `/Type /XRef /W [1 4 2] /Index [${index}]${filter} ${dict}`, data);
  }
  end(startxref: number): Uint8Array {
    this.add(`startxref\n${startxref}\n%%EOF\n`);
    return this.bytes();
  }
  bytes(): Uint8Array {
    return new Uint8Array(Buffer.concat(this.parts));
  }
}

const text = (t: string) => `BT /F1 24 Tf 20 100 Td (${t}) Tj ET`;
const PAGE = (contents: number) =>
  `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents ${contents} 0 R /Resources << /Font << /F1 5 0 R >> >> >>`;

interface Base {
  raw: Raw;
  at: Record<number, number>;
  /** Offsets de las dos definiciones del objeto 4, cuando hay dos. */
  dup?: [number, number];
}

/** Documento de una página (objetos 1 a 5; el 4 es el contenido). Con `second`, el objeto 4 se define dos veces. */
function body(first: string, second?: string, prefix: Partial<Record<number, string>> = {}): Base {
  const raw = new Raw();
  raw.add("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n");
  const at: Record<number, number> = {};
  const put = (num: number, write: () => number) => {
    const p = prefix[num];
    const start = p ? raw.add(p) : -1;
    const o = write();
    at[num] = start >= 0 ? start : o;
    return o;
  };
  put(1, () => raw.obj(1, "<< /Type /Catalog /Pages 2 0 R >>"));
  put(2, () => raw.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>"));
  put(3, () => raw.obj(3, PAGE(4)));
  const a1 = put(4, () => raw.stream(4, "", text(first)));
  put(5, () => raw.obj(5, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"));
  if (second === undefined) return { raw, at };
  const a2 = raw.stream(4, "", text(second));
  return { raw, at, dup: [at[4] ?? a1, a2] };
}

const all = (b: Base, four = b.at[4]): [number, number | "f", number?][] => [
  [0, "f"],
  [1, b.at[1]],
  [2, b.at[2]],
  [3, b.at[3]],
  [4, four],
  [5, b.at[5]],
];

/** Documento simple con su tabla; devuelve el archivo y el offset de su xref. */
function simple(t: string): { pdf: Uint8Array; xref: number; base: Base } {
  const b = body(t);
  const xref = b.raw.table(all(b), "/Size 6 /Root 1 0 R");
  return { pdf: b.raw.end(xref), xref, base: b };
}

async function expectAttack(signed: Uint8Array, full: Uint8Array, before: string, after: string) {
  // El ataque es real: pdf.js muestra una cosa en lo firmado y otra en el documento completo.
  const a = await shown(signed);
  const b = await shown(full);
  expect(a).toContain(before);
  expect(a).not.toContain(after);
  expect(b).toContain(after);
  expect(await changesAfterRevision(full, signed.length, new Set())).toBe("content");
}

describe("F2-44: revisiones legítimas (no tienen que dar falsos positivos)", () => {
  const cases: [string, (raw: Raw, prev: number) => number][] = [
    ["tabla clásica", (raw, prev) => raw.table([[6, raw.obj(6, "<< /Evidencia true >>")]], `/Size 7 /Root 1 0 R /Prev ${prev}`)],
    [
      "xref stream sin predictor",
      (raw, prev) => {
        const o6 = raw.obj(6, "<< /Evidencia true >>");
        return raw.xrefStream(7, [[6, 1, o6, 0], [7, 1, raw.length, 0]], `/Size 8 /Root 1 0 R /Prev ${prev}`); // prettier-ignore
      },
    ],
    [
      "xref stream con predictor 12 (como Acrobat, iText, PDFBox y qpdf)",
      (raw, prev) => {
        const o6 = raw.obj(6, "<< /Evidencia true >>");
        return raw.xrefStream(7, [[6, 1, o6, 0], [7, 1, raw.length, 0]], `/Size 8 /Root 1 0 R /Prev ${prev}`, true); // prettier-ignore
      },
    ],
    [
      "archivo híbrido (tabla con /XRefStm)",
      (raw, prev) => {
        const o6 = raw.obj(6, "<< /Evidencia true >>");
        const s = raw.xrefStream(7, [[7, 1, raw.length, 0]], "/Size 8 /Root 1 0 R");
        return raw.table([[6, o6]], `/Size 8 /Root 1 0 R /Prev ${prev} /XRefStm ${s}`);
      },
    ],
    [
      "tabla con entradas CRLF y espacios antes de «xref»",
      (raw, prev) => {
        const o6 = raw.obj(6, "<< /Evidencia true >>");
        raw.add("  \n");
        return (
          raw.table(
            [[6, o6]],
            `/Size 7 /Root 1 0 R /Prev ${prev}`,
            (off, gen, kind) => `${String(off).padStart(10, "0")} ${String(gen).padStart(5, "0")} ${kind}\r\n`,
          ) - 3
        );
      },
    ],
  ];
  it("número de objeto reutilizado con otra generación, sin que nada use la vieja → evidence_only", async () => {
    const b = body("ORIGINAL");
    const old = b.raw.obj(6, "<< /Viejo true >>");
    const p0 = b.raw.table([...all(b), [6, old]], "/Size 7 /Root 1 0 R");
    const signed = b.raw.end(p0);
    const raw = new Raw(signed);
    const full = raw.end(raw.table([[6, raw.obj(6, "<< /Evidencia true >>", 1), 1]], `/Size 7 /Root 1 0 R /Prev ${p0}`));
    expect(await changesAfterRevision(full, signed.length, new Set())).toBe("evidence_only");
    expect(await viewerDiffersFromPdfLib(full, await load(full))).toBe(false);
  });

  it.each(cases)("%s → evidence_only", async (_name, later) => {
    const s = simple("ORIGINAL");
    const raw = new Raw(s.pdf);
    const full = raw.end(later(raw, s.xref));
    expect(await shown(full)).toContain("ORIGINAL");
    expect(await changesAfterRevision(full, s.pdf.length, new Set())).toBe("evidence_only");
    expect(await viewerDiffersFromPdfLib(full, await load(full))).toBe(false);
  });
});

describe("F2-44: ataques después de la firma", () => {
  it("(a) reemplazar el contenido por un objeto con /Type /ObjStm, que pdf-lib no guarda", async () => {
    const s = simple("ORIGINAL");
    const raw = new Raw(s.pdf);
    const evil = raw.stream(4, "/Type /ObjStm /N 0 /First 0", text("ALTERADO"));
    const full = raw.end(raw.table([[4, evil]], `/Size 6 /Root 1 0 R /Prev ${s.xref}`));
    await expectAttack(s.pdf, full, "ORIGINAL", "ALTERADO");
  });

  it("(a) lo mismo con /Type /XRef", async () => {
    const s = simple("ORIGINAL");
    const raw = new Raw(s.pdf);
    const evil = raw.stream(4, "/Type /XRef /W [1 1 1] /Size 0 /Index [0 0]", text("ALTERADO"));
    const full = raw.end(raw.table([[4, evil]], `/Size 6 /Root 1 0 R /Prev ${s.xref}`));
    await expectAttack(s.pdf, full, "ORIGINAL", "ALTERADO");
  });

  it("(b) archivo híbrido: el /Prev del /XRefStm lleva a una sección que apunta al contenido oculto", async () => {
    // Lo firmado trae dos definiciones del contenido (la primera, oculta) y dos secciones de xref.
    const b = body("ALTERADO", "ORIGINAL");
    const p0 = b.raw.table(all(b, b.dup![1]), "/Size 6 /Root 1 0 R");
    b.raw.add(`startxref\n${p0}\n%%EOF\n`);
    const p1 = b.raw.table([[6, b.raw.obj(6, "<< /Nota true >>")]], `/Size 7 /Root 1 0 R /Prev ${p0}`);
    const signed = b.raw.end(p1);
    expect(await viewerDiffersFromPdfLib(signed, await load(signed))).toBe(false);

    const raw = new Raw(signed);
    const q = raw.table([[4, b.dup![0]]], "/Size 9 /Root 1 0 R");
    const s = raw.xrefStream(8, [[8, 1, raw.length, 0]], `/Size 9 /Root 1 0 R /Prev ${q}`);
    const t = raw.table([[7, raw.obj(7, "<< /Evidencia true >>")]], `/Size 9 /Root 1 0 R /Prev ${p1} /XRefStm ${s}`);
    await expectAttack(signed, raw.end(t), "ORIGINAL", "ALTERADO");
  });

  it("(d) entrada comprimida cuyo índice lleva a otro objeto del mismo ObjStm", async () => {
    // Lo firmado: el contenido alterado (7) y una página alternativa (declarada como 9) ya están, sin usar.
    const b = body("ORIGINAL");
    const o7 = b.raw.stream(7, "", text("ALTERADO"));
    const head = "3 0 9 OFF ";
    const first = PAGE(4);
    const packed = `${head.replace("OFF", String(first.length + 1))}${first} ${PAGE(7)}`;
    const o8 = b.raw.stream(8, `/Type /ObjStm /N 2 /First ${head.replace("OFF", String(first.length + 1)).length}`, packed);
    // Sólo xref streams de acá en más (las entradas comprimidas no entran en una tabla).
    const rows: [number, number, number, number][] = [
      [0, 0, 0, 65535],
      [1, 1, b.at[1], 0],
      [2, 1, b.at[2], 0],
      [3, 2, 8, 0],
      [4, 1, b.at[4], 0],
      [5, 1, b.at[5], 0],
      [7, 1, o7, 0],
      [8, 1, o8, 0],
      [9, 2, 8, 1],
    ];
    const x1 = b.raw.xrefStream(10, [...rows, [10, 1, b.raw.length, 0]], "/Size 11 /Root 1 0 R");
    const signed = b.raw.end(x1);
    expect(await viewerDiffersFromPdfLib(signed, await load(signed))).toBe(false);

    const raw = new Raw(signed);
    const x2 = raw.xrefStream(11, [[3, 2, 8, 1], [11, 1, raw.length, 0]], `/Size 12 /Root 1 0 R /Prev ${x1}`); // prettier-ignore
    await expectAttack(signed, raw.end(x2), "ORIGINAL", "ALTERADO");
  });
});

describe("F2-44: una revisión firmada que el lector lee distinto que pdf-lib es ambigua", () => {
  /** Lo firmado define dos veces el contenido; su xref (escrito por `signedXref`) apunta a la primera. */
  async function hidden(signedXref: (b: Base) => number, prefix: Partial<Record<number, string>> = {}) {
    const b = body("ORIGINAL", "ALTERADO", prefix);
    const p0 = signedXref(b);
    const signed = b.raw.end(p0);
    const raw = new Raw(signed);
    const full = raw.end(raw.table([[4, b.dup![1]]], `/Size 6 /Root 1 0 R /Prev ${p0}`));
    await expectAttack(signed, full, "ORIGINAL", "ALTERADO");
    expect(await viewerDiffersFromPdfLib(signed, await load(signed))).toBe(true);
  }

  it("control: con un xref común ya se detectaba", async () => {
    await hidden((b) => b.raw.table(all(b, b.dup![0]), "/Size 6 /Root 1 0 R"));
  });

  it("(c) un comentario antes de cada objeto, y el xref apunta al comentario", async () => {
    const note = "% nota\n";
    await hidden((b) => b.raw.table(all(b, b.dup![0]), "/Size 6 /Root 1 0 R"), { 1: note, 2: note, 3: note, 4: note, 5: note });
  });

  it("(c) muchos espacios antes de cada objeto", async () => {
    const pad = " ".repeat(90);
    await hidden((b) => b.raw.table(all(b, b.dup![0]), "/Size 6 /Root 1 0 R"), { 1: pad, 2: pad, 3: pad, 4: pad, 5: pad });
  });

  it("(c) /Prev que apunta a la misma sección", async () => {
    await hidden((b) => b.raw.table(all(b, b.dup![0]), `/Size 6 /Root 1 0 R /Prev ${b.raw.length}`));
  });

  it("(c) entradas sin relleno («123 0 n»)", async () => {
    await hidden((b) => b.raw.table(all(b, b.dup![0]), "/Size 6 /Root 1 0 R", (off, gen, kind) => `${off} ${gen} ${kind}\n`));
  });
});

describe("F2-44: contenido que el lector no encuentra en lo firmado y aparece después", () => {
  /** Lo firmado no muestra el contenido (su xref lo esconde); una revisión posterior lo hace aparecer. */
  async function appears(entry: (b: Base) => [number, number | "f", number?][]) {
    const b = body("APARECE");
    const p0 = b.raw.table(entry(b), "/Size 6 /Root 1 0 R");
    const signed = b.raw.end(p0);
    const raw = new Raw(signed);
    const full = raw.end(raw.table([[4, b.at[4]]], `/Size 6 /Root 1 0 R /Prev ${p0}`));
    // Con la generación cambiada pdf.js ni siquiera puede leer la página: tampoco muestra el contenido.
    expect(await shown(signed).catch(() => "")).not.toContain("APARECE");
    expect(await shown(full)).toContain("APARECE");
    expect(await changesAfterRevision(full, signed.length, new Set())).toBe("content");
    expect(await viewerDiffersFromPdfLib(signed, await load(signed))).toBe(true);
  }

  it("(e) el xref de lo firmado no lista el contenido", async () => {
    await appears((b) => all(b).filter(([num]) => num !== 4));
  });

  it("(e) el xref de lo firmado lo da por libre", async () => {
    await appears((b) => all(b).map((e) => (e[0] === 4 ? [4, "f", 0] : e)));
  });

  it("(f) el xref de lo firmado lo lista con otra generación", async () => {
    await appears((b) => all(b).map((e) => (e[0] === 4 ? [4, e[1], 1] : e)));
  });
});
