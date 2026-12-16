/**
 * pocket-graph schema starter: three recorded specs, in made-up domains (docs/design.md §7d). They are what a
 * model's answer to `specPrompt` should look like, they feed the self-test without a model, and the docs walk
 * through them (docs/schema-starter.md). Every name is made up.
 */
import type { StarterSpec } from './spec';

/** A walker's notes on plants, places and the people they walk with. */
export const FIELD_NOTES_SPEC: StarterSpec = {
  specVersion: 1,
  app: 'field-notes',
  summary: 'A walker keeps notes on plants seen at places, stem counts, and who came along.',
  owner: 'the walker keeping the notes',
  relatedParties: ['people met or walked with'],
  kinds: [
    { name: 'person', label: 'person', layer: 'thing', description: 'Someone met or walked with.', skipMeta: ['author', 'measure'], examples: ['Ilo Varen', 'Tamsa Quill', 'Oren Dask'] },
    { name: 'place', label: 'place', layer: 'thing', props: [{ name: 'region', type: 'string', enum: ['north', 'south', 'coast'], indexed: true }], skipMeta: ['author'], examples: ['Brenmoor Ridge', 'Calder Flats', 'Wenlow Pond'] },
    { name: 'plant', label: 'plant', layer: 'thing', codes: ['species', 'local_name'], examples: ['fernwort', 'ashbell', 'moss rose'] },
    { name: 'walk', label: 'walk', layer: 'record', props: [{ name: 'km', type: 'number' }, { name: 'weather', type: 'string', enum: ['dry', 'wet', 'snow'] }] },
    { name: 'note', label: 'note', layer: ['record', 'source'], props: [{ name: 'title', type: 'string', required: true }] },
    { name: 'stem_count', label: 'stem count', layer: 'record', measurement: { unit: 'stems', low: 0, high: 40 } },
  ],
  rels: [
    { name: 'mentions', from: ['note'], to: ['person', 'place', 'plant'], madeBy: ['rule', 'ai'], aiMay: 'suggest', proof: 'required', description: 'A note names it.' },
    { name: 'grows at', from: ['plant'], to: ['place'], temporal: true, madeBy: ['rule', 'decision', 'ai'], aiMay: 'suggest', proof: 'optional', negatable: true },
    { name: 'walked at', from: ['walk'], to: ['place'], card: { out: 'one' }, madeBy: ['record', 'decision'], aiMay: 'never' },
    { name: 'walked with', from: ['walk'], to: ['person'], madeBy: ['record', 'decision'], aiMay: 'never' },
    { name: 'counted at', from: ['stem_count'], to: ['place'], card: { out: 'one' }, madeBy: ['record', 'decision'], aiMay: 'never' },
    { name: 'count of', from: ['stem_count'], to: ['plant'], card: { out: 'one' }, madeBy: ['record', 'decision'], aiMay: 'never' },
    { name: 'same as', from: ['place', 'plant', 'person'], to: ['place', 'plant', 'person'], symmetric: true, sameFamily: [['place'], ['plant'], ['person']], madeBy: ['rule', 'decision'], aiMay: 'never' },
  ],
  privacy: { sensitiveKinds: ['person'], notes: 'People named in notes stay on the device.' },
  aiPolicy: 'The AI may suggest which plants grow where and what a note mentions, quoting the note. It never makes counts or walks.',
  standards: [
    { name: 'ISO 8601', mapping: { walk: 'date of the walk' } },
    { name: 'BCP 47', mapping: { note: 'lang of the note' } },
  ],
  questions: [
    { text: 'Where does fernwort grow?', uses: ['grows at'], shape: 'neighbors' },
    { text: 'Who did I walk with at Brenmoor Ridge?', uses: ['walked at', 'walked with'] },
    { text: 'How did the fernwort stem count change this year?', uses: ['stem_count', 'count of'], shape: 'measure' },
    { text: 'Which notes mention Wenlow Pond?', uses: ['mentions'], shape: 'inverse' },
    { text: 'Where did I look for ashbell and not find it?', uses: ['grows at'], shape: 'denied' },
  ],
};

/** A home owner's log of what broke, who fixed it, with which parts, and what it cost. */
export const HOME_REPAIR_SPEC: StarterSpec = {
  specVersion: 1,
  app: 'home-repair-log',
  summary: 'A home owner logs problems in rooms, repair jobs, the trades people who did them, parts and costs.',
  owner: 'the home owner',
  relatedParties: ['trades people', 'other people living in the home'],
  kinds: [
    { name: 'room', label: 'room', layer: 'thing', skipMeta: ['author'], examples: ['kitchen', 'loft', 'back porch'] },
    { name: 'appliance', label: 'appliance', layer: 'thing', codes: ['model_number', 'serial_number'], props: [{ name: 'installed', type: 'day' }] },
    { name: 'problem', label: 'problem', layer: 'record', props: [{ name: 'urgency', type: 'string', enum: ['now', 'soon', 'someday'], required: true, indexed: true }] },
    { name: 'repair_job', label: 'repair job', layer: 'record', props: [{ name: 'warranty_until', type: 'day' }] },
    { name: 'trades_person', label: 'trades person', layer: 'thing', sensitive: true, props: [{ name: 'trade', type: 'string', enum: ['plumbing', 'wiring', 'carpentry', 'roofing', 'general'] }] },
    { name: 'part', label: 'part', layer: 'thing', codes: ['part_number'] },
    { name: 'cost', label: 'cost', layer: 'record', measurement: { unit: 'USD', low: 0, high: 500 } },
    { name: 'receipt', label: 'receipt', layer: 'source', sensitive: true },
  ],
  rels: [
    { name: 'found in', from: ['problem'], to: ['room', 'appliance'], card: { out: 'one' }, madeBy: ['record', 'decision'], aiMay: 'never' },
    { name: 'fixes', from: ['repair_job'], to: ['problem'], card: { in: 'one' }, madeBy: ['record', 'decision', 'ai'], aiMay: 'suggest', negatable: true },
    { name: 'done by', from: ['repair_job'], to: ['trades_person'], card: { out: 'one' }, madeBy: ['record', 'decision'], aiMay: 'never' },
    { name: 'used part', from: ['repair_job'], to: ['part'], madeBy: ['record', 'reader', 'decision'], aiMay: 'never' },
    { name: 'cost of', from: ['cost'], to: ['repair_job'], card: { out: 'one' }, madeBy: ['record', 'reader', 'decision'], aiMay: 'never', proof: 'optional' },
    { name: 'shown on', from: ['cost', 'part'], to: ['receipt'], madeBy: ['reader', 'decision'], aiMay: 'never', proof: 'required' },
    { name: 'located in', from: ['appliance'], to: ['room'], card: { out: 'one', whileCurrent: true }, temporal: true, madeBy: ['record', 'decision'], aiMay: 'never' },
  ],
  privacy: { sensitiveKinds: ['trades_person', 'receipt'], notes: 'Names and phone numbers of trades people, and receipts, never leave the device.' },
  aiPolicy: 'The AI may suggest which job fixed which problem. Costs and parts come only from receipts or the owner.',
  standards: [{ name: 'ISO 4217', mapping: { cost: 'currency code' } }],
  questions: [
    { text: 'What did we spend on the kitchen this year?', uses: ['cost', 'cost of', 'fixes', 'found in'] },
    { text: 'Who fixed the leak under the sink?', uses: ['fixes', 'done by'] },
    { text: 'Which repairs are still under warranty?', uses: ['repair_job'] },
    { text: 'Which problems have no repair job yet?', uses: ['problem', 'fixes'] },
    { text: 'Where was the dryer before it moved to the loft?', uses: ['located in'], shape: 'as_of' },
  ],
};

/**
 * A learning app (a skills map with lessons, practice attempts and goals): which skills come before which,
 * what each attempt shows, which mistakes repeat, and what to practise next.
 */
export const LEARNING_SPEC: StarterSpec = {
  specVersion: 1,
  app: 'learning-voyage',
  summary: 'A learner works through a map of skills: lessons teach skills, attempts practise them, mistakes repeat, goals pick what comes next.',
  owner: 'the learner',
  relatedParties: ['a tutor or parent who sets goals', 'classmates in a study group'],
  kinds: [
    { name: 'skill', label: 'skill', layer: ['thing', 'approved'], codes: ['curriculum_code'], props: [{ name: 'level', type: 'number' }], examples: ['fractions', 'long division', 'ratios'] },
    { name: 'lesson', label: 'lesson', layer: ['approved', 'source'], props: [{ name: 'minutes', type: 'number' }], examples: ['Parts of a whole', 'Sharing equally', 'Comparing amounts'] },
    { name: 'attempt', label: 'attempt', layer: 'record', props: [{ name: 'correct', type: 'boolean', required: true }, { name: 'hints_used', type: 'number' }] },
    { name: 'mistake', label: 'mistake pattern', layer: 'thing', props: [{ name: 'pattern', type: 'string', enum: ['slip', 'misread', 'wrong_rule', 'gap'], indexed: true }], examples: ['adds the denominators', 'drops the remainder', 'flips the ratio'] },
    { name: 'goal', label: 'goal', layer: 'record', props: [{ name: 'due', type: 'day' }] },
    { name: 'score', label: 'quiz score', layer: 'record', measurement: { unit: 'percent', low: 0, high: 100 } },
    { name: 'reflection', label: 'reflection', layer: ['record', 'source'], sensitive: true },
  ],
  rels: [
    { name: 'needs', from: ['skill'], to: ['skill'], madeBy: ['approved', 'decision', 'ai'], aiMay: 'suggest', description: 'A skill needs another one first (a prerequisite).' },
    { name: 'teaches', from: ['lesson'], to: ['skill'], madeBy: ['approved', 'decision'], aiMay: 'never' },
    { name: 'practises', from: ['attempt'], to: ['skill'], card: { out: 'one' }, madeBy: ['record'], aiMay: 'never' },
    { name: 'shows', from: ['attempt'], to: ['mistake'], madeBy: ['rule', 'decision', 'ai'], aiMay: 'suggest', proof: 'optional', negatable: true },
    { name: 'mistake in', from: ['mistake'], to: ['skill'], madeBy: ['rule', 'decision'], aiMay: 'never' },
    { name: 'aims at', from: ['goal'], to: ['skill'], temporal: true, card: { out: 'one', whileCurrent: true }, madeBy: ['record', 'decision'], aiMay: 'never' },
    { name: 'score in', from: ['score'], to: ['skill'], card: { out: 'one' }, madeBy: ['record'], aiMay: 'never' },
    { name: 'mentions', from: ['reflection'], to: ['skill', 'mistake'], madeBy: ['rule', 'ai'], aiMay: 'suggest', proof: 'required' },
  ],
  privacy: { sensitiveKinds: ['reflection'], notes: 'Reflections are the learner’s own words and stay on the device.' },
  aiPolicy: 'The AI may suggest a prerequisite or name the mistake an attempt shows, always for the learner or tutor to confirm. It never changes a score or marks an attempt correct.',
  standards: [{ name: 'a curriculum framework', mapping: { skill: 'framework standard' }, codeSystems: ['curriculum_code'] }],
  questions: [
    { text: 'What should I practise next for my goal?', uses: ['aims at', 'needs', 'practises'] },
    { text: 'Which mistake do I keep making in fractions?', uses: ['shows', 'mistake in'] },
    { text: 'How have my quiz scores in ratios changed?', uses: ['score', 'score in'], shape: 'measure' },
    { text: 'Which lessons teach the skills I need before long division?', uses: ['needs', 'teaches'], shape: 'path' },
    { text: 'Which attempts did not show a misread?', uses: ['shows'], shape: 'denied' },
  ],
};

export const EXAMPLE_SPECS: readonly StarterSpec[] = [FIELD_NOTES_SPEC, HOME_REPAIR_SPEC, LEARNING_SPEC];
