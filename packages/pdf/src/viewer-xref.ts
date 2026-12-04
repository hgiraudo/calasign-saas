// El índice (xref) de un PDF leído como lo lee pdf.js, el visor de la web. pdf-lib ignora el xref (se queda con la
// última definición de cada objeto en el archivo); un lector usa el xref, y es con esa diferencia que se arma un PDF que
// muestra una cosa y firma otra. Para comparar las dos lecturas hay que leer el xref con las MISMAS reglas que el
// lector, también las raras: qué acepta como número, qué saltea, en qué orden recorre las secciones y qué hace cuando
// una no se puede leer. Este archivo sigue a XRef, Lexer y Parser de pdfjs-dist 4.10 (src/core/xref.js, parser.js).
//
// Regla general: lo que acá no se puede decidir igual que pdf.js tira XrefUndeterminable, y quien llama lo toma como
// «no se puede afirmar que el lector muestra lo mismo» (falla cerrado), nunca como «sin diferencias».
import { PDFArray, PDFContext, PDFDict, PDFName, PDFNumber, PDFObjectParser, PDFRawStream, PDFRef, type PDFObject } from "pdf-lib";
import { decodeStreamCapped } from "./sanitize";
import { DecodeBudgetError, MAX_STRUCTURE_BYTES } from "./stream-budget";

/** No se puede saber qué lee un lector: quien llama tiene que tratarlo como ambiguo. */
export class XrefUndeterminable extends Error {}

/** La sección (o el objeto) no se puede leer: pdf.js la saltea y sigue con la próxima. */
class Unreadable extends Error {}

export type XrefEntry =
  | { num: number; kind: "n"; offset: number; gen: number }
  | { num: number; kind: "f" }
  /** Comprimido: el objeto número `index` (por posición, no por número declarado) del stream de objetos `stream`. */
  | { num: number; kind: "c"; stream: number; index: number };

/** Tope de secciones de xref (un documento real tiene pocas) y de entradas en total. */
const MAX_XREF_SECTIONS = 2000;
const MAX_XREF_ENTRIES = 8_000_000;

// ───────────────────── Lexer ─────────────────────
// specialChars de pdf.js: 1 = espacio en blanco (NUL, TAB, LF, FF, CR, espacio); 2 = delimitador.
const SPECIAL = new Uint8Array(256);
for (const c of [0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]) SPECIAL[c] = 1;
for (const c of "%()/<>[]{}") SPECIAL[c.charCodeAt(0)] = 2;

type Tok = { k: "num"; v: number; end: number } | { k: "cmd"; v: string; end: number } | { k: "other"; end: number } | { k: "eof"; end: number };

const hexDigit = (ch: number) => (ch >= 0x30 && ch <= 0x39) || (ch >= 0x41 && ch <= 0x46) || (ch >= 0x61 && ch <= 0x66);

class Lexer {
  private pos: number;
  private cur = -1;
  /** Índice de `cur` en los datos (o `limit` al final). */
  private at = 0;
  constructor(
    private readonly b: Uint8Array,
    start: number,
    private readonly limit = b.length,
  ) {
    this.pos = start;
    this.nextChar();
  }
  private nextChar(): number {
    if (this.pos >= this.limit) {
      this.at = this.limit;
      return (this.cur = -1);
    }
    this.at = this.pos;
    return (this.cur = this.b[this.pos++]);
  }
  private peekChar(): number {
    return this.pos >= this.limit ? -1 : this.b[this.pos];
  }

  next(): Tok {
    let comment = false;
    let ch = this.cur;
    for (;;) {
      if (ch < 0) return { k: "eof", end: this.at };
      if (comment) {
        if (ch === 0x0a || ch === 0x0d) comment = false;
      } else if (ch === 0x25) comment = true;
      else if (SPECIAL[ch] !== 1) break;
      ch = this.nextChar();
    }
    if ((ch >= 0x30 && ch <= 0x39) || ch === 0x2b || ch === 0x2d || ch === 0x2e) {
      const v = this.number();
      return { k: "num", v, end: this.at };
    }
    switch (ch) {
      case 0x28:
        this.skipString();
        return { k: "other", end: this.at };
      case 0x2f:
        this.skipName();
        return { k: "other", end: this.at };
      case 0x5b:
        this.nextChar();
        return { k: "cmd", v: "[", end: this.at };
      case 0x5d:
        this.nextChar();
        return { k: "cmd", v: "]", end: this.at };
      case 0x3c:
        if (this.nextChar() === 0x3c) {
          this.nextChar();
          return { k: "cmd", v: "<<", end: this.at };
        }
        this.skipHexString();
        return { k: "other", end: this.at };
      case 0x3e:
        if (this.nextChar() === 0x3e) {
          this.nextChar();
          return { k: "cmd", v: ">>", end: this.at };
        }
        return { k: "cmd", v: ">", end: this.at };
      case 0x7b:
        this.nextChar();
        return { k: "cmd", v: "{", end: this.at };
      case 0x7d:
        this.nextChar();
        return { k: "cmd", v: "}", end: this.at };
      case 0x29:
        this.nextChar();
        throw new Unreadable("carácter ilegal");
    }
    let str = String.fromCharCode(ch);
    if (ch < 0x20 || ch > 0x7f) {
      const n = this.peekChar();
      if (n >= 0x20 && n <= 0x7f) {
        this.nextChar();
        return { k: "cmd", v: str, end: this.at };
      }
    }
    while ((ch = this.nextChar()) >= 0 && !SPECIAL[ch]) {
      if (str.length === 128) throw new Unreadable("comando demasiado largo");
      str += String.fromCharCode(ch);
    }
    if (str === "true" || str === "false" || str === "null") return { k: "other", end: this.at };
    return { k: "cmd", v: str, end: this.at };
  }

  /** Lexer.getNumber: signos repetidos, saltos de línea tras el signo, decimales y notación exponencial incluidos. */
  private number(): number {
    let ch = this.cur;
    let eNotation = false;
    let divideBy = 0;
    let sign = 1;
    if (ch === 0x2d) {
      sign = -1;
      ch = this.nextChar();
      if (ch === 0x2d) ch = this.nextChar();
    } else if (ch === 0x2b) ch = this.nextChar();
    if (ch === 0x0a || ch === 0x0d) {
      do ch = this.nextChar();
      while (ch === 0x0a || ch === 0x0d);
    }
    if (ch === 0x2e) {
      divideBy = 10;
      ch = this.nextChar();
    }
    if (ch < 0x30 || ch > 0x39) {
      if (ch === 0x20 || ch === 0x09 || ch === 0x0d || ch === 0x0a || ch === -1) return 0;
      throw new Unreadable("número inválido");
    }
    let baseValue = ch - 0x30;
    let powerValue = 0;
    let powerValueSign = 1;
    while ((ch = this.nextChar()) >= 0) {
      if (ch >= 0x30 && ch <= 0x39) {
        const digit = ch - 0x30;
        if (eNotation) powerValue = powerValue * 10 + digit;
        else {
          if (divideBy !== 0) divideBy *= 10;
          baseValue = baseValue * 10 + digit;
        }
      } else if (ch === 0x2e) {
        if (divideBy === 0) divideBy = 1;
        else break;
      } else if (ch === 0x2d) {
        // pdf.js sólo avisa: un signo menos en el medio se ignora.
      } else if (ch === 0x45 || ch === 0x65) {
        ch = this.peekChar();
        if (ch === 0x2b || ch === 0x2d) {
          powerValueSign = ch === 0x2d ? -1 : 1;
          this.nextChar();
        } else if (ch < 0x30 || ch > 0x39) break;
        eNotation = true;
      } else break;
    }
    if (divideBy !== 0) baseValue /= divideBy;
    if (eNotation) baseValue *= 10 ** (powerValueSign * powerValue);
    return sign * baseValue;
  }

  /** Extensión de un string literal (Lexer.getString), sin armar su valor. */
  private skipString(): void {
    let numParen = 1;
    let done = false;
    let ch = this.nextChar();
    for (;;) {
      let charBuffered = false;
      if (ch === -1) done = true;
      else if (ch === 0x28) ++numParen;
      else if (ch === 0x29) {
        if (--numParen === 0) {
          this.nextChar();
          done = true;
        }
      } else if (ch === 0x5c) {
        ch = this.nextChar();
        if (ch === -1) done = true;
        else if (ch >= 0x30 && ch <= 0x37) {
          ch = this.nextChar();
          charBuffered = true;
          if (ch >= 0x30 && ch <= 0x37) {
            ch = this.nextChar();
            if (ch >= 0x30 && ch <= 0x37) charBuffered = false;
          }
        } else if (ch === 0x0d && this.peekChar() === 0x0a) this.nextChar();
      }
      if (done) break;
      if (!charBuffered) ch = this.nextChar();
    }
  }

  private skipHexString(): void {
    let ch = this.cur;
    for (;;) {
      if (ch < 0) break;
      if (ch === 0x3e) {
        this.nextChar();
        break;
      }
      ch = this.nextChar();
    }
  }

  private skipName(): void {
    let ch: number;
    while ((ch = this.nextChar()) >= 0 && !SPECIAL[ch]) {
      if (ch !== 0x23) continue;
      ch = this.nextChar();
      if (ch < 0 || SPECIAL[ch]) break;
      if (!hexDigit(ch)) continue;
      ch = this.nextChar();
      if (ch < 0 || (!hexDigit(ch) && SPECIAL[ch])) break;
    }
  }
}

type Item = { k: "int"; v: number; end: number } | { k: "cmd"; v: string; end: number } | { k: "other" };

/** Parser.getObj de pdf.js para lo que aparece en un xref: con sus dos tokens leídos por adelantado. */
class Tokens {
  private buf1: Tok;
  private buf2: Tok;
  constructor(private readonly lexer: Lexer) {
    this.buf1 = lexer.next();
    this.buf2 = lexer.next();
  }
  private shift(): void {
    // Con "ID" (imagen en línea) pdf.js deja de leer por adelantado: no aparece en un xref.
    if (this.buf2.k === "cmd" && this.buf2.v === "ID") throw new XrefUndeterminable("imagen en línea en el xref");
    this.buf1 = this.buf2;
    this.buf2 = this.lexer.next();
  }
  get(): Item {
    const t = this.buf1;
    this.shift();
    if (t.k === "cmd") {
      // Un arreglo, un diccionario o una imagen en línea: un valor compuesto, que acá nunca es lo esperado.
      if (t.v === "[" || t.v === "<<" || t.v === "BI") return { k: "other" };
      return { k: "cmd", v: t.v, end: t.end };
    }
    if (t.k !== "num" || !Number.isInteger(t.v)) return { k: "other" };
    // "n g R": una referencia, no un entero.
    if (this.buf1.k === "num" && Number.isInteger(this.buf1.v) && this.buf2.k === "cmd" && this.buf2.v === "R") {
      this.shift();
      this.shift();
      return { k: "other" };
    }
    return { k: "int", v: t.v, end: t.end };
  }
}

// ───────────────────── Presupuesto y streams ─────────────────────

/** Lo que una validación lleva descomprimido entre xref streams y streams de objetos. */
export interface XrefBudget {
  decoded: { bytes: number };
  objStms: Map<string, DecodedObjStm | null>;
}

interface DecodedObjStm {
  data: Uint8Array;
  first: number;
  offsets: number[];
  /** Dónde termina el objeto contenedor en el archivo (la caché vale para un prefijo que lo incluya entero). */
  end: number;
}

const N = (s: string) => PDFName.of(s);

function decode(stream: PDFRawStream, budget: XrefBudget): Uint8Array {
  // Filtros o parámetros indirectos: pdf.js los resuelve por el xref que está leyendo.
  for (const key of ["Filter", "DecodeParms"]) {
    const v = stream.dict.get(N(key));
    if (v instanceof PDFRef || (v instanceof PDFArray && v.asArray().some((x) => x instanceof PDFRef)))
      throw new XrefUndeterminable(`/${key} indirecto`);
  }
  const room = MAX_STRUCTURE_BYTES - budget.decoded.bytes;
  if (room <= 0) throw new DecodeBudgetError();
  const filter = stream.dict.get(N("Filter"));
  // Sin filtros: los bytes del archivo.
  if (filter === undefined || (filter instanceof PDFArray && filter.size() === 0)) {
    budget.decoded.bytes += stream.contents.length;
    return stream.contents;
  }
  const data = decodeStreamCapped(stream, room, budget.decoded);
  if (budget.decoded.bytes >= MAX_STRUCTURE_BYTES) throw new DecodeBudgetError();
  // Un filtro que no se sabe decodificar: no se puede saber qué lee el lector.
  if (!data) throw new XrefUndeterminable("stream que no se puede decodificar");
  return data;
}

/** Objeto de pdf-lib que empieza en `at`; devuelve también dónde terminó de leer. */
function parseAt(bytes: Uint8Array, at: number, ctx: PDFContext): { obj: PDFObject; end: number } {
  const parser = PDFObjectParser.forBytes(bytes.subarray(at), ctx);
  const obj = parser.parseObject();
  const offset = (parser as unknown as { bytes?: { offset?: () => number } }).bytes?.offset?.();
  return { obj, end: typeof offset === "number" ? at + offset : bytes.length };
}

const directInt = (o: PDFObject | undefined): number | null => (o instanceof PDFNumber && Number.isInteger(o.asNumber()) ? o.asNumber() : null);

// ───────────────────── Secciones ─────────────────────

export interface ViewerXref {
  /** Entrada efectiva de cada objeto (gana la primera sección que lo lista, en el orden en que las lee el lector). */
  entries: Map<number, XrefEntry>;
  /** Diccionario de la primera sección que se pudo leer entera (de ahí sale /Root); null: el lector reconstruye el índice. */
  top: PDFDict | null;
}

export interface ViewerStart {
  /** Offset absoluto del xref inicial. */
  at: number;
  /** Desde dónde se miden los offsets del archivo (posición del encabezado `%PDF-`). */
  shift: number;
}

/**
 * Lee el xref de `pdf` desde `start` como XRef.readXRef: cola de secciones (la tabla, su /XRefStm y después su /Prev;
 * el /Prev del /XRefStm se encola detrás), la primera entrada de cada objeto gana, una sección ya leída se saltea y una
 * que no se puede leer se descarta conservando las entradas que alcanzó a dar.
 *
 * Con `signed` (revisiones posteriores a una firma) es estricto: sólo se leen las secciones que están después de
 * `signed.end`, cualquiera que no se pueda leer es un error, y la cadena tiene que terminar exactamente en uno de los
 * xref de la revisión firmada (`signed.starts`) sin otra sección pendiente: con otra pendiente, el lector la leería
 * antes que el resto del xref firmado y resolvería objetos de lo firmado con otras versiones.
 */
export function readViewerXref(
  pdf: Uint8Array,
  start: ViewerStart,
  ctx: PDFContext,
  budget: XrefBudget,
  signed?: { end: number; starts: number[] },
): ViewerXref {
  const entries = new Map<number, XrefEntry>();
  let total = 0;
  const put = (num: number, e: XrefEntry) => {
    if (++total > MAX_XREF_ENTRIES) throw new XrefUndeterminable("demasiadas entradas de xref");
    if (!entries.has(num)) entries.set(num, e);
  };
  const shift = start.shift;
  const queue: number[] = [start.at - shift];
  const parsed = new Set<number>();
  const xrefStms = new Set<number>();
  let top: PDFDict | null = null;
  // pdf.js guarda el estado de una tabla (o de un xref stream) que falló y lo retoma en la próxima: una tabla posterior
  // vuelve a fallar en el mismo lugar; un xref stream posterior se leería con los anchos y rangos del que falló.
  let tableFailed = false;
  let streamFailed = false;
  let reached = false;

  while (queue.length) {
    const rel = queue[0];
    if (parsed.has(rel)) {
      queue.shift();
      continue;
    }
    const abs = rel + shift;
    if (signed && abs < signed.end) {
      const pending = queue.filter((q, i) => i > 0 && !parsed.has(q) && q !== rel);
      if (pending.length || !signed.starts.includes(abs)) throw new Unreadable("la revisión posterior no continúa el xref de la revisión firmada");
      reached = true;
      break;
    }
    parsed.add(rel);
    if (parsed.size > MAX_XREF_SECTIONS) throw new XrefUndeterminable("demasiadas secciones de xref");
    try {
      if (!(abs >= 0 && abs < pdf.length)) throw new Unreadable("xref fuera del archivo");
      const tokens = new Tokens(new Lexer(pdf, abs));
      const head = tokens.get();
      let dict: PDFDict;
      if (head.k === "cmd" && head.v === "xref") {
        if (tableFailed) throw new Unreadable("tabla posterior a una que falló");
        tableFailed = true;
        dict = readTable(pdf, tokens, ctx, shift, put, entries);
        tableFailed = false;
        top ??= dict;
        const stm = dict.get(N("XRefStm"));
        if (stm instanceof PDFRef) throw new XrefUndeterminable("/XRefStm indirecto");
        const pos = directInt(stm);
        if (pos !== null && !xrefStms.has(pos)) {
          xrefStms.add(pos);
          queue.push(pos);
        }
      } else if (head.k === "int") {
        const gen = tokens.get();
        const kw = tokens.get();
        if (gen.k !== "int" || kw.k !== "cmd" || kw.v !== "obj") throw new Unreadable("xref stream inválido");
        const { obj } = parseAt(pdf, kw.end, ctx);
        if (!(obj instanceof PDFRawStream)) throw new Unreadable("xref stream inválido");
        if (streamFailed) throw new XrefUndeterminable("xref stream posterior a uno que falló");
        streamFailed = true;
        readStream(obj, shift, put, budget);
        streamFailed = false;
        dict = obj.dict;
        top ??= dict;
      } else throw new Unreadable("encabezado de xref inválido");
      const prev = dict.get(N("Prev"));
      // pdf.js resuelve un /Prev indirecto por el xref que está leyendo.
      if (prev instanceof PDFRef) throw new XrefUndeterminable("/Prev indirecto");
      const p = directInt(prev);
      if (p !== null) queue.push(p);
    } catch (e) {
      if (e instanceof XrefUndeterminable || e instanceof DecodeBudgetError) throw e;
      // Tras una firma no se acepta una sección ilegible: quien firma después escribe un xref que se puede leer.
      if (signed) throw e;
    }
    queue.shift();
  }
  if (signed && !reached) throw new Unreadable("la revisión posterior no continúa el xref de la revisión firmada");
  return { entries, top };
}

/** XRef.readXRefTable + processXRefTable. Devuelve el diccionario del trailer. */
function readTable(
  pdf: Uint8Array,
  tokens: Tokens,
  ctx: PDFContext,
  shift: number,
  put: (num: number, e: XrefEntry) => void,
  entries: Map<number, XrefEntry>,
): PDFDict {
  let trailerEnd: number;
  for (;;) {
    const obj = tokens.get();
    if (obj.k === "cmd" && obj.v === "trailer") {
      trailerEnd = obj.end;
      break;
    }
    const count = tokens.get();
    if (obj.k !== "int" || count.k !== "int") throw new Unreadable("subsección de xref inválida");
    let first = obj.v;
    for (let i = 0; i < count.v; i++) {
      const offset = tokens.get();
      const gen = tokens.get();
      const type = tokens.get();
      const free = type.k === "cmd" && type.v === "f";
      const used = type.k === "cmd" && type.v === "n";
      if (offset.k !== "int" || gen.k !== "int" || !(free || used)) throw new Unreadable("entrada de xref inválida");
      if (i === 0 && free && first === 1) first = 0;
      const num = i + first;
      put(num, free ? { num, kind: "f" } : { num, kind: "n", offset: offset.v + shift, gen: gen.v });
    }
  }
  const zero = entries.get(0);
  if (zero && zero.kind !== "f") throw new Unreadable("primer objeto inesperado");
  let dict: PDFObject;
  try {
    dict = parseAt(pdf, trailerEnd, ctx).obj;
  } catch {
    throw new Unreadable("trailer inválido");
  }
  if (dict instanceof PDFRawStream) dict = dict.dict;
  if (!(dict instanceof PDFDict)) throw new Unreadable("trailer inválido");
  return dict;
}

/** XRef.processXRefStream + readXRefStream, con su aritmética de 32 bits. */
function readStream(stream: PDFRawStream, shift: number, put: (num: number, e: XrefEntry) => void, budget: XrefBudget): void {
  const d = stream.dict;
  const w = d.get(N("W"));
  const index = d.get(N("Index"));
  const size = d.get(N("Size"));
  // pdf.js resuelve estos valores, si son indirectos, por el xref que está leyendo.
  if (w instanceof PDFRef || index instanceof PDFRef || size instanceof PDFRef) throw new XrefUndeterminable("xref stream con valores indirectos");
  if (!(w instanceof PDFArray)) throw new Unreadable("xref stream sin /W");
  const num = (o: PDFObject | undefined) => (o instanceof PDFNumber ? o.asNumber() : undefined);
  const [typeW, offsetW, genW] = w.asArray().map(num);
  // `dict.get("Index") || [0, Size]`: cualquier /Index presente gana, aunque no sea un arreglo.
  let ranges: (number | undefined)[];
  if (index instanceof PDFArray) ranges = index.asArray().map(num);
  else if (index === undefined) ranges = [0, num(size)];
  else throw new Unreadable("/Index inválido");
  const data = decode(stream, budget);
  let pos = 0;
  const byte = (what: string) => {
    if (pos >= data.length) throw new Unreadable(`xref stream corto (${what})`);
    return data[pos++];
  };
  for (let r = 0; r < ranges.length; r += 2) {
    const first = ranges[r];
    const n = ranges[r + 1];
    if (!Number.isInteger(first) || !Number.isInteger(n)) throw new Unreadable("rango de xref inválido");
    if (!Number.isInteger(typeW) || !Number.isInteger(offsetW) || !Number.isInteger(genW)) throw new Unreadable("anchos de xref inválidos");
    // Sin bytes por fila no avanzaría nunca: lo declarado tiene que entrar en los datos.
    if ((typeW as number) + (offsetW as number) + (genW as number) <= 0 && (n as number) > 0) throw new XrefUndeterminable("xref stream sin ancho");
    for (let i = 0; i < (n as number); i++) {
      let type = 0;
      let offset = 0;
      let generation = 0;
      for (let j = 0; j < (typeW as number); j++) type = (type << 8) | byte("tipo");
      if (typeW === 0) type = 1;
      for (let j = 0; j < (offsetW as number); j++) offset = (offset << 8) | byte("offset");
      for (let j = 0; j < (genW as number); j++) generation = (generation << 8) | byte("generación");
      const objNum = (first as number) + i;
      if (type === 0) put(objNum, { num: objNum, kind: "f" });
      else if (type === 1) put(objNum, { num: objNum, kind: "n", offset: offset + shift, gen: generation });
      else if (type === 2) put(objNum, { num: objNum, kind: "c", stream: offset, index: generation });
      else throw new Unreadable("tipo de entrada de xref inválido");
    }
  }
}

// ───────────────────── Objetos ─────────────────────

export type ViewerObject =
  /** El lector no encuentra el objeto (libre, sin entrada u offset 0): lo trata como null. */
  | { status: "null" }
  | { status: "ok"; obj: PDFObject; gen: number }
  /** La entrada no lleva a ese objeto: pdf.js tira un error y, según dónde se use, reconstruye el índice o no. */
  | { status: "broken" };

/** Los objetos que un lector toma de un xref ya leído (XRef.fetchUncompressed y fetchCompressed). */
export class ViewerObjects {
  constructor(
    private readonly pdf: Uint8Array,
    private readonly entries: Map<number, XrefEntry>,
    private readonly shift: number,
    private readonly budget: XrefBudget,
  ) {}

  /** El objeto de la entrada `e`, creado en `ctx`. */
  read(e: XrefEntry | undefined, ctx: PDFContext): ViewerObject {
    if (!e || e.kind === "f") return { status: "null" };
    try {
      if (e.kind === "n") {
        // XRef.getEntry: una entrada con offset 0 vale como si no existiera.
        if (e.offset === this.shift) return { status: "null" };
        return this.uncompressed(e, ctx);
      }
      if (e.stream === 0) return { status: "null" };
      return this.compressed(e, ctx);
    } catch (err) {
      if (err instanceof XrefUndeterminable || err instanceof DecodeBudgetError) throw err;
      return { status: "broken" };
    }
  }

  private header(e: Extract<XrefEntry, { kind: "n" }>): number {
    if (!(e.offset >= 0 && e.offset < this.pdf.length)) throw new Unreadable("offset fuera del archivo");
    const tokens = new Tokens(new Lexer(this.pdf, e.offset));
    const num = tokens.get();
    const gen = tokens.get();
    const kw = tokens.get();
    if (num.k !== "int" || num.v !== e.num || gen.k !== "int" || gen.v !== e.gen || kw.k !== "cmd" || kw.v !== "obj")
      throw new Unreadable("la entrada no lleva al objeto");
    return kw.end;
  }

  private uncompressed(e: Extract<XrefEntry, { kind: "n" }>, ctx: PDFContext): ViewerObject {
    return { status: "ok", obj: parseAt(this.pdf, this.header(e), ctx).obj, gen: e.gen };
  }

  private compressed(e: Extract<XrefEntry, { kind: "c" }>, ctx: PDFContext): ViewerObject {
    const stm = this.objStm(e.stream);
    // pdf.js devuelve el objeto que está en esa posición del stream, sin mirar con qué número se declaró.
    if (!(e.index >= 0 && e.index < stm.offsets.length)) throw new Unreadable("índice fuera del stream de objetos");
    const from = stm.first + stm.offsets[e.index];
    const to = e.index < stm.offsets.length - 1 ? stm.first + stm.offsets[e.index + 1] : stm.data.length;
    if (!(from >= 0 && from < stm.data.length)) throw new Unreadable("objeto fuera del stream de objetos");
    const sub = stm.data.subarray(from, Math.min(to, stm.data.length));
    const obj = PDFObjectParser.forBytes(sub, ctx).parseObject();
    // Dentro de un stream de objetos no puede haber otro stream.
    if (obj instanceof PDFRawStream) throw new XrefUndeterminable("stream dentro de un stream de objetos");
    return { status: "ok", obj, gen: 0 };
  }

  private objStm(num: number): DecodedObjStm {
    const loc = this.entries.get(num);
    // El contenedor se busca como `num 0 R`: tiene que estar sin comprimir y con generación 0.
    if (!loc || loc.kind !== "n" || loc.gen !== 0 || loc.offset === this.shift) throw new Unreadable(`stream de objetos ${num} inaccesible`);
    const key = String(loc.offset);
    const cached = this.budget.objStms.get(key);
    if (cached !== undefined && (cached === null || cached.end <= this.pdf.length)) {
      if (!cached) throw new Unreadable("stream de objetos inválido");
      this.header(loc);
      return cached;
    }
    const built = this.decodeObjStm(loc);
    this.budget.objStms.set(key, built);
    if (!built) throw new Unreadable("stream de objetos inválido");
    return built;
  }

  private decodeObjStm(loc: Extract<XrefEntry, { kind: "n" }>): DecodedObjStm | null {
    const at = this.header(loc);
    const { obj, end } = parseAt(this.pdf, at, PDFContext.create());
    if (!(obj instanceof PDFRawStream)) return null;
    const first = obj.dict.get(N("First"));
    const n = obj.dict.get(N("N"));
    if (first instanceof PDFRef || n instanceof PDFRef) throw new XrefUndeterminable("stream de objetos con valores indirectos");
    const firstV = directInt(first);
    const nV = directInt(n);
    if (firstV === null || nV === null) return null;
    const data = decode(obj, this.budget);
    if (nV > data.length) return null;
    const tokens = new Tokens(new Lexer(data, 0));
    const offsets: number[] = [];
    for (let i = 0; i < nV; i++) {
      const objNum = tokens.get();
      const offset = tokens.get();
      if (objNum.k !== "int" || offset.k !== "int") return null;
      offsets.push(offset.v);
    }
    for (let i = 0; i + 1 < offsets.length; i++) if (offsets[i + 1] - offsets[i] < 0) return null;
    return { data, first: firstV, offsets, end };
  }
}
