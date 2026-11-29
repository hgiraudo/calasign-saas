// Auditoría, fase 2, bloque 4 (docs/AUDIT.md §2.5), hallazgos que habían quedado sin corregir:
//  - F2-47: una anotación oculta en pantalla que se imprime no sobrevive al saneamiento.
//  - F2-48: un stream comprimido que termina en un bloque dañado descuenta del tope lo que alcanzó a producir.
//  - F2-49: el tope de lectura de closeMarkedContent es por documento, no por formulario.
//  - F2-51: residuos de contenido activo (/Names /AlternatePresentations y /Renditions, enlaces que no son http, https
//    ni mailto, /PA, /URI /Base).
import { constants, deflateSync, inflateSync } from "node:zlib";
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFString } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { preparePdfUpload } from "../src/inspect";
import { closeMarkedContent, sanitizeForSealing } from "../src/sanitize";
import { structureWithinBudget } from "../src/stream-budget";
import { textStreamBytes } from "../src/text-budget";

type Objs = Record<number, string | Buffer>;
const MB = 1024 * 1024;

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
const stream = (dict: string, data: string | Buffer) => {
  const d = typeof data === "string" ? Buffer.from(data, "latin1") : data;
  return Buffer.concat([Buffer.from(`<< ${dict} /Length ${d.length} >>\nstream\n`, "latin1"), d, Buffer.from("\nendstream")]);
};
const basic = (content = "BT /F1 24 Tf 72 700 Td (ORIGINAL) Tj ET"): Objs => ({
  1: "<< /Type /Catalog /Pages 2 0 R >>",
  2: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
  4: stream("", content),
  5: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
});

/** Anotaciones de la primera página: subtipo, /F y el texto de /Contents. */
function annotsOf(doc: PDFDocument): { subtype: string; flags: number; contents: string | undefined }[] {
  const arr = doc.getPages()[0].node.lookupMaybe(PDFName.of("Annots"), PDFArray);
  const out = [];
  for (let i = 0; i < (arr?.size() ?? 0); i++) {
    const d = arr!.lookup(i, PDFDict);
    out.push({
      subtype: d.lookup(PDFName.of("Subtype"), PDFName).decodeText(),
      flags: d.lookupMaybe(PDFName.of("F"), PDFNumber)?.asNumber() ?? 0,
      contents: d.lookupMaybe(PDFName.of("Contents"), PDFString, PDFHexString)?.decodeText(),
    });
  }
  return out;
}

describe("anotaciones ocultas en pantalla que se imprimen (F2-47)", () => {
  /** Página con «Precio: 100» y un sello con «Precio: 999» encima, con los flags dados. */
  const withStamp = (flags: string) => {
    const o = basic("BT /F1 24 Tf 72 700 Td (Precio: 100) Tj ET");
    o[3] = (o[3] as string).replace("/Contents", "/Annots [6 0 R] /Contents");
    o[6] = `<< /Type /Annot /Subtype /Stamp /Rect [60 690 400 730] ${flags} /Contents (SELLO) /AP << /N 7 0 R >> >>`;
    o[7] = stream(
      "/Type /XObject /Subtype /Form /BBox [0 0 340 40] /Resources << /Font << /F1 5 0 R >> >>",
      "1 g 0 0 340 40 re f 0 g BT /F1 24 Tf 12 10 Td (Precio: 999) Tj ET",
    );
    return build(o);
  };

  it("NoView + Print (/F 36) o Hidden + Print (/F 6): no queda en el PDF guardado ni en lo que se copia al sellar", async () => {
    for (const flags of ["/F 36", "/F 6", "/F 38", "/F 100"]) {
      const { bytes } = await preparePdfUpload(withStamp(flags));
      const saved = await PDFDocument.load(bytes);
      expect(saved.getPageCount(), flags).toBe(1);
      expect(annotsOf(saved), flags).toEqual([]);
      // Al sellar (originales guardados antes de este saneamiento) también.
      const old = await PDFDocument.load(withStamp(flags));
      await sanitizeForSealing(old);
      expect(annotsOf(old), flags).toEqual([]);
    }
  }, 60_000);

  it("una anotación visible (/F 4, sin /F, /F 0, /F 132) se conserva", async () => {
    for (const [flags, n] of [
      ["/F 4", 4],
      ["", 0],
      ["/F 0", 0],
      ["/F 132", 132],
    ] as const) {
      const { bytes } = await preparePdfUpload(withStamp(flags));
      expect(annotsOf(await PDFDocument.load(bytes)), flags).toEqual([{ subtype: "Stamp", flags: n, contents: "SELLO" }]);
      const old = await PDFDocument.load(withStamp(flags));
      await sanitizeForSealing(old);
      expect(annotsOf(old), flags).toHaveLength(1);
    }
  }, 60_000);
});

describe("residuos de contenido activo (F2-51)", () => {
  const JS = "<< /S /JavaScript /JS (app.alert(1)) >>";
  const link = (extra: string) => `<< /Type /Annot /Subtype /Link /Rect [0 0 10 10] /F 4 ${extra} >>`;
  const uri = (u: string) => link(`/Contents (${u}) /A << /S /URI /URI (${u}) >>`);
  const load = async (o: Objs) => PDFDocument.load((await preparePdfUpload(build(o))).bytes);
  /** URI de la acción /A de cada anotación de la primera página, por su /Contents (undefined si se quitó la acción). */
  const actions = (doc: PDFDocument) => {
    const arr = doc.getPages()[0].node.lookup(PDFName.of("Annots"), PDFArray);
    const out: Record<string, string | undefined> = {};
    for (let i = 0; i < arr.size(); i++) {
      const d = arr.lookup(i, PDFDict);
      const a = d.lookupMaybe(PDFName.of("A"), PDFDict);
      out[d.lookup(PDFName.of("Contents"), PDFString).decodeText()] = a?.lookupMaybe(PDFName.of("URI"), PDFString)?.decodeText();
    }
    return out;
  };

  it("/Names: se quitan /AlternatePresentations y /Renditions (con /JavaScript y /EmbeddedFiles); /Dests queda", async () => {
    const o = basic();
    o[1] = "<< /Type /Catalog /Pages 2 0 R /Names 6 0 R >>";
    o[6] =
      `<< /Dests << /Names [(d) [3 0 R /Fit]] >> /JavaScript << /Names [(a) ${JS}] >> ` +
      "/EmbeddedFiles << /Names [(f) << /Type /Filespec /F (a) /EF << /F 7 0 R >> >>] >> " +
      "/AlternatePresentations << /Names [(s) << /Type /SlideShow /Subtype /Embedded /Resources << /Names [(x) 7 0 R] >> /StartResource (x) >>] >> " +
      "/Renditions << /Names [(r) << /Type /Rendition /S /MR /C << /Type /MediaClip /S /MCD /D << /Type /Filespec /F (m.mp4) >> >> >>] >> >>";
    o[7] = stream("/Type /EmbeddedFile", "secreto");
    const doc = await load(o);
    const names = doc.catalog.lookup(PDFName.of("Names"), PDFDict);
    expect(
      names
        .keys()
        .map((k) => k.decodeText())
        .sort(),
    ).toEqual(["Dests"]);
    // El destino con nombre sigue apuntando a la página.
    expect(names.lookup(PDFName.of("Dests"), PDFDict).lookup(PDFName.of("Names"), PDFArray).size()).toBe(2);
    const all = doc.context
      .enumerateIndirectObjects()
      .map(([, ob]) => (ob instanceof PDFDict ? ob.toString() : ""))
      .join("\n");
    expect(all).toMatch(/\/Dests/);
    expect(all).not.toMatch(/SlideShow|Rendition|MediaClip|JavaScript|Filespec/);
  }, 60_000);

  it("enlaces: sólo quedan los /URI http, https y mailto (y los www. sin esquema); javascript:, file: y otros pierden la acción", async () => {
    const o = basic();
    const uris = [
      "https://example.com/a?b=1",
      "http://example.com",
      "HTTPS://EXAMPLE.COM",
      "mailto:alguien@example.com",
      "www.example.com/pagina",
      "javascript:app.alert\\(1\\)",
      "JaVaScRiPt:alert\\(1\\)",
      " javascript:alert\\(1\\)",
      "java\\tscript:alert\\(1\\)",
      "file:///etc/passwd",
      "data:text/html,x",
      "smb://servidor/recurso",
      "\\\\\\\\servidor\\\\recurso",
      "../otro.pdf",
    ];
    uris.forEach((u, i) => (o[10 + i] = uri(u)));
    o[3] = (o[3] as string).replace("/Contents", `/Annots [${uris.map((_, i) => `${10 + i} 0 R`).join(" ")}] /Contents`);
    const got = actions(await load(o));
    // Las anotaciones siguen todas (son visibles); lo que cambia es la acción.
    expect(Object.keys(got)).toHaveLength(uris.length);
    expect(Object.entries(got).filter(([, v]) => v !== undefined)).toEqual([
      ["https://example.com/a?b=1", "https://example.com/a?b=1"],
      ["http://example.com", "http://example.com"],
      ["HTTPS://EXAMPLE.COM", "HTTPS://EXAMPLE.COM"],
      ["mailto:alguien@example.com", "mailto:alguien@example.com"],
      ["www.example.com/pagina", "www.example.com/pagina"],
    ]);
  }, 60_000);

  it("un /URI en hexadecimal o indirecto se evalúa igual", async () => {
    const o = basic();
    const hex = (s: string) => `<${Buffer.from(s, "latin1").toString("hex")}>`;
    o[10] = link(`/Contents (hex-js) /A << /S /URI /URI ${hex("javascript:alert(1)")} >>`);
    o[11] = link(`/Contents (hex-https) /A << /S /URI /URI ${hex("https://example.com")} >>`);
    o[12] = link("/Contents (ref-file) /A << /S /URI /URI 14 0 R >>");
    o[13] = link("/Contents (sin-uri) /A << /S /URI >>");
    o[14] = "(file:///c:/windows/system32/calc.exe)";
    o[3] = (o[3] as string).replace("/Contents", "/Annots [10 0 R 11 0 R 12 0 R 13 0 R] /Contents");
    const doc = await load(o);
    const arr = doc.getPages()[0].node.lookup(PDFName.of("Annots"), PDFArray);
    const withAction: string[] = [];
    for (let i = 0; i < arr.size(); i++) {
      const d = arr.lookup(i, PDFDict);
      if (d.has(PDFName.of("A"))) withAction.push(d.lookup(PDFName.of("Contents"), PDFString).decodeText());
    }
    expect(arr.size()).toBe(4);
    expect(withAction).toEqual(["hex-https"]);
  }, 60_000);

  it("/PA con Launch (o JavaScript) se quita; /PA con un /URI https queda; /URI /Base del catálogo se quita", async () => {
    const o = basic();
    o[1] = "<< /Type /Catalog /Pages 2 0 R /URI << /Base (file:///c:/) >> >>";
    o[10] = link("/Contents (launch) /A << /S /URI /URI (https://example.com) >> /PA << /S /Launch /F (calc.exe) >>");
    o[11] = link(`/Contents (js) /PA ${JS}`);
    o[12] = link("/Contents (uri) /PA << /S /URI /URI (https://example.com/antes) >>");
    o[3] = (o[3] as string).replace("/Contents", "/Annots [10 0 R 11 0 R 12 0 R] /Contents");
    const doc = await load(o);
    expect(doc.catalog.has(PDFName.of("URI"))).toBe(false);
    const arr = doc.getPages()[0].node.lookup(PDFName.of("Annots"), PDFArray);
    const pa: Record<string, boolean> = {};
    for (let i = 0; i < arr.size(); i++) {
      const d = arr.lookup(i, PDFDict);
      pa[d.lookup(PDFName.of("Contents"), PDFString).decodeText()] = d.has(PDFName.of("PA"));
    }
    expect(pa).toEqual({ launch: false, js: false, uri: true });
    // La acción https del primer enlace no se toca.
    expect(actions(doc).launch).toBe("https://example.com");
  }, 60_000);
});

describe("closeMarkedContent: tope de lectura por documento (F2-49)", () => {
  /** Página con `k` formularios de 31 MB de espacios (doble Flate: ~200 bytes cada uno), con `head` al principio. */
  const withForms = (k: number, head: string) => {
    const plain = Buffer.alloc(31 * MB, 0x20);
    plain.write(head, 0, "latin1");
    const twice = deflateSync(deflateSync(plain, { level: 9 }), { level: 9 });
    const o = basic();
    let xo = "";
    for (let i = 0; i < k; i++) {
      o[10 + i] = stream("/Type /XObject /Subtype /Form /BBox [0 0 1 1] /Filter [/FlateDecode /FlateDecode]", twice);
      xo += `/X${i} ${10 + i} 0 R `;
    }
    o[3] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> /XObject << ${xo}>> >> >>`;
    return build(o);
  };
  const contentsCount = (doc: PDFDocument) => {
    const c = doc.getPages()[0].node.lookup(PDFName.of("Contents"));
    return c instanceof PDFArray ? c.size() : 1;
  };

  it("12 formularios de 31 MB en un PDF de 4 KB: se deja de leer al agotar el tope (antes: más de 1 s por formulario con un BMC)", async () => {
    for (const head of ["/a BMC ", ""]) {
      const pdf = withForms(12, head);
      expect(pdf.length).toBeLessThan(8 * 1024);
      const doc = await PDFDocument.load(pdf, { updateMetadata: false });
      const t0 = performance.now();
      closeMarkedContent(doc);
      expect(performance.now() - t0, head || "sin BMC").toBeLessThan(4000);
      // Lo que no se llegó a leer se trata como ilegible: la página se cierra "de más" (q, original, Q, EMC).
      expect(contentsCount(doc), head || "sin BMC").toBe(4);
    }
  }, 120_000);

  it("formularios chicos con un BMC sin cerrar se siguen cerrando uno por uno, sin tocar la página", async () => {
    const o = basic();
    let xo = "";
    for (let i = 0; i < 12; i++) {
      o[10 + i] = stream("/Type /XObject /Subtype /Form /BBox [0 0 1 1] /Filter /FlateDecode", deflateSync(Buffer.from("/a BMC 0 0 1 1 re f")));
      xo += `/X${i} ${10 + i} 0 R `;
    }
    o[3] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> /XObject << ${xo}>> >> >>`;
    const doc = await PDFDocument.load(build(o), { updateMetadata: false });
    closeMarkedContent(doc);
    expect(contentsCount(doc)).toBe(1);
    const xobjects = doc.getPages()[0].node.Resources()!.lookup(PDFName.of("XObject"), PDFDict);
    for (let i = 0; i < 12; i++) {
      const form = xobjects.lookup(PDFName.of(`X${i}`)) as PDFRawStream;
      const text = inflateSync(form.contents).toString("latin1");
      expect(text, `X${i}`).toMatch(/^\/a BMC 0 0 1 1 re f\nEMC\n$/);
    }
  }, 60_000);
});

describe("streams comprimidos que terminan en un bloque dañado (F2-48)", () => {
  /** Deflate válido de `bytes` ceros, sin cierre, seguido de un bloque de tipo inválido (zlib: "invalid block type"). */
  const damaged = (bytes: number) =>
    Buffer.concat([deflateSync(Buffer.alloc(bytes), { finishFlush: constants.Z_SYNC_FLUSH, level: 9 }), Buffer.from([0x07, 0x00])]);

  it("structureWithinBudget: 20 ObjStm de 120 MB con la cola dañada (2,4 MB) no entran en el tope (antes: true, tras ~7 s)", () => {
    const a = damaged(120 * MB);
    const o = basic();
    for (let i = 0; i < 20; i++) o[10 + i] = stream("/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode", a);
    const pdf = build(o);
    expect(pdf.length).toBeLessThan(3 * MB);
    const t0 = performance.now();
    expect(structureWithinBudget(pdf)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(2500);
  }, 120_000);

  it("structureWithinBudget: un ObjStm chico con la cola dañada, o varios sanos, siguen entrando", () => {
    const o = basic();
    o[10] = stream("/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode", damaged(64 * 1024));
    for (let i = 0; i < 5; i++) o[11 + i] = stream("/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode", deflateSync(Buffer.alloc(MB)));
    const pdf = build(o);
    expect(structureWithinBudget(pdf)).toBe(true);
    // Lo producido antes del daño cuenta: con un tope menor que eso ya no entra (antes entraba con cualquier tope).
    const only: Objs = { ...basic(), 10: o[10] };
    expect(structureWithinBudget(build(only), 32 * 1024)).toBe(false);
    expect(structureWithinBudget(build(only), 128 * 1024)).toBe(true);
    // Uno dañado que produce más de 16 MB antes de romperse no entra, aunque quede tope.
    expect(structureWithinBudget(build({ ...basic(), 10: stream("/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode", damaged(20 * MB)) }))).toBe(
      false,
    );
    expect(structureWithinBudget(build({ ...basic(), 10: stream("/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode", damaged(8 * MB)) }))).toBe(true);
  }, 60_000);

  it("textStreamBytes: 20 streams de 47 MB con la cola dañada superan el tope (antes: 0 bytes contados, tras ~4 s)", async () => {
    const b = damaged(47 * MB);
    const o = basic();
    for (let i = 0; i < 20; i++) o[10 + i] = stream("/Filter /FlateDecode", b);
    const pdf = build(o);
    const t0 = performance.now();
    expect(await textStreamBytes(pdf)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(3000);
  }, 120_000);

  it("textStreamBytes: un stream chico con la cola dañada cuenta lo que produjo y no bloquea la lectura", async () => {
    const o = basic();
    o[10] = stream("/Filter /FlateDecode", damaged(64 * 1024));
    const base = await textStreamBytes(build(basic()));
    const used = await textStreamBytes(build(o));
    expect(base).not.toBeNull();
    expect(used).toBe(base! + 64 * 1024);
  }, 60_000);
});
