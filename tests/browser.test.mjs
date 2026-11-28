// The real screens in a real browser: the app is built (in a temporary copy —
// web/out is left alone) against a made-up backend address, and every request
// to it is answered by the real schema.sql + Edge Function handlers.
import './lib/hooks.mjs';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { cpSync, createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { makeDb, as, ok, section, ROOT } from './lib/db.mjs';
import { U, M, citizen, seed, newRef, refId, closePoll } from './lib/fixtures.mjs';
import { depsFor, userFromFakeJwt, call } from './lib/edge.mjs';
import { SAMPLES } from './fixtures/inbox-messages.mjs';

const { handleTicket, handleCast } = await import('../supabase/functions/_shared/ballot.ts');
const BACKEND = 'https://fake.supabase.test';
const RELAY = 'https://fake.relay.test';

// ── Build ────────────────────────────────────────────────────────────────────
const work = mkdtempSync(join(tmpdir(), 'lefkada-web-'));
const web = join(work, 'web');
cpSync(join(ROOT, 'web'), web, { recursive: true,
  filter: (p) => !/\/web\/(node_modules|\.next|out|\.env[^/]*)$/.test(p) });
symlinkSync(join(ROOT, 'web', 'node_modules'), join(web, 'node_modules'));
console.log('building the app…');
try {
  execFileSync('npx', ['next', 'build'], { cwd: web, stdio: 'pipe', env: { ...process.env,
    BUILD_COMMIT: 'test', NEXT_PUBLIC_SUPABASE_URL: BACKEND, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'public-test-key',
    NEXT_PUBLIC_BALLOT_RELAY_URL: RELAY, NEXT_PUBLIC_BALLOT_DELAY_MAX_S: '2', NEXT_PUBLIC_GOVGR_ENABLED: '' } });
} catch (e) { console.error(String(e.stdout), String(e.stderr)); process.exit(1); }
ok(true, 'next build succeeds');

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.wasm': 'application/wasm' };
const server = http.createServer((req, res) => {
  let f = join(web, 'out', decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (existsSync(f) && statSync(f).isDirectory()) f = join(f, 'index.html');
  if (!existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': TYPES[extname(f)] ?? 'application/octet-stream' });
  res.end(readFileSync(f));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const APP = `http://127.0.0.1:${server.address().port}`;

// ── Fake backend ─────────────────────────────────────────────────────────────
const db = await makeDb();
await seed(db, 4, { consent: false });
const box = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const deps = depsFor(db, { boxKey: box.privateKey.export({ type: 'pkcs8', format: 'pem' }), getUser: async (jwt) => {
  const u = await userFromFakeJwt(jwt); return u?.id ? u : null; } });
const plain = await newRef(db, { title_el: 'Απλή ψηφοφορία' });
const anonPoll = await newRef(db, { title_el: 'Ανώνυμη ψηφοφορία', anonymous_ballots: true, hide_until_close: true, published: false });
await call(handleTicket, { ...deps, getUser: async () => ({ id: M }) }, { action: 'init', referendum_id: refId(anonPoll) }, 'mayor');
await db.exec(`update referendums set published = true where id = '${refId(anonPoll)}'`);
const sunday = new Date(Date.now() + 21 * 864e5); sunday.setUTCDate(sunday.getUTCDate() + ((7 - sunday.getUTCDay()) % 7));
await db.query(`insert into content(kind, data, published) values ('official_referendum', $1, true)`, [JSON.stringify({
  question: { el: 'Επίσημο ερώτημα δοκιμής', en: 'Test question' }, answerA: { el: 'ΝΑΙ', en: 'YES' }, answerB: { el: 'ΟΧΙ', en: 'NO' },
  voteDate: sunday.toISOString().slice(0, 10), emepDeadline: new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10) })]);

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function sessionFor(n, who = citizen(n)) {
  const { sub, email } = who;
  const exp = Math.floor(Date.now() / 1000) + 86400;
  return { access_token: `${b64u({ alg: 'HS256' })}.${b64u({ sub, email, exp, role: 'authenticated' })}.x`, refresh_token: 'r',
    token_type: 'bearer', expires_in: 86400, expires_at: exp, user: { id: sub, email, aud: 'authenticated', role: 'authenticated' } };
}

const direct = [];   // ballots that reached ballot-cast without the relay
const relayed = [];  // requests to the relay
const unknown = new Set();
const traffic = [];  // every request body / URL sent to the backend
async function backend(route) {
  const req = route.request(); const url = new URL(req.url()); const method = req.method();
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
  const reply = (status, body) => route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(body) });
  if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
  const jwt = (req.headers()['authorization'] ?? '').replace(/^Bearer\s+/i, '');
  traffic.push(`${url.href} ${req.postData() ?? ''}`);
  const user = await userFromFakeJwt(jwt).catch(() => null);
  const who = user?.id ? { sub: user.id, email: `u${Number(user.id.slice(0, 8))}@x.gr` } : { role: 'anon' };
  const fn = async (handler, body, h = {}) => {
    const res = await handler(new Request('http://x/fn', { method, headers: h, body: method === 'POST' ? body : undefined }), deps);
    return reply(res.status, await res.json());
  };
  if (url.origin === RELAY) { relayed.push({ headers: req.headers(), body: req.postData() }); return fn(handleCast, req.postData()); }
  if (url.pathname === '/functions/v1/ballot-ticket') return fn(handleTicket, req.postData(), { Authorization: `Bearer ${jwt}` });
  if (url.pathname === '/functions/v1/ballot-cast') { if (method === 'POST') direct.push(req.postData()); return fn(handleCast, req.postData()); }
  const rpc = url.pathname.match(/^\/rest\/v1\/rpc\/(\w+)$/)?.[1];
  const table = url.pathname.match(/^\/rest\/v1\/(\w+)$/)?.[1];
  try {
    if (rpc) {
      const args = JSON.parse(req.postData() || '{}'); const keys = Object.keys(args);
      const r = await as(db, who, () => db.query(`select public.${rpc}(${keys.map((k, i) => `${k} => $${i + 1}`)}) o`, keys.map((k) => args[k])));
      return reply(200, r.rows[0].o);
    }
    if (method === 'GET' && ['referendums', 'content', 'citizens', 'referendums_tickets', 'referendums_ballots',
      'messages', 'folders', 'app_roles', 'inbox_settings'].includes(table)) {
      const where = []; const vals = [];
      for (const [k, v] of url.searchParams) {
        const m = v.match(/^eq\.(.*)$/); if (!m) continue;
        vals.push(m[1]); where.push(`${k} = $${vals.length}`);
      }
      const r = await as(db, who, () => db.query(`select * from public.${table}${where.length ? ' where ' + where.join(' and ') : ''}`, vals));
      return reply(200, r.rows);
    }
    // v2.2: the mayor's inbox writes — folders, messages and the sorting settings (upsert).
    if (['POST', 'PATCH', 'DELETE'].includes(method) && ['messages', 'folders', 'inbox_settings'].includes(table)) {
      const filters = [];
      for (const [k, v] of url.searchParams) {
        const m = v.match(/^eq\.(.*)$/);
        if (m && /^\w+$/.test(k)) filters.push([k, m[1]]);
      }
      const body = JSON.parse(req.postData() || '{}');
      const row = (Array.isArray(body) ? body[0] : body) ?? {};
      const cols = Object.keys(row).filter((k) => /^\w+$/.test(k));
      // jsonb values go as JSON text; text[] values as arrays.
      const params = [...cols.map((k) => (row[k] !== null && typeof row[k] === 'object' && !Array.isArray(row[k])) || k === 'topics'
        ? (row[k] === null ? null : JSON.stringify(row[k])) : row[k]), ...filters.map((f) => f[1])];
      const cond = filters.map(([k], i) => `${k} = $${cols.length + i + 1}`).join(' and ') || 'false';
      const upsert = /resolution=merge-duplicates/.test(req.headers()['prefer'] ?? '');
      let sql;
      if (method === 'POST') {
        sql = `insert into public.${table} (${cols}) values (${cols.map((_, i) => '$' + (i + 1))})`
          + (upsert ? ` on conflict (id) do update set ${cols.map((k) => `${k} = excluded.${k}`)}` : '') + ' returning *';
      } else if (method === 'PATCH') sql = `update public.${table} set ${cols.map((k, i) => `${k} = $${i + 1}`)} where ${cond} returning *`;
      else sql = `delete from public.${table} where ${cond} returning *`;
      const r = await as(db, who, () => db.query(sql, params));
      const single = /vnd\.pgrst\.object/.test(req.headers()['accept'] ?? '');
      return reply(method === 'POST' ? 201 : 200, single ? r.rows[0] : r.rows);
    }
  } catch (e) { return reply(400, { code: e.code, message: e.message }); }
  unknown.add(`${method} ${url.pathname}`);
  return reply(200, []);
}

// ── A stand-in for Hugging Face (v2.2) ───────────────────────────────────────
// The inbox downloads its model from https://huggingface.co. Here the browser
// is pointed at a local HTTPS server that serves the same pinned files from
// the cache — so the page really downloads ~135 MB over the network, under
// /admin's security policy, exactly as in production.
const { MODEL } = await import(join(ROOT, 'web', 'lib', 'inboxAi.ts'));
const CACHE = join(ROOT, 'web', 'node_modules', '@huggingface', 'transformers', '.cache', MODEL.id, MODEL.revision);
if (!existsSync(join(CACHE, 'onnx', 'model_quantized.onnx'))) {
  console.log('downloading the sorting model once (~135 MB)…');
  const t = await import(join(ROOT, 'web', 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs'));
  await t.pipeline('feature-extraction', MODEL.id, { dtype: MODEL.dtype, revision: MODEL.revision });
}
const certDir = mkdtempSync(join(tmpdir(), 'lefkada-hf-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=huggingface.co',
  '-keyout', join(certDir, 'key.pem'), '-out', join(certDir, 'cert.pem')], { stdio: 'ignore' });
const modelServer = https.createServer({ key: readFileSync(join(certDir, 'key.pem')), cert: readFileSync(join(certDir, 'cert.pem')) }, (req, res) => {
  const m = new URL(req.url, 'https://x').pathname.match(new RegExp(`^/${MODEL.id}/resolve/${MODEL.revision}/(.+)$`));
  const f = m && join(CACHE, m[1]);
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (!f || !existsSync(f)) { res.writeHead(404, cors); return res.end(); }
  res.writeHead(200, { ...cors, 'content-type': f.endsWith('.json') ? 'application/json' : 'application/octet-stream', 'content-length': statSync(f).size });
  createReadStream(f).pipe(res);
});
await new Promise((r) => modelServer.listen(0, '127.0.0.1', r));

// ── The screens ──────────────────────────────────────────────────────────────
const browser = await chromium.launch({
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' }),
  args: [`--host-resolver-rules=MAP huggingface.co 127.0.0.1:${modelServer.address().port}`],
});
const errors = [];
async function open(n, waitFor = 'Απλή ψηφοφορία') {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block', locale: 'el-GR' });
  await ctx.route((u) => !u.href.startsWith(APP), (route) => {
    const o = new URL(route.request().url()).origin;
    return o === BACKEND || o === RELAY ? backend(route) : route.abort();
  });
  // Only in the app's own page: blocked frames (YouTube) have no storage.
  if (n) await ctx.addInitScript(([s, app]) => { if (location.origin === app) localStorage.setItem('sb-fake-auth-token', s); }, [JSON.stringify(sessionFor(n)), APP]);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${APP}/?tab=account`);
  await page.getByText(waitFor).first().waitFor({ timeout: 30000 });
  return { ctx, page };
}
const count = async (sql) => (await db.query(sql)).rows[0].c;
const until = async (fn, label) => { for (let i = 0; i < 100; i++) { if (await fn()) return ok(true, label); await new Promise((r) => setTimeout(r, 150)); } ok(false, label); };
/** The part of the page that belongs to one poll. */
const card = (page, title) => page.locator('.snap-start, section, article, div').filter({ has: page.getByRole('heading', { name: title }) })
  .filter({ has: page.getByText('Τι αποθηκεύεται όταν ψηφίζω;') }).last();

try {
  section('Signed out');
  let { ctx, page } = await open(0);
  await page.getByText('Επίσημο ερώτημα δοκιμής').waitFor();
  ok(await page.getByText('Η ψηφοφορία ΔΕΝ γίνεται μέσα σε αυτή την εφαρμογή').isVisible(), 'the official referendum is announced as not held in the app');
  ok(await page.getByText('Εγγραφή / έλεγχος στο Ε.Μ.Επ.').isVisible(), 'with the registration reminder');
  ok(await page.getByText('Ανεπίσημη ψηφοφορία γνώμης της εφαρμογής').count() >= 2, 'every app poll is labelled unofficial');
  await page.getByText(/Συμμετοχή: 0 από 4/).first().waitFor();
  ok(true, 'turnout is shown');

  section('Demo polls (signed out)');
  ok(await page.getByText('ΔΟΚΙΜΑΣΤΙΚΗ ΨΗΦΟΦΟΡΙΑ').count() === 3, 'all three demos are open and labelled');
  const bridge = () => page.locator('div.space-y-3')
    .filter({ has: page.getByRole('heading', { name: /μόνιμη οδική γέφυρα/ }) }).filter({ has: page.getByText('ΔΟΚΙΜΑΣΤΙΚΗ ΨΗΦΟΦΟΡΙΑ') }).first();
  await bridge().getByText(/^Ναι – μόνιμη γέφυρα/).click();
  const hold = bridge().getByRole('button', { name: /Υποβολή Ψήφου/ });
  await hold.scrollIntoViewIfNeeded();
  const hb = await hold.boundingBox();
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
  await page.mouse.down(); await page.waitForTimeout(4600); await page.mouse.up();
  await bridge().getByText('Η δοκιμαστική ψήφος καταγράφηκε').waitFor();
  ok(await bridge().getByText('Δοκιμαστικά, επινοημένα νούμερα').isVisible(), 'a vote works without signing in, and the numbers are marked invented');
  ok(await bridge().getByText('877').count() === 1, 'the vote is added to the demo tally');
  await page.reload();
  await page.getByText('Η δοκιμαστική ψήφος καταγράφηκε').waitFor();
  ok(true, 'it is remembered on the device');
  if (process.env.SHOT) { await bridge().screenshot({ path: process.env.SHOT }); }
  ok(!traffic.some((x) => /poll_bridge|poll_marina|poll_recycling/.test(x)), 'nothing about a demo ever reaches the backend');
  await ctx.close();

  section('First vote: consent, then one shot');
  ({ ctx, page } = await open(1));
  let c = card(page, 'Απλή ψηφοφορία');
  await c.getByRole('button', { name: /συμφωνήστε για να ψηφίσετε/ }).click();
  const dialog = page.getByRole('dialog');
  ok(await dialog.getByRole('button', { name: 'Συμφωνώ' }).isDisabled(), '«Συμφωνώ» waits for the tick');
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Συμφωνώ' }).click();
  await dialog.waitFor({ state: 'hidden' });
  ok(await count(`select count(*)::int c from citizens where user_id='${U(1)}' and consent_version is not null`) === 1, 'consent is recorded');
  await c.getByText('A', { exact: true }).first().click();
  const submit = c.getByRole('button').filter({ hasText: /Ψηφίστε|Ψήφισε|Υποβολή|Καταχώρηση|Κρατήστε/ }).last();
  const bb = await (await submit.elementHandle({ timeout: 10000 })).boundingBox();
  await submit.scrollIntoViewIfNeeded();
  const bb2 = await submit.boundingBox() ?? bb;
  await page.mouse.move(bb2.x + bb2.width / 2, bb2.y + bb2.height / 2);
  await page.mouse.down(); await page.waitForTimeout(4600); await page.mouse.up();
  await until(async () => await count(`select count(*)::int c from referendums_participants where poll_id='${plain}'`) === 1, 'the vote reaches the server');
  await page.getByText(/Συμμετοχή: 1 από/).first().waitFor();
  ok(true, 'turnout updates');

  section('Anonymous ballot through the relay');
  c = card(page, 'Ανώνυμη ψηφοφορία');
  await c.getByText('B', { exact: true }).first().click();
  const s2 = c.getByRole('button').filter({ hasText: /Ψηφίστε|Ψήφισε|Υποβολή|Καταχώρηση|Κρατήστε/ }).last();
  await s2.scrollIntoViewIfNeeded();
  const b3 = await s2.boundingBox();
  await page.mouse.move(b3.x + b3.width / 2, b3.y + b3.height / 2);
  await page.mouse.down(); await page.waitForTimeout(4600); await page.mouse.up();
  await until(async () => await count(`select count(*)::int c from referendums_tickets where poll_id='${anonPoll}'`) === 1, 'the ballot is counted after its delay');
  ok(relayed.length === 1 && direct.length === 0, 'it went through the relay, never directly');
  ok(!relayed[0].headers.authorization && !relayed[0].headers.cookie && Object.keys(JSON.parse(relayed[0].body)).join() === 'sealed',
    'sealed, with no account attached');
  await ctx.close();

  section('Another device, after closing and retention');
  ({ ctx, page } = await open(1));
  ok(await card(page, 'Απλή ψηφοφορία').getByRole('button').filter({ hasText: /Ψηφίστε|Υποβολή|Κρατήστε/ }).count() === 0, 'no second ballot is offered');
  await ctx.close();
  await closePoll(db, plain, '91 days');
  await db.query(`select purge_participation(90)`);
  ({ ctx, page } = await open(1, 'Ανώνυμη ψηφοφορία'));
  await page.getByRole('button', { name: 'Δείτε παλαιότερες ψηφοφορίες' }).click();
  await page.getByText('Απλή ψηφοφορία').first().waitFor();
  await page.getByText('Η καταγραφή του ποιος συμμετείχε σε αυτή την ψηφοφορία έχει διαγραφεί').first().waitFor();
  ok(true, 'the finished poll says the participation record was deleted');
  ok(await page.getByText(/Συμμετοχή: 1 από/).count() >= 1, 'and still shows the turnout');
  ok(await page.getByRole('heading', { name: /μόνιμη οδική γέφυρα|μαρίνα του Νυδριού|ανακύκλωση/ }).count() === 0, 'demos never appear among past polls');
  await ctx.close();

  section('The mayor\'s inbox sorts itself (v2.2) — the real model, in the browser');
  // The policy in force is the <meta> tag (the page data also mentions both, as plain data).
  const html = (p) => readFileSync(join(web, 'out', p), 'utf8').replace(/&#x27;/g, "'")
    .match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/)[1];
  ok(/connect-src[^;]*huggingface\.co[^;]*;/.test(html('admin/index.html')) && /'wasm-unsafe-eval'/.test(html('admin/index.html')),
    '/admin may download the model and run WebAssembly');
  ok(['index.html', 'reporters/index.html', 'pharmacies/index.html', '404.html'].every((p) => !/huggingface|hf\.co|wasm-unsafe-eval/.test(html(p))),
    'no other page may: their security policy is unchanged');
  const put = async (s) => (await db.query(`insert into messages(body, anonymous) values ($1, true) returning id`, [s.text])).rows[0].id;
  const [leak, filed, noise, trees, fire, thanks, trucks, rooms] = [0, 1, 27, 15, 30, 31, 12, 19].map((i) => SAMPLES[i]);
  const ids = {};
  for (const [k, s] of Object.entries({ leak, filed, noise, trees, fire, thanks, trucks, rooms })) ids[k] = await put(s);
  const folderId = async (name) => (await db.query(`select id from folders where scope = 'messages' and name = $1`, [name])).rows[0].id;
  await db.query(`update messages set folder_id = $1, tags = '{Ύδρευση}' where id = $2`, [await folderId('Παράπονα'), ids.filed]);
  const row = async (k) => (await db.query(`select * from messages where id = $1`, [ids[k]])).rows[0];
  const outside = [];
  async function openAdmin(scheme) {
    // ignoreHTTPSErrors: only for the local stand-in's self-signed certificate.
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 1000 }, serviceWorkers: 'block', locale: 'el-GR', colorScheme: scheme, ignoreHTTPSErrors: true });
    await ctx.route((u) => !u.href.startsWith(APP), (route) => {
      const q = route.request(); const u = new URL(q.url());
      if (u.origin === BACKEND) return backend(route);
      outside.push({ url: q.url(), method: q.method(), type: q.resourceType(), body: q.postData() ?? '' });
      return u.origin === 'https://huggingface.co' ? route.continue() : route.abort();  // → the local stand-in
    });
    await ctx.addInitScript(([s, app]) => { if (location.origin === app) localStorage.setItem('sb-fake-auth-token', s); },
      [JSON.stringify(sessionFor(0, { sub: M, email: 'm@x.gr' })), APP]);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('crash', () => errors.push('the page crashed'));
    await page.goto(`${APP}/admin/`);
    await page.getByRole('heading', { name: 'Μηνύματα προς τον Δήμαρχο' }).waitFor({ timeout: 30000 });
    return { ctx, page };
  }
  // Waits for a condition; gives up at once if the page crashed or the sorter reported an error.
  const waitFor = async (fn, label, seconds = 180) => {
    for (let i = 0; i < seconds * 4; i++) {
      if (await fn()) return ok(true, label);
      if (errors.length) ok(false, `${label} — ${errors.join(' | ')}`);
      const failed = await ap.getByText(/δεν ολοκληρώθηκε/).first().textContent({ timeout: 100 }).catch(() => null);
      if (failed) ok(false, `${label} — ${failed}`);
      await new Promise((r) => setTimeout(r, 250));
    }
    ok(false, label);
  };
  let admin = await openAdmin('light');
  let ap = admin.page;
  const cardOf = (text) => ap.locator('div.overflow-hidden', { has: ap.getByText(text.slice(0, 40)) }).last();
  const bang = (text) => cardOf(text).getByRole('img', { name: 'Επείγον' });

  await waitFor(async () => (await row('leak')).urgent && (await row('fire')).urgent, 'urgent messages are marked without any AI', 20);
  ok((await row('rooms')).area === 'Άγιος Νικήτας' && (await row('leak')).area === 'Καρυά', 'and so are places (also from «Agios Nikitas», «Καρυάς»)');
  ok(await bang(leak.text).isVisible() && !(await bang(thanks.text).count()), 'an urgent message shows a red «!»');
  ok((await row('leak')).ai_confidence === null, 'the model is not downloaded until the mayor switches it on');

  await ap.getByRole('button', { name: /Ενεργοποίηση αυτόματης ταξινόμησης/ }).click();
  const t0 = Date.now();
  await waitFor(async () => (await db.query(`select count(*)::int c from messages where ai_confidence is null`)).rows[0].c === 0,
    'after switching it on, every message is sorted in the browser');
  console.log(`    (model loaded and ${Object.keys(ids).length} messages sorted in ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  ok((await row('leak')).ai_tags.includes('Ύδρευση') && (await row('noise')).ai_tags.includes('Θόρυβος') && (await row('trees')).ai_tags.includes('Πράσινο'),
    'the leak → Ύδρευση, the bar → Θόρυβος, the trees → Πράσινο');
  ok((await row('fire')).ai_tags.length === 0 && (await row('thanks')).ai_tags.length === 0 && (await row('thanks')).ai_folder_id === null,
    'unsure suggestions are hidden (the fire, the thank-you fit no topic)');
  const f = await row('filed');
  ok(f.ai_folder_id === null && !f.ai_tags.includes('Ύδρευση') && f.folder_id === await folderId('Παράπονα') && f.tags.join() === 'Ύδρευση',
    'a message the mayor already filed and tagged keeps exactly that');

  const look = (loc) => loc.evaluate((e) => ({ border: getComputedStyle(e).borderTopStyle, color: getComputedStyle(e).color, svg: !!e.querySelector('svg') }));
  await ap.getByText(leak.text.slice(0, 40)).waitFor();
  const aiTag = cardOf(leak.text).locator('[data-kind="ai"]', { hasText: '#Ύδρευση' });
  const humanTag = cardOf(filed.text).locator('[data-kind="human"]', { hasText: '#Ύδρευση' });
  const [aiL, huL] = [await look(aiTag), await look(humanTag)];
  const lum = (c) => c.match(/\d+/g).slice(0, 3).reduce((a, b) => a + Number(b), 0);
  ok(aiL.border === 'dashed' && aiL.svg && lum(aiL.color) > lum(huL.color), 'a suggestion is lighter, with a dashed outline and a sparkle');
  ok(huL.border === 'solid', 'a human choice is a solid chip');
  if (process.env.SHOT_INBOX) await ap.screenshot({ path: process.env.SHOT_INBOX, fullPage: true });

  // ✓ with the keyboard alone
  await cardOf(leak.text).getByRole('button', { name: 'Αποδοχή πρότασης: #Ύδρευση' }).focus();
  await ap.keyboard.press('Enter');
  await waitFor(async () => { const r = await row('leak'); return r.tags.includes('Ύδρευση') && !r.ai_tags.includes('Ύδρευση'); },
    '✓ (keyboard: Tab + Enter) makes the suggestion the mayor\'s own', 10);
  ok((await look(cardOf(leak.text).locator('[data-kind="human"]', { hasText: '#Ύδρευση' }))).border === 'solid', '…and its chip turns solid');
  const toggle = cardOf(leak.text).getByRole('button', { expanded: false }).first();
  await toggle.focus(); await ap.keyboard.press(' ');
  ok(await cardOf(leak.text).getByRole('button', { expanded: true }).count() === 1, 'a message opens with the keyboard too');
  // ✕
  await cardOf(trees.text).getByRole('button', { name: 'Απόρριψη πρότασης: #Πράσινο' }).click();
  await waitFor(async () => { const r = await row('trees'); return r.ai_rejected.includes('Πράσινο') && !r.ai_tags.includes('Πράσινο'); }, '✕ turns a suggestion down', 10);
  // drag = a human choice
  const complaints = await folderId('Παράπονα');
  const before = (await row('noise')).ai_folder_id;
  await cardOf(noise.text).getByRole('button').first().dragTo(ap.getByRole('button', { name: /^Παράπονα/ }));
  await waitFor(async () => (await row('noise')).folder_id === complaints, 'dragging a message onto a folder files it (a human choice)', 10);
  const nr = await row('noise');
  ok(nr.ai_folder_id === null && (before === null || before === complaints || nr.ai_rejected.includes('folder:' + before)),
    '…replacing the suggested folder (a different one counts as turned down)');
  // the «!» in every folder
  await ap.locator('select[aria-label="Φάκελος"]').first().selectOption({ label: 'Σημαντικά' });
  await waitFor(async () => (await row('leak')).folder_id === await folderId('Σημαντικά'), 'the folder menu files a message too', 10);
  const views = ['Όλα', 'Χρειάζεται έλεγχο', 'Χωρίς φάκελο', 'Σημαντικά', 'Αιτήματα', 'Παράπονα', 'Ιδέες'];
  let urgentSeen = 0;
  for (const v of views) {
    await ap.getByRole('button', { name: new RegExp(`^${v}`) }).first().click();
    for (const s of [leak, fire]) {
      if (await ap.getByText(s.text.slice(0, 40)).count()) { urgentSeen++; ok(await bang(s.text).isVisible(), `«!» on the urgent message in «${v}»`); }
    }
  }
  ok(urgentSeen >= 3, 'urgent messages were checked in several folders');
  await ap.getByRole('button', { name: /^Όλα/ }).first().click();
  // the lists are editable
  await ap.getByRole('button', { name: 'Ρυθμίσεις ταξινόμησης' }).click();
  const words = ap.locator('#urgent-words');
  await words.fill(`${await words.inputValue()}, σαμαράκια`);
  await ap.getByRole('button', { name: 'Αποθήκευση' }).click();
  await waitFor(async () => (await row('trucks')).urgent, 'adding a word to the urgent list marks the messages that contain it', 10);
  ok((await db.query(`select urgent_words from inbox_settings`)).rows[0].urgent_words.includes('σαμαράκια'), 'the list is saved for the mayor');
  await bang(trucks.text).waitFor();
  // sorting again keeps every human decision
  await ap.getByRole('button', { name: 'Ταξινόμηση ξανά' }).click();
  await ap.getByText(/Ταξινομήθηκαν \d+/).waitFor({ timeout: 120000 });
  const [lr, tr, nr2] = [await row('leak'), await row('trees'), await row('noise')];
  ok(lr.tags.includes('Ύδρευση') && !lr.ai_tags.includes('Ύδρευση') && !tr.ai_tags.includes('Πράσινο') && nr2.folder_id === complaints && nr2.ai_folder_id === null,
    'sorting again never overrides or repeats what the mayor decided');
  await admin.ctx.close();

  admin = await openAdmin('dark');
  ap = admin.page;
  await ap.getByText(trucks.text.slice(0, 40)).waitFor();
  const darkAi = await look(ap.locator('[data-kind="ai"]').first());
  ok(await ap.evaluate(() => document.documentElement.classList.contains('dark')) && darkAi.border === 'dashed' && lum(darkAi.color) > 300,
    'dark mode: suggestions keep their dashed outline and stay readable');
  if (process.env.SHOT_INBOX) await ap.screenshot({ path: process.env.SHOT_INBOX.replace(/\.png$/, '-dark.png'), fullPage: true });
  await admin.ctx.close();

  const texts = SAMPLES.flatMap((s) => s.text.split(/[\s,.;!?]+/).filter((w) => w.length > 5)).flatMap((w) => [w, encodeURIComponent(w)]);
  const carried = outside.filter((o) => o.method !== 'GET' || texts.some((w) => o.url.includes(w) || o.body.includes(w)));
  ok(carried.length === 0, 'no message text — no request carrying data at all — left for anywhere but the database');
  const hf = outside.filter((o) => new URL(o.url).origin === 'https://huggingface.co');
  ok(hf.length > 0 && hf.every((o) => o.url.includes(`/resolve/${MODEL.revision}/`)), 'the only thing fetched from Hugging Face is the pinned model');

  ok(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  if (unknown.size) console.log('  (requests answered with an empty list:', [...unknown].join(', '), ')');
} catch (e) {
  const p = browser.contexts().at(-1)?.pages()[0];
  if (p) {
    // A crashed page never answers — do not wait for it forever.
    await p.screenshot({ path: join(tmpdir(), 'lefkada-failure.png'), fullPage: true, timeout: 15000 })
      .then(() => console.log('screenshot:', join(tmpdir(), 'lefkada-failure.png')), () => console.log('(no screenshot: the page did not answer)'));
  }
  console.error(e.message.split('\n').slice(0, 12).join('\n'));
  process.exitCode = 1;
} finally {
  await browser.close(); server.close(); modelServer.close(); await db.close();
  rmSync(certDir, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
}
