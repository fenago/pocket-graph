# Data sources for training (`@pocket-graph/sources`)

Status: planned. Today, use [prompt 6](../prompts/6-find-training-data.md), which does steps 1 to 3 with any AI that can search. Optional developer tool, not part of the core.

## What it does

A graph model needs practice data before it can learn from one person on their phone. Most apps have nothing
like a ready-made synthetic population. This tool helps a developer find or make one, starting from the app's
own schema.

1. **Read the schema.** It takes the kinds, links and props from the app's schema (or a schema-starter spec)
   and writes search phrases for each one ("synthetic <kind> dataset", "open graph of <kind> and <kind>").
2. **Search (only if Firecrawl is set up).** It searches the web and Firecrawl's catalogue of data providers
   (research, code repositories, open data) with the developer's own key.
3. **Write a candidate list**, `sources.md` plus `sources.json`. Each entry has the link, what it holds, its
   size and format, **its license**, and which kinds and links it fills. A last section names every kind or link
   with no source.
4. **Fill gaps with a generator.** It uses, in order:
   - a rule-based generator for the field, when one exists;
   - **SDV** (optional, see below), run on a seed that is synthetic or licensed for this use;
   - the schema starter's own sample generator, scaled up, with realistic noise (misread text, missing
     fields, duplicates, partial dates).
5. **Convert.** Approved sources and generated data go through the app's own derive code into graph shards
   plus gold labels, the same path the phone uses.

## Rules

- **It never runs on the phone.** The core stays free of network calls, and this package is never imported by
  an app's runtime code.
- **A person approves every source.** The tool reports licenses and flags unclear ones; it never decides.
  Keep only licenses the project allows (for example CC0, CC BY, public domain, or a license the owner approves).
  Record source and license on every kept row.
- **Nothing is downloaded on its own.** The tool writes a list. The developer approves each download. Each
  download goes in its own new folder and is read as data only, never run.
- **Synthetic or properly licensed public data only.** It skips datasets about real people that need a
  data-use agreement, and says why.
- **Never fit a generator on real people's data.** Fake data learned from real records can leak them.
- **Training data stays out of the repository.** Shards, downloads and model files are git-ignored.

## SDV (optional generator)

[SDV](https://docs.sdv.dev/sdv) (Synthetic Data Vault, by DataCebo) learns the shape of linked tables and
generates more rows with the same shape. It can enforce rules such as "end after start" and score realism.

- **License:** Business Source License 1.1. Use inside your own project is allowed; offering it as a synthetic
  data service is not. Each version turns MIT four years after its release. Large multi-table features are in
  the paid Enterprise version. Because it is not open source, pocket-graph never depends on it or ships it.
- **How it is used:** only if the developer installs it themselves (`pip install sdv`). The tool exports a seed
  (synthetic or licensed) as linked tables from the schema, turns schema rules into SDV constraints, runs SDV,
  and reads the result back. The SDV license is shown in `sources.md`.
- **Never** fit SDV on real people's records.
