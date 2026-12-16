/**
 * Cutting a source's text into passages (docs/design.md §1b step 4; moved from the first on-phone search build), the way NotebookLM
 * does: short enough to cite, long enough to make sense, never cut mid-line, and each passage knows
 * exactly where it sits in the source (page and character offsets), so an answer can show the page
 * with the line highlighted.
 *
 * - Pages: a form feed, or a printed "Page 2 of 5" / "--- Page 2 ---" line, starts a new page.
 * - Sections: a heading line (ALL CAPS, or a short line ending in ':') starts a new passage when the
 *   current one already says something, and is remembered as the passage's heading (it is added to
 *   what gets searched, so lines under a "Plants" heading are found by "plants").
 * - Size: about 500 characters, at most 900; the last short line is repeated at the start of the next
 *   passage, so a sentence split across two passages is still found whole in one of them.
 * Pure.
 */
export type Chunk = { n: number; text: string; start: number; end: number; page: number | null; heading: string | null };

const PAGE_RE = /^\s*(?:\f|-{2,}\s*page\s+\d+|page\s+\d+(?:\s+of\s+\d+)?\b|\[page\s+\d+\])/i;
const isHeading = (l: string) => {
  const t = l.trim();
  if (t.length < 3 || t.length > 60) return false;
  if (/^[A-Z0-9][A-Z0-9 &/(),.'-]+:?$/.test(t) && /[A-Z]{3}/.test(t) && !/\d{2,}/.test(t)) return true;
  return /^[A-Z][A-Za-z /&()-]{2,40}:$/.test(t);
};

export function chunk(text: string, opts: { target?: number; max?: number } = {}): Chunk[] {
  const target = opts.target ?? 500;
  const max = opts.max ?? 900;
  const src = String(text ?? '');
  if (!src.trim()) return [];
  // Lines with their offsets.
  const lines: { s: number; e: number; t: string }[] = [];
  let i = 0;
  while (i <= src.length) {
    let j = src.indexOf('\n', i);
    if (j < 0) j = src.length;
    // A form feed inside a line is its own page break.
    const raw = src.slice(i, j);
    const ff = raw.indexOf('\f');
    if (ff > 0) {
      lines.push({ s: i, e: i + ff, t: raw.slice(0, ff) });
      lines.push({ s: i + ff, e: j, t: raw.slice(ff) });
    } else lines.push({ s: i, e: j, t: raw });
    i = j + 1;
  }
  const hasPages = lines.some((l) => PAGE_RE.test(l.t));
  const out: Chunk[] = [];
  let page: number | null = hasPages ? 1 : null;
  let heading: string | null = null;
  let cur: { s: number; e: number; page: number | null; heading: string | null } | null = null;
  let last: { s: number; e: number; t: string } | null = null;
  const flush = () => {
    if (!cur) return;
    const t = src.slice(cur.s, cur.e).trim();
    if (t) out.push({ n: out.length, text: src.slice(cur.s, cur.e), start: cur.s, end: cur.e, page: cur.page, heading: cur.heading });
    cur = null;
  };
  for (const l of lines) {
    if (PAGE_RE.test(l.t)) {
      const m = /page\s+(\d+)/i.exec(l.t);
      const next = m ? Number(m[1]) : (page ?? 0) + 1;
      if (next !== page) {
        flush();
        page = next;
        last = null;
      }
      if (/^\s*\f\s*$/.test(l.t)) continue;
    }
    if (!l.t.trim()) {
      // A blank line is a good place to end a passage that is already long enough.
      if (cur && cur.e - cur.s >= target) flush();
      continue;
    }
    if (isHeading(l.t)) {
      if (cur && cur.e - cur.s >= 80) flush();
      heading = l.t.trim().replace(/:$/, '');
      // A short start (a page line) takes the new heading too.
      if (cur) cur.heading = heading;
    }
    if (cur && l.e - cur.s > max) {
      flush();
      // Repeat the previous short line, so a sentence over the cut is whole in one passage.
      if (last && last.e - last.s < 160) cur = { s: last.s, e: last.e, page, heading };
    }
    if (!cur) cur = { s: l.s, e: l.e, page, heading };
    cur.e = l.e;
    last = l;
    if (cur.e - cur.s >= target && /[.!?:;]\s*$/.test(l.t)) flush();
  }
  flush();
  // A very long line with no breaks at all (some PDFs): cut it at sentence ends.
  return out.flatMap((c) => (c.text.length <= max * 1.5 ? [c] : splitLong(c, max))).map((c, n) => ({ ...c, n }));
}

function splitLong(c: Chunk, max: number): Chunk[] {
  const out: Chunk[] = [];
  let s = 0;
  while (s < c.text.length) {
    let e = Math.min(c.text.length, s + max);
    if (e < c.text.length) {
      const stop = c.text.lastIndexOf('. ', e);
      if (stop > s + max / 2) e = stop + 1;
    }
    out.push({ ...c, text: c.text.slice(s, e), start: c.start + s, end: c.start + e });
    s = e;
  }
  return out;
}
