# Prompt 3: fix a design that was refused

If `bun run new` lists problems, paste them here with the JSON. Two rounds are normally enough.

````text
This app spec has problems. Fix every one and reply with only the whole corrected JSON object.

Problems:
- <PASTE EACH PROBLEM THE COMMAND PRINTED>

Rules:
- Kinds are nouns, snake_case, singular. layer "thing" = one lasting thing with one identity (a place, a skill); "record" = an entry written at a moment (a note, an attempt); "source" = a long text; a kind may list both ["record","source"].
- Prop "type" is exactly one of: string, number, boolean, day (a date is "day"). Every prop has a type.
- Every kind named in a rel's from or to must be in kinds. Each rel name is used once.
- Rels are short lower-case verb phrases read from -> to ("grows at", "fixed by"). Give from and to as lists of kind names, or "*".
- card.out "one" = a from-node has at most one such link; card.in "one" = a to-node has at most one. Add temporal: true when a link can start and end; with whileCurrent: true, "one" counts only links still true.
- madeBy lists what may make a link: record, rule, reader, ai, decision, approved. "record" = the app's own rows, "decision" = the person, "reader" = a document reader, "ai" = an AI.
- aiMay "suggest" only if madeBy has "ai"; an AI link always waits for the person to confirm. Use aiMay "never" for anything an AI must not make.
- proof "required" when the link must quote the words that prove it.
- negatable: true when people record that the link is NOT true. Never write "not ..." rels yourself.
- measurement {unit, low, high} on kinds whose entries hold a number. Do not add props named value or unit.
- Do NOT add these props, the library adds them to every kind: source_ref, source_spot, subject, subject_ref, subject_role, polarity, certainty, status, author, author_ref, recorded_at, valid_from, valid_until, value, unit, range_low, range_high, range_text, range_source, range_flag, sensitivity, audience, lang.
- metadata.groups picks the standard metadata (default all): provenance (where a fact came from: the origin and run (core columns), the proof quote (core), and the source item it was read from); subject (who or what the fact is about: the owner of the graph, or a related party (a friend, a neighbor, a client)); negation (whether the fact was asserted or denied ("saw it" vs "did not see it")); certainty (how sure: confirmed, suggested (an AI offer), suspected (a working guess the source has not checked), possible, or ruled out); status (lifecycle: active, provisional (not checked yet), resolved, or inactive); author (who wrote it: the person, an expert, a document, or an AI); time (when it was written (recorded_at) and when it was true (valid_from / valid_until)); corrections (what this replaces and what corrected it (supersedes / corrected by)); measure (for numbers: the value, its unit, and the expected range that came with it); codes (standard codes, possibly from several code systems); sensitivity (how private it is and who may see it); language (the language the words are in).
- skipMeta on a kind removes groups that make no sense for it.
- privacy.sensitiveKinds lists kinds that are always private.
- questions: 5 to 10 objects {"text": "...", "uses": [kind and rel names]}.
- Example names must be made up. No real people, no real addresses.

The spec:
<PASTE THE JSON HERE>
````
