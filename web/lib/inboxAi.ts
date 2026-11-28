/**
 * v2.2 — automatic sorting of the mayor's inbox: the decisions.
 *
 * The model (lib/inboxModel.ts) turns each message into a vector of numbers,
 * in the mayor's browser. Everything here works on those vectors and on the
 * text, and is pure: no network, no model, no storage — so it is tested on its
 * own (tests/inbox-ai.test.mjs), including with the real model on sample
 * Greek messages.
 *
 *   topics  — similarity to each topic's description; the best ones above
 *             TOPIC_THRESHOLD become suggested tags.
 *   folder  — similarity to each folder's description, above FOLDER_THRESHOLD
 *             (stricter: «request / complaint / idea» is harder for the model
 *             than the subject of a message).
 *   learning from what the mayor confirmed:
 *             · a near-duplicate of a confirmed message (similarity ≥ DUPLICATE,
 *               e.g. the same complaint again) leans towards its labels;
 *             · beyond that, the nearest confirmed messages vote only when the
 *               mayor's own confirmed messages show it helps (chooseBlend):
 *               on test data, learning from neighbours on its own made this
 *               model WORSE, so it is earned, not assumed.
 *   area    — place names of the municipality, accent- and ending-insensitive. No AI.
 *   urgent  — words from an editable list. No AI.
 *
 * Suggestions never include what the mayor already chose or turned down.
 */

export const MODEL = {
  id: 'Xenova/multilingual-e5-small',
  /** Pinned: the files can never change under the app. */
  revision: '761b726dd34fb83930e26aab4e9ac3899aa1fa78',
  dtype: 'q8' as const,
  /** e5 models expect this prefix. */
  prefix: 'query: ',
  /** Download, once per device (model + tokenizer). */
  sizeMb: 135,
  label: 'multilingual-e5-small',
};

export const TEMPERATURE = 0.007;      // turns similarities into confidences
export const TOPIC_THRESHOLD = 0.4;    // below: the topic is not suggested
export const FOLDER_THRESHOLD = 0.6;   // below: no folder is suggested
export const DUPLICATE = 0.92;         // «the same message again»
export const MAX_TAGS = 2;
export const REJECTED_FOLDER = 'folder:';

export interface Topic { name: string; description: string }

export const DEFAULT_TOPICS: Topic[] = [
  { name: 'Ύδρευση', description: 'Ύδρευση και αποχέτευση: νερό, διαρροή νερού, σπασμένος σωλήνας, βρύση, διακοπή υδροδότησης, ποιότητα νερού, ΔΕΥΑΛ, βόθρος, λύματα' },
  { name: 'Δρόμοι', description: 'Δρόμοι: λακκούβες, άσφαλτος, ασφαλτόστρωση, πεζοδρόμια, κατολίσθηση, πέτρες στο οδόστρωμα, επισκευή δρόμου' },
  { name: 'Καθαριότητα', description: 'Καθαριότητα: σκουπίδια, κάδοι απορριμμάτων, ανακύκλωση, αποκομιδή, απορριμματοφόρο, ογκώδη αντικείμενα, βρωμιά' },
  { name: 'Φωτισμός', description: 'Δημοτικός φωτισμός: λάμπες, κολόνες, φανοστάτες, σκοτεινός δρόμος τη νύχτα, ηλεκτρικά καλώδια' },
  { name: 'Κυκλοφορία & Στάθμευση', description: 'Κυκλοφορία και στάθμευση: πάρκινγκ, παρκάρισμα, θέσεις στάθμευσης, κίνηση, ταχύτητα αυτοκινήτων, σήμανση, λεωφορεία, συγκοινωνία' },
  { name: 'Πράσινο', description: 'Πράσινο και πάρκα: δέντρα, κλάδεμα, παιδική χαρά, πλατεία, φύτευση, χόρτα, κήποι' },
  { name: 'Λιμάνι', description: 'Λιμάνια και μαρίνες: σκάφη, βάρκες, προβλήτα, αγκυροβόλιο, πλοία, φέρι, λιμενικό' },
  { name: 'Τουρισμός', description: 'Τουρισμός: τουρίστες, επισκέπτες, ενοικιαζόμενα δωμάτια, ξενοδοχεία, πληροφορίες για επισκέπτες, μονοπάτια' },
  { name: 'Παιδεία', description: 'Παιδεία: σχολεία, νηπιαγωγεία, μαθητές, δάσκαλοι, μαθήματα, παιδικός σταθμός' },
  { name: 'Κοινωνικά & Υγεία', description: 'Κοινωνική πρόνοια και υγεία: ηλικιωμένοι, Βοήθεια στο Σπίτι, άτομα με αναπηρία, ράμπα, αμαξίδιο, γιατρός, κέντρο υγείας, επιδόματα' },
  { name: 'Πολιτισμός', description: 'Πολιτισμός: φεστιβάλ, συναυλίες, εκδηλώσεις, θέατρο, μουσεία, βιβλιοθήκη, πανηγύρια' },
  { name: 'Ζώα', description: 'Ζώα: αδέσποτοι σκύλοι, γάτες, φόλες, κακοποίηση ζώων, κτηνίατρος, καταφύγιο ζώων' },
  { name: 'Θόρυβος', description: 'Θόρυβος: δυνατή μουσική, φασαρία τη νύχτα, μπαρ, ηχεία, κοινή ησυχία' },
  { name: 'Πολεοδομία', description: 'Πολεοδομία: αυθαίρετα, οικοδομή χωρίς άδεια, ετοιμόρροπα κτίρια, κατασκευές, άδειες δόμησης' },
];

export const DEFAULT_URGENT_WORDS = [
  'φωτιά', 'πυρκαγιά', 'καπνός', 'διαρροή', 'κίνδυνος', 'επικίνδυνο', 'ατύχημα', 'τραυματίας', 'πλημμύρα',
  'κατολίσθηση', 'κατάρρευση', 'επίθεση', 'επιτέθηκε', 'ηλεκτροπληξία',
];

/** For the four folders the database creates; any other folder is described by its name until the mayor writes one. */
export const DEFAULT_FOLDER_DESCRIPTIONS: Record<string, string> = {
  'Σημαντικά': 'Επείγον και σοβαρό πρόβλημα που χρειάζεται άμεση επέμβαση, κίνδυνος για ανθρώπους',
  'Αιτήματα': 'Αίτημα ή ερώτηση προς τον Δήμο: παρακαλώ να γίνει, ζητώ, πότε θα, μπορείτε να',
  'Παράπονα': 'Παράπονο και διαμαρτυρία για κάτι που δεν λειτουργεί: απαράδεκτο, δεν γίνεται τίποτα, κανείς δεν ενδιαφέρεται',
  'Ιδέες': 'Πρόταση και ιδέα για βελτίωση: προτείνω, θα ήταν καλό, θα μπορούσε ο Δήμος',
};

export const folderDescription = (f: { name: string; description?: string | null }) =>
  (f.description ?? '').trim() || DEFAULT_FOLDER_DESCRIPTIONS[f.name] || f.name;

// ── Words (area and urgent: no AI) ───────────────────────────────────────────

/** Lower case, no accents, final ς → σ: «Νυδριού» → «νυδριου». */
export function normalize(s: string): string {
  return s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ς/g, 'σ');
}

const ENDINGS = ['ιου', 'ιεσ', 'ιων', 'ιασ', 'ουσ', 'ων', 'ου', 'οσ', 'ασ', 'ησ', 'εσ', 'οι', 'ια', 'ιο', 'α', 'η', 'ι', 'ο', 'ε', 'σ', 'υ'];

/** Strips one Greek ending, keeping at least 3 letters: «Καρυάς» and «Καρυά» → «καρυ». */
export function stem(norm: string): string {
  for (const e of ENDINGS) if (norm.length - e.length >= 3 && norm.endsWith(e)) return norm.slice(0, -e.length);
  return norm;
}

// Letters and digits in any script (built at run time: the type-check targets ES5).
const WORD = new RegExp('[\\p{L}\\p{N}]+', 'gu');
const words = (s: string) => (normalize(s).match(WORD) ?? []);

export interface Place { name: string; forms: string[] }

interface Named { name: { el: string; en: string } }
/** The municipality's communities, then its units (a unit only when no community already has its name, e.g. «Καρυάς» / «Καρυά»). */
export function buildPlaces(units: (Named & { communities: Named[] })[]): Place[] {
  const out: Place[] = [];
  const key = (s: string) => stem(normalize(s));
  for (const u of units) for (const c of u.communities) out.push({ name: c.name.el, forms: [c.name.el, c.name.en] });
  for (const u of units) if (!out.some((p) => key(p.name) === key(u.name.el))) out.push({ name: u.name.el, forms: [u.name.el, u.name.en] });
  return out;
}

/** The places a message mentions — in Greek, any case or ending, or by their Latin name. */
export function matchAreas(text: string, places: Place[]): string[] {
  const ws = words(text).map(stem);
  const found: string[] = [];
  for (const p of places) {
    const hit = p.forms.some((f) => {
      const fw = words(f).map(stem);
      if (!fw.length) return false;
      for (let i = 0; i + fw.length <= ws.length; i++) if (fw.every((w, k) => ws[i + k] === w)) return true;
      return false;
    });
    if (hit && !found.includes(p.name)) found.push(p.name);
  }
  return found;
}

/** Which of the urgent words a message contains (any ending: «διαρροές», «κινδυνεύουν»). */
export function urgentWords(text: string, list: string[]): string[] {
  const keys = list.map((w) => stem(normalize(w.trim()))).filter((k) => k.length >= 3);
  const out: string[] = [];
  for (const raw of text.match(WORD) ?? []) {
    const n = normalize(raw); const s = stem(n);
    // Short stems must match whole («φωτ» is not «φωτισμός»); longer ones as a start.
    if (keys.some((k) => (k.length < 5 ? s === k : n.startsWith(k))) && !out.includes(raw.toLowerCase())) out.push(raw.toLowerCase());
  }
  return out;
}

// ── Vectors (the AI part) ────────────────────────────────────────────────────

export type Vec = number[];

export function cosine(a: Vec, b: Vec): number {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i] * b[i];
  return d;
}

export function softmax(xs: number[], t = TEMPERATURE): number[] {
  const m = Math.max(...xs);
  const e = xs.map((x) => Math.exp((x - m) / t));
  const s = e.reduce((a, b) => a + b, 0);
  return e.map((x) => x / s);
}

/** A message the mayor has confirmed: its vector and the mayor's own labels. */
export interface Example { vec: Vec; tags: string[]; folder: string | null }

export interface Suggestion {
  folder: { id: string; p: number } | null;
  tags: { name: string; p: number }[];
}

/** Probabilities over `names`: descriptions, then a near-duplicate, then (if earned) the neighbours' vote. */
function probabilities(vec: Vec, names: string[], vecs: Vec[], examples: Example[], labelsOf: (e: Example) => string[], blend: number): number[] {
  let p = softmax(vecs.map((v) => cosine(vec, v)));
  if (!examples.length) return p;
  const near = examples.map((e) => ({ e, s: cosine(vec, e.vec) })).sort((a, b) => b.s - a.s);
  if (near[0].s >= DUPLICATE) {
    const own = labelsOf(near[0].e);
    if (own.some((l) => names.includes(l))) return p.map((x, k) => 0.5 * x + (own.includes(names[k]) ? 0.5 / own.length : 0));
  }
  if (blend > 0) {
    const top = near.slice(0, 5);
    const w = softmax(top.map((x) => x.s));
    const vote = names.map((n) => top.reduce((acc, x, k) => acc + (labelsOf(x.e).includes(n) ? w[k] : 0), 0));
    p = p.map((x, k) => (1 - blend) * x + blend * vote[k]);
  }
  return p;
}

export interface SuggestInput {
  vec: Vec;
  topics: { name: string; vec: Vec }[];
  folders: { id: string; vec: Vec }[];
  examples: Example[];
  /** How much the neighbours' vote counts for topics (chooseBlend). */
  blend: number;
  humanFolder: string | null;
  humanTags: string[];
  rejected: string[];
}

export function suggest(x: SuggestInput): Suggestion {
  const rejected = new Set(x.rejected);
  const human = new Set(x.humanTags);
  const tNames = x.topics.map((t) => t.name);
  const tp = probabilities(x.vec, tNames, x.topics.map((t) => t.vec), x.examples, (e) => e.tags, x.blend);
  const tags = tNames.map((name, k) => ({ name, p: tp[k] }))
    .filter((t) => t.p >= TOPIC_THRESHOLD && !human.has(t.name) && !rejected.has(t.name))
    .sort((a, b) => b.p - a.p).slice(0, MAX_TAGS);

  let folder: Suggestion['folder'] = null;
  if (!x.humanFolder && x.folders.length) {
    const fIds = x.folders.map((f) => f.id);
    // Folders learn from near-duplicates only: the kind of message (request,
    // complaint, idea) is not what makes two messages alike.
    const fp = probabilities(x.vec, fIds, x.folders.map((f) => f.vec), x.examples, (e) => (e.folder ? [e.folder] : []), 0);
    const best = fIds.map((id, k) => ({ id, p: fp[k] })).filter((f) => !rejected.has(REJECTED_FOLDER + f.id)).sort((a, b) => b.p - a.p)[0];
    if (best && best.p >= FOLDER_THRESHOLD) folder = best;
  }
  return { folder, tags };
}

/**
 * How much the confirmed messages' vote may count for topics: tried on the
 * mayor's own confirmed messages (each one hidden in turn) and kept only if it
 * gets more of them right than the descriptions alone. Needs MIN_EXAMPLES.
 */
export const MIN_EXAMPLES = 20;
export function chooseBlend(topics: { name: string; vec: Vec }[], examples: Example[]): number {
  const names = topics.map((t) => t.name);
  const usable = examples.filter((e) => e.tags.some((t) => names.includes(t)));
  if (usable.length < MIN_EXAMPLES) return 0;
  let best = { blend: 0, right: -1 };
  for (const blend of [0, 0.2, 0.4]) {
    let right = 0;
    usable.forEach((e, i) => {
      const others = usable.filter((_, j) => j !== i);
      const p = probabilities(e.vec, names, topics.map((t) => t.vec), others, (o) => o.tags, blend);
      if (e.tags.includes(names[p.indexOf(Math.max(...p))])) right++;
    });
    if (right > best.right) best = { blend, right };
  }
  return best.blend;
}
