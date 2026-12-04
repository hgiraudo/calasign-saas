// Auditoría, fase 2 (F2-44, decisión D-14): falsos positivos del detector de cambios posteriores a una firma. El lector
// de xref falla cerrado (lo que no puede leer como el visor cuenta como cambio), así que hay que comprobarlo contra PDFs
// que no arma este repo: los que genera Ghostscript en esta máquina (tabla clásica, xref stream con streams de objetos,
// linealizado), los que trae el sistema, y los que haya en PDF_CORPUS_DIR (para sumar PDFs reales, firmados o no).
// Sobre cada uno: no es ambiguo, y una revisión posterior que sólo agrega evidencia, escrita de cuatro formas, da
// "evidence_only". Sin Ghostscript ni PDFs, los casos se saltean.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { PDFDocument, PDFName, PDFString } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { IncrementalUpdate, changesAfterRevision, findLastStartXref } from "../src";
import { viewerDiffersFromPdfLib } from "../src/revisions";

const load = (pdf: Uint8Array) => PDFDocument.load(pdf, { updateMetadata: false, ignoreEncryption: true });

function ghostscript(): [string, Uint8Array][] {
  try {
    execFileSync("gs", ["--version"], { stdio: "ignore" });
  } catch {
    return [];
  }
  const dir = mkdtempSync(join(tmpdir(), "calasign-corpus-"));
  const ps = join(dir, "in.ps");
  const pages = [1, 2, 3]
    .map((n) => `/Helvetica findfont 18 scalefont setfont 72 720 moveto (Contrato de prueba, hoja ${n}) show showpage`)
    .join("\n");
  writeFileSync(ps, `%!PS\n${pages}\n`);
  const variants: [string, string[]][] = [
    ["gs 1.4 (tabla clásica)", ["-dCompatibilityLevel=1.4"]],
    ["gs 1.7", ["-dCompatibilityLevel=1.7"]],
    ["gs 2.0", ["-dCompatibilityLevel=2.0"]],
    ["gs 1.7 sin streams de objetos", ["-dCompatibilityLevel=1.7", "-dWriteObjStms=false", "-dWriteXRefStm=false"]],
    ["gs 1.7 linealizado", ["-dCompatibilityLevel=1.7", "-dFastWebView=true"]],
    ["gs 1.4 linealizado", ["-dCompatibilityLevel=1.4", "-dFastWebView=true"]],
  ];
  const out: [string, Uint8Array][] = [];
  for (const [name, args] of variants) {
    const file = join(dir, `${out.length}.pdf`);
    try {
      execFileSync("gs", ["-q", "-dNOPAUSE", "-dBATCH", "-dSAFER", "-sDEVICE=pdfwrite", ...args, `-sOutputFile=${file}`, ps], {
        stdio: "ignore",
        timeout: 60_000,
      });
      out.push([name, new Uint8Array(readFileSync(file))]);
    } catch {
      // esa variante no existe en esta versión de Ghostscript
    }
  }
  return out;
}

function fromDirs(): [string, Uint8Array][] {
  const dirs = [process.env.PDF_CORPUS_DIR, "/usr/share/cups/data"].filter((d): d is string => !!d && existsSync(d));
  const out: [string, Uint8Array][] = [];
  for (const dir of dirs) {
    for (const name of readdirSync(dir).sort()) {
      const file = join(dir, name);
      if (!name.toLowerCase().endsWith(".pdf") || !statSync(file).isFile() || statSync(file).size > 20 * 1024 * 1024) continue;
      out.push([file, new Uint8Array(readFileSync(file))]);
    }
  }
  return out;
}

const corpus = [...ghostscript(), ...fromDirs()];

/** Revisiones posteriores que sólo agregan un objeto suelto, escritas a mano con cada forma de xref. */
function rawRevisions(pdf: Uint8Array, root: string, largest: number): [string, Uint8Array][] {
  const prev = findLastStartXref(pdf);
  const a = largest + 1;
  const b = largest + 2;
  const base = Buffer.from(pdf);
  const obj = Buffer.from(`\n${a} 0 obj\n<< /Evidencia true >>\nendobj\n`, "latin1");
  const offA = base.length + 1;
  const entry = (off: number) => `${String(off).padStart(10, "0")} 00000 n \n`;
  const tail = (at: number) => Buffer.from(`startxref\n${at}\n%%EOF\n`, "latin1");
  const stream = (rows: [number, number][], extra: string, predictor: boolean) => {
    const raw = rows.map(([, off]) => Buffer.from([1, (off >>> 24) & 255, (off >>> 16) & 255, (off >>> 8) & 255, off & 255, 0, 0]));
    const data = predictor
      ? deflateSync(Buffer.concat(raw.map((r, i) => Buffer.from([2, ...r.map((v, k) => (v - (i ? raw[i - 1][k] : 0)) & 255)]))))
      : Buffer.concat(raw);
    const filter = predictor ? " /Filter /FlateDecode /DecodeParms << /Columns 7 /Predictor 12 >>" : "";
    const index = rows.map(([n]) => `${n} 1`).join(" ");
    return Buffer.concat([
      Buffer.from(
        `${b} 0 obj\n<< /Type /XRef /W [1 4 2] /Index [${index}] /Size ${b + 1} /Root ${root}${filter} ${extra} /Length ${data.length} >>\nstream\n`,
        "latin1",
      ),
      data,
      Buffer.from("\nendstream\nendobj\n", "latin1"),
    ]);
  };
  const at = offA - 1 + obj.length;
  const table = Buffer.from(`xref\n${a} 1\n${entry(offA)}trailer\n<< /Size ${a + 1} /Root ${root} /Prev ${prev} >>\n`, "latin1");
  const hybridStm = stream([[b, at]], "", false);
  const hybridTable = Buffer.from(`xref\n${a} 1\n${entry(offA)}trailer\n<< /Size ${b + 1} /Root ${root} /Prev ${prev} /XRefStm ${at} >>\n`, "latin1");
  return [
    ["tabla", new Uint8Array(Buffer.concat([base, obj, table, tail(at)]))],
    ["xref stream con predictor", new Uint8Array(Buffer.concat([base, obj, stream([[a, offA], [b, at]], `/Prev ${prev}`, true), tail(at)]))], // prettier-ignore
    ["híbrido", new Uint8Array(Buffer.concat([base, obj, hybridStm, hybridTable, tail(at + hybridStm.length)]))],
  ];
}

/** Revisión posterior con el escritor del repo: un widget de firma invisible con su /V. */
async function signatureRevision(pdf: Uint8Array): Promise<{ full: Uint8Array; key: string }> {
  const u = await IncrementalUpdate.open(pdf);
  const ctx = u.context;
  const br = [0, 10, 20, pdf.length + 1000];
  const page = u.doc.getPages()[0];
  const sig = u.add(ctx.obj({ Type: "Sig", ByteRange: br, Contents: PDFString.of("x") }));
  const widget = u.add(
    ctx.obj({
      Type: "Annot",
      Subtype: "Widget",
      FT: "Sig",
      Rect: [0, 0, 0, 0],
      F: 132,
      P: page.ref,
      T: PDFString.of(`Firma${pdf.length}`),
      V: sig,
    } as never),
  );
  const annots = page.node.Annots();
  if (annots) annots.push(widget);
  else page.node.set(PDFName.of("Annots"), ctx.obj([widget]));
  u.touch(page.ref);
  return { full: u.serialize(), key: br.join(",") };
}

describe.skipIf(corpus.length === 0)("F2-44: corpus de PDFs que no arma este repo", () => {
  it.each(corpus)(
    "%s",
    async (_name, pdf) => {
      let doc: PDFDocument;
      try {
        doc = await load(pdf);
        if (doc.getPageCount() === 0) return;
      } catch {
        return; // pdf-lib no lo puede cargar: tampoco se puede firmar acá
      }
      expect(await viewerDiffersFromPdfLib(pdf, doc), "ambiguo").toBe(false);

      const root = doc.context.trailerInfo.Root!.toString();
      for (const [how, full] of rawRevisions(pdf, root, doc.context.largestObjectNumber)) {
        expect(await changesAfterRevision(full, pdf.length, new Set()), `revisión posterior (${how})`).toBe("evidence_only");
      }

      // Dos firmas encadenadas: cada una es evidencia para la anterior y para el original.
      const one = await signatureRevision(pdf);
      expect(await changesAfterRevision(one.full, pdf.length, new Set([one.key])), "una firma posterior").toBe("evidence_only");
      const two = await signatureRevision(one.full);
      const keys = new Set([one.key, two.key]);
      expect(await changesAfterRevision(two.full, pdf.length, keys), "dos firmas posteriores, desde el original").toBe("evidence_only");
      expect(await changesAfterRevision(two.full, one.full.length, keys), "dos firmas posteriores, desde la primera").toBe("evidence_only");
    },
    120_000,
  );
});
