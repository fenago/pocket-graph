# Train a graph neural network

A complete trainer, from made-up data to a model file the phone loads. The example takes about a minute on a laptop, with no GPU.

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r training/requirements.txt

bun training/make-data.ts      # 1. 2,000 made-up gardens
python training/train.py       # 2. train, test against a plain rule, write the model
bun training/check.ts          # 3. prove the phone's code gives the same answers
```

You should see something like this:

```text
Final test (1.000 is perfect)        plain rule   model
  Finding the link                   0.230        0.909   shows 439, 398 right, of 760 true
  Spotting the same thing            0.595        0.987   shows 382, 347 right, of 363 true

✓ 9897 answers on 200 test graphs: the phone's code and PyTorch differ by at most 4.3e-7
```

The example is easy on purpose: the causes were planted in the made-up data. Real subjects score lower.

## Make it yours

Change only [`example.ts`](example.ts):

1. **The vocabulary:** your kinds, your links, and which links may be suggested.
2. **`makeSample`:** one made-up graph and its right answers. Add realistic mess and traps, or the model learns nothing useful.
3. **`linkRule`:** the plain rule the model must beat.

## What keeps it honest

- **The same numbers in both places.** Training data is made by the code the phone runs.
- **Three separate groups** of graphs: to train, to choose settings, and for one final test.
- **A model that doesn't beat the plain rule is turned off,** and so is one that can't be right 9 times in 10 when it speaks.
- **`check.ts` fails** if the phone and PyTorch disagree.

## Use it in an app

Ship `training/out/model.pgw` as an asset, then:

```ts
import { createLearner, loadPgw } from 'pocket-graph/learn';

const learner = createLearner(loadPgw(bytes), { sql, rels: ['caused by'], today: () => new Date().toISOString().slice(0, 10) });
await learner.refresh('me');
const suggestions = await learner.suggest('me', { limit: 5 }); // always shown as suggestions, never saved as facts
```

The app's graph must use the same kind and link names as the vocabulary. After the person says yes or no, `learner.adapt('me')` learns from it, on the phone only.

For bigger jobs, see [renting a GPU](../docs/training-on-lambda.md) and the [playbook](../docs/playbook.md).
