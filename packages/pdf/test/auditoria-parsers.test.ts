// Auditoría, fase 2, bloque 4 (docs/AUDIT.md §2.5): entradas hostiles a los parsers de PDF y de PNG.
//  - Un xref stream que declara millones de entradas sin traer los bytes no agota la memoria del proceso.
//  - Arreglos de cientos de miles de elementos no terminan en un RangeError sin tipar.
//  - Un PNG animado se rechaza antes de decodificar sus cuadros.
//  - Las anotaciones heredadas de /Pages (pdf.js las muestra, el sellado no las copia) no sobreviven al saneamiento.
import { crc32, deflateSync } from "node:zlib";
import { PDFArray, PDFDict, PDFDocument, PDFName } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { InvalidPdfError } from "../src/errors";
import { assertPngSize } from "../src/images";
import { preparePdfUpload } from "../src/inspect";
import { validatePdf } from "../src/validate";

type Objs = Record<number, string | Buffer>;

/** PDF clásico (tabla xref) con los objetos dados. */
function build(objs: Objs): Uint8Array {
  const parts: Buffer[] = [Buffer.from("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  const offs: Record<number, number> = {};
  let pos = parts[0].length;
  const nums = Object.keys(objs)
    .map(Number)
    .sort((a, b) => a - b);
  for (const n of nums) {
    const body = typeof objs[n] === "string" ? Buffer.from(objs[n] as string, "latin1") : (objs[n] as Buffer);
    const b = Buffer.concat([Buffer.from(`${n} 0 obj\n`), body, Buffer.from("\nendobj\n")]);
    offs[n] = pos;
    pos += b.length;
    parts.push(b);
  }
  const max = Math.max(...nums);
  let x = `xref\n0 ${max + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= max; i++) x += offs[i] !== undefined ? `${String(offs[i]).padStart(10, "0")} 00000 n \n` : `0000000000 00000 f \n`;
  x += `trailer\n<< /Size ${max + 1} /Root 1 0 R >>\nstartxref\n${pos}\n%%EOF\n`;
  parts.push(Buffer.from(x, "latin1"));
  return new Uint8Array(Buffer.concat(parts));
}
const stream = (dict: string, data: string) =>
  Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, "latin1"), Buffer.from(data, "latin1"), Buffer.from("\nendstream")]);
const basic = (content = "BT /F1 24 Tf 72 700 Td (ORIGINAL) Tj ET"): Objs => ({
  1: "<< /Type /Catalog /Pages 2 0 R >>",
  2: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
  4: stream("", content),
  5: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
});

/** Resultado y memoria de una operación: "ok", el código de InvalidPdfError o el nombre de otro error. */
async function outcome(fn: () => Promise<unknown>) {
  const heap0 = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  let result: string;
  try {
    await fn();
    result = "ok";
  } catch (e) {
    result =
      e instanceof InvalidPdfError ? `invalid:${e.code}` : `otro:${(e as Error)?.constructor?.name}:${String((e as Error)?.message).slice(0, 60)}`;
  }
  return { result, ms: performance.now() - t0, heapMb: (process.memoryUsage().heapUsed - heap0) / 1e6 };
}

describe("xref stream que declara más entradas que los bytes que trae", () => {
  // Con 2.000.000.000 el proceso moría por falta de memoria (no es un error atrapable); con 3.000.000 se ve el mismo
  // defecto sin tumbar el test: ~3 s y ~600 MB antes del fix.
  for (const [name, w, data] of [
    ["/W [0 0 0] (cada entrada ocupa 0 bytes)", "[0 0 0]", ""],
    ["/W [1 2 1] sin datos", "[1 2 1]", ""],
    ["/W [1 2 1] con una sola entrada de datos", "[1 2 1]", "\x01\x00\x10\x00"],
  ] as const) {
    it(`${name}: no reserva memoria por las entradas declaradas`, async () => {
      const objs = basic();
      objs[6] = stream(`/Type /XRef /W ${w} /Index [0 3000000] /Size 7`, data);
      const pdf = build(objs);
      for (const run of [() => preparePdfUpload(pdf), () => validatePdf(pdf)]) {
        const r = await outcome(run);
        expect(r.result).not.toMatch(/^otro:RangeError/);
        expect(r.ms).toBeLessThan(1000);
        expect(r.heapMb).toBeLessThan(100);
      }
    }, 60_000);
  }
});

describe("arreglos enormes", () => {
  const big = `[${"0 ".repeat(200_000)}]`;
  it("/Annots, /Fields o un arreglo cualquiera con 200.000 elementos: nunca un RangeError (era un 500)", async () => {
    const cases: Objs[] = [];
    let o = basic();
    o[3] = (o[3] as string).replace("/Contents", `/Annots ${big} /Contents`);
    cases.push(o);
    o = basic();
    o[5] = (o[5] as string).replace("/BaseFont", `/Widths ${big} /BaseFont`);
    cases.push(o);
    o = basic();
    o[1] = `<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields ${big} >> >>`;
    cases.push(o);
    for (const objs of cases) {
      const r = await outcome(() => preparePdfUpload(build(objs)));
      expect(r.result).toMatch(/^(ok|invalid:)/);
    }
  }, 120_000);
});

describe("formulario con un campo de texto multilínea largo", () => {
  it("4.000 caracteres con tamaño de fuente automático: no se regenera la apariencia (antes: 5 s con el hilo ocupado; 30 s con 8.000)", async () => {
    const o = basic();
    o[1] =
      "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] /DA (/Helv 0 Tf 0 g) /DR << /Font << /Helv 5 0 R >> >> /NeedAppearances true >> >>";
    o[3] = (o[3] as string).replace("/Contents", "/Annots [6 0 R] /Contents");
    o[6] = `<< /Type /Annot /Subtype /Widget /FT /Tx /T (t) /Ff 4096 /Rect [50 50 550 750] /DA (/Helv 0 Tf 0 g) /V (${"palabra ".repeat(500)}) /P 3 0 R >>`;
    const r = await outcome(() => preparePdfUpload(build(o)));
    // Sin apariencia guardada que fijar, el formulario no se puede aplanar tal como se ve: se rechaza, con error tipado.
    expect(r.result).toBe("invalid:pdf_form_unsupported");
    expect(r.ms).toBeLessThan(1500);
  }, 60_000);

  it("un campo multilínea corto se sigue aplanando", async () => {
    const o = basic();
    o[1] =
      "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] /DA (/Helv 0 Tf 0 g) /DR << /Font << /Helv 5 0 R >> >> /NeedAppearances true >> >>";
    o[3] = (o[3] as string).replace("/Contents", "/Annots [6 0 R] /Contents");
    o[6] = `<< /Type /Annot /Subtype /Widget /FT /Tx /T (t) /Ff 4096 /Rect [50 50 550 750] /DA (/Helv 0 Tf 0 g) /V (${"palabra ".repeat(60)}) /P 3 0 R >>`;
    expect((await outcome(() => preparePdfUpload(build(o)))).result).toBe("ok");
  }, 60_000);
});

describe("PNG animado (APNG)", () => {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const u32 = (...n: number[]) => {
    const b = Buffer.alloc(4 * n.length);
    n.forEach((v, i) => b.writeUInt32BE(v, i * 4));
    return b;
  };
  const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const IHDR = chunk("IHDR", Buffer.concat([u32(1, 1), Buffer.from([8, 6, 0, 0, 0])]));
  const IDAT = chunk("IDAT", deflateSync(Buffer.from([0, 0, 0, 0, 255])));
  const IEND = chunk("IEND", Buffer.alloc(0));

  it("IHDR de 1×1 con cuadros de 5000×5000: se rechaza por los chunks, sin decodificar (antes: 5 s y 1 GB con 524 bytes)", () => {
    const fctl = Buffer.concat([u32(0, 5000, 5000, 0, 0), Buffer.from([0, 1, 0, 1, 0, 0])]);
    const parts = [SIG, IHDR, chunk("acTL", u32(6, 0))];
    for (let i = 0; i <= 6; i++)
      parts.push(chunk("fcTL", fctl), chunk("fdAT", Buffer.concat([u32(i), Buffer.from([0x78, 0x9c, 0x03, 0x00, 0, 0, 0, 1])])));
    parts.push(IDAT, IEND);
    expect(() => assertPngSize(new Uint8Array(Buffer.concat(parts)))).toThrow(/animado/);
    // Sin acTL pero con cuadros sueltos: igual.
    expect(() => assertPngSize(new Uint8Array(Buffer.concat([SIG, IHDR, chunk("fcTL", fctl), IDAT, IEND])))).toThrow(/animado/);
  });

  it("un PNG común (también con chunks de texto antes de IDAT) sigue pasando", () => {
    expect(() => assertPngSize(new Uint8Array(Buffer.concat([SIG, IHDR, IDAT, IEND])))).not.toThrow();
    expect(() =>
      assertPngSize(new Uint8Array(Buffer.concat([SIG, IHDR, chunk("tEXt", Buffer.from("Comment\0acTL fcTL")), IDAT, IEND]))),
    ).not.toThrow();
  });
});

describe("anotaciones heredadas de /Pages", () => {
  it("un /Annots en el nodo /Pages (sello que tapa texto, link con JavaScript, adjunto) no queda en el PDF guardado", async () => {
    const o = basic("BT /F1 24 Tf 72 700 Td (Precio: 100) Tj ET");
    o[2] = "<< /Type /Pages /Kids [3 0 R] /Count 1 /Annots [6 0 R 8 0 R 9 0 R] /AA << /O << /S /JavaScript /JS (app.alert(2)) >> >> >>";
    o[6] = "<< /Type /Annot /Subtype /Stamp /Rect [60 690 400 730] /F 4 /Contents (TAPA) /AP << /N 7 0 R >> >>";
    o[7] = stream(
      "/Type /XObject /Subtype /Form /BBox [0 0 340 40] /Resources << /Font << /F1 5 0 R >> >>",
      "1 g 0 0 340 40 re f 0 g BT /F1 24 Tf 12 10 Td (Precio: 999) Tj ET",
    );
    o[8] = "<< /Type /Annot /Subtype /Link /Rect [0 0 612 792] /A << /S /JavaScript /JS (app.alert(1)) >> >>";
    o[9] = "<< /Type /Annot /Subtype /FileAttachment /Rect [10 10 30 30] /Contents (ADJ) /FS << /Type /Filespec /F (a.txt) /EF << /F 10 0 R >> >> >>";
    o[10] = stream("/Type /EmbeddedFile", "secreto");
    const { bytes } = await preparePdfUpload(build(o));
    const doc = await PDFDocument.load(bytes);
    // Ningún nodo intermedio del árbol de páginas conserva /Annots ni /AA.
    const pages = doc.catalog.lookup(PDFName.of("Pages"), PDFDict);
    expect(pages.get(PDFName.of("Annots"))).toBeUndefined();
    expect(pages.get(PDFName.of("AA"))).toBeUndefined();
    expect(doc.getPages()[0].node.lookupMaybe(PDFName.of("Annots"), PDFArray)?.size() ?? 0).toBe(0);
    // Y lo que colgaba de ahí ya no está en el archivo.
    const all = doc.context
      .enumerateIndirectObjects()
      .map(([, ob]) => ob.toString())
      .join("\n");
    expect(all).not.toMatch(/JavaScript|app\.alert|EmbeddedFile|Precio: 999/);
  }, 60_000);
});
