/**
 * Where each name goes, so names don't sit on top of each other (or on other dots).
 * Names are placed in priority order (the tapped dot, then linked ones, then
 * the rest). Each tries below its dot, then above, right and left. A name that fits
 * nowhere is left off, except the most important ones (priority 0..1), which always show, in the spot
 * that covers the least; a marked or linked one (2) may cover a sliver of another dot. A long name
 * that only fits on one line comes back with h 14: draw it on one line, cut short.
 * Pure: test/views-selftest.ts checks it.
 */
export type LabelIn = { ref: string; x: number; y: number; r: number; text: string; prio: number };
export type LabelOut = { x: number; y: number; w: number; h: number };
type Box = { x: number; y: number; w: number; h: number };

/** About how big a name is drawn (10.5 pt, up to 2 lines of 90 pt). */
export function labelSize(text: string): { w: number; h: number } {
  const chars = text.length;
  const one = chars * 6.2 + 10;
  if (one <= 90) return { w: Math.max(24, one), h: 14 };
  return { w: 90, h: 27 };
}

/** Area two boxes share (with a 1 pt margin, so names don't touch). */
const overlap = (a: Box, b: Box) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) + 1) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) + 1);

export function placeLabels(items: LabelIn[], area: { w: number; h: number }, dots: { ref: string; x: number; y: number; r: number }[] = []): Map<string, LabelOut> {
  const placed: Box[] = [];
  const out = new Map<string, LabelOut>();
  const dotBoxes = dots.map((d) => ({ ref: d.ref, x: d.x - d.r, y: d.y - d.r, w: d.r * 2, h: d.r * 2 }));
  const order = [...items].sort((a, b) => a.prio - b.prio || a.ref.localeCompare(b.ref));
  for (const it of order) {
    const { w, h } = labelSize(it.text);
    const gap = it.r + 2;
    const around = (w: number, h: number): Box[] =>
      [
        { x: it.x - w / 2, y: it.y + gap, w, h },
        { x: it.x - w / 2, y: it.y - gap - h, w, h },
        { x: it.x + gap, y: it.y - h / 2, w, h },
        { x: it.x - gap - w, y: it.y - h / 2, w, h },
      ].map((b) => ({ ...b, x: Math.min(Math.max(b.x, 0), Math.max(0, area.w - w)), y: Math.min(Math.max(b.y, 0), Math.max(0, area.h - h)) }));
    // A long name that doesn't fit on two lines may still fit on one, cut short ("Fernwort by the p…").
    const cands = h > 14 ? [...around(w, h), ...around(w, 14)] : around(w, h);
    // How much of a spot is covered: by other dots, and (much worse) by names already placed.
    const dotCover = (b: Box) => dotBoxes.reduce((s, d) => s + overlap(d, b), 0);
    const labelCover = (b: Box) => placed.reduce((s, p) => s + overlap(p, b), 0);
    const best = (bs: Box[], cost: (b: Box) => number) => bs.reduce<Box | undefined>((m, b) => (m === undefined || cost(b) < cost(m) ? b : m), undefined);
    const free = cands.filter((b) => labelCover(b) === 0);
    // A free spot if there is one. Otherwise: a marked or linked name may cover a little of a dot;
    // the tapped dot's name always shows, where they cover the least.
    const clean = free.find((b) => dotCover(b) === 0);
    const near = best(free, dotCover);
    const pick =
      clean ??
      (it.prio <= 1 ? near ?? best(cands, (b) => labelCover(b) * 10 + dotCover(b)) : it.prio === 2 && near && dotCover(near) <= 40 ? near : undefined);
    if (!pick) continue;
    placed.push(pick);
    out.set(it.ref, pick);
  }
  return out;
}
