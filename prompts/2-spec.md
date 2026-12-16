# Prompt 2: the graph design

Paste this after you fill in the description and the answers from prompt 1. The model replies with one JSON object: every kind of thing (vertex), every kind of link (edge), their fields, the metadata and the test questions. Save it as `my-spec.json`, then run:

```bash
bun run new --spec my-spec.json --out my-app
```

````text
You design the data model of an app as a graph: kinds of things (nodes), the links between them (rels), their props, and what metadata every fact carries. Write the spec as JSON.

The app, in the author's words:
"""
<DESCRIBE YOUR APP HERE: what it does, who uses it, what it keeps track of, what must stay private>
"""

Interview answers:
- what: <answer: In two sentences: what does the app do, and who uses it?>
- about: <answer: Who is the data about? Only the person using the app, or also other people (family, clients, neighbors)? Is anything shared between people?>
- things: <answer: What kinds of things does it keep track of? Which are lasting things with one identity (a place, a skill, a tool) and which are entries written at a moment (a note, an attempt, a visit)?>
- links: <answer: How do those things connect? For each link: from what to what, can one have many or only one, and can the link end?>
- time: <answer: What changes over time? What has a start and an end? What gets corrected or replaced later, and should the old version be kept?>
- numbers: <answer: Which entries hold a number? In what unit? Does the source give an expected range next to it?>
- private: <answer: What is private? What must never leave the device or reach a cloud AI? Who else may see what?>
- ai: <answer: What may an AI suggest (always waiting for the person to confirm), what may it only record from what the person said, and what must it never make?>
- proof: <answer: Which links must come with the exact words that prove them (a quote from a note or a document)?>
- denied: <answer: Do people record that something is NOT true ("looked, not there", "tried, did not work")? For which links?>
- standards: <answer: Are there standards, vocabularies or code systems to follow (date and language standards, a trade catalog, part numbers, a curriculum framework)?>
- questions: <answer: Write 5 to 10 questions people will ask the app, in their own words.>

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

A complete example for a different app (copy the shape, not the content):
{"specVersion":1,"app":"field-notes","summary":"A walker keeps notes on plants seen at places, and who they walked with.","owner":"the walker keeping the notes","relatedParties":["people met on walks"],"kinds":[{"name":"place","label":"place","layer":"thing","props":[{"name":"region","type":"string","indexed":true}],"skipMeta":["author"],"examples":["Brenmoor Ridge"]},{"name":"plant","label":"plant","layer":"thing","codes":["species"],"examples":["fernwort"]},{"name":"note","label":"note","layer":["record","source"],"props":[{"name":"weather","type":"string","enum":["dry","wet","snow"]}]},{"name":"count","label":"stem count","layer":"record","measurement":{"unit":"stems","low":0,"high":40}}],"rels":[{"name":"mentions","from":["note"],"to":"*","madeBy":["rule","ai"],"aiMay":"suggest","proof":"required"},{"name":"grows at","from":["plant"],"to":["place"],"temporal":true,"madeBy":["rule","decision","ai"],"aiMay":"suggest","proof":"optional","negatable":true},{"name":"counted at","from":["count"],"to":["place"],"card":{"out":"one"},"madeBy":["record","decision"],"aiMay":"never"}],"metadata":{"groups":["provenance","subject","negation","certainty","status","author","time","corrections","measure","codes","sensitivity","language"]},"privacy":{"sensitiveKinds":[],"notes":"Notes may name people; a note marked private stays on the device."},"aiPolicy":"The AI may suggest which plants grow where, from the words of a note. It never makes counts.","standards":[{"name":"ISO 8601","mapping":{"note":"dates as YYYY-MM-DD"}}],"questions":[{"text":"Where does fernwort grow?","uses":["grows at"],"shape":"neighbors"},{"text":"How did the stem count at Brenmoor Ridge change this year?","uses":["count","counted at"],"shape":"measure"}]}

Reply with only the JSON object for this app (specVersion 1), no words before or after it.
````
