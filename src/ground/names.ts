/**
 * One name, written many ways. A thing read from free text is named the way that text names it: "QUILL, JANE" on one
 * form, "J QUILL" on another, "Jane Quill" in a note, "NORTHWIND SUPPLY #12 (555) 555-0100" on a label. Adding each
 * as a new point splits one thing into four and leaves its links on whichever copy they landed on.
 *
 * Measured in the first app (notes, labels and printed reports only, no forms): matching names like this before
 * adding a point, and growing a short name to the fuller one seen later, took the links found from 58 to 99 of 212
 * at 93% precision (docs/free-text.md, technique 14). Pure: no I/O.
 */

/** Lower case, no accents, letters, digits and spaces only. */
export const looseName = (s: unknown) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** Titles and letters after a name that are not part of it (the app may pass its own). */
export const NAME_TITLES = ['dr', 'dra', 'mr', 'mrs', 'ms', 'prof', 'md', 'do', 'np', 'pa', 'c', 'rn', 'phd', 'dds', 'od', 'mbbs', 'jr', 'sr', 'ii', 'iii'];

const PHONE = /\(?\+?1?[\s-]?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b.*$/;
const titleCase = (s: string) => s.toLowerCase().replace(/(^|[\s(/'’-])([a-z])/g, (_m, a: string, c: string) => a + c.toUpperCase());

/**
 * A person's name as people write it: titles dropped, "LAST, FIRST" turned round, all capitals made readable.
 * "QUILL, JANE" → "Jane Quill"; "Prof. MARCO VELL" → "Marco Vell". Mixed case is kept as written.
 */
export function personName(s: string, titles: readonly string[] = NAME_TITLES): string {
  const drop = new RegExp(`\\b(${titles.join('|')})\\b\\.?`, 'gi');
  let n = String(s).replace(drop, ' ').replace(/[^\p{L}'’ ,.-]+/gu, ' ').replace(/\s+/g, ' ').trim().replace(/^[,.\s]+|[,.\s]+$/g, '');
  const comma = /^([^,]+),\s*([^,]+)$/.exec(n);
  if (comma) n = `${comma[2]} ${comma[1]}`;
  n = n.replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  return n === n.toUpperCase() || n === n.toLowerCase() ? titleCase(n) : n;
}

/** A place or company name off a label: the phone number and what follows it dropped, capitals made readable. */
export function placeName(s: string): string {
  const n = String(s).replace(PHONE, '').replace(/\s+/g, ' ').trim();
  return n === n.toUpperCase() ? titleCase(n) : n;
}

/**
 * The same person: the last names match and the first names agree, or one side has no first name. An initial agrees
 * with a name it starts ("J Quill", "Jane Quill"); two different first names do not ("Rina Hale", "Tomas Hale").
 */
export function samePerson(a: unknown, b: unknown, titles: readonly string[] = NAME_TITLES): boolean {
  const words = (s: unknown) => looseName(personName(String(s ?? ''), titles)).split(' ').filter(Boolean);
  const x = words(a);
  const y = words(b);
  if (!x.length || !y.length || x[x.length - 1] !== y[y.length - 1]) return false;
  if (x.length === 1 || y.length === 1) return true;
  const [f, g] = [x[0], y[0]];
  return f === g || (f.length === 1 && g.startsWith(f)) || (g.length === 1 && f.startsWith(g));
}

/** The same place: one name is the other, or the other followed by more words ("Brightlab", "Brightlab East"). */
export function samePlace(a: unknown, b: unknown): boolean {
  const norm = (s: unknown) => looseName(placeName(String(s ?? ''))).replace(/\b(inc|llc|ltd|the)\b/g, '').replace(/\s+/g, ' ').trim();
  const x = norm(a);
  const y = norm(b);
  return !!x && !!y && (x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `));
}

/** The name to keep when two names are the same thing: the one with more to it ("Marco Vell" over "M Vell"). */
export const fullerName = (a: string, b: string) => (looseName(b).length > looseName(a).length ? b : a);
