# Prompt 1: the interview

Paste this into any AI model after you replace the text in `<...>`. It drafts answers to the 12 questions that shape a graph, and marks its guesses. Read the answers and fix them before prompt 2: this is where most of the quality comes from.

````text
You help an app author design the data model of a new app. Here is the app, in the author's words:

"""
<DESCRIBE YOUR APP HERE: what it does, who uses it, what it keeps track of, what must stay private>
"""

Answer each interview question below from the description. Where the description does not say, make a sensible guess and start that answer with "(guess)". Be concrete and short.

- what: In two sentences: what does the app do, and who uses it?
- about: Who is the data about? Only the person using the app, or also other people (family, clients, neighbors)? Is anything shared between people?
- things: What kinds of things does it keep track of? Which are lasting things with one identity (a place, a skill, a tool) and which are entries written at a moment (a note, an attempt, a visit)?
- links: How do those things connect? For each link: from what to what, can one have many or only one, and can the link end?
- time: What changes over time? What has a start and an end? What gets corrected or replaced later, and should the old version be kept?
- numbers: Which entries hold a number? In what unit? Does the source give an expected range next to it?
- private: What is private? What must never leave the device or reach a cloud AI? Who else may see what?
- ai: What may an AI suggest (always waiting for the person to confirm), what may it only record from what the person said, and what must it never make?
- proof: Which links must come with the exact words that prove them (a quote from a note or a document)?
- denied: Do people record that something is NOT true ("looked, not there", "tried, did not work")? For which links?
- standards: Are there standards, vocabularies or code systems to follow (date and language standards, a trade catalog, part numbers, a curriculum framework)?
- questions: Write 5 to 10 questions people will ask the app, in their own words.

Reply with only JSON: {"answers": {"what": "...", "about": "...", "things": "...", "links": "...", "time": "...", "numbers": "...", "private": "...", "ai": "...", "proof": "...", "denied": "...", "standards": "...", "questions": "..."}}
````
