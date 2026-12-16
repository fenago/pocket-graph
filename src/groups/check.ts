/**
 * pocket-graph: is every number and date in an AI-written text found in what it was given?
 * (docs/design.md §6b: an AI group summary is kept only if it is.)
 *
 * Dates are compared by meaning, not spelling: "2026-11-03", "11/3/2026", "Nov 3, 2026" and "3 November 2026"
 * are the same day. A month ("March 2025") must be a month of a day in the input; a bare year must be in the
 * input. Numbers are compared by value ("8.90" = "8.9", "1,000" = "1000"). English month names only (the
 * prompt asks for the input's own words).
 */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec)\\.?';
const pad = (n: number | string) => String(n).padStart(2, '0');
const mon = (s: string) => pad(MONTHS.indexOf(s.slice(0, 3).toLowerCase()) + 1);
const year = (y: string) => (y.length === 2 ? `20${y}` : y);

export type Values = {
  /** Full days, 'YYYY-MM-DD'. */
  days: Set<string>;
  /** Months, 'YYYY-MM'. */
  months: Set<string>;
  /** A month and day with no year, '--MM-DD'. */
  monthDays: Set<string>;
  /** A month name with no year or day, '--MM'. */
  monthNames: Set<string>;
  /** Numbers by value (years written alone included). */
  numbers: Set<number>;
};

/** Every date and number written in a text. */
export function valuesOf(text: string): Values {
  const v: Values = { days: new Set(), months: new Set(), monthDays: new Set(), monthNames: new Set(), numbers: new Set() };
  let s = ` ${text} `;
  const take = (re: RegExp, f: (m: RegExpMatchArray) => void) => {
    s = s.replace(re, (...args) => {
      f(args.slice(0, -2) as unknown as RegExpMatchArray);
      return ' ';
    });
  };
  take(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m) => v.days.add(`${m[1]}-${m[2]}-${m[3]}`));
  take(/\b(\d{4})-(\d{2})\b(?!-)/g, (m) => v.months.add(`${m[1]}-${m[2]}`));
  take(/\b(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b/g, (m) => v.days.add(`${year(m[3])}-${pad(m[1])}-${pad(m[2])}`));
  take(new RegExp(`\\b${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'g'), (m) => v.days.add(`${m[3]}-${mon(m[1])}-${pad(m[2])}`));
  take(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH},?\\s+(\\d{4})\\b`, 'g'), (m) => v.days.add(`${m[3]}-${mon(m[2])}-${pad(m[1])}`));
  take(new RegExp(`\\b${MONTH},?\\s+(?:of\\s+)?(\\d{4})\\b`, 'g'), (m) => v.months.add(`${m[2]}-${mon(m[1])}`));
  take(new RegExp(`\\b${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, 'g'), (m) => v.monthDays.add(`--${mon(m[1])}-${pad(m[2])}`));
  // A month alone counts as a date only after a time word ("in May", "since March"): "May" is also a verb.
  take(new RegExp(`\\b(in|since|on|from|until|till|by|of|through|to|before|after|last|this|next)\\s+${MONTH}\\b`, 'g'), (m) => v.monthNames.add(`--${mon(m[2])}`));
  for (const m of s.matchAll(/(?<![\w.])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?![\w])/g)) {
    const n = Number(`${m[1].replace(/,/g, '')}${m[2] ? `.${m[2]}` : ''}`);
    if (Number.isFinite(n)) v.numbers.add(n);
  }
  return v;
}

export type GroundCheck = { ok: boolean; missing: string[] };

/** Is every date and number in `out` found in `input`? `missing` lists the ones that are not. */
export function groundedValues(out: string, input: string): GroundCheck {
  const have = valuesOf(input);
  const said = valuesOf(out);
  const days = new Set(have.days);
  const months = new Set([...have.months, ...[...have.days].map((d) => d.slice(0, 7))]);
  const years = new Set([...months].map((m) => Number(m.slice(0, 4))));
  const monthDays = new Set([...have.monthDays, ...[...days].map((d) => `--${d.slice(5)}`)]);
  const monthNames = new Set([...have.monthNames, ...[...monthDays].map((d) => d.slice(0, 4)), ...[...months].map((m) => `--${m.slice(5, 7)}`)]);
  const numbers = new Set([...have.numbers, ...years]);
  const missing: string[] = [];
  for (const d of said.days) if (!days.has(d)) missing.push(d);
  for (const m of said.months) if (!months.has(m)) missing.push(m);
  for (const d of said.monthDays) if (!monthDays.has(d)) missing.push(d);
  for (const m of said.monthNames) if (!monthNames.has(m)) missing.push(m);
  for (const n of said.numbers) if (!numbers.has(n)) missing.push(String(n));
  return { ok: missing.length === 0, missing };
}
