// Quarto syntax on top of Markdown, for .qmd files on the review page: attributes of headings,
// section numbers, cross-references, table captions, equation labels, citations, fenced divs,
// code cells with their options (`#| echo: false`, figure labels and captions), inline
// expressions, shortcodes and includes. Also the YAML front matter of Markdown and Quarto files,
// and what a document takes from its project (`_quarto.yml`, `_metadata.yml`, `_variables.yml`).
//
// Nothing runs Quarto. The rules imitate the text Quarto shows, close enough for a review. They
// come from the author's mdiff extension (src/core/quarto.ts there). Numbers and citations are
// resolved when a document is parsed, one document at a time, so each side of a diff shows its
// own numbers. The diff compares a cross-reference or a citation by its source (see mdDiff.ts),
// so a new section that renumbers the ones after it doesn't mark the references to them.
import type MarkdownIt from 'markdown-it';
import yaml from 'js-yaml';
import { needsFrame, scriptsOnly, type PageScripts } from './outputFrame.ts';
import { OPTION_LINE, RunCursor, outputsKey, type QuartoRun, type RunCell, type RunExpr, type RunOutput } from './quartoRun.ts';

type Token = ReturnType<MarkdownIt['parse']>[number];
type CoreRule = Parameters<MarkdownIt['core']['ruler']['push']>[1];
type BlockRule = Parameters<MarkdownIt['block']['ruler']['push']>[1];
type InlineRule = Parameters<MarkdownIt['inline']['ruler']['push']>[1];
type StateCore = Parameters<CoreRule>[0];
type StateBlock = Parameters<BlockRule>[0];
// `linkLevel` (above zero inside the text of a link) is missing from the type definitions.
type StateInline = Parameters<InlineRule>[0] & { linkLevel?: number };
type RendererRule = NonNullable<MarkdownIt['renderer']['rules'][string]>;

/** A name in a BibTeX entry: the family name, with a particle such as `van` in it, and the given names. */
export interface BibName {
  family: string;
  given: string;
}

/** An entry of a bibliography, with what its citations and its place in the reference list show. */
export interface BibEntry {
  /** The BibTeX type in lower case: `article`, `book`, `inproceedings`… */
  type: string;
  authors: BibName[];
  editors: BibName[];
  /** Four digits, or `n.d.`. */
  year: string;
  /** The other fields by their lower-case names, LaTeX turned into text (`url` and `doi` as written). */
  fields: Record<string, string>;
}

/** The entries of a bibliography, by key. */
export type Bibliography = Map<string, BibEntry>;

/** What a cross-reference can point to. */
interface Target {
  /** For example `Section`, `Table`. */
  prefix: string;
  /** The number, or undefined for an unnumbered section. */
  num?: string;
  /** The heading text, for an unnumbered section. */
  title?: string;
}

/** The state of the Quarto rules for one document, in the parser env. */
interface QuartoState {
  /** Equation labels by the 0-based line of the closing `$$`. */
  eqLabels: Map<number, string>;
  targets: Map<string, Target>;
}

const XREF_PREFIXES: Record<string, string> = {
  sec: 'Section',
  fig: 'Figure',
  tbl: 'Table',
  eq: 'Equation',
  lst: 'Listing',
  thm: 'Theorem',
  lem: 'Lemma',
  cor: 'Corollary',
  prp: 'Proposition',
  cnj: 'Conjecture',
  def: 'Definition',
  exm: 'Example',
  exr: 'Exercise',
  sol: 'Solution',
  rem: 'Remark',
  alg: 'Algorithm',
};

const CALLOUTS = new Set(['note', 'tip', 'warning', 'important', 'caution']);

/** Cells whose output is a diagram drawn from their source, not a result of running code. */
const DIAGRAMS = new Set(['mermaid', 'dot']);

/** A citation key: Pandoc allows some punctuation inside a key, but not at its end. */
const KEY = /[\p{L}\p{N}_](?:[\p{L}\p{N}_:.#$%&\-+?<>~/]*[\p{L}\p{N}_])?/uy;

/** `{...}` at the end of a heading or a caption. */
const TRAILING_ATTRS = /\s*\{([^{}]*)\}\s*$/;

export interface Attrs {
  id?: string;
  classes: string[];
  values: Record<string, string>;
}

/** Parses Pandoc attributes, for example `#sec-x .unnumbered title="A title"`. A bare word is a class. */
export function parseAttrs(text: string): Attrs {
  const out: Attrs = { classes: [], values: {} };
  const re = /([\w-]+)=(?:"([^"]*)"|'([^']*)'|(\S+))|#(\S+)|\.(\S+)|(\S+)/g;
  for (const m of text.matchAll(re)) {
    if (m[1]) {
      out.values[m[1]] = m[2] ?? m[3] ?? m[4] ?? '';
    } else if (m[5]) {
      out.id = m[5];
    } else if (m[6]) {
      out.classes.push(m[6]);
    } else if (m[7] === '-') {
      out.classes.push('unnumbered');
    } else if (m[7]) {
      out.classes.push(m[7]);
    }
  }
  return out;
}

function state(env: Record<string, unknown>): QuartoState {
  let s = env.quarto as QuartoState | undefined;
  if (!s) {
    s = { eqLabels: new Map(), targets: new Map() };
    env.quarto = s;
  }
  return s;
}

/** Reads a value at a dotted path, `a.b.c`, of YAML data. */
export function metaValue(data: unknown, path: string): unknown {
  let v = data;
  for (const k of path.split('.')) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      return undefined;
    }
    v = (v as Record<string, unknown>)[k];
  }
  return v;
}

/** One output option of the document: at the top level or under any of its formats. */
function formatOption(meta: unknown, key: string): unknown {
  const top = metaValue(meta, key);
  if (top !== undefined) {
    return top;
  }
  const format = metaValue(meta, 'format');
  if (format && typeof format === 'object') {
    for (const f of Object.values(format)) {
      const v = metaValue(f, key);
      if (v !== undefined) {
        return v;
      }
    }
  }
  return undefined;
}

/** True when the front matter asks for section numbers, at the top level or in one of its formats. */
function numberSections(frontMatter: unknown): boolean {
  if (!frontMatter || typeof frontMatter !== 'object') {
    return false;
  }
  const fm = frontMatter as Record<string, unknown>;
  if (fm['number-sections'] === true) {
    return true;
  }
  const format = fm.format;
  if (format && typeof format === 'object') {
    return Object.values(format).some(f => !!f && typeof f === 'object' && (f as Record<string, unknown>)['number-sections'] === true);
  }
  return false;
}

// Front matter -----------------------------------------------------------------------------------

/** One top-level key of the front matter, with its source lines (0-based, inclusive). */
export interface FrontMatterField {
  key: string;
  start: number;
  end: number;
  /** The field's source, its key included, to compare the two versions. */
  text: string;
  /** The value as written: the rest of the key's line and the lines under it. */
  raw: string;
}

export interface FrontMatter {
  /** The lines the front matter takes, with its `---` lines; 0 when there is none. */
  lines: number;
  data?: Record<string, unknown>;
  error?: string;
  fields: FrontMatterField[];
}

/**
 * Reads the YAML front matter at the top of a Markdown or Quarto file. Dates are kept as text
 * (the core schema has no timestamps), so `2026-11-16` shows as written.
 */
export function readFrontMatter(source: string[]): FrontMatter {
  if (!/^---[ \t]*$/.test(source[0] ?? '')) {
    return { lines: 0, fields: [] };
  }
  const close = source.findIndex((l, i) => i > 0 && /^(---|\.\.\.)[ \t]*$/.test(l));
  // A `---` right after the first one is a horizontal rule, not an empty front matter.
  if (close < 2) {
    return { lines: 0, fields: [] };
  }
  const body = source.slice(1, close);
  const fm: FrontMatter = { lines: close + 1, fields: [] };
  try {
    const data = yaml.load(body.join('\n'), { schema: yaml.CORE_SCHEMA });
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      fm.data = data as Record<string, unknown>;
    } else if (data !== undefined && data !== null) {
      fm.error = 'The front matter is not a list of keys.';
    }
  } catch (e) {
    fm.error = e instanceof Error ? e.message.split('\n')[0] : String(e);
  }
  for (let i = 1; i < close; i++) {
    const m = /^([^\s#'"-][^:]*?|"[^"]*"|'[^']*'):(?:[ \t]|$)(.*)$/.exec(source[i]);
    if (!m) {
      continue;
    }
    let end = i;
    while (end + 1 < close && (/^[ \t]|^-[ \t]|^-$|^#/.test(source[end + 1]) || !source[end + 1].trim())) {
      end++;
    }
    while (end > i && !source[end].trim()) {
      end--;
    }
    const rest = source.slice(i + 1, end + 1);
    const raw = [m[2].trim(), ...rest].filter((l, k) => k > 0 || l).join('\n');
    fm.fields.push({ key: m[1].replace(/^["']|["']$/g, ''), start: i, end, text: source.slice(i, end + 1).join('\n'), raw: dedent(raw) });
    i = end;
  }
  return fm;
}

function dedent(text: string): string {
  const lines = text.split('\n');
  const indent = Math.min(...lines.filter(l => l.trim()).map(l => /^[ \t]*/.exec(l)![0].length));
  return Number.isFinite(indent) && indent > 0 ? lines.map(l => l.slice(indent)).join('\n') : text;
}

/** The source with its front matter turned into blank lines, so the parser's line numbers stay right. */
export function blankFrontMatter(source: string[], fm: FrontMatter): string[] {
  return fm.lines ? [...new Array<string>(fm.lines).fill(''), ...source.slice(fm.lines)] : source;
}

/** The names in an `author` value: a name, a list of names, or objects with a `name`, as Quarto writes them. */
export function authorNames(value: unknown): string[] {
  const one = (v: unknown): string | undefined => {
    if (typeof v === 'string' || typeof v === 'number') {
      return String(v);
    }
    if (v && typeof v === 'object') {
      const name = (v as Record<string, unknown>).name;
      if (typeof name === 'string') {
        return name;
      }
      if (name && typeof name === 'object') {
        const n = name as Record<string, unknown>;
        return typeof n.literal === 'string' ? n.literal : [n.given, n.family].filter(x => typeof x === 'string').join(' ') || undefined;
      }
    }
    return undefined;
  };
  return (Array.isArray(value) ? value : [value]).map(one).filter((x): x is string => !!x);
}

// Bibliography ---------------------------------------------------------------------------------

/** The BibTeX files that the front matter names, relative to the repository root. */
export function bibliographyPaths(docPath: string, frontMatter: Record<string, unknown> | undefined): string[] {
  const b = frontMatter?.bibliography;
  const names = typeof b === 'string' ? [b] : Array.isArray(b) ? b.filter((x): x is string => typeof x === 'string') : [];
  const out: string[] = [];
  for (const name of names) {
    // A URL or an absolute path can't be read from the pull request.
    if (!/\.bib$/i.test(name) || /^([a-z]+:|\/)/i.test(name)) {
      continue;
    }
    const path = joinPath(dirOf(docPath), name);
    if (path !== undefined) {
      out.push(path);
    }
  }
  return out;
}

// Project ----------------------------------------------------------------------------------------

/** What a Quarto document takes from the files around it. */
export interface QuartoContext {
  /** The document's path in the repository, for the files it includes. */
  path?: string;
  /** The folder of the project's `_quarto.yml`, `''` at the root; undefined outside a project. */
  projectDir?: string;
  /** The metadata of the project (`_quarto.yml`, then `_metadata.yml` files), under the front matter's. */
  project?: Record<string, unknown>;
  /** The project's `_variables.yml`, for `{{< var >}}`. */
  vars?: Record<string, unknown>;
  bibliography?: Bibliography;
  /** The text of the files that `{{< include >}}` names, by their path in the repository. */
  includes?: Map<string, string>;
  /** What the document computed in a Quarto build of this version, when one was made (see quartoRun.ts). */
  run?: QuartoRun;
}

/**
 * The run of the document being parsed, handed out in document order; undefined without one. It
 * is kept in the env, which an included file's env copies, so the include takes its values from
 * the same run.
 */
function runCursor(env: Record<string, unknown>): RunCursor | undefined {
  const run = (env.quartoContext as QuartoContext | undefined)?.run;
  if (!run) {
    return undefined;
  }
  return (env.quartoRunCursor ??= new RunCursor(run)) as RunCursor;
}

/** What an inline expression token carries: its result in the run, and what the diff compares it by. */
interface ExprMeta {
  expr: true;
  /** The document has a run: `value` is the expression's result in it, if it has one. */
  ran: boolean;
  value?: RunExpr;
  /** Set when both versions have a run: the value, so a number that changed is a change. */
  diffKey?: string;
}

/** The folder of a path in the repository, `''` at the root. */
export function dirOf(path: string): string {
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
}

/** A relative path resolved against a folder; undefined when it leaves the repository. */
export function joinPath(dir: string, rel: string): string | undefined {
  const parts = dir ? dir.split('/') : [];
  for (const p of rel.split('/')) {
    if (p === '..') {
      if (parts.pop() === undefined) {
        return undefined;
      }
    } else if (p && p !== '.') {
      parts.push(p);
    }
  }
  return parts.join('/');
}

/** The folders a project file can be in for a document: its own, then each one up to the root. */
export function parentDirs(path: string): string[] {
  const parts = dirOf(path).split('/').filter(Boolean);
  return parts.map((_p, i) => parts.slice(0, parts.length - i).join('/')).concat('');
}

/** Parses a YAML file as an object; undefined when it isn't one. */
export function readYaml(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) {
    return undefined;
  }
  try {
    const data = yaml.load(text, { schema: yaml.CORE_SCHEMA });
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Metadata merged as Quarto does: objects key by key, anything else replaced by the later value. */
export function mergeMeta(...layers: (Record<string, unknown> | undefined)[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const layer of layers) {
    for (const [k, v] of Object.entries(layer ?? {})) {
      const old = out[k];
      const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
      out[k] = isObj(old) && isObj(v) ? mergeMeta(old, v) : v;
    }
  }
  return out;
}

const INCLUDE = /\{\{<\s*include\s+("[^"]+"|'[^']+'|\S+)\s*>\}\}/g;

/**
 * The files a document includes with `{{< include path >}}`, by their path in the repository. A
 * path is relative to the document, or to the project (the repository outside one) when it starts with `/`.
 */
export function includePaths(docPath: string, text: string, projectDir?: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(INCLUDE)) {
    const path = includePath(docPath, m[1], projectDir);
    if (path !== undefined && !out.includes(path)) {
      out.push(path);
    }
  }
  return out;
}

function includePath(docPath: string, arg: string, projectDir?: string): string | undefined {
  const name = arg.replace(/^(["'])(.*)\1$/, '$2');
  return name.startsWith('/') ? joinPath(projectDir ?? '', name.slice(1)) : joinPath(dirOf(docPath), name);
}

/** Reads the entries of a BibTeX file. `@string` macros and `#` concatenation are not expanded. */
export function parseBibtex(text: string): Bibliography {
  const bib: Bibliography = new Map();
  const entry = /@(\w+)\s*\{\s*([^,\s]+)\s*,/g;
  for (let m = entry.exec(text); m; m = entry.exec(text)) {
    if (/^(comment|string|preamble)$/i.test(m[1])) {
      continue;
    }
    const fields = new Map<string, string>();
    let i = entry.lastIndex;
    // Fields: name = {value} | "value" | bare, up to the closing brace of the entry.
    const field = /\s*([\w-]+)\s*=\s*/y;
    for (;;) {
      field.lastIndex = i;
      const f = field.exec(text);
      if (!f) {
        break;
      }
      i = field.lastIndex;
      let value = '';
      if (text[i] === '{') {
        let depth = 0;
        const start = i;
        for (; i < text.length; i++) {
          if (text[i] === '{') {
            depth++;
          } else if (text[i] === '}' && --depth === 0) {
            break;
          }
        }
        value = text.slice(start + 1, i);
        i++;
      } else if (text[i] === '"') {
        const end = text.indexOf('"', i + 1);
        value = text.slice(i + 1, end < 0 ? text.length : end);
        i = end < 0 ? text.length : end + 1;
      } else {
        const bare = /[^,}\s]*/y;
        bare.lastIndex = i;
        value = bare.exec(text)![0];
        i = bare.lastIndex;
      }
      fields.set(f[1].toLowerCase(), value);
      while (i < text.length && /\s/.test(text[i])) {
        i++;
      }
      if (text[i] !== ',') {
        break;
      }
      i++;
    }
    entry.lastIndex = i;
    const rest: Record<string, string> = {};
    for (const [k, v] of fields) {
      if (k === 'url' || k === 'doi') {
        rest[k] = v.replace(/\\([_%&#])/g, '$1').trim();
      } else if (k !== 'author' && k !== 'editor') {
        rest[k] = latexText(v);
      }
    }
    const year = (fields.get('year') ?? fields.get('date') ?? '').match(/\d{4}/)?.[0] ?? 'n.d.';
    bib.set(m[2], { type: m[1].toLowerCase(), authors: bibNames(fields.get('author')), editors: bibNames(fields.get('editor')), year, fields: rest });
  }
  return bib;
}

/** Splits text where `sep` is true, outside braces. */
function splitTop(text: string, sep: (c: string) => boolean): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of text) {
    if (c === '{') {
      depth++;
    } else if (c === '}') {
      depth--;
    }
    if (depth === 0 && sep(c)) {
      out.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  out.push(cur);
  return out;
}

/**
 * The names of a BibTeX `author` or `editor` field, split on `and` outside braces, so a braced
 * name such as `{Barnes and Noble}` stays one name.
 */
function bibNames(raw: string | undefined): BibName[] {
  const words = splitTop(raw ?? '', c => /\s/.test(c)).filter(Boolean);
  const out: BibName[] = [];
  let cur: string[] = [];
  for (const w of [...words, 'and']) {
    if (w.toLowerCase() !== 'and') {
      cur.push(w);
    } else if (cur.length) {
      out.push(bibName(cur));
      cur = [];
    }
  }
  return out;
}

/** One name: `von Last, First`, `von Last, Jr, First` or `First von Last`. A braced name is one family name. */
function bibName(words: string[]): BibName {
  const parts = splitTop(words.join(' '), c => c === ',').map(p => p.trim());
  if (parts.length > 1) {
    return { family: latexText(parts[0]), given: latexText(parts[parts.length - 1]) };
  }
  // The family name starts at the first word in lower case (`van`, `de la`), or is the last word.
  let k = words.findIndex((w, i) => i < words.length - 1 && /^[a-z]/.test(w));
  if (k < 0) {
    k = words.length - 1;
  }
  return { family: latexText(words.slice(k).join(' ')), given: latexText(words.slice(0, k).join(' ')) };
}

const ACCENTS: Record<string, string> = {
  '`': '̀', "'": '́', '^': '̂', '"': '̈', '~': '̃', '=': '̄', '.': '̇',
  u: '̆', v: '̌', H: '̋', c: '̧', k: '̨', r: '̊',
};
const LATEX_LETTERS: Record<string, string> = {
  ss: 'ß', aa: 'å', AA: 'Å', ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', o: 'ø', O: 'Ø', l: 'ł', L: 'Ł', i: 'i', j: 'j',
};

/**
 * BibTeX text as it reads: accents and special letters in Unicode, dashes and escaped characters
 * as themselves, other commands and the braces that protect capitals removed.
 */
export function latexText(s: string): string {
  return s
    .replace(/\\(ss|aa|AA|ae|AE|oe|OE|o|O|l|L|i|j)(?![A-Za-z])(?:\{\}|\s)?/g, (_m, l: string) => LATEX_LETTERS[l])
    .replace(/\\([`'^"~=.])\s*(?:\{\s*([A-Za-z])\s*\}|([A-Za-z]))/g, (_m, a: string, x?: string, y?: string) => (x ?? y)! + ACCENTS[a])
    .replace(/\\([uvHckr])(?:\{\s*([A-Za-z])\s*\}|\s+([A-Za-z]))/g, (_m, a: string, x?: string, y?: string) => (x ?? y)! + ACCENTS[a])
    .replace(/\\([&%$#_])/g, '$1')
    .replace(/\\[A-Za-z]+\*?\s*/g, '')
    .replace(/---/g, '—')
    .replace(/--/g, '–')
    .replace(/~/g, ' ')
    .replace(/[{}]/g, '')
    .replace(/[ \t\r\n]+/g, ' ')
    .trim()
    .normalize('NFC');
}

/** The names of an entry in a citation: one, two joined by `and`, or the first and `et al.` */
function authorText(names: BibName[]): string {
  const f = names.map(n => n.family);
  if (f.length <= 1) {
    return f[0] ?? '';
  }
  return f.length === 2 ? `${f[0]} and ${f[1]}` : `${f[0]} et al.`;
}

/** The names that stand for an entry: its authors, or its editors when it has none. */
function entryNames(e: BibEntry): BibName[] {
  return e.authors.length ? e.authors : e.editors;
}

// Reference list ---------------------------------------------------------------------------------

/** A piece of a formatted reference: text, in italics, or a link. */
export interface RefPiece {
  text: string;
  em?: boolean;
  href?: string;
}

/** Types whose title is quoted, as a part of something larger; the others' titles are in italics. */
const QUOTED_TITLE = new Set(['article', 'inproceedings', 'conference', 'incollection', 'inbook', 'online', 'electronic', 'www', 'unpublished', 'phdthesis', 'mastersthesis', 'thesis']);

/** The names as the reference list writes them: the first one family name first, then `, and`. */
function namesText(names: BibName[]): string {
  const shown = names.length > 10 ? names.slice(0, 7) : names;
  const parts = shown.map((n, i) => (!n.given ? n.family : i === 0 ? `${n.family}, ${n.given}` : `${n.given} ${n.family}`));
  if (names.length > 10) {
    return `${parts.join(', ')}, et al.`;
  }
  if (parts.length <= 1) {
    return parts[0] ?? '';
  }
  // A comma before `and` only follows an inverted first name: "Smith, Jane, and John Doe".
  if (parts.length === 2) {
    return `${parts[0]}${shown[0].given ? ',' : ''} and ${parts[1]}`;
  }
  return `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`;
}

function ordinal(n: string): string {
  const k = Number(n);
  const end = k % 100 >= 11 && k % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[k % 10] ?? 'th';
  return `${n}${end}`;
}

/**
 * An entry of the reference list in Quarto's default style (Chicago author-date): names, year,
 * title, where it was published, and its DOI or URL. `suffix` tells apart works by the same
 * authors in the same year (2020a, 2020b). An approximation of what citeproc writes: no title
 * case, no abbreviated page ranges, and no other CSL style.
 */
export function formatReference(e: BibEntry, suffix = ''): RefPiece[] {
  const f = e.fields;
  const blocks: RefPiece[][] = [];
  const names = entryNames(e);
  const title = f.title;
  const titleBlock = (): RefPiece[] => title === undefined || title === ''
    ? []
    : QUOTED_TITLE.has(e.type)
      ? [{ text: `“${title}${/[.?!]$/.test(title) ? '' : '.'}”` }]
      : [{ text: title, em: true }];
  const year: RefPiece[] = [{ text: e.year + suffix }];
  if (names.length) {
    const ed = e.authors.length ? '' : names.length > 1 ? ', eds' : ', ed';
    blocks.push([{ text: namesText(names) + ed }], year, titleBlock());
  } else {
    blocks.push(titleBlock(), year);
  }
  const container = f.journal ?? f.journaltitle ?? f.booktitle;
  const pages = f.pages?.replace(/\s*[-–]+\s*/g, '–');
  if (container && e.type === 'article') {
    const issue = f.volume ? ` ${f.volume}${f.number ? ` (${f.number})` : ''}${pages ? `: ${pages}` : ''}` : pages ? `, ${pages}` : '';
    blocks.push([{ text: container, em: true }, ...(issue ? [{ text: issue }] : [])]);
  } else if (container) {
    blocks.push([{ text: 'In ' }, { text: container, em: true }, ...(pages ? [{ text: `, ${pages}` }] : [])]);
  }
  if (/thesis$/.test(e.type)) {
    blocks.push([{ text: `${f.type ?? (e.type === 'mastersthesis' ? 'Master’s thesis' : 'PhD diss.')}${f.school ? `, ${f.school}` : ''}` }]);
  }
  if (e.type === 'techreport' || e.type === 'report') {
    blocks.push([{ text: `${f.type ?? 'Technical report'}${f.number ? ` ${f.number}` : ''}` }]);
  }
  if (f.edition) {
    blocks.push([{ text: /^\d+$/.test(f.edition) ? `${ordinal(f.edition)} ed` : f.edition }]);
  }
  const publisher = f.publisher ?? f.institution ?? f.organization;
  const place = f.address ?? f.location;
  if (publisher || place) {
    blocks.push([{ text: place && publisher ? `${place}: ${publisher}` : (publisher ?? place)! }]);
  }
  const how = f.howpublished;
  const howUrl = how && /^https?:\/\/\S+$/.test(how) ? how : undefined;
  if (how && !howUrl) {
    blocks.push([{ text: how }]);
  }
  const doi = f.doi?.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '');
  const url = doi ? `https://doi.org/${doi}` : f.url ?? howUrl;
  if (url) {
    blocks.push([/^https?:\/\//.test(url) ? { text: url, href: url } : { text: url }]);
  }
  // Each part ends with a full stop, unless it ends with its own.
  const out: RefPiece[] = [];
  for (const b of blocks.filter(x => x.length)) {
    if (out.length) {
      out.push({ text: ' ' });
    }
    out.push(...b);
    if (!/[.?!]["”’]?$/.test(b[b.length - 1].text)) {
      out.push({ text: '.' });
    }
  }
  // Plain pieces side by side are one.
  return out.reduce<RefPiece[]>((acc, p) => {
    const last = acc[acc.length - 1];
    if (last && !last.em && !last.href && !p.em && !p.href) {
      last.text += p.text;
    } else {
      acc.push({ ...p });
    }
    return acc;
  }, []);
}

/** The reference list of a document: which entries, in what order, and the letters after their years. */
interface RefsState {
  keys: string[];
  suffix: Map<string, string>;
  /** False when the document sets `suppress-bibliography`. */
  shown: boolean;
}

/** The keys a document cites, kept in its env: an included file's env shares the set. */
function citedKeys(env: Record<string, unknown>): Set<string> {
  return (env.quartoCited ??= new Set<string>()) as Set<string>;
}

/** The keys that `nocite:` adds; `*` means every entry. */
function nocite(meta: unknown): string[] {
  const v = metaValue(meta, 'nocite');
  const text = typeof v === 'string' ? v : Array.isArray(v) ? v.filter(x => typeof x === 'string').join(' ') : '';
  return [...text.matchAll(/@(\*|[^\s,;@\]]+)/g)].map(m => m[1]);
}

/**
 * The entries of the reference list: those cited and those `nocite` names, sorted by names, year
 * and title. Works by the same authors in the same year get letters, in the order of their titles.
 */
export function referenceList(bib: Bibliography, cited: Iterable<string>, meta?: unknown): RefsState {
  const extra = nocite(meta);
  const keys = new Set([...cited, ...(extra.includes('*') ? bib.keys() : extra)].filter(k => bib.has(k)));
  const cmp = (x: string, y: string) => x.localeCompare(y, undefined, { sensitivity: 'base' });
  const sortKey = (k: string) => {
    const e = bib.get(k)!;
    const title = e.fields.title ?? '';
    return [entryNames(e).map(n => `${n.family} ${n.given}`).join(', ') || title || k, e.year, title];
  };
  const sorted = [...keys].sort((a, b) => {
    const [ka, kb] = [sortKey(a), sortKey(b)];
    return cmp(ka[0], kb[0]) || cmp(ka[1], kb[1]) || cmp(ka[2], kb[2]);
  });
  const groups = new Map<string, string[]>();
  for (const k of sorted) {
    const e = bib.get(k)!;
    const g = `${entryNames(e).map(n => n.family).join('|') || k}\u0000${e.year}`;
    groups.set(g, [...(groups.get(g) ?? []), k]);
  }
  const suffix = new Map<string, string>();
  for (const ks of groups.values()) {
    if (ks.length > 1) {
      ks.forEach((k, i) => suffix.set(k, String.fromCharCode(97 + (i % 26))));
    }
  }
  return { keys: sorted, suffix, shown: metaValue(meta, 'suppress-bibliography') !== true };
}

// Parser rules ---------------------------------------------------------------------------------

/** The meta of a `quarto_xref` token. */
interface XrefMeta {
  refs: { id: string; suppress: boolean }[];
  text?: string;
  missing?: boolean;
}

/** The meta of a `quarto_cite` token. */
interface CiteMeta {
  items: CiteItem[];
  bracket: boolean;
  text?: string;
  missing?: boolean;
  /** The id of the first cited entry in the reference list, which a click scrolls to. */
  href?: string;
}

interface CiteItem {
  prefix: string;
  suppress: boolean;
  key: string;
  suffix: string;
}

/**
 * The text of a citation, in the author-date style of Quarto's default. Without a bibliography
 * (none named, or none that could be read) a citation shows its keys.
 */
function citeText(items: CiteItem[], bracket: boolean, bib: Bibliography | undefined, suffix?: Map<string, string>): { text: string; missing: boolean } {
  let missing = false;
  const one = (it: CiteItem, inText: boolean) => {
    if (!bib) {
      return it.key;
    }
    const e = bib.get(it.key);
    if (!e) {
      missing = true;
      return `?${it.key}`;
    }
    const who = authorText(entryNames(e)) || it.key;
    const year = e.year + (suffix?.get(it.key) ?? '');
    if (it.suppress) {
      return year;
    }
    return inText ? `${who} (${year})` : `${who} ${year}`;
  };
  if (!bracket) {
    return { text: one(items[0], true), missing };
  }
  const parts = items.map(it => [it.prefix.trim(), one(it, false)].filter(Boolean).join(' ') + it.suffix.replace(/\s+$/, ''));
  return { text: `(${parts.join('; ')})`, missing };
}

function xrefKind(key: string): string | undefined {
  const m = /^([A-Za-z]+)-/.exec(key);
  return m && XREF_PREFIXES[m[1].toLowerCase()] ? m[1].toLowerCase() : undefined;
}

/** Core rule before `block`: removes the `{#eq-…}` label after a closing `$$`, which the KaTeX plugin doesn't read. */
function eqLabelsRule(s: StateCore): void {
  if (!s.src.includes('{#eq-')) {
    return;
  }
  const labels = state(s.env);
  const lines = s.src.split('\n');
  lines.forEach((line, k) => {
    const m = /^(.*\$\$)[ \t]*\{#(eq-[^}\s]+)\}[ \t]*$/.exec(line);
    if (m) {
      labels.eqLabels.set(k, m[2]);
      lines[k] = m[1];
    }
  });
  s.src = lines.join('\n');
}

/**
 * Core rule between `block` and `inline`: reads the attributes of headings, table captions,
 * images and divs, and numbers sections, tables, figures and equations in document order.
 */
function blocksRule(s: StateCore): void {
  const q = state(s.env);
  const tokens = s.tokens;
  const numbered = numberSections(s.env.frontMatter);
  const count: Record<string, number> = {};
  const next = (kind: string) => String((count[kind] = (count[kind] ?? 0) + 1));
  const register = (id: string | undefined, target: Target) => {
    if (id && !q.targets.has(id)) {
      q.targets.set(id, target);
    }
  };

  calloutHeadings(tokens);

  // Section numbers start at the highest heading level of the body, as Quarto does.
  let top = 7;
  for (const t of tokens) {
    if (t.type === 'heading_open') {
      top = Math.min(top, Number(t.tag.slice(1)));
    }
  }
  const counters: number[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const inline = tokens[i + 1]?.type === 'inline' ? tokens[i + 1] : undefined;
    if (tok.type === 'heading_open' && inline) {
      const m = TRAILING_ATTRS.exec(inline.content);
      const attrs: Attrs = m ? parseAttrs(m[1]) : { classes: [], values: {} };
      if (m) {
        inline.content = inline.content.slice(0, m.index);
      }
      if (attrs.id) {
        tok.attrSet('id', attrs.id);
      }
      let num: string | undefined;
      if (numbered && !attrs.classes.includes('unnumbered')) {
        const depth = Number(tok.tag.slice(1)) - top;
        counters.length = depth + 1;
        for (let d = 0; d < depth; d++) {
          counters[d] ??= 0;
        }
        counters[depth] = (counters[depth] ?? 0) + 1;
        num = counters.join('.');
      }
      tok.meta = { ...tok.meta, secnum: num };
      if (attrs.id?.startsWith('sec-')) {
        register(attrs.id, { prefix: XREF_PREFIXES.sec, num, title: inline.content.trim() });
      }
    } else if (tok.type === 'paragraph_open' && inline && isCaption(tokens, i, inline)) {
      let content = inline.content.replace(/^(?:Table)?:\s+/, '');
      const m = TRAILING_ATTRS.exec(content);
      const id = m ? parseAttrs(m[1]).id : undefined;
      if (m) {
        content = content.slice(0, m.index);
      }
      inline.content = content;
      tok.attrSet('class', 'tbl-cap');
      const num = id?.startsWith('tbl-') ? next('tbl') : undefined;
      tok.meta = { ...tok.meta, caption: num ? `Table ${num}` : undefined };
      if (id && num) {
        tok.attrSet('id', id);
        register(id, { prefix: XREF_PREFIXES.tbl, num });
      }
      const cell = asisCell(tokens[i - 1]);
      if (cell) {
        cell.writesTable = true;
      }
    } else if (tok.type === 'fence' && cellLanguage(tok.info)) {
      const info = cellInfo(cellLanguage(tok.info)!, tok.content, s.env.frontMatter);
      const targets = info.targets.map(t => ({ ...t, num: next(t.kind) }));
      for (const t of targets) {
        register(t.id, { prefix: XREF_PREFIXES[t.kind], num: t.num });
      }
      const cursor = runCursor(s.env);
      const run = cursor && info.code !== 'excluded' ? cursor.cell(tok.content) : undefined;
      // With a run of both versions, a cell whose outputs changed is a change, whatever its code.
      const diffKey = cursor && s.env.quartoCompare ? outputsKey(shownOutputs(info, run)) : undefined;
      const shown = cursor && run && !info.noOutput ? withPageScripts(run, cursor.scripts) : run;
      tok.meta = { ...tok.meta, cell: { ...info, targets, ...(cursor ? { ran: true } : {}), ...(shown ? { run: shown } : {}) } satisfies CellInfo, ...(diffKey ? { diffKey } : {}) };
    } else if (tok.type === 'paragraph_open' && inline && tokens[i + 2]?.type === 'paragraph_close' && INCLUDE_ALONE.test(inline.content.trim())) {
      // An include on its own line: the included file, rendered in its place.
      tok.type = 'html_block';
      tok.tag = '';
      tok.nesting = 0;
      tok.content = includeHtml(s, INCLUDE_ALONE.exec(inline.content.trim())![1], tok.map);
      tokens.splice(i + 1, 2);
    } else if (tok.type === 'math_block' && tok.map) {
      const label = q.eqLabels.get(tok.map[1] - 1);
      if (label) {
        const num = next('eq');
        tok.meta = { ...tok.meta, eqnum: num, eqid: label };
        register(label, { prefix: XREF_PREFIXES.eq, num });
      }
    } else if (tok.type === 'quarto_div_open') {
      const id = (tok.meta as { attrs: Attrs }).attrs.id;
      const kind = id ? xrefKind(id) : undefined;
      if (id && kind && kind !== 'sec') {
        register(id, { prefix: XREF_PREFIXES[kind], num: next(kind) });
      }
    } else if (tok.type === 'inline' && tok.content.includes('){#fig-')) {
      // A figure: ![caption](path){#fig-x}. Remove the attributes, which markdown-it shows as text.
      tok.content = tok.content.replace(/(!\[[^\]]*\]\([^)]*\))\{([^}]*)\}/g, (_all, image: string, text: string) => {
        const id = parseAttrs(text).id;
        if (id?.startsWith('fig-')) {
          register(id, { prefix: XREF_PREFIXES.fig, num: next('fig') });
          // The figure's paragraph carries its id, which a click on `@fig-…` scrolls to.
          const open = tokens[i - 1];
          if (open?.type === 'paragraph_open' && !open.attrGet('id')) {
            open.attrSet('id', id);
          }
        }
        return image;
      });
    }
  }
}

const INCLUDE_ALONE = /^\{\{<\s*include\s+("[^"]+"|'[^']+'|\S+)\s*>\}\}$/;

/**
 * An included file in its place, rendered by itself: its blocks lose their source lines, since
 * they are lines of another file, and the whole of it takes comments on the include's line.
 */
function includeHtml(s: StateCore, arg: string, map: [number, number] | null): string {
  const esc = s.md.utils.escapeHtml;
  const ctx = s.env.quartoContext as QuartoContext | undefined;
  const depth = (s.env.includeDepth as number | undefined) ?? 0;
  const path = ctx?.path !== undefined ? includePath(ctx.path, arg, ctx.projectDir) : undefined;
  const text = path !== undefined && depth < 3 ? ctx?.includes?.get(path) : undefined;
  const src = map ? ` data-src="${map[0]}-${Math.max(map[0], map[1] - 1)}"` : '';
  const name = esc(path ?? arg.replace(/^(["'])(.*)\1$/, '$2'));
  if (text === undefined) {
    return `<div class="qinclude missing"${src}><div class="qinclude-label">Includes <code>${name}</code>, which isn't in the repository at this commit</div></div>\n`;
  }
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  // The included file's citations go into the document's reference list: the env shares the set.
  citedKeys(s.env);
  const child = { ...s.env, quarto: undefined, quartoContext: { ...ctx, path }, includeDepth: depth + 1 };
  const html = s.md.render(blankFrontMatter(lines, readFrontMatter(lines)).join('\n'), child).replace(/ data-src="[^"]*"/g, '');
  return `<div class="qinclude"${src}><div class="qinclude-label">Included from <code>${name}</code></div>${html}</div>\n`;
}

// Code cells -------------------------------------------------------------------------------------

/** A figure or a table that a code cell makes. */
export interface CellTarget {
  id: string;
  kind: 'fig' | 'tbl';
  num: string;
  caption?: string;
}

/** A code cell as the rendered document has it. */
export interface CellInfo {
  lang: string;
  /** How its code shows: as it is, folded under a button, not at all, or the whole cell left out. */
  code: 'shown' | 'folded' | 'hidden' | 'excluded';
  /** It writes Markdown into the document (`output: asis`), such as a table. */
  asis: boolean;
  /** A Mermaid or Graphviz diagram, drawn from its source. */
  diagram: boolean;
  targets: CellTarget[];
  /** It writes Markdown and a table caption follows it: the table is what it writes. */
  writesTable?: boolean;
  /** The document doesn't show the cell's outputs (`output: false`), or its warnings (`warning: false`). */
  noOutput?: boolean;
  noWarning?: boolean;
  /** The document has a run (see quartoRun.ts), and `run` is this cell in it, when it ran. */
  ran?: boolean;
  run?: RunCell;
  /** Set by the diff: the outputs differ from the other version's, and the HTML of those it compared. */
  runChanged?: boolean;
  outputHtml?: (string | undefined)[];
}

/** The options of a code cell, from the `#|` lines at its top. Lines that aren't valid YAML give none. */
export function cellOptions(code: string): Record<string, unknown> {
  const body: string[] = [];
  for (const line of code.split('\n')) {
    const m = OPTION_LINE.exec(line);
    if (!m) {
      break;
    }
    body.push(m[1]);
  }
  return readYaml(body.join('\n')) ?? {};
}

/** The language of an executable cell, `{python}` → `python`; undefined for a raw block or a plain fence. */
export function cellLanguage(info: string): string | undefined {
  return /^\{([A-Za-z][\w-]*)[^}]*\}/.exec(info.trim())?.[1];
}

/**
 * How a code cell shows in the rendered document, from its options and the document's: `echo`,
 * `include` and `output` under `execute:`, `code-fold` as an output option. Without numbers: the
 * caller numbers the targets in document order.
 */
export function cellInfo(lang: string, code: string, meta: unknown): Omit<CellInfo, 'targets'> & { targets: Omit<CellTarget, 'num'>[] } {
  const o = cellOptions(code);
  const exec = (key: string) => o[key] ?? metaValue(meta, `execute.${key}`) ?? metaValue(meta, key);
  const diagram = DIAGRAMS.has(lang.toLowerCase());
  const fold = o['code-fold'] ?? formatOption(meta, 'code-fold');
  const code_: CellInfo['code'] = exec('include') === false
    ? 'excluded'
    : (exec('echo') ?? !diagram) === false
      ? 'hidden'
      : fold === true || fold === 'true' || fold === 'hide' ? 'folded' : 'shown';
  const asis = exec('output') === 'asis';
  const noOutput = exec('output') === false;
  const noWarning = exec('warning') === false;
  const targets: Omit<CellTarget, 'num'>[] = [];
  if (code_ !== 'excluded') {
    const label = typeof o.label === 'string' ? o.label : undefined;
    const kind = label ? /^(fig|tbl)-/.exec(label)?.[1] as 'fig' | 'tbl' | undefined : undefined;
    if (label && kind) {
      const cap = o[`${kind}-cap`];
      targets.push({ id: label, kind, caption: typeof cap === 'string' ? cap : undefined });
    }
    // A cell that writes Markdown can write a table or a figure with its id, `{#tbl-x}`; in an
    // f-string the braces are doubled.
    if (asis) {
      for (const m of code.matchAll(/\{\{?#((fig|tbl)-[\w-]+)\}?\}/g)) {
        if (!targets.some(t => t.id === m[1])) {
          targets.push({ id: m[1], kind: m[2] as 'fig' | 'tbl' });
        }
      }
    }
  }
  return { lang, code: code_, asis, diagram, targets, ...(noOutput ? { noOutput } : {}), ...(noWarning ? { noWarning } : {}) };
}

/** The outputs of a cell's run that the rendered document shows. */
export function shownOutputs(cell: Pick<CellInfo, 'code' | 'noOutput' | 'noWarning'>, run: RunCell | undefined): RunOutput[] {
  if (!run || cell.noOutput || cell.code === 'excluded') {
    return [];
  }
  // An output of scripts alone (Plotly's set-up before its first figure) shows nothing. The
  // interactive outputs after it get its scripts (see withPageScripts).
  return run.outputs.filter(o => !(cell.noWarning && o.kind === 'stream' && o.name === 'stderr') && !(o.kind === 'html' && scriptsOnly(o.html)));
}

/**
 * A cell's run with each interactive output given the scripts that the outputs before it load by
 * URL. Every output is a frame of its own here, so a figure that uses the plotly.js an earlier
 * figure loaded would otherwise draw nothing.
 */
function withPageScripts(run: RunCell, scripts: PageScripts): RunCell {
  return { ...run, outputs: run.outputs.map(o => (o.kind === 'html' && needsFrame(o.html) ? { ...o, html: scripts.add(o.html) } : o)) };
}

/** HTML of one output of a cell's run. Rendered Markdown loses its source lines: they are the output's, not the file's. */
function outputHtml(md: MarkdownIt, o: RunOutput, asis: boolean): string {
  const esc = md.utils.escapeHtml;
  const markdown = (text: string) => `<div class="qout-md">${md.render(text, {}).replace(/ data-src="[^"]*"/g, '')}</div>`;
  switch (o.kind) {
    case 'markdown':
      return markdown(o.text);
    case 'image':
      return `<img class="qout-img" alt="" src="${o.mime === 'image/svg+xml' ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(o.data)}` : `data:${esc(o.mime)};base64,${esc(o.data)}`}">`;
    case 'html':
      // The page runs no script of a document. An output that draws itself with scripts goes
      // into a sandboxed frame, which the page makes from the HTML it finds here (URI-encoded, as
      // the page's sanitizer drops an attribute with `-->` in it).
      return needsFrame(o.html)
        ? `<div class="qout-frame" data-frame="${encodeURIComponent(o.html)}"><div class="qfig-ph">Interactive output</div></div>`
        : `<div class="qout-html html-output">${o.html}</div>`;
    case 'stream':
      // What a cell prints with `output: asis` is Markdown of the document.
      return asis && o.name !== 'stderr' ? markdown(o.text) : `<pre class="qout-text${o.name === 'stderr' ? ' stderr' : ''}">${esc(o.text.replace(/\n$/, ''))}</pre>`;
    case 'error':
      return `<pre class="qout-text error">${esc(o.text)}</pre>`;
    default:
      return `<pre class="qout-text">${esc(o.text)}</pre>`;
  }
}

/** An inline expression, `` `{python} x` ``: its language, its code, and a short form to show. */
export function inlineExpr(code: string): { lang: string; expr: string; short: string } | undefined {
  const m = /^\{([A-Za-z][\w-]*)\}\s+(\S[\s\S]*)$/.exec(code);
  if (!m) {
    return undefined;
  }
  const expr = m[2].trim();
  // An f-string that is one placeholder, `f"{x:.2f}"`, shows as the expression in it, without the
  // conversion and the format spec, which close no bracket.
  const f = /^f(["'])\{([^{}]+)\}\1$/.exec(expr);
  const short = f ? f[2].replace(/(?:![rsa])?(?::[^'"\])}]*)?$/, '').trim() || f[2] : expr;
  return { lang: m[1], expr, short: short.length > 48 ? `${short.slice(0, 47)}…` : short };
}

/**
 * HTML of a code cell: its code, folded away when the document doesn't show it, and a place for
 * each figure or table it makes, with its number and caption. `pre` is the highlighted code. The
 * code is open when it is marked as changed, so a change is never folded away.
 */
export function cellHtml(md: MarkdownIt, tok: Token, pre: string, env: Record<string, unknown>): string {
  const esc = md.utils.escapeHtml;
  const cell = (tok.meta as { cell?: CellInfo } | null)?.cell;
  const label = fenceLabel(tok.info, esc);
  if (!cell) {
    return `<div class="qcell${tok.info.trim().startsWith('{=') ? ' raw' : ''}">${label}${pre}</div>\n`;
  }
  const caption = (t: CellTarget) => {
    const name = `${t.kind === 'fig' ? 'Figure' : 'Table'} ${t.num}`;
    // Without a caption, the id says which one it is.
    return t.caption ? `<span class="cap-label">${name}:</span> ${md.renderInline(t.caption, env)}` : `<span class="cap-label">${name}</span> <code class="qfig-id">${esc(t.id)}</code>`;
  };
  const target = (t: CellTarget, inner: string) => `<figure class="qfig" id="${esc(t.id)}">${inner}<figcaption>${caption(t)}</figcaption></figure>`;
  const lines = tok.content.replace(/\n$/, '').split('\n').length;
  const lang = esc(cell.lang);
  if (cell.diagram && cell.code !== 'excluded') {
    // The diagram's source stays in view, as its lines take comments: the review page draws a
    // Mermaid diagram below it, while Graphviz is drawn only when the document is rendered.
    const head = `<div class="cell-label">${lang} diagram${cell.lang.toLowerCase() === 'mermaid' ? '' : ' · drawn when the document is rendered'}</div>`;
    const [t, ...rest] = cell.targets;
    return `<div class="qcell diagram">${head}${t ? target(t, pre) : `<figure class="qfig">${pre}</figure>`}${rest.map(x => target(x, '')).join('')}</div>\n`;
  }
  const made = cell.ran ? ranHtml(md, cell, target) : cell.targets.map(t => target(t, `<div class="qfig-ph">${t.kind === 'fig' ? 'Figure' : 'Table'} made by this cell when the document is rendered</div>`));
  if (!cell.ran && cell.asis && !cell.targets.length) {
    made.push(`<div class="qfig-ph">${cell.writesTable ? 'Table made by this cell when the document is rendered' : 'Writes Markdown into the document when it is rendered'}</div>`);
  }
  if (cell.code === 'shown') {
    return `<div class="qcell">${label}${pre}${made.join('')}</div>\n`;
  }
  const note = { folded: 'folded in the document', hidden: 'not shown in the document', excluded: 'left out of the document' }[cell.code];
  const open = /\bmd-(changed|added|removed)\b/.test(pre) ? ' open' : '';
  const summary = `<summary class="cell-label">${lang} · ${lines} line${lines === 1 ? '' : 's'} · ${note}</summary>`;
  return `<div class="qcell code-${cell.code}"><details class="qcode"${open}>${summary}${pre}</details>${made.join('')}</div>\n`;
}

/**
 * What a cell made in the document's run, in place of the placeholders: its outputs, under the
 * number and caption of its figure or table when it has one. Markdown a cell writes brings its
 * own captions, so it is shown as it is.
 */
function ranHtml(md: MarkdownIt, cell: CellInfo, target: (t: CellTarget, inner: string) => string): string[] {
  const outputs = shownOutputs(cell, cell.run);
  const changed = cell.runChanged ? ' md-changed' : '';
  const body = outputs.map((o, i) => cell.outputHtml?.[i] ?? outputHtml(md, o, cell.asis)).join('');
  const [first, ...rest] = cell.targets;
  if (!outputs.length) {
    // A labelled cell keeps its place, which a reference scrolls to, and says why it is empty.
    const why = !cell.run ? 'Not in the Quarto build of this version' : 'No output in the Quarto build';
    return cell.targets.map(t => target(t, `<div class="qfig-ph">${why}</div>`));
  }
  if (!first || cell.asis) {
    return [`<div class="qout${changed}"${first ? ` id="${md.utils.escapeHtml(first.id)}"` : ''}>${body}</div>`];
  }
  return [target(first, `<div class="qout${changed}">${body}</div>`), ...rest.map(t => target(t, ''))];
}

/** A paragraph that starts with `: ` or `Table: ` right before or after a table is its caption. */
function isCaption(tokens: Token[], open: number, inline: Token): boolean {
  if (!/^(?:Table)?:\s/.test(inline.content)) {
    return false;
  }
  return tokens[open - 1]?.type === 'table_close' || tokens[open + 3]?.type === 'table_open' || !!asisCell(tokens[open - 1]);
}

/** A cell that writes Markdown: the caption right after it is that of the table it writes. */
function asisCell(tok: Token | undefined): CellInfo | undefined {
  const cell = tok?.type === 'fence' ? (tok.meta as { cell?: CellInfo } | null)?.cell : undefined;
  return cell?.asis ? cell : undefined;
}

/**
 * Core rule after `inline`: resolves cross-references and citations to their text, and inline
 * expressions to their values when the document has a run.
 */
function resolveRule(s: StateCore): void {
  const q = state(s.env);
  const bib = s.env.bibliography as Bibliography | undefined;
  // Not for a piece rendered by itself (a title, a caption): Quarto computes only the body's.
  const cursor = s.inlineMode ? undefined : runCursor(s.env);
  const refs = bib ? citations(s, bib) : undefined;
  for (const tok of s.tokens) {
    if (tok.type !== 'inline') {
      continue;
    }
    for (const child of tok.children ?? []) {
      if (child.type === 'quarto_xref') {
        const meta = child.meta as XrefMeta;
        meta.text = meta.refs
          .map(({ id, suppress }) => {
            const t = q.targets.get(id);
            if (!t) {
              meta.missing = true;
              return `?@${id}`;
            }
            if (t.num === undefined) {
              return t.title ?? id;
            }
            return suppress ? t.num : `${t.prefix} ${t.num}`;
          })
          .join('; ');
      } else if (child.type === 'quarto_cite') {
        const meta = child.meta as CiteMeta;
        const r = citeText(meta.items, meta.bracket, bib, refs?.suffix);
        meta.text = r.text;
        meta.missing = r.missing;
        const first = meta.items.find(it => bib?.has(it.key));
        meta.href = refs?.shown && first ? `ref-${first.key}` : undefined;
      } else if (child.type === 'quarto_shortcode') {
        // Resolved here, not when rendered: the diff renders a changed paragraph without the env.
        child.meta = { html: shortcodeHtml(child.content, s.env, s.md.utils.escapeHtml) };
      } else if (child.type === 'code_inline') {
        const e = inlineExpr(child.content);
        if (e) {
          const value = cursor?.expr(e.expr);
          const diffKey = cursor && s.env.quartoCompare ? `=${value?.text ?? ''}` : undefined;
          child.meta = { expr: true, ran: !!cursor, ...(value ? { value } : {}), ...(diffKey !== undefined ? { diffKey } : {}) } satisfies ExprMeta;
        }
      }
    }
  }
}

/**
 * Adds the keys a parse cites to the document's, and works out its reference list, which the
 * citations need for their letters (2020a). The body's list is kept in the env: a piece rendered
 * by itself later (a caption) uses it, and `refsRule` writes it out.
 */
function citations(s: StateCore, bib: Bibliography): RefsState {
  const cited = citedKeys(s.env);
  for (const tok of s.tokens) {
    for (const child of tok.type === 'inline' ? tok.children ?? [] : []) {
      if (child.type === 'quarto_cite') {
        for (const it of (child.meta as CiteMeta).items) {
          cited.add(it.key);
        }
      }
    }
  }
  if (s.inlineMode && s.env.quartoRefs) {
    return s.env.quartoRefs as RefsState;
  }
  const refs = referenceList(bib, cited, s.env.frontMatter);
  if (!s.inlineMode) {
    s.env.quartoRefs = refs;
  }
  return refs;
}

/**
 * Core rule after `quarto_resolve`: the reference list, as paragraphs the diff lines up like the
 * document's own, so an entry added or changed is marked. It goes in the `#refs` div, or under a
 * References heading at the end, as Quarto puts it. The entries have no source lines, so they
 * take no comments. Not for an included file: the document's list has its citations.
 */
function refsRule(s: StateCore): void {
  const refs = s.env.quartoRefs as RefsState | undefined;
  const bib = s.env.bibliography as Bibliography | undefined;
  if (s.inlineMode || ((s.env.includeDepth as number | undefined) ?? 0) > 0 || !refs || !bib) {
    return;
  }
  const tokens = s.tokens;
  const open = tokens.findIndex(t => t.type === 'quarto_div_open' && (t.meta as { attrs: Attrs }).attrs.id === 'refs');
  const count = refs.shown ? refs.keys.length : -1;
  const entries = refs.shown ? refs.keys.flatMap(k => entryTokens(s, k, formatReference(bib.get(k)!, refs.suffix.get(k)))) : [];
  if (open >= 0) {
    tokens[open].meta = { ...tokens[open].meta, refCount: count };
    let depth = 0;
    for (let i = open; i < tokens.length; i++) {
      if (tokens[i].type === 'quarto_div_open') {
        depth++;
      } else if (tokens[i].type === 'quarto_div_close' && --depth === 0) {
        tokens.splice(i, 0, ...entries);
        break;
      }
    }
    return;
  }
  if (!entries.length) {
    return;
  }
  const title = metaValue(s.env.frontMatter, 'reference-section-title');
  const block = (type: string, tag: string, nesting: 1 | 0 | -1) => {
    const t = new s.Token(type, tag, nesting);
    t.block = true;
    return t;
  };
  const divOpen = block('quarto_div_open', 'div', 1);
  divOpen.meta = { attrs: { id: 'refs', classes: [], values: {} } satisfies Attrs, refCount: count };
  tokens.push(
    block('heading_open', 'h2', 1),
    inlineToken(s, [{ text: typeof title === 'string' && title.trim() ? title.trim() : 'References' }]),
    block('heading_close', 'h2', -1),
    divOpen,
    ...entries,
    block('quarto_div_close', 'div', -1),
  );
}

/** A paragraph of the reference list, `ref-key`, which a citation links to. */
function entryTokens(s: StateCore, key: string, pieces: RefPiece[]): Token[] {
  const open = new s.Token('paragraph_open', 'p', 1);
  open.block = true;
  open.attrSet('id', `ref-${key}`);
  open.attrSet('class', 'csl-entry');
  const close = new s.Token('paragraph_close', 'p', -1);
  close.block = true;
  return [open, inlineToken(s, pieces), close];
}

/** An inline token made of the pieces, not parsed: a title can have `*` or `_` in it. */
function inlineToken(s: StateCore, pieces: RefPiece[]): Token {
  const inline = new s.Token('inline', '', 0);
  inline.content = pieces.map(p => p.text).join('');
  inline.children = [];
  for (const p of pieces) {
    const text = new s.Token('text', '', 0);
    text.content = p.text;
    if (p.em) {
      inline.children.push(new s.Token('em_open', 'em', 1), text, new s.Token('em_close', 'em', -1));
    } else if (p.href) {
      const a = new s.Token('link_open', 'a', 1);
      a.attrSet('href', p.href);
      inline.children.push(a, text, new s.Token('link_close', 'a', -1));
    } else {
      inline.children.push(text);
    }
  }
  return inline;
}

/** Reads one citation item: `prefix @key suffix` or `prefix -@key suffix`. */
function citeItem(text: string): CiteItem | undefined {
  const at = /(^|[\s(])(-?)@/.exec(text);
  if (!at) {
    return undefined;
  }
  KEY.lastIndex = at.index + at[1].length + at[2].length + 1;
  const key = KEY.exec(text);
  if (!key) {
    return undefined;
  }
  return { prefix: text.slice(0, at.index + at[1].length), suppress: at[2] === '-', key: key[0], suffix: text.slice(KEY.lastIndex) };
}

/** Inline rule: `[@key; see @other, p. 3]`, `[@sec-x]`. Runs before `link`. */
function bracketRule(s: StateInline, silent: boolean): boolean {
  if (s.src.charCodeAt(s.pos) !== 0x5b /* [ */ || (s.linkLevel ?? 0) > 0) {
    return false;
  }
  const end = s.src.indexOf(']', s.pos);
  if (end < 0) {
    return false;
  }
  const body = s.src.slice(s.pos + 1, end);
  if (!body.includes('@') || body.includes('[')) {
    return false;
  }
  // `[text](url)` and `[text][ref]` are links.
  const after = s.src.charCodeAt(end + 1);
  if (after === 0x28 /* ( */ || after === 0x5b /* [ */) {
    return false;
  }
  const items: CiteItem[] = [];
  for (const part of body.split(';')) {
    const item = citeItem(part);
    if (!item) {
      return false;
    }
    items.push(item);
  }
  if (!silent) {
    const raw = s.src.slice(s.pos, end + 1);
    if (items.every(it => xrefKind(it.key))) {
      pushXref(s, items.map(it => ({ id: it.key, suppress: it.suppress })));
    } else {
      pushCite(s, items, true, raw);
    }
  }
  s.pos = end + 1;
  return true;
}

/** Inline rule: `@key`, `-@key`, `@sec-x`, `@Sec-x`. Not inside a word, so an e-mail address is text. */
function atRule(s: StateInline, silent: boolean): boolean {
  let pos = s.pos;
  const c = s.src.charCodeAt(pos);
  // Not inside the text of a link.
  if ((c !== 0x40 /* @ */ && c !== 0x2d /* - */) || (s.linkLevel ?? 0) > 0) {
    return false;
  }
  const suppress = c === 0x2d;
  if (suppress) {
    if (s.src.charCodeAt(pos + 1) !== 0x40) {
      return false;
    }
    pos++;
  }
  const before = s.pos > 0 ? s.src[s.pos - 1] : '';
  if (/[\p{L}\p{N}_\\]/u.test(before)) {
    return false;
  }
  KEY.lastIndex = pos + 1;
  const key = KEY.exec(s.src);
  if (!key) {
    return false;
  }
  if (!silent) {
    const raw = s.src.slice(s.pos, KEY.lastIndex);
    if (xrefKind(key[0])) {
      pushXref(s, [{ id: key[0], suppress }]);
    } else {
      pushCite(s, [{ prefix: '', suppress, key: key[0], suffix: '' }], false, raw);
    }
  }
  s.pos = KEY.lastIndex;
  return true;
}

function pushXref(s: StateInline, refs: { id: string; suppress: boolean }[]): void {
  // Quarto writes ids as given, but `@Sec-x` points to `sec-x`.
  const norm = refs.map(r => ({ ...r, id: r.id.replace(/^[A-Z][a-z]*-/, p => p.toLowerCase()) }));
  const tok = s.push('quarto_xref', '', 0);
  // The content is what the diff compares: the ids, not the numbers they show.
  tok.content = norm.map(r => (r.suppress ? '-' : '') + r.id).join(';');
  tok.meta = { refs: norm } satisfies XrefMeta;
}

function pushCite(s: StateInline, items: CiteItem[], bracket: boolean, raw: string): void {
  const tok = s.push('quarto_cite', '', 0);
  tok.content = raw;
  tok.meta = { items, bracket } satisfies CiteMeta;
}

/** Inline rule: a shortcode, `{{< name args >}}`, shown as it is written. */
function shortcodeRule(s: StateInline, silent: boolean): boolean {
  if (!s.src.startsWith('{{<', s.pos)) {
    return false;
  }
  const end = s.src.indexOf('>}}', s.pos + 3);
  if (end < 0) {
    return false;
  }
  if (!silent) {
    s.push('quarto_shortcode', '', 0).content = s.src.slice(s.pos, end + 3);
  }
  s.pos = end + 3;
  return true;
}

/** The words of a shortcode, `{{< name a "b c" >}}` → `['name', 'a', 'b c']`. */
export function shortcodeArgs(raw: string): string[] {
  const body = /^\{\{<\s*([\s\S]*?)\s*>\}\}$/.exec(raw)?.[1] ?? '';
  return [...body.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(m => m[1] ?? m[2] ?? m[3]);
}

/**
 * What a shortcode shows: a value from the metadata or `_variables.yml`, a key, a page break, or
 * the shortcode as written when it is filled in only by Quarto (`env`, `lipsum`, extensions).
 */
function shortcodeHtml(raw: string, env: Record<string, unknown>, esc: (s: string) => string): string {
  const [name, ...args] = shortcodeArgs(raw);
  const chip = (title?: string, missing = false) =>
    `<code class="shortcode${missing ? ' missing' : ''}"${title ? ` title="${esc(title)}"` : ''}>${esc(raw)}</code>`;
  const value = (v: unknown, title: string) =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
      ? `<span class="shortcode-value" title="${esc(`${raw} · ${title}`)}">${esc(String(v))}</span>`
      : chip(`Not found: ${title}`, true);
  if (name === 'meta' && args[0]) {
    return value(metaValue(env.frontMatter, args[0]), 'from the front matter and the project');
  }
  if (name === 'var' && args[0]) {
    return value(metaValue((env.quartoContext as QuartoContext | undefined)?.vars, args[0]), 'from _variables.yml');
  }
  if (name === 'pagebreak') {
    return '<span class="pagebreak">page break</span>';
  }
  if (name === 'kbd' && args.length) {
    return args.filter(a => !a.includes('=')).map(k => `<kbd>${esc(k)}</kbd>`).join(' ') || chip();
  }
  if (name === 'video' && args[0] && /^https?:\/\//.test(args[0])) {
    return `<a class="shortcode-video" href="${esc(args[0])}">Video: ${esc(args[0])}</a>`;
  }
  if (name === 'include') {
    return chip('An include inside a paragraph: Quarto puts the file here when it renders the document');
  }
  return chip('Filled in by Quarto when it renders the document');
}

/** Block rule: a fenced div, `::: {.callout-note}` … `:::`. Divs nest. */
function divRule(s: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  if (s.sCount[startLine] - s.blkIndent >= 4) {
    return false;
  }
  const lineText = (n: number) => s.src.slice(s.bMarks[n] + s.tShift[n], s.eMarks[n]);
  const open = /^(:{3,})\s*(.*?)\s*:*\s*$/.exec(lineText(startLine));
  if (!open || !open[2]) {
    return false;
  }
  if (silent) {
    return true;
  }

  let depth = 0;
  let close = startLine + 1;
  let found = false;
  for (; close < endLine; close++) {
    // A line with less indent than the div ends it, as for other containers.
    if (s.bMarks[close] + s.tShift[close] < s.eMarks[close] && s.sCount[close] < s.blkIndent) {
      break;
    }
    const text = lineText(close);
    if (/^:{3,}\s*$/.test(text)) {
      if (depth === 0) {
        found = true;
        break;
      }
      depth--;
    } else if (/^:{3,}\s*\S/.test(text)) {
      depth++;
    }
  }

  const info = open[2].replace(/^\{(.*)\}$/, '$1');
  const oldParent = s.parentType;
  const oldMax = s.lineMax;
  s.parentType = 'quarto_div' as typeof s.parentType;
  s.lineMax = close;
  const tokOpen = s.push('quarto_div_open', 'div', 1);
  tokOpen.markup = open[1];
  tokOpen.info = info;
  tokOpen.block = true;
  tokOpen.map = [startLine, close + (found ? 1 : 0)];
  tokOpen.meta = { attrs: parseAttrs(info) };
  s.md.block.tokenize(s, startLine + 1, close);
  const tokClose = s.push('quarto_div_close', 'div', -1);
  tokClose.markup = open[1];
  tokClose.block = true;
  s.parentType = oldParent;
  s.lineMax = oldMax;
  s.line = close + (found ? 1 : 0);
  return true;
}

/**
 * A heading that opens a callout without a `title` is the callout's title, as in Quarto. It is
 * taken out of the body, so it is not a section and gets no section number.
 */
function calloutHeadings(tokens: Token[]): void {
  for (let i = 0; i < tokens.length - 3; i++) {
    const tok = tokens[i];
    const head = tokens[i + 1];
    const inline = tokens[i + 2];
    if (tok.type !== 'quarto_div_open' || head.type !== 'heading_open' || inline.type !== 'inline') {
      continue;
    }
    const attrs = (tok.meta as { attrs: Attrs }).attrs;
    if (divKind(tok).kind !== 'callout' || attrs.values.title !== undefined) {
      continue;
    }
    const m = TRAILING_ATTRS.exec(inline.content);
    attrs.values.title = (m ? inline.content.slice(0, m.index) : inline.content).trim();
    tokens.splice(i + 1, 3);
  }
}

/** How a fenced div shows: a callout box, the generated reference list, or only its content. */
function divKind(tok: Token): { kind: 'callout'; type: string; title: string } | { kind: 'refs' } | { kind: 'plain' } {
  const attrs = (tok.meta as { attrs: Attrs }).attrs;
  if (attrs.id === 'refs') {
    return { kind: 'refs' };
  }
  for (const c of attrs.classes) {
    const m = /^callout-(\w+)$/.exec(c);
    if (m && CALLOUTS.has(m[1])) {
      return { kind: 'callout', type: m[1], title: attrs.values.title ?? m[1][0].toUpperCase() + m[1].slice(1) };
    }
  }
  return { kind: 'plain' };
}

/**
 * What a layout or conditional div does in the rendered document, said above its content, which
 * the review page shows all of: tabs, content for some formats only, the margin, wider columns.
 */
export function divNote(attrs: Attrs): string | undefined {
  const c = new Set(attrs.classes);
  const v = attrs.values;
  if (c.has('panel-tabset')) {
    return 'Tabs: each heading below is a tab';
  }
  for (const [cls, shown] of [['content-visible', true], ['content-hidden', false]] as const) {
    if (!c.has(cls)) {
      continue;
    }
    const when = v['when-format'] ?? v['when-profile'] ?? v['when-meta'];
    const unless = v['unless-format'] ?? v['unless-profile'] ?? v['unless-meta'];
    const what = v['when-meta'] || v['unless-meta'] ? 'when' : v['when-profile'] || v['unless-profile'] ? 'in profile' : 'in';
    const out = v['when-format'] || v['unless-format'] ? ' output' : '';
    if (when) {
      return `${shown ? 'Only' : 'Not'} ${what} ${when}${out}`;
    }
    if (unless) {
      return `${shown ? 'Not' : 'Only'} ${what} ${unless}${out}`;
    }
    return shown ? undefined : 'Hidden in the document';
  }
  if (c.has('hidden')) {
    return 'Hidden in the document';
  }
  if (c.has('column-margin') || c.has('aside')) {
    return 'In the margin';
  }
  const column = attrs.classes.find(x => /^column-(page|screen|body)/.test(x));
  if (column) {
    return `Wider than the text (${column})`;
  }
  if (c.has('notes')) {
    return 'Speaker notes';
  }
  return undefined;
}

/** A div's layout as an inline style: `.column width="40%"`, `layout-ncol=2`. Only plain values are kept. */
function divStyle(attrs: Attrs): string | undefined {
  const width = attrs.values.width;
  if (attrs.classes.includes('column') && width && /^\d+(\.\d+)?(%|px|em)$/.test(width)) {
    return `flex: 0 1 ${width}`;
  }
  const n = Number(attrs.values['layout-ncol']);
  if (Number.isInteger(n) && n > 1 && n <= 6) {
    return `display: grid; grid-template-columns: repeat(${n}, minmax(0, 1fr)); gap: 12px`;
  }
  return undefined;
}

/** The label of a code cell or a raw block, for example `python` or `raw latex`; empty for a plain fence. */
export function fenceLabel(info: string, esc: (s: string) => string): string {
  const m = /^\{(=?)([\w.+-]+)[^}]*\}/.exec(info.trim());
  return m ? `<div class="cell-label">${m[1] ? 'raw ' : ''}${esc(m[2])}</div>` : '';
}

/** The language of a fence, without the braces of a Quarto cell: `{python}` → `python`. */
export function fenceLanguage(info: string): string {
  return /^\{?=?([\w.+-]+)/.exec(info.trim())?.[1] ?? '';
}

/** The section number of a heading or the label of a table caption, shown before its text but not compared. */
function blockPrefix(tok: Token | undefined): string {
  const meta = tok?.meta as { secnum?: string; caption?: string } | undefined;
  if (meta?.secnum) {
    return `<span class="secnum">${meta.secnum}</span> `;
  }
  return meta?.caption ? `<span class="cap-label">${meta.caption}:</span> ` : '';
}

/** Adds the Quarto rules to a parser. */
export function quartoPlugin(md: MarkdownIt): void {
  md.core.ruler.before('block', 'quarto_eq_labels', eqLabelsRule);
  md.core.ruler.after('block', 'quarto_blocks', blocksRule);
  md.core.ruler.after('inline', 'quarto_resolve', resolveRule);
  md.core.ruler.after('quarto_resolve', 'quarto_refs', refsRule);
  md.block.ruler.before('fence', 'quarto_div', divRule, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
  md.inline.ruler.before('link', 'quarto_bracket', bracketRule);
  md.inline.ruler.before('link', 'quarto_at', atRule);
  md.inline.ruler.before('link', 'quarto_shortcode', shortcodeRule);

  const esc = md.utils.escapeHtml;
  const r = md.renderer.rules;
  r.quarto_xref = (tokens, idx) => xrefHtml(tokens[idx], esc);
  r.quarto_cite = (tokens, idx) => {
    const tok = tokens[idx];
    const meta = tok.meta as CiteMeta;
    const cls = meta.missing ? 'cite missing' : 'cite';
    const text = esc(meta.text ?? tok.content);
    return meta.href
      ? `<a class="${cls}" href="#${esc(meta.href)}" title="${esc(tok.content)}">${text}</a>`
      : `<span class="${cls}" title="${esc(tok.content)}">${text}</span>`;
  };
  r.quarto_shortcode = (tokens, idx) => (tokens[idx].meta as { html?: string } | null)?.html ?? `<code class="shortcode">${esc(tokens[idx].content)}</code>`;
  // An inline expression shows what it computes, not as code in the middle of a sentence.
  const codeInline = r.code_inline!;
  r.code_inline = (tokens, idx, options, env, self) => {
    const e = inlineExpr(tokens[idx].content);
    if (!e) {
      return codeInline(tokens, idx, options, env, self);
    }
    const meta = tokens[idx].meta as ExprMeta | null;
    const value = meta?.value;
    if (value?.text !== undefined) {
      // The value reads as text of the sentence; the expression is a hover away.
      return `<span class="qval" title="${esc(`${e.lang}: ${e.expr}`)}">${value.markdown ? md.renderInline(value.text, {}) : esc(value.text)}</span>`;
    }
    const why = meta?.ran ? (value ? 'Failed in the Quarto build' : 'Not in the Quarto build of this version') : 'Computed when the document is rendered';
    return `<code class="qexpr${meta?.ran ? ' missing' : ''}" title="${esc(`${why} · ${e.lang}: ${e.expr}`)}">${esc(e.short)}</code>`;
  };
  // Every div gets `qdiv`, so the review page looks into it for blocks to comment on, as it does
  // for a quote. The div's own lines are its `:::` fences, which have nothing to comment on.
  r.quarto_div_open = (tokens, idx) => {
    const tok = tokens[idx];
    const d = divKind(tok);
    if (d.kind === 'callout') {
      return `<div class="qdiv callout callout-${d.type}"><div class="callout-title">${esc(d.title)}</div>\n`;
    }
    if (d.kind === 'refs') {
      // The entries follow (refsRule); without them, say why the list is empty.
      const count = (tok.meta as { refCount?: number }).refCount;
      const note = count === undefined
        ? 'References: the list Quarto makes from the citations, from a bibliography this page couldn’t read.'
        : count < 0 ? 'References: not shown, as the document sets suppress-bibliography.' : count === 0 ? 'References: nothing is cited.' : '';
      return `<div id="refs" class="qdiv quarto-refs">${note ? `<div class="quarto-refs-note">${note}</div>` : ''}\n`;
    }
    const attrs = (tok.meta as { attrs: Attrs }).attrs;
    const note = divNote(attrs);
    const style = divStyle(attrs);
    return `<div${attrs.id ? ` id="${esc(attrs.id)}"` : ''} class="${esc(['qdiv', ...attrs.classes].join(' '))}"${style ? ` style="${esc(style)}"` : ''}>`
      + `${note ? `<div class="qdiv-label">${esc(note)}</div>` : ''}\n`;
  };
  r.quarto_div_close = () => '</div>\n';

  const fence = r.fence!;
  r.fence = (tokens, idx, options, env, self) => {
    const tok = tokens[idx];
    const label = fenceLabel(tok.info, esc);
    if (!label) {
      return fence(tokens, idx, options, env, self);
    }
    // Show a cell as code in its language, without the braces and the options.
    const info = tok.info;
    tok.info = fenceLanguage(info);
    const html = fence(tokens, idx, options, env, self);
    tok.info = info;
    return cellHtml(md, tok, html, env);
  };

  for (const type of ['heading_open', 'paragraph_open']) {
    const open: RendererRule = r[type] ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
    r[type] = (tokens, idx, options, env, self) => open(tokens, idx, options, env, self) + blockPrefix(tokens[idx]);
  }

  const math = r.math_block;
  if (math) {
    r.math_block = (tokens, idx, options, env, self) => {
      const html = math(tokens, idx, options, env, self);
      const meta = tokens[idx].meta as { eqnum?: string; eqid?: string } | undefined;
      const n = meta?.eqnum;
      // The id is what a click on `@eq-…` scrolls to.
      return n ? `<div class="eq"${meta.eqid ? ` id="${esc(meta.eqid)}"` : ''}>${html}<span class="eqnum">(${n})</span></div>\n` : html;
    };
  }
}

function xrefHtml(tok: Token, esc: (s: string) => string): string {
  const meta = tok.meta as XrefMeta;
  return `<a class="${meta.missing ? 'xref missing' : 'xref'}" href="#${esc(meta.refs[0].id)}">${esc(meta.text ?? tok.content)}</a>`;
}
