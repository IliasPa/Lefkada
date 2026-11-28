// The inbox's automatic sorting (v2.2): the decisions in web/lib/inboxAi.ts on
// their own, then with the REAL model on sample Greek messages — run here in
// Node with the app's own copy of Transformers.js (the browser suite runs the
// same model in Chromium). The first run downloads the pinned model (~135 MB).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ok, section, ROOT } from './lib/db.mjs';
import { SAMPLES } from './fixtures/inbox-messages.mjs';

const AI = join(ROOT, 'web', 'lib', 'inboxAi.ts');
const {
  MODEL, DEFAULT_TOPICS, DEFAULT_URGENT_WORDS, DEFAULT_FOLDER_DESCRIPTIONS, TOPIC_THRESHOLD, FOLDER_THRESHOLD, REJECTED_FOLDER,
  buildPlaces, matchAreas, urgentWords, suggest, chooseBlend, softmax, folderDescription,
} = await import(AI);
const { municipalUnits } = await import(join(ROOT, 'web', 'data', 'about.ts'));
const PLACES = buildPlaces(municipalUnits);

section('Nothing leaves the browser');
const strip = (f) => readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
const decisions = strip(AI);
ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource|import\s*\(|^\s*import\s/m.test(decisions),
  'the decisions make no network calls and import nothing');
const model = strip(join(ROOT, 'web', 'lib', 'inboxModel.ts'));
ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource/.test(model)
  && [...model.matchAll(/import\s*\(\s*'([^']+)'/g)].map((m) => m[1]).join() === '@huggingface/transformers',
  'the model loader only loads Transformers.js (which downloads the model files) and sends nothing');
ok(/revision: '[0-9a-f]{40}'/.test(readFileSync(AI, 'utf8')), 'the model is pinned to one exact version');

section('Area — no AI');
ok(SAMPLES.every((m) => (matchAreas(m.text, PLACES)[0] ?? null) === m.area),
  'every sample\'s place is found: any ending («Καρυάς», «Νυδριού», «Αγίου Νικήτα»), units («Σφακιωτών»), Latin names («Agios Nikitas»)');
ok(matchAreas('Η πόρτα του σχολείου είναι χαλασμένη.', PLACES).length === 0, 'ordinary words are not places («πόρτα» is not Πόρος)');
ok(matchAreas('Στη Χορτάτα κόβουν χόρτα.', PLACES).join() === 'Χορτάτα', '«χόρτα» is not Χορτάτα, «Χορτάτα» is');

section('Urgent — no AI, an editable list');
ok(SAMPLES.every((m) => (urgentWords(m.text, DEFAULT_URGENT_WORDS).length > 0) === m.urgent), 'every sample is marked urgent exactly when it should be');
ok(urgentWords('Η κολόνα φωτισμού είναι σβηστή', DEFAULT_URGENT_WORDS).length === 0, '«φωτισμός» is not «φωτιά»');
ok(urgentWords('Δύο φωτιές και πολλές διαρροές, κινδυνεύουν σπίτια', DEFAULT_URGENT_WORDS).length === 3, 'any ending counts («φωτιές», «διαρροές», «κινδυνεύουν»)');
ok(urgentWords('Βάλτε σαμαράκια', ['σαμαράκι']).length === 1 && urgentWords('Βάλτε σαμαράκια', DEFAULT_URGENT_WORDS).length === 0, 'the list is the mayor\'s to change');

section('Suggestions — the rules around the model');
const unit = (...xs) => { const n = Math.hypot(...xs); return xs.map((x) => x / n); };
const T3 = [{ name: 'Α', vec: unit(1, 0, 0) }, { name: 'Β', vec: unit(0, 1, 0) }, { name: 'Γ', vec: unit(0, 0, 1) }];
const F2 = [{ id: 'f1', vec: unit(1, 0, 0) }, { id: 'f2', vec: unit(0, 1, 0) }];
const base = { topics: T3, folders: F2, examples: [], blend: 0, humanFolder: null, humanTags: [], rejected: [] };
let s = suggest({ ...base, vec: unit(1, 0.02, 0) });
ok(s.tags[0]?.name === 'Α' && s.folder?.id === 'f1', 'a clear message gets its topic and folder');
s = suggest({ ...base, vec: unit(1, 1, 1) });
ok(s.tags.length === 0 && s.folder === null, 'an unclear one gets nothing: suggestions below the threshold are hidden');
s = suggest({ ...base, vec: unit(1, 0.02, 0), humanFolder: 'f2', humanTags: ['Α'] });
ok(s.folder === null && !s.tags.some((t) => t.name === 'Α'), 'what the mayor chose is never suggested over or again');
s = suggest({ ...base, vec: unit(1, 0.02, 0), rejected: ['Α', REJECTED_FOLDER + 'f1'] });
ok(!s.tags.some((t) => t.name === 'Α') && s.folder?.id !== 'f1', 'what the mayor turned down is never suggested again');
s = suggest({ ...base, vec: unit(1, 0.02, 0), examples: [{ vec: unit(1, 0.021, 0), tags: ['Γ'], folder: 'f2' }] });
ok(s.tags.some((t) => t.name === 'Γ'), 'the same message again leans towards what the mayor decided last time');

// Messages the descriptions get slightly wrong (closer to Α) but the mayor filed under Β.
let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
const tricky = Array.from({ length: 30 }, () => ({ vec: unit(1, 0.996, ...Array.from({ length: 12 }, () => rnd() * 0.8)), tags: ['Β'], folder: null }));
const T2 = [{ name: 'Α', vec: unit(1, 0, ...Array(12).fill(0)) }, { name: 'Β', vec: unit(0, 1, ...Array(12).fill(0)) }];
ok(chooseBlend(T2, tricky.slice(0, 10)) === 0, 'too few confirmed messages: it does not learn from neighbours yet');
ok(chooseBlend(T2, tricky) > 0, 'with enough, it learns from them when — and only when — that gets more of them right');
ok(chooseBlend(T2, tricky.map((e) => ({ ...e, tags: ['Α'] }))) === 0, 'when the descriptions already get them right, it keeps to the descriptions');
ok(Math.abs(softmax([0.8, 0.8]).reduce((a, b) => a + b) - 1) < 1e-9, 'confidences add up to 1');

section('The real model on sample Greek messages');
const t = await import(join(ROOT, 'web', 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs'));
const t0 = Date.now();
const pipe = await t.pipeline('feature-extraction', MODEL.id, { dtype: MODEL.dtype, revision: MODEL.revision });
const embed = async (xs) => (await pipe(xs.map((x) => MODEL.prefix + x), { pooling: 'mean', normalize: true })).tolist();
const loadMs = Date.now() - t0;
const topics = (await embed(DEFAULT_TOPICS.map((x) => x.description))).map((vec, i) => ({ name: DEFAULT_TOPICS[i].name, vec }));
const FOLDERS = Object.keys(DEFAULT_FOLDER_DESCRIPTIONS).map((name) => ({ id: name, name }));
const folders = (await embed(FOLDERS.map(folderDescription))).map((vec, i) => ({ id: FOLDERS[i].id, vec }));
const t1 = Date.now();
const vecs = await embed(SAMPLES.map((m) => m.text));
const perMsg = (Date.now() - t1) / SAMPLES.length;
const results = SAMPLES.map((m, i) => ({ m, s: suggest({ ...base, topics, folders, vec: vecs[i] }) }));

const withTopic = results.filter((r) => r.m.topics.length);
const tShown = withTopic.filter((r) => r.s.tags.length);
const tRight = tShown.filter((r) => r.m.topics.includes(r.s.tags[0].name));
console.log(`    topics: shown for ${tShown.length}/${withTopic.length}, right ${tRight.length} (${Math.round((100 * tRight.length) / tShown.length)}%)`);
ok(tShown.length >= 0.85 * withTopic.length && tRight.length >= 0.8 * tShown.length, 'topics: suggested for most messages, and at least 8 in 10 right');
ok(results.filter((r) => !r.m.topics.length).every((r) => r.s.tags.length === 0), 'messages that fit no topic get none (the fire, the thank-you)');
const withFolder = results.filter((r) => r.m.folder);
const fShown = withFolder.filter((r) => r.s.folder);
const fRight = fShown.filter((r) => r.s.folder.id === r.m.folder);
console.log(`    folders: shown for ${fShown.length}/${withFolder.length}, right ${fRight.length} (${Math.round((100 * fRight.length) / fShown.length)}%)`);
ok(fRight.length >= 0.7 * fShown.length, `folders: at least 7 in 10 of those shown are right (the stricter ${FOLDER_THRESHOLD} threshold hides the unsure ones)`);
ok(results.every((r) => r.s.tags.every((x) => x.p >= TOPIC_THRESHOLD)), 'nothing below the threshold is ever suggested');
console.log(`    model loaded in ${loadMs} ms, ${perMsg.toFixed(1)} ms per message (Node)`);
