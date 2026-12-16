# Prompt 6: find or make training data

For an AI with web search. Firecrawl works well for this if you have it.

````text
Find data to train a small graph model for my app.

My graph design: <PASTE my-app/spec.json>
What I want it to predict: <FOR EXAMPLE: the next skill to study; two entries that are the same thing>

For each kind of thing and each kind of link in the design:
1. Search for synthetic or openly licensed data that has it. Look at research data sites, code repositories and open data portals.
2. Open the source's own license page. Do not trust a summary.

Give me a table: name, link, what it holds, size, format, the exact license with a link to it, and which kinds and links it fills.
Then list every kind and link with no source, and how to generate it: a rule-based generator for this field if one exists, or my own made-up records with realistic mess (misspellings, missing fields, duplicates, partial dates).

Rules:
- Synthetic data, or public data whose license clearly allows my use. Leave out non-commercial and "no license stated" sources, and tell me which ones you dropped.
- Never use data about real people that needs an agreement, and never fit a generator on real people's records.
- Do not download anything. I will approve each download.
````

More in [docs/sources.md](../docs/sources.md).
