/**
 * pocket-graph: folding words for matching (docs/design.md §1b step 4). Lower case, accents off, apostrophes
 * dropped, every other non-letter-or-digit a single space. The same rule everywhere a name is compared, so a
 * name found in a passage and a name in a question meet.
 */

/** Folded text: 'Café  Olé's!' → 'cafe oles'. */
export const fold = (s: string): string =>
  String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** Folded words. */
export const foldWords = (s: string): string[] => fold(s).split(' ').filter(Boolean);

const ASCII_WORD = /^[A-Za-z0-9]+$/;

/** Folded words of a text with their character spans in the original. */
export function tokSpans(text: string): { w: string; s: number; e: number }[] {
  const out: { w: string; s: number; e: number }[] = [];
  const re = /[\p{L}\p{N}]+/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    // Plain letters and digits fold to themselves, lower-cased (most words; fold() is slower).
    const w = ASCII_WORD.test(m[0]) ? m[0].toLowerCase() : fold(m[0]);
    if (w) for (const part of w.split(' ')) out.push({ w: part, s: m.index, e: m.index + m[0].length });
  }
  return out;
}
