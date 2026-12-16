# Prompt 7: plan the graph neural network

For a coding agent, inside this repository.

````text
Plan a graph neural network for my PocketGraph app.

Read first: docs/playbook.md, docs/learn.md, docs/training-on-lambda.md, src/learn/types.ts, src/learn/heads.ts, and my-app/spec.json.

Write my-app/gnn-plan.md with:
1. Up to eight predictions worth making. For each: what it is about, where the true answer comes from in the training data, the plain rule it must beat, what it changes on screen, and what it must never say.
2. The fixed rules that decide what is allowed. The model only ranks inside them.
3. Training data for each prediction, how it will be made, and which predictions have no good data. Drop those.
4. How people are split into training, checking and final test, so nobody is in two groups.
5. The smallest test run first, then the full run, with a price limit and the step that shuts the machine down.
6. The pass mark for each prediction. One that does not beat its plain rule stays off.

Ask me about anything you are unsure of before you write it. Do not start a paid machine.
````
