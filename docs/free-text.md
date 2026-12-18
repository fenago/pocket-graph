# A graph from free text

Most of PocketGraph's first app (a health app) reads records that already have fields: a medicine, a dose, a date. The
second (Learning Voyage, a study app) reads a student's own notes. Nothing in a note says "this is an idea" or "this
needs that first". Every fact has to be inferred, on a phone, with a small model.

This page is what that taught us, written so any app whose data is mostly free text can use it: journals, meeting
notes, support tickets, recipes, field reports. Each technique says what it is, why, and what we measured. Where
something failed, it says so. All numbers are from December 2026, on made-up students, judged by people who had not
built any of it.

## The short version

1. **Don't let the phone invent facts. Let it match text to facts written beforehand.** A checked list of ideas and
   links, made once, off the device. The phone only finds which of them a passage is about.
2. **Matching words is where free text goes wrong.** Everyday words ("mean", "work", "credit") look like ideas. Fix it
   in layers: rules for the worst words, context from where the text sits, then a check by meaning.
3. **Keep two piles: sure and not sure.** Count them apart, show them differently, never let "not sure" stand as
   a fact in front of the model.
4. **Write down what should be found before you look at what was found.** Anchor each item to an exact quote so a
   script can count it, every time, without a reader.
5. **A better graph is not a better answer.** Measure the links and the answers separately. We improved the links
   three times and the answers once.
6. **Keep one set of data you never open.** Everything looked better on the notes we had worked with than on the
   student we hadn't.
7. **Write for the small model, and test the wording.** One fact to a sentence. Mark old text as old. When the
   record contradicts the user, say "No" first. A reworded line can make answers worse: regrade after every change.
8. **Links across groups are written and then read by someone else.** Closeness of meaning doesn't find them.
9. **What the app isn't sure of, the user settles**, on screen, next to the thing it is about.

## Why free text is harder than records

| | Records with fields | Free text |
|---|---|---|
| What a thing is | The field says | Inferred from words |
| What links to what | The record's shape says | Inferred, or looked up |
| Dates | A field | "the quiz is Thursday", a title, or nothing |
| One thing, two names | Rare | Normal: "SD", "std dev", "spread" |
| One name, two things | Rare | Normal: "period" in physics, math and history |
| Wrong data | Rare | Normal: the student copied it down wrong |
| Noise | Little | Many passages are reminders and dates |

So the two risks are different. With records the risk is a missing fact. With free text the risk is a **false** one,
stated with the same confidence as a true one.

## Technique 1: a checked map, matched on the device

**What.** A list of general ideas with other names, a one-line definition, and links between them ("needs first",
"goes with"), each with a reason. Written off the device by a large model, in parts, then checked by a second pass that
may add, rename, or strike. Shipped as data. Ours has 1,904 ideas, 2,465 "needs first" links and 1,696 "goes with"
links in 864 KB.

**Why.** A 4B model asked "does this note need that one first?" answers yes far too often, and differently each time.
Matching a passage to a known idea is a much easier job, and the links between known ideas were checked once by
something stronger.

**How to build yours.**

- Write the rules for writers and checkers down first (what counts as an idea, how small, what a link must mean).
- Give every link a reason in a sentence. The reason is what you show the user and hand the model.
- Keep corrections in a separate file applied last, so a rebuild never loses them.
- Build with a script that fails on loops, links to nothing, and two ideas with one name.

**What it can't do.** It knows general ideas, not this user's particulars: a novel, one lab, a local law. See
technique 6.

## Technique 2: matching words to ideas, in layers

A name in the text is not the idea. In our first check of 100 matches, 7 were wrong and 17 weak, almost all an everyday
word taken for a school idea: "doesn't *mean* bad", "no *credit*", "how fast they *work*".

Four layers, cheapest first:

1. **Word rules for the worst offenders.** For a dozen words, a pattern for what must come before or after ("mean"
   counts after "the" or before "of", not after "doesn't"). Cheap, exact, and never complete.
2. **Where the text sits.** A note in a chemistry class that says "solution" means the chemistry idea. A one-word idea
   from another subject is taken only if a related idea is in the same passage.
3. **Does the passage explain it?** "X is …", "X = …", a heading. A passage that defines the idea is about it; one that
   uses the word in passing may not be.
4. **Meaning.** See technique 3.

Also:

- **Turn off the engine's loose name scan for ordinary words** (`weakName` in the plugin). It matched what the careful
  matcher had just refused.
- **Other names need checking too.** "The House" as another name for a legislature matched every house.
- **Measure from the links the app really uses.** Our first sample read matches from the wrong table and "found"
  faults that weren't there.

**Measured.** Word rules alone: wrong links fell from 7 of 50 to 0 of 50 on notes we had worked with, and from 8 to 7
of 50 on a student we hadn't. A word list fixes what you have seen.

## Technique 3: sure and not sure, by meaning

**What.** Embed each idea as "name: definition". For a match that rests on one word the passage doesn't explain,
compare the passage's vector with the idea's. Above a cut-off: sure. Below: kept, marked "not sure".

**Why it works.** On 200 matches a checker had judged, closeness ranked a right match above a wrong one 9 times in 10
(0.91; 0.94 on the student we hadn't tuned on).

**Details that matter.**

- **Set the cut-off on the vectors the app really makes.** In a side experiment the best cut was 0.71. On the app's own
  passage vectors (which include the title) every number sat lower and 0.71 threw out a third of the right matches;
  0.66 was right. Never carry a threshold from one way of embedding to another.
- **Do it after the vectors exist, as a second pass.** Matches wait as "asked", count as sure until judged, and the
  graph is rebuilt when they settle.
- **Cache the ideas' vectors.** They change only when the map does.
- **A link is as sure as its weakest end.** Sure only when both ideas are surely in the text and the link doesn't jump
  over a step the text lacks.

**Measured, on a student never used for tuning, read blind:**

| | Right | Weak | Wrong |
|---|---|---|---|
| Sure (41) | 30 | 7 | 4 |
| Not sure (35) | 12 | 14 | 9 |

Better, not clean: about 1 sure link in 10 is still wrong, down from 1 in 7.

**Tried and left out.** Sending every idea from another subject through the meaning check: no change in the wrong
links. The ones left have several words, or sit in a passage that seems to explain them.

## Technique 4: don't jump over missing steps

The map says A needs B, B needs C. The notes have A and C but not B. Is "A needs C" a fact about these notes?

Checkers said: over one missing step, "needs first" is right under half the time; over two it is mostly wrong; "goes
with" over any missing step is mostly wrong. So we keep "needs first" over one missing step, as "not sure", and
nothing longer. That cost one look-up in 172 questions.

## Technique 5: what the user wrote wins, and wrong notes are data

- A user who says "these two aren't linked" or "I know this" is recorded beside the inferred facts, never mixed in.
- Notes can be wrong. Two notes that contradict each other are worth showing: a checker counted those among the most
  valuable pairs. Don't "fix" the user's text; point at both places.
- The newest note on a date or a rule replaces the older one, by the date the note was written. The engine's
  `supersedes` rule does this for records; a free-text app may need its own reading of dates first.

## Technique 6: links the map can't know, read from the text

**What.** Two passages from different groups (classes, projects, clients) that are each other's closest by meaning
become a "goes with" pair. Always "not sure", with both passages as proof.

**What we learned.**

- **Closeness doesn't separate true from false.** All 242 pairs a checker read had nearly the same score. 84 were true,
  59 thin, 99 false.
- **Length does.** The false ones were reminders: a quiz date, "bring a ruler". Requiring 300 letters on both sides
  and keeping the ten closest pairs gave 18 true, 9 thin, 3 false on open students and 6, 2, 2 on a new one.
- **Mutual, not one-way.** A passage vaguely like everything is close to many and nobody's closest.
- **They are hints for a person, not facts for a model.** Handed to the model with the answer, they improved none of
  18 answers and worsened 2. Show them to the user as "these two may go together".

**Tried and left out.** Pairing ideas from two subjects by how close their definitions are: 1,314 pairs, mostly
nonsense ("periodic table" with "social class"). Links between subjects have to be written and checked.

## Technique 7: text that is not content

Many passages in student notes are logistics: dates, page numbers, "test Friday". They match each
other strongly, pull in ideas they are not about, and crowd answers. Keep them (dates matter), but keep them out of
"what is this about". We have only a length rule so far; a proper "this is a reminder" label is on the list below.

## Technique 8: answering from a free-text graph

Everything in [answering.md](answering.md) holds. Free text adds:

- **Search and the graph both pick passages, in turns.** When linked passages took most of the places, direct hits
  were lost. "Find this" questions are still best with search alone (15 of 16 good, 13 with the graph).
- **Pick the passage that teaches the linked idea**, not the one that mentions it most.
- **Know the kind of question** (one thing, two things, every place, a plan, what comes first) by word rules first and
  by closeness to example questions second. Rules alone put 25 of 40 in the right kind; examples alone 16.
- **Count what reaches the model.** A cut further down the code let only 6 of 8 chosen passages through until we counted.
- **Facts in words, worked out by code, and only sure ones.** "Not sure" links go in a separate, weaker block or not
  at all.
- **Watch false statements, not just good answers.** With the graph, good answers went from 30 to 59 of 172, and
  answers with something false went from 25 to 41. More to say means more to get wrong. This is open.

## Technique 9: staying right when text changes

Free text is edited, renamed, moved and deleted all day. Test it the hard way: make random adds, edits, deletes,
renames and moves, update the graph after each, and compare it row for row with a graph built from nothing. Ours
found that a renamed or moved note kept its old links, because the "already read" mark was made from the text alone.
Make the mark from everything the reading depends on: map version, text, title, where it sits.

Derived things need the same care: the "sure / not sure" marks and the pairs are worked out again when their inputs
change, and are never deleted by the pass that re-reads one note.

## Technique 10: facts for a small model, one to a line

A small on-device model does not read a dense line the way a person does. Handed "6 of 7 right. First: October 14.
Last: December 9, 1 of 1 that day. Missed 1, on October 14", it wrote "6 of 7 right on October 14". Three rules, each
from a failure we read:

- **One fact, one sentence, its own subject.** "Ser or estar, in all: 6 of 7 right." "Ser or estar, last practiced:
  December 9. On that one day: 1 of 1 right." A total and a day never share a sentence.
- **Test the wording, not just the fact.** Our first rewrite said "missed: 9 over all days together, not on one day".
  The model wrote "missed 9 out of 12 days together". A blind regrade caught it. Plainer won: "the most recent
  wrong answer was on December 14".
- **When the record contradicts the user, lead with it.** A small model agrees with whatever a person says about
  themself. If they say "you saw me get those right" and the record has nothing, the first fact is "No: there are no
  answers on this in their record", and the instruction says not to agree.

Measured on 48 questions about a user's own record, graded blind beside the old answers: good answers 20 to 27,
answers with something false 12 to 4, better on 14 and worse on 6. On a sealed user: good 2 to 5 of 12.

## Technique 11: mark text that newer text took back

Free text is never retracted. A note that says "quiz Wednesday" stays after a later note says "no quiz". Search finds
the old one, and the model reads it out as news. Working the current date out and stating it as a fact was not enough:
the model still cited the old passage.

- When a newer note moves or cancels something, keep **what it replaced and where** (the older passage), not only the
  current value.
- Hand the older passage over with a note in front: "OUT OF DATE: the quiz this note puts on Wednesday was CANCELLED
  by the newer note “…”". **For the model only.** The user still sees their note as they wrote it: keep the marker in
  a side field, not in the passage text. (We put it in the text first. It leaked into what the user would see and
  broke the script that matches passages to notes.)
- Don't say it twice. If a fact line already says "that replaces Friday", a second line about the same change made
  answers worse.

This is PocketGraph's `supersedes` idea applied to text. In "when" questions, false answers went from 4 of 8 to none.

## Technique 12: write the cross-group links, then have someone else read them

Guessing links between subjects from closeness of meaning gave nonsense (technique 6). What worked is plain: a
**writing pass** and a separate **checking pass**.

- Split the map into groups of subjects that really touch (math with physical science; science with science;
  literature with history). Give each writer the ideas with one-line definitions and the links that already exist.
  Ask only for links between two different subjects, each with a reason of at most 20 words that states the mechanism.
- A checker who did not write them, and cannot see the writer's notes, gives each link keep, fix or drop. Tell the
  checker to be strict on facts and to turn a "needs" into a "uses" when a student could understand one without the
  other.
- Keep the dropped ones with the reason. They are the hard "no" examples a link model needs later, and a list of what
  not to write again.

Ours: 1,446 written, 22 dropped, 51 corrected. Typical drops: two ideas that share a word (false dilemma and the
framing effect), an analogy with no mechanism (a company's head office as "federalism"), a contested claim stated as
fact. Expert connections found on a sealed user went from 11 to 16 of 42; on the open ones from 25 to 27 of 30, 12 to
14 and 12 to 14. What is still missed runs through particulars (a novel, a lab), not general ideas.

## Technique 13: let the user settle what the app is not sure of

A "not sure" link should not be stated by the model and should not be hidden either. Show it to the person as a
question, next to the thing it is about: "This note may go with “…” in your other class." Both passages side by side,
and two buttons. Store the answer as a decision, outside the rebuilt tables, so it stays when the graph is built
again: "no" removes the edge, "yes" makes it sure. Every answer is also a label for a later ranking model.

One trap: decisions name a thing by its **key**, not its node id. A decision that names the wrong one is saved,
finds no edge, and goes dormant without an error. Test that a "no" really removes the edge.

## Technique 14: who and where come from the header, typed; then one name, many spellings

*Measured in the first app (a health app), with every form-filled record thrown away and only its 315 documents
kept: visit notes, voice notes, label photos, printed reports, bills, cards. Rules only, no model.*

A document's header and label say who and where more surely than its sentences do: "Provider: …" on a note, the
ordering person and the company on a printed report, the person and the shop on a label. Read those fields as typed
points (a person, a place) linked to the thing on the same page, instead of hoping a co-mention links them.

| What was read from the documents | True links found (of 212) | Precision |
|---|---|---|
| The app before this work | 1 | — |
| Note rules and a save plan (technique 16) | 58 | 88% |
| + people and places from headers and labels, matched by name | 99 | 93% |
| Co-mention suggestions, for comparison | 2 of 4 suggested | 50% |

Then match before adding. The same person was "QUILL, JANE" on one report, "J QUILL" on the next, "Dr. Jane Quill"
in a note; a shop came with its phone number glued on. `ground/names.ts` gives `personName`, `samePerson` (last names
match, first names agree or one side has none, an initial agrees with a name it starts), `placeName`, `samePlace`
and `fullerName`. A short name grows to the fuller one seen later. A last name alone is never enough to add a new
person: it can only match one already there.

**What went wrong first:** a header line that is not a place ("MEMBER CARD", "RECORDS SUMMARY") was read as one; a
person first met in a passing mention kept an empty role when a later page said it ("fill what is empty, never
overwrite" fixed it). And the reader for one report layout had never read its "ordered by" field at all: one line of
code, found only because the test counted links by kind.

## Technique 15: what was stopped, from the nearest verb

Free text changes state more than it states it: "stopped X, now on Y", "X (discontinued)", "added X to the list of
things that didn't agree with me". For each thing named, the nearest state verb before it in the same clause decides
(stop, start, keep), a later stop in the same note wins over an earlier mention, and a stop for something already saved
becomes an update to that point, not a new point. Measured: things with the right current-or-past state went from 10
to 55 of 78. The trap: spelling fixes ("lisinipril") moved the word, so finding it again by its fixed spelling failed
and both things were marked stopped; positions, not string search, fixed it.

## Technique 16: one pure save plan, run by the app and by the test

The step from "found items" to "points and links written" is where most loss hid, and it is the step tests skip. Make
it a pure function, `plan(items, current) → steps` (add, update, stop, link), run it in the app and in the benchmark,
and measure the graph it builds. It found two losses no reader test could: a stop for a thing already saved was
dropped, and a found "by whom" was never turned into a link.

Answers, same 108 questions whose answers are in the documents, small on-device model:

| Graph built from | Right answers |
|---|---|
| Documents only, plain word search | 63 |
| Documents only, plain meaning search | 71 |
| Documents only, search with the graph | 79 |
| What the readers found in them (techniques 14 to 16) | 89 |

Better on 11 questions, worse on 1 (a grading quibble). The links went from 1 to 99; the answers moved 10. As
technique 5 says: a better graph is not a better answer, and both have to be counted.

## How to test a free-text graph

Six checks, reported together every time, good and bad:

| Check | How |
|---|---|
| True links only | Separate checkers read links beside the text. Right / weak / wrong. Sure and not sure apart |
| Connects across groups | An expert writes the connections from the text alone, first. Each anchored to a note and an exact quote |
| Finds what a question needs | Keys list the notes an answer needs. No model, seconds |
| Beats search alone | Same questions, graph on and off, graded blind, shuffled per question |
| Knows the user | Facts from the user's own record, looked up or not |
| Stays right as text changes | The random-change test above |

Rules that kept it honest:

- **Checkers are never the builders**, and write their own keys.
- **Sealed sets.** Two of seven sets were never opened while fixing. Totals only. Every fix looked better on open
  data than on sealed data.
- **Anchored truth.** `{from: {note, quote, terms}, to: {…}, kind, why}`. A script finds the quote, finds the ideas
  there, and checks for a link. It is stricter than a reader and repeats exactly.
- **Keep every verdict.** A file of judged links means the next count needs no new checker. Links nobody has read
  are counted as unread, never as right.
- **Blind grading in threes.** Old, new and no-graph answers, shuffled per question, graded against the key by people
  who don't know which is which. Report better / worse / same, not just totals.
- **Know your noise.** The same question answered twice by a small model changed grade on about 1 in 6. A gain smaller
  than that is nothing.
- **Keep it short.** Look-ups run in a minute without the model. Run the full answers only when look-ups say something
  changed.

## Where we stand

| Check | Result |
|---|---|
| True links | Sure links on a new student: 30 right, 7 weak, 4 wrong |
| Across groups | 16 of 42 expert connections on a new student (11 before the cross-subject links); 27 of 30 on the best open one |
| Finds what's needed | 142 of 172 questions |
| Beats search alone | 59 good answers against 30; better on 62, worse on 21. After the false-statement work, own-record answers: 27 good of 48, 4 with something false (was 20 and 12) |
| Knows the user | 203 of 230 facts looked up |
| Stays right | Passes 200 random changes |

## How it has to get better

In order of what we think it is worth:

1. **Fewer false statements, part two.** Done for the user's own record (techniques 10 and 11). Not done for answers
   from notes, where about 1 in 5 still says something false: the model's own reading and arithmetic slips. Next is a
   check by code: every number and date in a reply must appear in what the model was handed.
2. **Links between subjects, written and checked.** Done (technique 12). It helped, and showed what is really
   missing: particulars.
3. **The user's own particulars.** A book, a lab, a case: things no general map has. Likely a small "things in these
   notes" list read once per note by the model, kept as "not sure" until the user or a second note confirms it.
4. **A label for reminders.** So dates stay findable and stop posing as content.
5. **Sure links at 1 wrong in 10 on new data.** The next lever is the passage choice: a link is often right and shown
   beside the wrong passage.
6. **Real users.** Every student here is made up. Real notes will be shorter, messier, and in more languages.

### Readers, fields and links worth adding (proposed, not yet proven)

The pattern under every weak number: the graph knows general ideas well and the user's own particulars badly. Each
proposal is one reader with a quote as proof. None of this is measured yet; it moves up into the techniques when it is.

- **Readers:** dates and events (read once, when the note is read, not at question time); what a passage is for
  (teaches, example, reminders, list); definitions ("X is…"); the user's own short forms; formulas by shape; named
  things (books, people, events); what was stressed ("on the test").
- **Fields:** on a mention, its role (defines, uses, mentions), count, and whether it is in a heading; on a passage,
  the day it is *from* as well as the day it was added, and what replaced it; on any shown link, the user's yes or no.
- **Links:** replaces, defines, example of, covers (an event covers ideas), not the same as (look-alike ideas).
- **Trust in three levels:** sure, not sure, and the user said so.

### Where a graph network could earn a place

From the first app (technique 14's numbers), proposed and not yet trained:

- **Same-thing head on names read from text**: score "J QUILL" against "Jane Quill" from the name and the
  neighbors they share (same place, same dates). Must beat `samePerson` rules, which are already at 93% precision.
- **Missing "for" and "treats" links**: notes rarely say why in the sentence that names a thing (0 of 21 found). A
  link-completion head over thing–reason pairs that co-occur across a person's documents, shown as "not sure" until
  the user says yes.
- **State head**: is this thing current or past, from the dates and verbs around every mention. Rules reach 55 of 78.

The general ones, from the second app:

Our first test found no gain from a network for mastery, and closeness alone failed for cross-group links. What changed
is labels: about 1,400 checked links (with 22 hard "no"s), 240 link verdicts, 242 judged note pairs. In order:

1. **Neighbors vote on a meaning** (no training first): an ambiguous word is the physics "power" if work, energy and
   watt are found in the same note. Must beat the meaning check of technique 3.
2. **A missing-link finder on the map**, trained on kept and dropped links, to suggest candidates for a checker.
   Never shown to users unchecked. Must beat closeness of definitions.
3. **A scorer for note pairs**, replacing "ten closest, 300 letters", fed by users' yes and no.

With this few labels a plain model over graph features may match a network. If it does, ship the plain one.

See also: [recipes](recipes.md) for the look-ups themselves, [answering](answering.md) for the fact cards,
[a learning app, worked through](learning-voyage.md) for the design.
