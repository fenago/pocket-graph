/** The text of every file in prompts/ that comes from src/starter. */
import { interviewPrompt, repairPrompt, specPrompt, INTERVIEW } from '../src/starter';

const APP = '<DESCRIBE YOUR APP HERE: what it does, who uses it, what it keeps track of, what must stay private>';
const block = (s: string) => '````text\n' + s + '\n````\n';

export function promptFiles(): Record<string, string> {
  const answers = Object.fromEntries(INTERVIEW.map((q) => [q.id, `<answer: ${q.ask}>`]));
  return {
    '1-interview.md': `# Prompt 1: the interview

Paste this into any AI model after you replace the text in \`<...>\`. It drafts answers to the 12 questions that shape a graph, and marks its guesses. Read the answers and fix them before prompt 2: this is where most of the quality comes from.

${block(interviewPrompt(APP))}`,
    '2-spec.md': `# Prompt 2: the graph design

Paste this after you fill in the description and the answers from prompt 1. The model replies with one JSON object: every kind of thing (vertex), every kind of link (edge), their fields, the metadata and the test questions. Save it as \`my-spec.json\`, then run:

\`\`\`bash
bun run new --spec my-spec.json --out my-app
\`\`\`

${block(specPrompt({ description: APP, answers }))}`,
    '3-repair.md': `# Prompt 3: fix a design that was refused

If \`bun run new\` lists problems, paste them here with the JSON. Two rounds are normally enough.

${block(repairPrompt({ previous: '<PASTE THE JSON HERE>', problems: ['<PASTE EACH PROBLEM THE COMMAND PRINTED>'] }))}`,
  };
}
