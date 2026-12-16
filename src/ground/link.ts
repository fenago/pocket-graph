/**
 * pocket-graph grounding for a link an AI read from free text (docs/design.md §6c). Code, not AI. Pure.
 *
 * A proposed link "a rel b" is kept only when:
 *   1. its quote is on the passage (forgiving scan slips, about 15%);
 *   2. both ends are named in the sentence(s) the quote sits in (an end may be the passage's own source,
 *      "this note", which needs no name);
 *   3. a word that says the relation (the rel's cue, given by the app's plug-in) is in those sentences;
 *   4. no word that denies it ("not", "never", in the plug-in's list) is in them.
 * Anything else is dropped, with the reason, so a bench can count what the AI made up.
 */
import { cueIn, findQuote, nameIn, BASE_STOP } from './text';

/** One end of a link: names to look for, or the passage's own source (needs no name). */
export type LinkEnd = { names: readonly string[] } | 'source';
/** Words that say a relation (a trailing '*' matches a word start), and words that deny it. */
/** `need`: a second list, one of whose words must also be there (a reason for stopping also needs a word for stopping). */
export type RelCues = { cues: readonly string[]; deny?: readonly string[]; need?: readonly string[] };

export type GroundLinkIn = {
  text: string;
  quote: string;
  a: LinkEnd;
  b: LinkEnd;
  cue: RelCues;
  same?: (name: string, text: string) => boolean;
  stop?: ReadonlySet<string>;
  /** Allowed share of edits in the quote (default 0.15). */
  rate?: number;
};

export type DropReason = 'no-quote' | 'no-a' | 'no-b' | 'no-cue' | 'denied';
export type GroundLinkOut = { ok: true; quote: string; start: number; end: number; cue: string } | { ok: false; reason: DropReason };

const BREAK = /[.!?;\n]/;

/** The sentence(s) around [start, end): from the break before to the break after. */
export function sentenceAround(text: string, start: number, end: number): { start: number; end: number; text: string } {
  let a = start;
  while (a > 0 && !BREAK.test(text[a - 1])) a--;
  let b = Math.max(end, start);
  // A quote that ends on its own break keeps that sentence only.
  if (b > start && BREAK.test(text[b - 1])) b--;
  while (b < text.length && !BREAK.test(text[b])) b++;
  // Keep a decimal point inside a number ("7.4") from cutting the sentence.
  while (b < text.length && text[b] === '.' && /\d/.test(text[b - 1] ?? '') && /\d/.test(text[b + 1] ?? '')) {
    b++;
    while (b < text.length && !BREAK.test(text[b])) b++;
  }
  return { start: a, end: b, text: text.slice(a, b) };
}

const named = (end: LinkEnd, window: string, same: GroundLinkIn['same'], stop: ReadonlySet<string>) =>
  end === 'source' || end.names.some((n) => nameIn(n, window, same, stop));

/** Ground one proposed link against its passage. */
export function groundLink(i: GroundLinkIn): GroundLinkOut {
  const at = findQuote(i.text, i.quote, i.rate ?? 0.15);
  if (!at) return { ok: false, reason: 'no-quote' };
  const w = sentenceAround(i.text, at.start, at.end);
  const stop = i.stop ?? BASE_STOP;
  if (!named(i.a, w.text, i.same, stop)) return { ok: false, reason: 'no-a' };
  if (!named(i.b, w.text, i.same, stop)) return { ok: false, reason: 'no-b' };
  const cue = cueIn(w.text, i.cue.cues);
  if (!cue || (i.cue.need?.length && !cueIn(w.text, i.cue.need))) return { ok: false, reason: 'no-cue' };
  if (i.cue.deny?.length && cueIn(w.text, i.cue.deny)) return { ok: false, reason: 'denied' };
  return { ok: true, quote: i.text.slice(at.start, at.end), start: at.start, end: at.end, cue };
}
