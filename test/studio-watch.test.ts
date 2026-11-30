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

const userTurn = (text: string) => (data: any) => { data.chunkedPrompt.chunks.push({ text, role: 'user' }); data.chunkedPrompt.pendingInputs = [{ text: '', role: 'user' }]; };

test('the watcher prepares each request once, never writes Drive, hands it out once and stops at the final answer', async t => {
  const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
  f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'read', path: 'README.md' }] }));
  assert.equal(await watch.tick(), 'waiting');
  const offer = watch.next().continuation!;
  assert.equal(offer.request, 'r1'); assert.equal(offer.prompt, ID);
  assert.equal(await watch.tick(), 'waiting');
  const claimed = watch.claim(offer.id);
  assert.equal(offer.sha256, sha(claimed.message)); assert.match(claimed.message, /hello watcher/);
  assert.throws(() => watch.claim(offer.id), /not available/);
  assert.equal(watch.next().continuation, null);
  assert.throws(() => watch.authorize('other'), /Not authorized/);
  // A save that changed nothing (AI Studio re-saving the open chat) does not block Run.
  f.fake.save(data => { data.runSettings.temperature = 0.4; });
  watch.verify(offer.id); watch.authorize(offer.id);
  assert.throws(() => watch.authorize(offer.id), /Not authorized/);
  watch.report(offer.id, 'submitted', undefined);
  f.fake.save(userTurn(claimed.message));
  assert.equal(await watch.tick(), 'waiting');
  f.fake.say('model', block('All done: README says hello.', 'crossfeed-final'));
  assert.equal(await watch.tick(), 'final');
  assert.equal(watch.final, 'All done: README says hello.');
  assert.equal(f.fake.state.updates, 0);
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

test('a failed submission pauses; an exact manual submission counts as delivered; the turn limit holds', async t => {
  const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
  f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  await watch.tick();
  const message = watch.current!.message;
  f.fake.save(userTurn(message));
  f.fake.say('model', block({ task: TASK, request: 'r2', ops: [{ op: 'list' }] }));
  await watch.tick();
  assert.equal(watch.current!.request, 'r2');
  const offer = watch.next().continuation!;
  watch.claim(offer.id); watch.report(offer.id, 'failed', 'the composer holds different text');
  assert.equal(await watch.tick(), 'paused'); assert.match(watch.paused!, /composer holds different text/);

  const g = fixture(t); const limited = new StudioWatch({ root: g.root, drive: g.fake.drive, directory: g.directory, task: TASK, maxTurns: 1, now: () => 1, log: () => {} }); t.after(() => limited.close());
  g.fake.say('user', 'Go'); g.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  await limited.tick();
  const first = limited.next().continuation!; limited.claim(first.id); limited.verify(first.id); limited.authorize(first.id); limited.report(first.id, 'submitted', undefined);
  g.fake.save(userTurn(limited.current!.message));
  g.fake.say('model', block({ task: TASK, request: 'r2', ops: [{ op: 'list' }] }));
  assert.equal(await limited.tick(), 'limit');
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
  assert.equal((await call('/studio/verify', { method: 'POST', body: JSON.stringify({ id: next.continuation.id }) })).status, 200);
  assert.equal((await call('/studio/authorize', { method: 'POST', body: JSON.stringify({ id: next.continuation.id }) })).status, 200);
  assert.equal((await call('/studio/authorize', { method: 'POST', body: JSON.stringify({ id: next.continuation.id }) })).status, 409);
  assert.equal((await call('/studio/report', { method: 'POST', body: JSON.stringify({ id: next.continuation.id, outcome: 'submitted' }) })).status, 200);
});

test('review regressions: offers bind to the exact conversation; edits withdraw or pause; no message for one conversation twice', async t => {
  const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
  // Two malformed answers produce protocol-error messages with the same text.
  f.fake.say('user', 'Go'); f.fake.say('model', block('{not json'));
  await watch.tick();
  const first = watch.current!;
  assert.match(first.header, /request=protocol-error/);
  const offer = watch.next().continuation!; watch.claim(offer.id); watch.verify(offer.id); watch.authorize(offer.id); watch.report(offer.id, 'submitted', undefined);
  f.fake.save(userTurn(first.message + '\n'));
  f.fake.say('model', block('{not json'));
  await watch.tick();
  const second = watch.current!;
  assert.notEqual(second.id, first.id); assert.equal(second.header.replace(/ ref=\w+/, ''), first.header.replace(/ ref=\w+/, '')); assert.notEqual(second.message, first.message);
  const offer2 = watch.next().continuation!; watch.claim(offer2.id);
  // A metadata-only save: the earlier identical message is not mistaken for delivery.
  f.fake.save(data => { data.runSettings.temperature = 0.5; });
  assert.equal(await watch.tick(), 'waiting'); assert.equal(watch.current!.state, 'claimed'); assert.equal(watch.next().continuation, null);
  // The person writes something else instead: a held message pauses.
  f.fake.save(userTurn('never mind'));
  assert.equal(await watch.tick(), 'paused'); assert.match(watch.paused!, /moved on/);

  // Rewinding to a conversation already answered once, even with a thought added, is refused.
  const g = fixture(t); const rewound = g.make(); t.after(() => rewound.close());
  g.fake.say('user', 'Go'); g.fake.say('model', block('{bad'));
  await rewound.tick();
  const o = rewound.next().continuation!; rewound.claim(o.id); rewound.verify(o.id); rewound.authorize(o.id); rewound.report(o.id, 'submitted', undefined);
  g.fake.save(userTurn(rewound.current!.message)); g.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  await rewound.tick(); assert.equal(rewound.current!.request, 'r1');
  g.fake.save(data => { data.chunkedPrompt.chunks = [data.chunkedPrompt.chunks[0], { text: 'thinking', role: 'model', isThought: true }, data.chunkedPrompt.chunks[1]]; });
  assert.equal(await rewound.tick(), 'paused'); assert.match(rewound.paused!, /already sent/);

  // An unclaimed offer is withdrawn when the person answers differently or edits the answer.
  const h = fixture(t); const other = h.make(); t.after(() => other.close());
  h.fake.say('user', 'Go'); h.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  await other.tick();
  h.fake.save(userTurn('Actually, stop.'));
  assert.equal(await other.tick(), 'waiting');
  assert.equal(other.current, null); assert.equal(h.events.some(event => event.event === 'withdrawn'), true);
  h.fake.say('model', block({ task: TASK, request: 'r2', ops: [{ op: 'list' }] }));
  await other.tick(); const held = other.next().continuation!; other.claim(held.id);
  h.fake.save(data => { data.chunkedPrompt.chunks.at(-1).text = block({ task: TASK, request: 'r3', ops: [{ op: 'list' }] }); });
  assert.equal(await other.tick(), 'paused'); assert.match(other.paused!, /edited/);
  assert.equal(h.fake.state.updates, 0);
});

test('authorization re-reads Drive: a changed conversation, a draft or an unreachable Drive refuses Run', async t => {
  for (const change of ['turn', 'draft', 'offline', 'attachment', 'message-with-attachment', 'unfinished', 'draft-seen-first'] as const) {
    const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
    f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
    await watch.tick();
    const offer = watch.next().continuation!; watch.claim(offer.id); watch.verify(offer.id);
    // Within the quiet period the watcher has not read these yet; authorization still sees them.
    if (change === 'turn') f.fake.save(userTurn('a competing question'));
    if (change === 'draft') f.fake.save(data => { data.chunkedPrompt.pendingInputs = [{ text: 'half a thought', role: 'user' }]; });
    if (change === 'offline') f.fake.drive.download = () => { throw new Error('offline'); };
    if (change === 'attachment') f.fake.save(data => { data.chunkedPrompt.pendingInputs = [{ text: '', role: 'user', driveImage: { id: 'img' } }]; });
    if (change === 'message-with-attachment') f.fake.save(data => { data.chunkedPrompt.pendingInputs = [{ text: watch.current!.message, role: 'user' }, { role: 'user', inlineData: { mimeType: 'image/png' } }]; });
    if (change === 'unfinished') f.fake.save(data => { delete data.chunkedPrompt.chunks.at(-1).finishReason; });
    // The watcher read the draft before authorization: no cached version may wave it through.
    if (change === 'draft-seen-first') { f.fake.save(data => { data.chunkedPrompt.pendingInputs = [{ text: 'my note', role: 'user' }]; }); assert.equal(await watch.tick(), 'waiting'); }
    assert.throws(() => watch.authorize(offer.id), /Not authorized/, change);
    assert.match(watch.paused!, /changed on Drive|could not be checked/);
  }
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
function page(options: { composer?: string; generating?: boolean; attachment?: boolean } = {}) {
  const clicks: string[] = [];
  const state = { generating: !!options.generating, attachment: !!options.attachment, focusStolen: false };
  const box = { querySelector: () => state.attachment ? {} : null };
  const composer = { value: options.composer ?? '', getAttribute: (name: string) => name === 'aria-label' ? 'Enter a prompt' : null, closest: () => box };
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
  const local: Record<string, any> = { url: `http://127.0.0.1:${port}`, token: extensionToken(f.directory), registered: [ID] };
  const session: Record<string, any> = {};
  const open = new Set<number>([1, 2]);
  const area = (store: Record<string, any>) => ({
    get: async (keys: string[]) => Object.fromEntries(keys.filter(key => key in store).map(key => [key, structuredClone(store[key])])),
    set: async (values: Record<string, any>) => { Object.assign(store, structuredClone(values)); },
    remove: async (key: string) => { delete store[key]; },
  });
  let listener: any;
  const chrome = {
    runtime: { id: 'ext', getURL: (p: string) => `chrome-extension://ext/${p}`, onMessage: { addListener: (fn: any) => { listener = fn; } } },
    tabs: { onRemoved: { addListener: () => {} }, get: async (id: number) => { if (!open.has(id)) throw new Error('No tab'); return { id }; } },
    storage: { local: area(local), session: area(session) },
  };
  // A fetch that can be held, to land a revoke while the watcher is being asked.
  let gate: Promise<void> | null = null, gated = '/studio/authorize';
  const slowFetch = async (...args: Parameters<typeof fetch>) => { if (gate && String(args[0]).endsWith(gated)) await gate; return fetch(...args); };
  load('background.js', { chrome, fetch: slowFetch, Date, Promise, JSON, Object, Error });
  const studio = load('controller.js', {}).CrossfeedStudio;
  const tab = (id: number, view: ReturnType<typeof page>, before?: (message: any) => void) => {
    let clock = 0;
    const env = {
      doc: view.doc, location: { pathname: `/u/6/prompts/${ID}` }, now: () => clock, sleep: async (ms: number) => { clock += ms; },
      insert: (element: any, text: string) => { if (view.state.focusStolen) return false; element.value = text; return true; }, sha256: async (text: string) => sha(text),
      send: (message: any) => { before?.(message); return new Promise(resolve => { const sync = listener(message, { id: 'ext', url: `https://aistudio.google.com/u/6/prompts/${ID}`, tab: { id } }, resolve); if (sync === false) resolve(null); }); },
    };
    return { env };
  };
  const self = (message: any) => new Promise(resolve => listener(message, { id: 'ext', url: 'chrome-extension://ext/popup.html' }, resolve));
  return { f, watch, local, session, open, studio, tab, self, hold: (value: Promise<void> | null, route = '/studio/authorize') => { gate = value; gated = route; } };
}
async function staged(x: Awaited<ReturnType<typeof extension>>) {
  x.f.fake.say('user', 'Go'); x.f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'read', path: 'README.md' }] }));
  await x.watch.tick();
  return x.watch.current!.message;
}

test('the extension claims, writes into the empty composer and presses Run exactly once', async t => {
  const x = await extension(t); const message = await staged(x);
  const view = page(); const one = x.tab(1, view);
  let typed = '';
  const watched = x.tab(1, view, msg => { if (msg.type === 'permit') typed = view.composer.value; });
  assert.equal(await x.studio.cycle(watched.env), 'submitted');
  assert.equal(typed, message);
  assert.deepEqual(view.clicks, ['run']); assert.equal(x.session.inflight, undefined); assert.equal(x.watch.current!.state, 'submitted');
  assert.equal(await x.studio.cycle(one.env), 'idle'); assert.deepEqual(view.clicks, ['run']);
  assert.equal(x.f.fake.state.updates, 0);
});

test('two tabs of one chat get one claim and one click', async t => {
  const x = await extension(t); await staged(x);
  const a = page(), b = page();
  const [ra, rb] = await Promise.all([x.studio.cycle(x.tab(1, a).env), x.studio.cycle(x.tab(2, b).env)]);
  assert.deepEqual([ra, rb].sort(), ['claim_refused', 'submitted']);
  assert.deepEqual([...a.clicks, ...b.clicks], ['run']);
});

test('the extension never takes a draft, an attachment, a generating chat or a revoked chat', async t => {
  const x = await extension(t); await staged(x);
  const typing = page({ composer: 'my own question' });
  assert.equal(await x.studio.cycle(x.tab(1, typing).env), 'draft_present'); assert.equal(typing.composer.value, 'my own question');
  assert.equal(await x.studio.cycle(x.tab(1, page({ attachment: true })).env), 'draft_present');
  assert.equal(await x.studio.cycle(x.tab(1, page({ generating: true })).env), 'busy');
  await x.self({ type: 'unregister', prompt: ID });
  assert.equal(await x.studio.cycle(x.tab(1, page()).env), 'not_registered');
  assert.equal(x.watch.current!.state, 'ready');

  // A person starts typing between the claim and the write: left alone, and the watcher pauses.
  await x.self({ type: 'register', prompt: ID });
  const late = page();
  const tl = x.tab(1, late, msg => { if (msg.type === 'claim') late.composer.value = 'wait, one more thing'; });
  assert.equal(await x.studio.cycle(tl.env), 'failed');
  assert.equal(late.composer.value, 'wait, one more thing'); assert.deepEqual(late.clicks, []);
  assert.match(x.watch.paused!, /changed before Crossfeed wrote/);
});

test('a revoke during authorization, a refused permit or a reload mid-flight stops the click and clears what Crossfeed typed', async t => {
  const x = await extension(t); await staged(x);
  const view = page();
  let release!: () => void;
  x.hold(new Promise<void>(resolve => { release = resolve; }));
  const one = x.tab(1, view, msg => { if (msg.type === 'permit') setTimeout(async () => { await x.self({ type: 'unregister', prompt: ID }); release(); }, 20); });
  assert.equal(await x.studio.cycle(one.env), 'failed'); assert.deepEqual(view.clicks, []);
  assert.equal(view.composer.value, '');
  assert.match(x.watch.paused!, /no permit/);
  x.hold(null);

  const y = await extension(t); await staged(y);
  const late = page();
  y.watch.options.claimTimeoutMs = -1; // the watcher already gave up on this claim
  assert.equal(await y.studio.cycle(y.tab(1, late).env), 'failed'); assert.deepEqual(late.clicks, []); assert.equal(late.composer.value, '');

  // The page reloaded while it held the message: reported as unknown, never retried.
  const z = await extension(t); await staged(z);
  const offer = z.watch.next().continuation!;
  z.session.inflight = { id: offer.id, tab: 1, prompt: ID, sha256: offer.sha256, phase: 'permitted' };
  z.watch.claim(offer.id);
  const again = page();
  assert.equal(await z.studio.cycle(z.tab(1, again).env), 'failed'); assert.deepEqual(again.clicks, []);
  assert.match(z.watch.paused!, /reloaded/);
});

test('a message held by a tab that no longer exists is reported, not left blocking every tab', async t => {
  const x = await extension(t); await staged(x);
  const offer = x.watch.next().continuation!;
  x.watch.claim(offer.id);
  x.session.inflight = { id: offer.id, tab: 9, prompt: ID, sha256: offer.sha256, phase: 'claimed' };
  const view = page();
  assert.notEqual(await x.studio.cycle(x.tab(1, view).env), 'other_inflight');
  assert.equal(x.session.inflight, undefined); assert.deepEqual(view.clicks, []);
  assert.match(x.watch.paused!, /tab holding the message closed/);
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

test('review 3: the extension never submits a matching draft, never writes where focus is not, and needs one composer', async t => {
  const x = await extension(t); const message = await staged(x);
  // A person's text identical to the message is still theirs.
  const same = page({ composer: message });
  assert.equal(await x.studio.cycle(x.tab(1, same).env), 'draft_present'); assert.deepEqual(same.clicks, []);
  // Two composers on the page: nothing is chosen.
  const twin = page(); const doc = twin.doc as any; const all = doc.querySelectorAll;
  doc.querySelectorAll = (selector: string) => selector === 'button' ? all(selector) : [twin.composer, { ...twin.composer }];
  assert.equal(await x.studio.cycle(x.tab(1, twin).env), 'no_composer');
  assert.equal(x.watch.current!.state, 'ready');
  // Focus moved elsewhere: nothing is written, nothing pressed, and the watcher pauses.
  const stolen = page(); stolen.state.focusStolen = true;
  assert.equal(await x.studio.cycle(x.tab(1, stolen).env), 'failed');
  assert.equal(stolen.composer.value, ''); assert.deepEqual(stolen.clicks, []);
  assert.match(x.watch.paused!, /could not be focused/);
});

test('review 3: a chat revoked while the watcher hands out the message never receives it', async t => {
  const x = await extension(t); await staged(x);
  let release!: () => void;
  x.hold(new Promise<void>(resolve => { release = resolve; }), '/studio/claim');
  const view = page();
  const one = x.tab(1, view, msg => { if (msg.type === 'claim') setTimeout(async () => { await x.self({ type: 'unregister', prompt: ID }); release(); }, 20); });
  assert.equal(await x.studio.cycle(one.env), 'claim_refused');
  assert.equal(view.composer.value, ''); assert.equal(x.session.inflight, undefined);
  assert.match(x.watch.paused!, /revoked/);
});

test('review 3: results never move to an edited conversation, and a manual delivery is never repeated', async t => {
  const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
  f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'read', path: 'README.md' }] }));
  await watch.tick();
  assert.match(watch.current!.message, /hello watcher/);
  // An earlier turn is edited, the request left as it was: the old results are not offered again.
  f.fake.save(data => { data.chunkedPrompt.chunks[0].text = 'Go, but differently'; });
  await watch.tick();
  assert.doesNotMatch(watch.current!.message, /hello watcher/); assert.match(watch.current!.message, /already used/);

  const g = fixture(t); const other = g.make(); t.after(() => other.close());
  g.fake.say('user', 'Go'); g.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  await other.tick();
  const message = other.current!.message;
  g.fake.save(userTurn(message));
  await other.tick(); assert.equal(other.current, null);
  // Rewound to before the manual submission: the same message is not offered a second time.
  g.fake.save(data => { data.chunkedPrompt.chunks.pop(); });
  assert.equal(await other.tick(), 'paused'); assert.match(other.paused!, /already sent/);
});

test('review 4: Drive is read again once Run is ready; a submission meanwhile stops the click', async t => {
  const x = await extension(t); const message = await staged(x);
  const view = page();
  const one = x.tab(1, view, msg => { if (msg.type === 'permit') x.f.fake.save(userTurn('a question sent from another tab')); });
  assert.equal(await x.studio.cycle(one.env), 'failed');
  assert.deepEqual(view.clicks, []); assert.equal(view.composer.value, '');
  assert.match(x.watch.paused!, /changed on Drive/);
  assert.notEqual(message, '');
  // Two Run buttons found by different rules: nothing is pressed.
  const y = await extension(t); await staged(y);
  const twin = page(); const doc = twin.doc as any; const all = doc.querySelectorAll;
  doc.querySelectorAll = (selector: string) => selector === 'button' ? [...all(selector), { disabled: false, textContent: 'Run', getAttribute: () => null, click() { twin.clicks.push('other'); } }] : all(selector);
  assert.equal(await y.studio.cycle(y.tab(1, twin).env), 'failed'); assert.deepEqual(twin.clicks, []); assert.equal(twin.composer.value, '');
  // A second textarea that only the fallback rule recognises makes the composer ambiguous.
  const z = await extension(t); await staged(z);
  const pair = page(); const pdoc = pair.doc as any; const pall = pdoc.querySelectorAll;
  pdoc.querySelectorAll = (selector: string) => selector === 'textarea' ? [pair.composer, { value: '', getAttribute: (name: string) => name === 'placeholder' ? 'Type a prompt' : null }] : pall(selector);
  assert.equal(await z.studio.cycle(z.tab(1, pair).env), 'no_composer');
});

test('review 4: a delivered message is never offered again, whatever is edited or rewound', async t => {
  // Delivered by the extension, then rewound with an earlier answer's finish marker removed.
  const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
  f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  await watch.tick();
  const first = watch.next().continuation!; watch.claim(first.id); watch.verify(first.id); watch.authorize(first.id); watch.report(first.id, 'submitted', undefined);
  f.fake.save(userTurn(watch.current!.message)); f.fake.say('model', block({ task: TASK, request: 'r2', ops: [{ op: 'list' }] }));
  await watch.tick();
  const second = watch.next().continuation!; const text = watch.current!.message;
  watch.claim(second.id); watch.verify(second.id); watch.authorize(second.id); watch.report(second.id, 'submitted', undefined);
  f.fake.save(userTurn(text)); await watch.tick(); assert.equal(watch.current, null);
  f.fake.save(data => { data.chunkedPrompt.chunks.pop(); delete data.chunkedPrompt.chunks[1].finishReason; });
  assert.equal(await watch.tick(), 'paused'); assert.match(watch.paused!, /already sent/);

  // Staged by a manual `studio step`, sent by hand, then rewound.
  const g = fixture(t);
  await studioMain(['instructions', '--root', g.root, '--task', TASK, '--state-dir', path.dirname(g.directory)], {}, { log: () => {} });
  g.fake.say('user', 'Go'); g.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  await studioMain(['step', '--root', g.root, '--drive', ID, '--state-dir', path.dirname(g.directory)], {}, { log: () => {}, runner: g.fake.runner });
  const pending = g.fake.state.data.chunkedPrompt.pendingInputs[0].text;
  assert.match(pending, /^crossfeed-results/);
  const other = g.make(); t.after(() => other.close());
  assert.equal(await other.tick(), 'waiting'); assert.equal(other.current, null);
  g.fake.save(userTurn(pending)); await other.tick();
  g.fake.save(data => { data.chunkedPrompt.chunks.pop(); });
  assert.equal(await other.tick(), 'paused'); assert.match(other.paused!, /already sent/);

  // Results prepared by a watcher whose state was moved aside pause instead of being offered.
  const h = fixture(t);
  h.fake.say('user', 'Go'); h.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  const lost = h.make(); await lost.tick(); assert.equal(lost.current!.request, 'r1'); await lost.close();
  fs.renameSync(path.join(h.directory, `watch-${ID}.json`), path.join(h.directory, 'moved-aside.json'));
  const third = h.make(); t.after(() => third.close());
  assert.equal(await third.tick(), 'paused'); assert.match(third.paused!, /prepared earlier/);
});

test('review 4: watch state from an older version is not trusted, and a replaced attachment is a new conversation', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.directory, `watch-${ID}.json`), JSON.stringify({ turns: 3, current: null, handed: ['abc'] }), { mode: 0o600 });
  const old = f.make(); t.after(() => old.close());
  assert.equal(old.next().state, 'paused'); assert.match(old.paused!, /older version/);

  const g = fixture(t); const watch = g.make(); t.after(() => watch.close());
  g.fake.save(data => data.chunkedPrompt.chunks.push({ text: 'Look at this', role: 'user', driveImage: { id: 'image-A' } }));
  g.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'read', path: 'README.md' }] }));
  await watch.tick();
  assert.match(watch.current!.message, /hello watcher/);
  g.fake.save(data => { data.chunkedPrompt.chunks[0].driveImage = { id: 'image-B' }; });
  await watch.tick();
  assert.doesNotMatch(watch.current!.message, /hello watcher/); assert.match(watch.current!.message, /already used/);
});

test('review 5: a step staged by hand while the watcher was stopped is never offered, and an outdated extension cannot skip the check', async t => {
  const f = fixture(t);
  await studioMain(['instructions', '--root', f.root, '--task', TASK, '--state-dir', path.dirname(f.directory)], {}, { log: () => {} });
  f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  const first = f.make(); await first.tick(); const offered = first.current!.message; await first.close();
  // Stopped with the offer open; the person stages it with studio step, sends it, rewinds and restarts the watcher.
  await studioMain(['step', '--root', f.root, '--drive', ID, '--state-dir', path.dirname(f.directory)], {}, { log: () => {}, runner: f.fake.runner });
  assert.equal(f.fake.state.data.chunkedPrompt.pendingInputs[0].text, offered);
  f.fake.save(userTurn(offered)); f.fake.save(data => { data.chunkedPrompt.chunks.pop(); });
  const again = f.make(); t.after(() => again.close());
  assert.equal(again.next().continuation, null);
  assert.equal(await again.tick(), 'paused'); assert.match(again.paused!, /already sent/);

  // An extension that asks for the click without the check before writing is refused, and the watcher pauses.
  const g = fixture(t); const watch = g.make(); t.after(() => watch.close());
  g.fake.say('user', 'Go'); g.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  await watch.tick();
  const offer = watch.next().continuation!; watch.claim(offer.id);
  assert.throws(() => watch.authorize(offer.id), /Not authorized/); assert.match(watch.paused!, /update the Crossfeed Studio extension/);

  // A draft saved from another tab that equals the message is not an empty composer.
  const h = fixture(t); const other = h.make(); t.after(() => other.close());
  h.fake.say('user', 'Go'); h.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  await other.tick();
  const o = other.next().continuation!; const message = other.claim(o.id).message;
  h.fake.save(data => { data.chunkedPrompt.pendingInputs = [{ text: message, role: 'user' }]; });
  assert.throws(() => other.verify(o.id), /Not authorized/);
});

test('review 5: attachment key order is not a change, and oversized results carry their own reference', async () => {
  const { parsePrompt, resultsMessage } = await import('../src/studio.ts');
  const a = parsePrompt(JSON.stringify({ chunkedPrompt: { chunks: [{ role: 'user', text: 'x', driveImage: { id: 'i', mime: 'image/png' } }] } }));
  const b = parsePrompt(JSON.stringify({ chunkedPrompt: { chunks: [{ role: 'user', text: 'x', driveImage: { mime: 'image/png', id: 'i' } }] } }));
  assert.equal(a.turns[0].media, b.turns[0].media);
  const huge = [{ id: '1', op: 'read', ok: true, title: 'read big', body: 'x'.repeat(400_000) }];
  const one = resultsMessage({ task: TASK, request: 'r1' }, huge, undefined, 'aaaaaaaaaaaa'), two = resultsMessage({ task: TASK, request: 'r2' }, huge, undefined, 'bbbbbbbbbbbb');
  assert.match(one, /exceed the turn limit/); assert.notEqual(one, two);
});

test('review 6: a record from the earlier format is refused, not answered with a guessed correction', async t => {
  const f = fixture(t);
  f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  fs.mkdirSync(f.directory, { recursive: true, mode: 0o700 });
  // Written by the first published version: one-turn digest, no format mark.
  fs.writeFileSync(path.join(f.directory, 'studio-ledger.json'), JSON.stringify({ issued: { [TASK]: 'x' }, sources: { [`drive:${ID}`]: { task: TASK, requests: { r1: { turn: 'old-digest', message: 'old results', at: 'x', state: 'done' } } } } }), { mode: 0o600 });
  const watch = f.make(); t.after(() => watch.close());
  assert.equal(await watch.tick(), 'waiting');
  assert.equal(watch.current, null);
  assert.equal(f.events.some(event => event.event === 'refused' && /older version/.test(event.error)), true);
});

test('review 6: results staged by hand in one chat do not block identical results in another', async t => {
  const f = fixture(t);
  await studioMain(['instructions', '--root', f.root, '--task', TASK, '--state-dir', path.dirname(f.directory)], {}, { log: () => {} });
  const ask = block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] });
  const file = path.join(f.base, 'other-chat.json');
  fs.writeFileSync(file, JSON.stringify({ chunkedPrompt: { chunks: [{ text: 'Go', role: 'user' }, { text: ask, role: 'model', finishReason: 'STOP' }], pendingInputs: [{ text: '', role: 'user' }] } }));
  await studioMain(['step', '--root', f.root, '--file', file, '--state-dir', path.dirname(f.directory)], {}, { log: () => {} });
  const staged = JSON.parse(fs.readFileSync(file, 'utf8')).chunkedPrompt.pendingInputs[0].text;
  f.fake.say('user', 'Go'); f.fake.say('model', ask);
  const watch = f.make(); t.after(() => watch.close());
  assert.equal(await watch.tick(), 'waiting');
  assert.equal(watch.current!.message, staged); assert.equal(watch.next().state, 'ready');
});
