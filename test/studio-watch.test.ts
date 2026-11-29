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
  // AI Studio's open tab saves over the staged draft: the offer stays, the extension writes the text itself.
  f.fake.save(data => { data.chunkedPrompt.pendingInputs = [{ text: '', role: 'user' }]; });
  assert.equal(await watch.tick(), 'waiting'); assert.equal(watch.next().state, 'ready');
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
  const first = limited.next().continuation!; limited.claim(first.id); limited.report(first.id, 'submitted', undefined);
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
  assert.equal((await call('/studio/report', { method: 'POST', body: JSON.stringify({ id: next.continuation.id, outcome: 'submitted' }) })).status, 200);
});

// ---- The browser controller, run in a VM against a small fake page.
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
function controller() {
  const context: Record<string, any> = {};
  vm.runInNewContext(fs.readFileSync(new URL('../extension-studio/controller.js', import.meta.url), 'utf8'), context);
  return context.CrossfeedStudio;
}
function environment(view: ReturnType<typeof page>, offer: any, message: string, registered = true) {
  const sent: any[] = []; let inflight: any = null; let reloads = 0; let clock = 0;
  const env = {
    doc: view.doc, location: { pathname: `/u/6/prompts/${ID}` }, now: () => clock, sleep: async (ms: number) => { clock += ms; },
    reload: () => { reloads++; }, getInflight: async () => inflight, setInflight: async (value: any) => { inflight = value; },
    setValue: (element: any, text: string) => { element.value = text; }, sha256: async (text: string) => sha(text),
    send: async (request: any) => {
      sent.push(request);
      if (request.type === 'registered') return { registered };
      if (request.type === 'next') return { ok: true, body: { continuation: offer } };
      if (request.type === 'claim') return { ok: true, body: { message } };
      return { ok: true };
    },
  };
  return { env, sent, get inflight() { return inflight; }, get reloads() { return reloads; } };
}

test('the controller claims, reloads, checks the composer and presses Run exactly once', async () => {
  const studio = controller();
  const message = 'crossfeed-results task=cf-Watch1234 request=r1 ops=1\nbody';
  const offer = { id: 'c1', prompt: ID, request: 'r1', sha256: sha(message), header: message.split('\n')[0] };
  assert.equal(studio.promptId('/u/6/prompts/new_chat'), null); assert.equal(studio.promptId(`/prompts/${ID}`), ID);

  const view = page(); const e = environment(view, offer, message);
  assert.equal(await studio.cycle(e.env), 'reloading');
  assert.equal(e.reloads, 1); assert.equal(e.inflight.phase, 'reload'); assert.deepEqual(view.clicks, []);
  // After the reload Drive's staged copy is in the composer.
  view.composer.value = message;
  assert.equal(await studio.cycle(e.env), 'submitted');
  assert.deepEqual(view.clicks, ['run']); assert.equal(e.inflight, null);
  assert.deepEqual(JSON.parse(JSON.stringify(e.sent.filter(request => request.type === 'report'))), [{ type: 'report', id: 'c1', outcome: 'submitted' }]);

  // AI Studio saved over the staged copy: the controller writes the exact text itself.
  const empty = page(); const e2 = environment(empty, offer, message);
  await studio.cycle(e2.env); assert.equal(await studio.cycle(e2.env), 'submitted'); assert.deepEqual(empty.clicks, ['run']);
});

test('the controller never takes a draft, never presses Run twice and refuses unknown text', async () => {
  const studio = controller();
  const message = 'crossfeed-results task=cf-Watch1234 request=r1 ops=1\nbody';
  const offer = { id: 'c1', prompt: ID, request: 'r1', sha256: sha(message), header: message.split('\n')[0] };

  const typing = page({ composer: 'my own question' }); const e1 = environment(typing, offer, message);
  assert.equal(await studio.cycle(e1.env), 'draft_present'); assert.equal(e1.sent.some(request => request.type === 'claim'), false);

  const generating = page({ generating: true }); const e2 = environment(generating, offer, message);
  assert.equal(await studio.cycle(e2.env), 'busy');

  const stranger = page(); const e3 = environment(stranger, offer, message, false);
  assert.equal(await studio.cycle(e3.env), 'not_registered');

  const changed = page(); const e4 = environment(changed, offer, message);
  await studio.cycle(e4.env); changed.composer.value = 'someone else typed this';
  assert.equal(await studio.cycle(e4.env), 'failed'); assert.deepEqual(changed.clicks, []);

  const reloaded = page(); const e5 = environment(reloaded, offer, message);
  await studio.cycle(e5.env); reloaded.composer.value = message;
  await e5.env.setInflight({ ...e5.inflight, phase: 'clicked' });
  assert.equal(await studio.cycle(e5.env), 'failed'); assert.deepEqual(reloaded.clicks, []);
  assert.match(e5.sent.at(-1).detail, /outcome is unknown/);
});

test('studio watch runs to the final answer through the CLI and stops cleanly', async t => {
  const f = fixture(t);
  f.fake.say('user', 'Go'); f.fake.say('model', block('Nothing to read.', 'crossfeed-final'));
  const logs: string[] = [];
  await studioMain(['instructions', '--root', f.root, '--task', TASK, '--state-dir', path.dirname(f.directory)], {}, { log: () => {} });
  const result: any = await studioMain(['watch', '--root', f.root, '--drive', ID, '--task', TASK, '--state-dir', path.dirname(f.directory), '--port', String(45000 + Math.floor(Math.random() * 1000)), '--out', path.join(f.base, 'final.txt')], {},
    { log: message => logs.push(message), runner: f.fake.runner, sleep: async () => {} });
  assert.equal(result.state, 'final'); assert.equal(fs.readFileSync(path.join(f.base, 'final.txt'), 'utf8'), 'Nothing to read.\n');
  assert.equal(fs.existsSync(path.join(f.directory, 'studio.lock')), false);
});
