/**
 * pocket-graph grounding: is an AI's claim really on the source text? Code, not AI. Pure.
 * (Moved from the app's reader grounding, docs/design.md §7b; the app's reader re-exports these.)
 *
 * Matching is forgiving the way a scan or photo needs: case, accents, spaces and punctuation are ignored, and
 * the usual text-recognition swaps (O/0, l/I/|/1, S/5, "rn"/m) count as the same. A quote may differ by a
 * few characters (about 15%). Numbers are compared as numbers ("7.40" = "7.4", "1,200" = "1200") and must
 * stand alone ("7.4" is not found inside "17.4").
 */

/* ------------------------------ folding: text → comparable text ------------------------------ */

const ONE: Record<string, string> = { o: '0', l: '1', i: '1', '|': '1', '!': '1', s: '5' };

/** Fold text for comparing, keeping a map from each folded character back to its offset in `s`. */
export function fold(s: string): { t: string; map: number[] } {
  const src = String(s ?? '');
  let t = '';
  const map: number[] = [];
  for (let i = 0; i < src.length; i++) {
    let ch = src[i].toLowerCase();
    // Accents off ("é" → "e") without losing the offset.
    const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
    ch = base.length === 1 ? base : ch;
    if (ch === 'r' && src[i + 1]?.toLowerCase() === 'n') {
      t += 'm';
      map.push(i);
      i++;
      continue;
    }
    if (/[a-z0-9]/.test(ch)) {
      t += ONE[ch] ?? ch;
      map.push(i);
    } else if (ch === '.' || ch === '%' || ch === '<' || ch === '>' || ch === '/') {
      t += ch;
      map.push(i);
    }
    // Everything else (spaces, commas, colons, dashes, brackets) is left out: scans add and drop them freely.
  }
  return { t, map };
}

/** Lower case, accents off: for whole-word tests. */
export const plain = (s: string) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();

/* ------------------------------ approximate search ------------------------------ */

/**
 * Where `needle` best fits inside `hay` with at most `maxErr` edits (Sellers' algorithm), or null.
 * Returns [start, end) in hay's own offsets.
 */
export function fuzzyFind(hay: string, needle: string, maxErr: number): { start: number; end: number; errors: number } | null {
  const m = needle.length;
  const n = hay.length;
  if (!m) return null;
  const exact = hay.indexOf(needle);
  if (exact >= 0) return { start: exact, end: exact + m, errors: 0 };
  if (maxErr <= 0 || n === 0) return null;
  // prev[j] = edits to match needle[0..i) ending at hay[j); startPrev[j] = where that match starts.
  let prev = new Int32Array(n + 1);
  let cur = new Int32Array(n + 1);
  let sPrev = new Int32Array(n + 1);
  let sCur = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) {
    prev[j] = 0;
    sPrev[j] = j;
  }
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    sCur[0] = 0;
    let rowMin = cur[0];
    const c = needle.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const sub = prev[j - 1] + (hay.charCodeAt(j - 1) === c ? 0 : 1);
      const del = prev[j] + 1; // needle char not in hay
      const ins = cur[j - 1] + 1; // extra hay char
      let v = sub;
      let s = sPrev[j - 1];
      if (del < v) {
        v = del;
        s = sPrev[j];
      }
      if (ins < v) {
        v = ins;
        s = sCur[j - 1];
      }
      cur[j] = v;
      sCur[j] = s;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxErr) return null;
    [prev, cur] = [cur, prev];
    [sPrev, sCur] = [sCur, sPrev];
  }
  let best = -1;
  for (let j = 1; j <= n; j++) if (prev[j] <= maxErr && (best < 0 || prev[j] < prev[best])) best = j;
  return best < 0 ? null : { start: sPrev[best], end: best, errors: prev[best] };
}

/** The quote's place in the source (offsets into `source`), forgiving scan slips. null when it isn't there. */
export function findQuote(source: string, quote: string, rate = 0.15): { start: number; end: number; errors: number } | null {
  const q = fold(quote).t.slice(0, 240);
  if (q.length < 3) return null;
  const s = fold(source);
  const hit = fuzzyFind(s.t, q, Math.floor(q.length * rate));
  if (!hit) return null;
  return { start: s.map[hit.start] ?? 0, end: (s.map[hit.end - 1] ?? s.map[s.map.length - 1] ?? 0) + 1, errors: hit.errors };
}

/* ------------------------------ numbers ------------------------------ */

const SWAP: Record<string, string> = { O: '0', o: '0', I: '1', l: '1', '|': '1', S: '5' };

/** One token of digits with a few look-alike letters ("l3l" → "131", "4,1" → "4.1"); other tokens unchanged. */
export function fixDigitToken(tok: string): string {
  const m = /^([<>(\[]?)([0-9OoIlS|.,/-]+)([)\]:;]?)$/.exec(tok);
  if (!m) return tok;
  const core = m[2];
  const digits = (core.match(/\d/g) ?? []).length;
  const swaps = (core.match(/[OoIlS|]/g) ?? []).length;
  if (!digits || swaps > digits + 1) return tok;
  let t = core.replace(/[OoIlS|]/g, (c) => SWAP[c] ?? c);
  if (/^\d+,\d{3}$/.test(t)) t = t.replace(',', '');
  else if (/^\d+,\d{1,2}$/.test(t)) t = t.replace(',', '.');
  return `${m[1]}${t}${m[3]}`;
}

/** Fix the number tokens of a text, keeping its spacing and lines. */
export function fixDigits(text: string): string {
  return String(text ?? '')
    .split(/(\s+)/)
    .map((t) => (/\S/.test(t) ? fixDigitToken(t) : t))
    .join('');
}

const DIGIT: Record<string, string> = { O: '0', o: '0', I: '1', l: '1', '|': '1' };
/** Short unit words a number may run into ("500mg"): the app's plug-in may pass its own. */
const UNIT_AFTER = /^(mg|mcg|ml|mmol|g|iu|u|ng|pg|k|x|h|l|hi|lo|high|low|units?|tabs?|caps?)\b/i;

/** The numbers standing alone in a text, scan swaps undone ("l3l" → 131, "7,4" → 7.4, "1,200" → 1200). */
export function numbersIn(text: string): number[] {
  const out: number[] = [];
  const re = /[0-9OoIl|]*[0-9][0-9OoIl|.,]*/g;
  for (const m of String(text ?? '').matchAll(re)) {
    const at = m.index ?? 0;
    const before = text[at - 1] ?? ' ';
    const after = text[at + m[0].length] ?? ' ';
    // Part of a word or code ("B12", "x10E3"): not a value on its own.
    if (/[A-Za-z]/.test(before) && !/[OoIl|]/.test(m[0][0])) continue;
    if (/[A-Za-z]/.test(after) && !/^[a-z]?\/|^%/i.test(text.slice(at + m[0].length)) && !UNIT_AFTER.test(text.slice(at + m[0].length))) continue;
    let t = m[0].replace(/[OoIl|]/g, (c) => DIGIT[c] ?? c);
    if (!/^\d/.test(t)) t = t.replace(/^[^\d]+/, '');
    t = t.replace(/,(?=\d{3}(?!\d))/g, '').replace(/,/g, '.').replace(/\.+$/, '');
    const n = parseFloat(t);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

/** The main numbers of a value ("<0.5" → [0.5], "142/91" → [142, 91], "Negative" → []). */
export function valueNumbers(v: string): number[] {
  return [...fixDigits(String(v ?? '')).replace(/,(?=\d{3}\b)/g, '').matchAll(/\d+(?:[.,]\d+)?/g)].map((m) => parseFloat(m[0].replace(',', '.'))).filter(Number.isFinite);
}

export const eqNum = (a: number, b: number) => Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(a));

/** Is the value on the text? Numbers as numbers; words folded. */
export function valueIn(value: string, text: string): boolean {
  const v = String(value ?? '').trim();
  if (!v) return true;
  const nums = valueNumbers(v);
  if (nums.length) {
    const have = numbersIn(text);
    return nums.every((n) => have.some((h) => eqNum(h, n)));
  }
  const w = fold(v).t;
  if (w.length < 2) return true;
  return fold(text).t.includes(w);
}

/* ------------------------------ names ------------------------------ */

/** Words that never tell one name from another on their own. The plug-in passes a longer list for its domain. */
export const BASE_STOP: ReadonlySet<string> = new Set(['the', 'my', 'mi', 'and', 'with', 'of', 'a', 'an']);

/**
 * Is a name on the text? Short names as whole words; longer ones forgiving scan slips; several words when at
 * least half of the telling words are there (or one long one). `same` lets the plug-in add its own synonyms;
 * `stop` lists words that don't count as telling.
 */
export function nameIn(name: string, text: string, same?: (name: string, text: string) => boolean, stop: ReadonlySet<string> = BASE_STOP): boolean {
  const n = String(name ?? '').trim();
  if (!n) return false;
  const fn = fold(n).t;
  const ft = fold(text).t;
  if (fn.length <= 3) {
    const word = plain(n).replace(/[^a-z0-9]+/g, ' ').trim();
    if (word && new RegExp(`(^|[^a-z0-9])${word.replace(/\s+/g, '[^a-z0-9]*')}([^a-z0-9]|$)`).test(plain(text))) return true;
  } else {
    if (ft.includes(fn)) return true;
    if (fuzzyFind(ft, fn, Math.floor(fn.length * 0.2))) return true;
  }
  const words = plain(n)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !stop.has(w));
  if (words.length) {
    const hit = words.filter((w) => {
      const fw = fold(w).t;
      return fw.length >= 6 ? !!fuzzyFind(ft, fw, 1) : new RegExp(`(^|[^a-z0-9])${w}`).test(plain(text)) || (fw.length >= 4 && ft.includes(fw));
    });
    if (hit.some((w) => w.length >= 6) || hit.length * 2 >= words.length) return true;
  }
  return !!same?.(n, text);
}

/** Does the text hold one of these words or phrases (accents and case ignored; a trailing '*' matches a word start)? */
export function cueIn(text: string, cues: readonly string[]): string | null {
  const t = ` ${plain(text).replace(/[^a-z0-9*]+/g, ' ')} `;
  for (const c of cues) {
    const p = plain(c).replace(/[^a-z0-9*]+/g, ' ').trim();
    if (!p) continue;
    const re = p.endsWith('*') ? new RegExp(` ${p.slice(0, -1).replace(/ /g, ' ')}[a-z0-9]*`) : new RegExp(` ${p} `);
    if (re.test(t)) return c;
  }
  return null;
}
