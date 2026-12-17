# Query recipes: questions a graph answers by itself

Some questions are about the shape of the graph, not about one thing in it: *how are these two connected, what does
this stand on, what comes first, what else matters here.* Search can't answer them, and a small model asked to walk
links gets lost. These five functions work the answer out in plain code; the model only has to say it.

They go with the fact cards in [answering.md](answering.md): a card says what is true about **one** thing, a recipe
says how **several** things hang together.

```ts
import { between, inOrder, loadWeb, onTop, rank, under } from 'pocket-graph/query';

const web = await loadWeb(sql, { rels: ['needs_first', 'related'] }, ask);
```

`loadWeb` reads the links that are true now, between points this reader may see (a cloud reader gets nothing private,
another scope gets nothing). The links then sit in memory and every recipe below is a plain function: no recursion in
SQL, so a circle in the data can't run away. On a made-up graph of 5,000 points and 20,000 links, the test requires
`under` to take less than 100 ms, and `between` and `rank` less than 1.5 seconds each.

| Question | Recipe | Gives back |
|---|---|---|
| How are these two connected? | `between(web, [a], [b])` | The surest short way, link by link, or `{ found: 'none' }` |
| What does this stand on? | `under(web, [a], 'needs_first')` | Everything below it, nearest first, with how many steps and through which link |
| What stands on this? | `onTop(web, [a], 'needs_first')` | The same, upward |
| What comes first? | `inOrder(web, ids, 'needs_first', tieBreak)` | One order, the same in layers, and the links it set aside |
| What else matters here? | `rank(web, seeds)` | A score for every point (personalized PageRank) |

## Things worth knowing

- **"None" is an answer.** `between` says `none` when nothing joins two things within `maxHops`. Say so. Don't let the
  model fill the gap.
- **Read the direction from the link, not from the path.** A path may go along one link and against the next.
- **A doubtful link costs more**, so two sure links beat one guess. A link nobody confirmed counts 0.6 unless you say
  otherwise; `suggested: 0` leaves them out.
- **Rule out hubs.** A thing linked to everything ("Brain", "Money") connects any two things and explains nothing. Pass
  those in `avoid`.
- **Three steps is a way through the map, not a connection.** We stopped reporting longer ones as if they meant
  something.
- **Order also counts steps left out.** Ask for bread and sugar only, and sugar still comes first through the dough
  and the yeast in between.
- **Circles are opened, not hidden.** `inOrder` sets aside the least trusted link of each circle and returns it in
  `aside`, so whoever keeps the data can look at it.

## What we measured

In a study app we built a benchmark of 172 questions from seven made-up sets of class notes, with switches for each
part. We counted the questions for which **every** source a good answer needs was looked up (no model involved):

| | Every needed source found |
|---|---|
| All parts on | **142 of 172** |
| Without choosing a lookup per kind of question | 130 |
| Without "needs first" links | 137 |
| Without picking the passage that teaches a linked idea | 138 |
| Without "related" and "same" links | 142 |
| Every graph part off (word and meaning search only) | 106 |

And for dates and counts about the student's own work, checked by code in three of the sets:

| | Right facts handed to the model |
|---|---|
| All parts on | **203 of 230** |
| Without the record of their own answers | 69 |
| Every graph part off | 67 |

How to read this:

- **The record and the routing did the most.** Choosing the right lookup, and counting in code, beat any clever walk.
- **"Related" links added nothing to the lookup.** They are still shown on the map. Don't expect them to help search.
- **The gain depends on the person.** In the sealed set of 40 questions, all parts on found 27 and all off
  found 24. That is too close to call.
- **Parts overlap**, so the rows don't add up.
- Five of the seven sets were open while the code was being improved, and we looked at the totals of the two sealed ones
  more than once. Treat the numbers as a description, not a forecast.

**And the answers?** A 4B model on the phone wrote all 172 answers both ways, and separate graders scored them blind: 64
good with the graph, 33 without; 64 failed with it, 94 without. But nearly all of that gain is in the five open sets. In
the two sealed ones (52 questions) it was 14 good against 12, which could be chance. False statements did not go down (37
with the graph, 34 without), and plain "find this" questions did slightly better without it.

When every needed source was found, 63 of 142 answers were good. When one was missing, 1 of 30. Finding everything is
necessary, and not enough.

## Nine lessons

1. **Where the links come from decides everything.** Don't let a phone-size model guess "you need X before Y". In a
   published study of course notes, a 3B model's links were judged right only 9% to 36% of the time
   ([arxiv.org/abs/2602.17111](https://arxiv.org/abs/2602.17111)). We shipped a checked map of general ideas as data and
   let the phone only match notes to it.
2. **Links must not push out plain search.** When linked passages took most of the places, we lost direct hits. Give
   search's best passage from each source its place first, then fill up with linked ones.
3. **Know the kind of question by words first, by meaning second.** Word rules got 25 of 40 questions into the right
   kind where nearness to example phrasings alone got 16. On fresh wordings about a person's own record it was the
   other way around, 5 against 13 of 20. So use both, and when they disagree, put the answer beside the normal search
   rather than in place of it.
4. **Test the graph against a fresh one.** Make random changes to the records, update the graph after each, and compare it
   row for row with a graph built from nothing. Ours found a renamed note that kept its old links in the first run.
5. **Check the links on notes you didn't fix them on.** Independent checkers marked 14 of 100 links wrong, mostly everyday
   words taken for ideas ("no credit", "doesn't mean"). Word rules brought that to 0 of 50 on the notes we had worked with, and
   only from 8 to 7 of 50 on a student we hadn't. Long jumps over missing steps were also often wrong, so we took those out.
6. **A map of general ideas finds general connections.** Against a list written by an expert beforehand, the graph had 43 of 91
   connections between classes. Math with science was good. Novels with history were almost all missed.
7. **Sort links into sure and not sure, and count them apart.** A match that rests on one word was compared with the idea's
   definition by meaning; closeness ranked a right match above a wrong one 9 times in 10. On a student we hadn't tuned on,
   "sure" links were 30 right, 7 weak, 4 wrong; "not sure" were 12, 14, 9. Better, not clean: 1 in 10 sure links still wrong.
8. **Write the truth so a script can check it.** Each connection an expert wants found names the note and an exact quote at
   both ends. Then the count repeats without a reader, and a stricter count showed the real gap: 11 of 42 connections
   between classes found for a new student. Closeness of two ideas' definitions does not find the missing links
   (1,314 candidate pairs, mostly nonsense); they have to be written and checked.
9. **More graph is not a better answer.** Passages from two classes that are each other's closest were 6 in 10 worth showing,
   once short ones (dates, reminders) were left out. Handing them to the model changed no answer for the better. Blind
   grades for 172 questions were the same with and without the three changes above (59 and 58 good; 30 with no graph).
   Measure each part by itself before it goes in front of the model.

The whole story for apps whose data is mostly free text, technique by technique: [free-text.md](free-text.md).

Tested in `test/recipes-selftest.ts`.
