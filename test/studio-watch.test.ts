import { tempPrefix } from './temp.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DriveSource, PROMPT_MIME } from '../src/studio-drive.ts';
import { StudioWatch, extensionToken, serveWatch } from '../src/studio-watch.ts';
import { studioMain } from '../src/studio-cli.ts';

const TASK = 'cf-Watch1234', ID = 'prompt_ABCDEFGHIJ';
const sha = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
const block = (body: unknown, kind = 'crossfeed-request') => `Working.\n\n\`\`\`${kind}\n${typeof body === 'string' ? body : JSON.stringify(body)}\n\`\`\``;

/** An in-memory Drive file behind a gws-shaped runner, plus helpers that act like AI Studio saving. */
function fakeDrive(base: string) {
  const state = { version: 1, data: { runSettings: { model: 'models/gemini-test' }, chunkedPrompt: { chunks: [] as any[], pendingInputs: [{ text: '', role: 'user' }] } } as any, updates: 0 };
  const runner = (args: string[], cwd?: string) => {
    const params = JSON.parse(args[args.indexOf('--params') + 1]);
    if (args[2] === 'get' && params.alt === 'media') { fs.writeFileSync(path.join(cwd!, args[args.indexOf('--output') + 1]), JSON.stringify(state.data, null, 2)); return { status: 0, stdout: '{}' }; }
    if (args[2] === 'get') return { status: 0, stdout: JSON.stringify({ id: ID, name: 'Chat', mimeType: PROMPT_MIME, version: String(state.version), modifiedTime: 'now' }) };
    if (args[2] === 'update') { state.data = JSON.parse(fs.readFileSync(path.join(cwd!, args[args.indexOf('--upload') + 1]), 'utf8')); state.version++; state.updates++; return { status: 0, stdout: '{}' }; }
    return { status: 1, stdout: '' };
  };
  const save = (mutate: (data: any) => void) => { mutate(state.data); state.version++; };
  const say = (role: 'user' | 'model', text: string) => save(data => data.chunkedPrompt.chunks.push(role === 'model' ? { text, role, finishReason: 'STOP' } : { text, role }));
  return { state, drive: new DriveSource(ID, path.join(base, 'drive'), runner), runner, save, say };
}
function fixture(t: import('node:test').TestContext) {
  const base = fs.mkdtempSync(tempPrefix('crossfeed-watch-'));
  const root = path.join(base, 'repo'), directory = path.join(base, 'state', 'studio');
  fs.mkdirSync(root); fs.mkdirSync(path.join(base, 'state'), { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'README.md'), 'hello watcher\n');
  assert.equal(spawnSync('/usr/bin/git', ['init', '-q', root]).status, 0);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const fake = fakeDrive(base);
  let clock = 1_000_000;
  const events: any[] = [];
  const make = () => new StudioWatch({ root, drive: fake.drive, directory, task: TASK, now: () => clock, log: event => events.push(event) });
  return { base, root, directory, fake, make, events, advance: (ms: number) => { clock += ms; } };
}

test('the watcher stages each request once, hands it out once and stops at the final answer', async t => {
  const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
  f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'read', path: 'README.md' }] }));
  assert.equal(await watch.tick(), 'waiting');
  const offer = watch.next().continuation!;
  assert.equal(offer.request, 'r1'); assert.equal(offer.prompt, ID);
  const pending = f.fake.state.data.chunkedPrompt.pendingInputs[0].text;
  assert.equal(offer.sha256, sha(pending)); assert.match(pending, /hello watcher/);
  // Re-reading without changes does nothing; our own upload is not mistaken for news.
  assert.equal(await watch.tick(), 'waiting'); assert.equal(f.fake.state.updates, 1);
  const claimed = watch.claim(offer.id);
  assert.equal(claimed.message, pending);
  assert.throws(() => watch.claim(offer.id), /not available/);
  assert.equal(watch.next().continuation, null);
  assert.throws(() => watch.authorize('other'), /Not authorized/);
  watch.authorize(offer.id);
  assert.throws(() => watch.authorize(offer.id), /Not authorized/);
  watch.report(offer.id, 'submitted', undefined);
  // AI Studio saves the submitted turn, then the next answer.
  f.fake.save(data => { data.chunkedPrompt.chunks.push({ text: pending, role: 'user' }); data.chunkedPrompt.pendingInputs = [{ text: '', role: 'user' }]; });
  assert.equal(await watch.tick(), 'waiting');
  f.fake.say('model', block('All done: README says hello.', 'crossfeed-final'));
  assert.equal(await watch.tick(), 'final');
  assert.equal(watch.final, 'All done: README says hello.');
  assert.deepEqual(f.events.map(event => event.event), ['staged', 'claimed', 'submitted', 'delivered', 'awaiting_model', 'final']);
});

test('the watcher pauses instead of guessing, and a restart never re-offers a claimed message', async t => {
  const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
  f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  await watch.tick();
  const offer = watch.next().continuation!;
  watch.claim(offer.id);
  const restarted = f.make(); t.after(() => restarted.close());
  assert.equal(restarted.next().state, 'paused'); assert.equal(restarted.next().continuation, null);
  assert.equal(await restarted.tick(), 'paused');
  f.advance(4 * 60_000);
  assert.equal(await watch.tick(), 'paused');
  assert.match(watch.paused!, /never reported/);
});

test('a failed submission pauses; a human pressing Run counts as delivered; the turn limit holds', async t => {
  const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
  f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  await watch.tick();
  // AI Studio's open tab saves over the staged draft: the offer stays and the watcher puts the same text back.
  f.fake.save(data => { data.chunkedPrompt.pendingInputs = [{ text: '', role: 'user' }]; });
  assert.equal(await watch.tick(), 'waiting'); assert.equal(watch.next().state, 'ready');
  assert.equal(f.fake.state.data.chunkedPrompt.pendingInputs[0].text, watch.current!.message);
  const message = watch.current!.message;
  // A person submits it by hand.
  f.fake.save(data => { data.chunkedPrompt.chunks.push({ text: message, role: 'user' }); data.chunkedPrompt.pendingInputs = [{ text: '', role: 'user' }]; });
  f.fake.say('model', block({ task: TASK, request: 'r2', ops: [{ op: 'list' }] }));
  await watch.tick();
  assert.equal(watch.current!.request, 'r2');
  const offer = watch.next().continuation!;
  watch.claim(offer.id); watch.report(offer.id, 'failed', 'the composer holds different text');
  assert.equal(await watch.tick(), 'paused'); assert.match(watch.paused!, /composer holds different text/);

  const g = fixture(t); const limited = new StudioWatch({ root: g.root, drive: g.fake.drive, directory: g.directory, task: TASK, maxTurns: 1, now: () => 1, log: () => {} }); t.after(() => limited.close());
  g.fake.say('user', 'Go'); g.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  await limited.tick();
  const first = limited.next().continuation!; limited.claim(first.id); limited.authorize(first.id); limited.report(first.id, 'submitted', undefined);
  g.fake.save(data => { data.chunkedPrompt.chunks.push({ text: limited.current!.message, role: 'user' }); data.chunkedPrompt.pendingInputs = [{ text: '', role: 'user' }]; });
  g.fake.say('model', block({ task: TASK, request: 'r2', ops: [{ op: 'list' }] }));
  const events: any[] = []; limited.options.log = event => events.push(event);
  const result = await limited.tick();
  assert.equal(result, 'limit', JSON.stringify(events));
});

test('the extension endpoint needs the token and a local Host, and claims once', async t => {
  const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
  f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  await watch.tick();
  const token = extensionToken(f.directory);
  assert.equal(extensionToken(f.directory), token);
  assert.equal(fs.statSync(path.join(f.directory, 'extension-token')).mode & 0o777, 0o600);
  const port = 43000 + Math.floor(Math.random() * 2000);
  const live = await serveWatch(watch, token, port); t.after(() => new Promise(resolve => live.close(resolve)));
  const call = (route: string, init: RequestInit = {}, auth = token) => fetch(`http://127.0.0.1:${port}${route}`, { ...init, headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' } });
  assert.equal((await call('/studio/next', {}, 'wrong')).status, 401);
  const next = await (await call('/studio/next')).json();
  assert.equal(next.continuation.request, 'r1');
  const first = await call('/studio/claim', { method: 'POST', body: JSON.stringify({ id: next.continuation.id }) });
  assert.equal(first.status, 200); assert.match((await first.json()).message, /^crossfeed-results task=cf-Watch1234 request=r1/);
  assert.equal((await call('/studio/claim', { method: 'POST', body: JSON.stringify({ id: next.continuation.id }) })).status, 409);
  assert.equal((await call('/studio/authorize', { method: 'POST', body: JSON.stringify({ id: next.continuation.id }) })).status, 200);
  assert.equal((await call('/studio/authorize', { method: 'POST', body: JSON.stringify({ id: next.continuation.id }) })).status, 409);
  assert.equal((await call('/studio/report', { method: 'POST', body: JSON.stringify({ id: next.continuation.id, outcome: 'submitted' }) })).status, 200);
});

test('review regressions: exact delivery after the turn, withdrawn offers, no second hand-out, unknown writes pause', async t => {
  const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
  // Two malformed answers produce protocol-error messages with the same header.
  f.fake.say('user', 'Go'); f.fake.say('model', block('{not json'));
  await watch.tick();
  const first = watch.current!;
  assert.match(first.header, /request=protocol-error/);
  const offer = watch.next().continuation!; watch.claim(offer.id); watch.authorize(offer.id); watch.report(offer.id, 'submitted', undefined);
  f.fake.save(data => { data.chunkedPrompt.chunks.push({ text: first.message + '\n', role: 'user' }); data.chunkedPrompt.pendingInputs = [{ text: '', role: 'user' }]; });
  f.fake.say('model', block('{still not json'));
  await watch.tick();
  const second = watch.current!;
  assert.notEqual(second.id, first.id); assert.equal(second.header, first.header);
  const offer2 = watch.next().continuation!; watch.claim(offer2.id);
  // A metadata-only save: the older message with the same header is not mistaken for delivery.
  f.fake.save(data => { data.runSettings.temperature = 0.5; });
  assert.equal(await watch.tick(), 'waiting'); assert.equal(watch.current!.state, 'claimed'); assert.equal(watch.next().continuation, null);
  // The person writes something else instead: a claimed message pauses.
  f.fake.save(data => { data.chunkedPrompt.chunks.push({ text: 'never mind', role: 'user' }); data.chunkedPrompt.pendingInputs = [{ text: '', role: 'user' }]; });
  assert.equal(await watch.tick(), 'paused'); assert.match(watch.paused!, /moved on/);

  const g = fixture(t); const other = g.make(); t.after(() => other.close());
  g.fake.say('user', 'Go'); g.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  await other.tick();
  // An unclaimed offer is withdrawn when the person answers differently; their new turn is what counts.
  g.fake.save(data => { data.chunkedPrompt.chunks.push({ text: 'Actually, stop.', role: 'user' }); data.chunkedPrompt.pendingInputs = [{ text: '', role: 'user' }]; });
  assert.equal(await other.tick(), 'waiting');
  assert.equal(other.current, null); assert.equal(g.events.some(event => event.event === 'withdrawn'), true);

  // A Drive write whose outcome is unknown pauses instead of retrying.
  const h = fixture(t); const failing = h.make(); t.after(() => failing.close());
  h.fake.say('user', 'Go'); h.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  const upload = h.fake.drive.upload.bind(h.fake.drive);
  h.fake.drive.upload = () => { throw new Error('network'); };
  assert.equal(await failing.tick(), 'paused'); assert.match(failing.paused!, /could not be confirmed/);
  h.fake.drive.upload = upload;
});

test('the watcher waits for AI Studio to finish saving before it reads', async t => {
  const f = fixture(t);
  let clock = Date.parse('2026-11-30T00:00:00Z');
  const watch = new StudioWatch({ root: f.root, drive: f.fake.drive, directory: f.directory, task: TASK, now: () => clock, log: () => {} }); t.after(() => watch.close());
  f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  const meta = f.fake.drive.meta.bind(f.fake.drive);
  f.fake.drive.meta = () => ({ ...meta(), modifiedTime: new Date(clock - 3000).toISOString() });
  assert.equal(await watch.tick(), 'waiting'); assert.equal(watch.current, null);
  f.fake.drive.meta = () => ({ ...meta(), modifiedTime: new Date(clock - 20000).toISOString() });
  assert.equal(await watch.tick(), 'waiting'); assert.equal(watch.current!.request, 'r1');
});

// ---- The extension: the real background worker and controller, a fake page and chrome, and a real watcher endpoint.
function page(options: { composer?: string; generating?: boolean } = {}) {
  const clicks: string[] = [];
  const state = { generating: !!options.generating };
  const composer = { value: options.composer ?? '', getAttribute: (name: string) => name === 'aria-label' ? 'Enter a prompt' : null };
  const run = { disabled: false, get textContent() { return state.generating ? 'progress_activity Stop' : 'Run keyboard_return'; }, getAttribute: (name: string) => name === 'aria-label' && !state.generating ? 'Run' : null,
    click() { clicks.push('run'); state.generating = true; composer.value = ''; } };
  const settings = { disabled: false, textContent: 'Run settings', getAttribute: () => null, click() { clicks.push('settings'); } };
  const doc = { querySelector: (selector: string) => selector.startsWith('textarea[aria-label="Enter a prompt"]') ? composer : null, querySelectorAll: (selector: string) => selector === 'button' ? [settings, run] : [composer] };
  return { doc, composer, clicks, state };
}
function load(file: string, context: Record<string, any>) {
  vm.runInNewContext(fs.readFileSync(new URL(`../extension-studio/${file}`, import.meta.url), 'utf8'), context);
  return context;
}
async function extension(t: import('node:test').TestContext) {
  const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
  const port = 46000 + Math.floor(Math.random() * 3000);
  const server = await serveWatch(watch, extensionToken(f.directory), port); t.after(() => new Promise(resolve => server.close(resolve)));
  const store: Record<string, any> = { url: `http://127.0.0.1:${port}`, token: extensionToken(f.directory), registered: [ID] };
  let listener: any;
  const chrome = {
    runtime: { id: 'ext', getURL: (p: string) => `chrome-extension://ext/${p}`, onMessage: { addListener: (fn: any) => { listener = fn; } } },
    tabs: { onRemoved: { addListener: () => {} } },
    storage: { local: {
      get: async (keys: string[]) => Object.fromEntries(keys.filter(key => key in store).map(key => [key, structuredClone(store[key])])),
      set: async (values: Record<string, any>) => { Object.assign(store, structuredClone(values)); },
      remove: async (key: string) => { delete store[key]; },
    } },
  };
  load('background.js', { chrome, fetch, Date, Promise, JSON, Object, Error });
  const studio = load('controller.js', {}).CrossfeedStudio;
  const tab = (id: number, view: ReturnType<typeof page>) => {
    let clock = 0, reloads = 0;
    const env = {
      doc: view.doc, location: { pathname: `/u/6/prompts/${ID}` }, now: () => clock, sleep: async (ms: number) => { clock += ms; },
      reload: () => { reloads++; }, sha256: async (text: string) => sha(text),
      send: (message: any) => new Promise(resolve => { const sync = listener(message, { id: 'ext', url: `https://aistudio.google.com/u/6/prompts/${ID}`, tab: { id } }, resolve); if (sync === false) resolve(null); }),
    };
    return { env, get reloads() { return reloads; } };
  };
  const self = (message: any) => new Promise(resolve => listener(message, { id: 'ext', url: 'chrome-extension://ext/popup.html' }, resolve));
  return { f, watch, store, studio, tab, self };
}
async function staged(x: Awaited<ReturnType<typeof extension>>) {
  x.f.fake.say('user', 'Go'); x.f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'read', path: 'README.md' }] }));
  await x.watch.tick();
  return x.f.fake.state.data.chunkedPrompt.pendingInputs[0].text as string;
}

test('the extension claims, reloads, checks the composer and presses Run exactly once', async t => {
  const x = await extension(t); const message = await staged(x);
  const view = page(); const one = x.tab(1, view);
  assert.equal(await x.studio.cycle(one.env), 'reloading'); assert.equal(one.reloads, 1); assert.deepEqual(view.clicks, []);
  view.composer.value = message; // Drive's staged copy after the reload
  assert.equal(await x.studio.cycle(one.env), 'submitted');
  assert.deepEqual(view.clicks, ['run']); assert.equal(x.store.inflight, undefined); assert.equal(x.watch.current!.state, 'submitted');
  assert.equal(await x.studio.cycle(one.env), 'idle'); assert.deepEqual(view.clicks, ['run']);
});

test('two tabs of one chat get one claim and one click', async t => {
  const x = await extension(t); const message = await staged(x);
  const a = page(), b = page(); const ta = x.tab(1, a), tb = x.tab(2, b);
  const [ra, rb] = await Promise.all([x.studio.cycle(ta.env), x.studio.cycle(tb.env)]);
  assert.deepEqual([ra, rb].sort(), ['claim_refused', 'reloading']);
  const [winner, loser, wv, lv] = ra === 'reloading' ? [ta, tb, a, b] : [tb, ta, b, a];
  wv.composer.value = message; lv.composer.value = message;
  const [rw, rl] = await Promise.all([x.studio.cycle(winner.env), x.studio.cycle(loser.env)]);
  assert.equal(rw, 'submitted'); assert.equal(rl, 'other_inflight');
  assert.deepEqual([...a.clicks, ...b.clicks], ['run']);
});

test('the extension never takes a draft, an edited message, a revoked chat or a paused watcher', async t => {
  const x = await extension(t); const message = await staged(x);
  const typing = page({ composer: 'my own question' });
  assert.equal(await x.studio.cycle(x.tab(1, typing).env), 'draft_present'); assert.equal(x.watch.current!.state, 'ready');
  assert.equal(await x.studio.cycle(x.tab(1, page({ generating: true })).env), 'busy');
  await x.self({ type: 'unregister', prompt: ID });
  assert.equal(await x.studio.cycle(x.tab(1, page()).env), 'not_registered');
  await x.self({ type: 'register', prompt: ID });

  // The staged header survives but the body was edited: left alone, and the watcher pauses.
  const edited = page(); const te = x.tab(1, edited);
  assert.equal(await x.studio.cycle(te.env), 'reloading');
  edited.composer.value = message.split('\n')[0] + '\nsomeone edited this';
  assert.equal(await x.studio.cycle(te.env), 'failed'); assert.deepEqual(edited.clicks, []);
  assert.match(x.watch.paused!, /exactly the staged text/);
});

test('revoking the chat or a watcher timeout after the claim stops the click', async t => {
  const x = await extension(t); const message = await staged(x);
  const view = page(); const one = x.tab(1, view);
  await x.studio.cycle(one.env);
  await x.self({ type: 'unregister', prompt: ID });
  view.composer.value = message;
  assert.equal(await x.studio.cycle(one.env), 'failed'); assert.deepEqual(view.clicks, []);
  assert.match(x.watch.paused!, /no permit/);

  const y = await extension(t); const message2 = await staged(y);
  const late = page(); const tl = y.tab(1, late);
  await y.studio.cycle(tl.env);
  y.watch.options.claimTimeoutMs = -1; // the watcher already gave up on this claim
  late.composer.value = message2;
  assert.equal(await y.studio.cycle(tl.env), 'failed'); assert.deepEqual(late.clicks, []);

  // A reload after the permit is reported as unknown, never retried.
  const z = await extension(t); const message3 = await staged(z);
  const again = page(); const ta = z.tab(1, again);
  await z.studio.cycle(ta.env);
  z.store.inflight.phase = 'permitted';
  again.composer.value = message3;
  assert.equal(await z.studio.cycle(ta.env), 'failed'); assert.deepEqual(again.clicks, []);
  assert.match(z.watch.paused!, /outcome is unknown/);
});

test('studio watch runs to the final answer through the CLI and stops cleanly', async t => {
  const f = fixture(t);
  f.fake.say('user', 'Go'); f.fake.say('model', block('Nothing to read.', 'crossfeed-final'));
  const logs: string[] = [];
  await studioMain(['instructions', '--root', f.root, '--task', TASK, '--state-dir', path.dirname(f.directory)], {}, { log: () => {} });
  const result: any = await studioMain(['watch', '--root', f.root, '--drive', ID, '--task', TASK, '--state-dir', path.dirname(f.directory), '--port', String(45000 + Math.floor(Math.random() * 1000)), '--out', path.join(f.base, 'final.txt')], {},
    { log: message => logs.push(message), runner: f.fake.runner, sleep: async () => {} });
  assert.equal(result.state, 'final'); assert.equal(result.exitCode, 0); assert.equal(fs.readFileSync(path.join(f.base, 'final.txt'), 'utf8'), 'Nothing to read.\n');
  assert.equal(fs.existsSync(path.join(f.directory, 'studio.lock')), false);
});

test('a paused watch exits 2, and a failed start releases the lock', async t => {
  const f = fixture(t);
  await studioMain(['instructions', '--root', f.root, '--task', TASK, '--state-dir', path.dirname(f.directory)], {}, { log: () => {} });
  f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  const port = 49000 + Math.floor(Math.random() * 500);
  let ticks = 0;
  // The extension claims, then reports that it could not submit: the watch pauses.
  const run = studioMain(['watch', '--root', f.root, '--drive', ID, '--task', TASK, '--state-dir', path.dirname(f.directory), '--port', String(port)], {},
    { log: () => {}, runner: f.fake.runner, sleep: async () => {
      ticks++;
      if (ticks === 1) {
        const token = fs.readFileSync(path.join(f.directory, 'extension-token'), 'utf8');
        const next = await (await fetch(`http://127.0.0.1:${port}/studio/next`, { headers: { Authorization: `Bearer ${token}` } })).json();
        await fetch(`http://127.0.0.1:${port}/studio/claim`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ id: next.continuation.id }) });
        await fetch(`http://127.0.0.1:${port}/studio/report`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ id: next.continuation.id, outcome: 'failed', detail: 'test' }) });
      }
      if (ticks > 50) throw new Error('the watch never paused');
    } });
  const result: any = await run;
  assert.equal(result.state, 'paused'); assert.equal(result.exitCode, 2);
  assert.equal(fs.existsSync(path.join(f.directory, 'studio.lock')), false);

  const http = await import('node:http');
  const blocker = http.createServer({}, () => {}); await new Promise<void>(resolve => blocker.listen(port + 1, '127.0.0.1', () => resolve()));
  t.after(() => new Promise(resolve => blocker.close(resolve)));
  await assert.rejects(studioMain(['watch', '--root', f.root, '--drive', ID, '--state-dir', path.dirname(f.directory), '--port', String(port + 1)], {}, { log: () => {}, runner: f.fake.runner, sleep: async () => {} }));
  assert.equal(fs.existsSync(path.join(f.directory, 'studio.lock')), false);
});
