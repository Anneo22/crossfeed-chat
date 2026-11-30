import { tempPrefix } from './temp.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DriveSource, PROMPT_MIME } from '../src/studio-drive.ts';
import { StudioWatch, extensionToken, serveWatch } from '../src/studio-watch.ts';
import { studioMain } from '../src/studio-cli.ts';
import { makeStudio, promptOf, STUDIO_URL } from '../extension/studio.ts';

const TASK = 'cf-Watch1234', ID = 'prompt_ABCDEFGHIJ';
const sha = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
const block = (body: unknown, kind = 'crossfeed-request') => `Working.\n\n\`\`\`${kind}\n${typeof body === 'string' ? body : JSON.stringify(body)}\n\`\`\``;

/** An in-memory Drive file behind a gws-shaped runner, plus helpers that act like AI Studio saving. */
function fakeDrive(base: string) {
  const state = { version: 1, frozen: false, modified: 0, data: { runSettings: { model: 'models/gemini-test' }, chunkedPrompt: { chunks: [] as any[], pendingInputs: [{ text: '', role: 'user' }] } } as any, updates: 0 };
  const runner = (args: string[], cwd?: string) => {
    const params = JSON.parse(args[args.indexOf('--params') + 1]);
    if (args[2] === 'get' && params.alt === 'media') { fs.writeFileSync(path.join(cwd!, args[args.indexOf('--output') + 1]), JSON.stringify(state.data, null, 2)); return { status: 0, stdout: '{}' }; }
    if (args[2] === 'get') return { status: 0, stdout: JSON.stringify({ id: ID, name: 'Chat', mimeType: PROMPT_MIME, version: String(state.version), modifiedTime: state.modified ? new Date(state.modified).toISOString() : 'now' }) };
    if (args[2] === 'update') { state.data = JSON.parse(fs.readFileSync(path.join(cwd!, args[args.indexOf('--upload') + 1]), 'utf8')); state.version++; state.updates++; return { status: 0, stdout: '{}' }; }
    return { status: 1, stdout: '' };
  };
  // Exercise the defensive change key with a timestamp-only change.
  const save = (mutate: (data: any) => void) => { mutate(state.data); if (state.frozen) state.modified = (state.modified || 1) + 1; else state.version++; };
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

test('Studio refuses malformed private token files instead of starting a watcher', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.directory, { mode: 0o700 });
  for (const invalid of ['', 'x', 'A'.repeat(42) + 'B', 'A'.repeat(43) + '=', 'A'.repeat(43) + '\n', ' '.repeat(43)]) {
    fs.writeFileSync(path.join(f.directory, 'extension-token'), invalid, { mode: 0o600 });
    await assert.rejects(studioMain(['watch', '--drive', ID, '--root', f.root, '--state-dir', path.dirname(f.directory)],
      {}, { runner: f.fake.runner, signal: AbortSignal.abort(), log() {} }), /malformed.*extension token/i);
  }
});

test('Studio atomically publishes a complete private token on first use', t => {
  const f = fixture(t), file = path.join(f.directory, 'extension-token');
  let published = 0;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (to === file) {
      assert.equal(fs.existsSync(to), false);
      assert.equal(fs.statSync(from).mode & 0o777, 0o600);
      const bytes = fs.readFileSync(from, 'utf8');
      assert.ok(bytes.length === 43 && Buffer.from(bytes, 'base64url').toString('base64url') === bytes);
      published++;
    }
    rename(from, to);
  });
  const token = extensionToken(f.directory);
  assert.ok(extensionToken(f.directory) === token);
  assert.equal(published, 1);
});

test('serveWatch rejects an empty credential before listening', async t => {
  const f = fixture(t), watch = f.make(); t.after(() => watch.close());
  await assert.rejects(async () => {
    const server = await serveWatch(watch, '', 0);
    await new Promise(resolve => server.close(resolve));
  }, /token/i);
});

test('the extension endpoint needs the token and a local Host, and claims once', async t => {
  const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
  f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }));
  await watch.tick();
  const token = extensionToken(f.directory);
  assert.ok(extensionToken(f.directory) === token);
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

test('studio watch runs to the final answer through the CLI and stops cleanly', async t => {
  const f = fixture(t);
  f.fake.say('user', 'Go'); f.fake.say('model', block('Nothing to read.', 'crossfeed-final'));
  const logs: string[] = [];
  await studioMain(['instructions', '--root', f.root, '--task', TASK, '--state-dir', path.dirname(f.directory)], {}, { log: () => {} });
  const result: any = await studioMain(['watch', '--root', f.root, '--drive', ID, '--task', TASK, '--state-dir', path.dirname(f.directory), '--port', String(45000 + Math.floor(Math.random() * 1000)), '--submit-timeout', '30', '--out', path.join(f.base, 'final.txt')], {},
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
  assert.throws(() => watch.authorize(offer.id), /Not authorized/); assert.match(watch.paused!, /update and reload the Crossfeed Chat extension/);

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

// ---- The Crossfeed Chat extension's AI Studio side: extension/studio.ts with a fake chrome and page, against a real watcher endpoint.
function page(options: { composer?: string; generating?: boolean; attachment?: boolean; prompt?: string } = {}) {
  const clicks: string[] = [];
  const state = { generating: !!options.generating, attachment: !!options.attachment, focusStolen: false, extraRun: false, extraComposer: false, closed: false };
  const doc: any = { activeElement: null as any };
  const box = { querySelector: () => state.attachment ? {} : null };
  const attributes: Record<string, string> = { 'aria-label': 'Enter a prompt' };
  const composer: any = { isConnected: true, value: options.composer ?? '', selectionStart: 0, selectionEnd: 0, closest: () => box, dispatchEvent: () => true, attributes,
    getAttribute: (name: string) => attributes[name] ?? null, setAttribute: (name: string, value: string) => { attributes[name] = value; }, removeAttribute: (name: string) => { delete attributes[name]; },
    focus() { if (!state.focusStolen) doc.activeElement = composer; }, select() { composer.selectionStart = 0; composer.selectionEnd = composer.value.length; } };
  const run = { get disabled() { return false; }, get textContent() { return state.generating ? 'progress_activity Stop' : 'Run keyboard_return'; },
    getAttribute: (name: string) => name === 'aria-label' && !state.generating ? 'Run' : null, click() { clicks.push('run'); state.generating = true; composer.value = ''; } };
  const other = { disabled: false, textContent: 'Run', getAttribute: () => null, click() { clicks.push('other'); } };
  const settings = { disabled: false, textContent: 'Run settings', getAttribute: () => null, click() { clicks.push('settings'); } };
  const twin = { value: '', getAttribute: (name: string) => name === 'placeholder' ? 'Type a prompt' : null };
  doc.querySelectorAll = (selector: string) => selector === 'ms-run-button button' ? [run] : selector === 'button' ? [settings, run, ...(state.extraRun ? [other] : [])]
    : selector === 'textarea' ? [composer, ...(state.extraComposer ? [twin] : [])] : selector.startsWith('textarea[aria-label="Enter a prompt"]') ? [composer] : [];
  doc.execCommand = (command: string, _: boolean, text: string) => {
    if (doc.activeElement !== composer) return false;
    composer.value = command === 'delete' ? '' : text; return true;
  };
  const url = `https://aistudio.google.com/u/6/prompts/${options.prompt ?? ID}`;
  return { doc, composer, clicks, state, url, documentId: 'doc-' + Math.random().toString(36).slice(2) };
}
async function extension(t: import('node:test').TestContext, options: { namedOnly?: boolean; hold?: (route: string) => Promise<void> | void } = {}) {
  const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
  const port = 46000 + Math.floor(Math.random() * 3000);
  const origin = `chrome-extension://${'a'.repeat(32)}`, token = extensionToken(f.directory);
  const server = await serveWatch(watch, token, port);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const local: Record<string, any> = { studioURL: `http://127.0.0.1:${port}`, studioToken: token, studioAllowed: options.namedOnly ? [] : [ID] };
  const session: Record<string, any> = {};
  const area = (store: Record<string, any>) => ({
    get: async (keys: string[]) => Object.fromEntries(keys.filter(key => key in store).map(key => [key, structuredClone(store[key])])),
    set: async (values: Record<string, any>) => { Object.assign(store, structuredClone(values)); },
    remove: async (key: string) => { delete store[key]; },
  });
  const tabs = new Map<number, ReturnType<typeof page>>();
  const calls: string[] = [];
  const debug: string[] = [];
  const event = <T extends unknown[]>() => {
    const listeners: ((...args: T) => void)[] = [];
    return { reset: () => { listeners.length = 0; }, addListener: (listener: (...args: T) => void) => listeners.push(listener), fire: (...args: T) => listeners.forEach(listener => listener(...args)) };
  };
  const detached = event<[{ tabId: number }, string]>(), updated = event<[number, { url: string }]>();
  const browser = {
    debugger: {
      onDetach: detached,
      attach: async (target: { tabId: number }) => { debug.push(`attach ${target.tabId}`); },
      detach: async (target: { tabId: number }) => { debug.push(`detach ${target.tabId}`); },
      sendCommand: async (target: { tabId: number }, method: string, params: Record<string, unknown>) => { if (method === 'Emulation.setFocusEmulationEnabled') assert.deepEqual(params, { enabled: true }); if (method === 'Page.setWebLifecycleState') assert.deepEqual(params, { state: 'active' }); debug.push(`${method} ${target.tabId}`); },
    },
    storage: { local: area(local), session: area(session) },
    tabs: { onUpdated: updated, query: async ({ url }: { url?: string }) => [...tabs].filter(([, view]) => !url || url === 'https://aistudio.google.com/*' && view.url.startsWith('https://aistudio.google.com/')).map(([id, view]) => ({ id, url: view.url })), get: async (id: number) => ({ id, url: tabs.get(id)?.url }) },
    scripting: { executeScript: async ({ target, func, args }: any) => {
      const view = tabs.get(target.tabId);
      calls.push(args[0]);
      if (!view || view.state.closed) throw new Error('No tab with id');
      if (target.documentIds && !target.documentIds.includes(view.documentId)) throw new Error('No document with id');
      const saved = { document: (globalThis as any).document, location: (globalThis as any).location };
      Object.assign(globalThis, { document: view.doc, location: new URL(view.url) });
      try { return [{ result: func(...args), documentId: view.documentId }]; } finally { Object.assign(globalThis, saved); }
    } },
  };
  const fetcher = async (url: string, init: any) => { await options.hold?.(new URL(url).pathname); return fetch(url, { ...init, headers: { ...init.headers, Origin: origin } }) as any; };
  // The loop's 3-second rest never ends here, so a loop started by `allow` makes one pass and stops.
  const start = (wire = fetcher) => makeStudio(browser as any, wire, ms => ms === 3000 ? new Promise(() => {}) : Promise.resolve());
  const studio = start();
  const staged = async () => {
    f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'read', path: 'README.md' }] }));
    await watch.tick();
    return watch.current!.message;
  };
  return { f, watch, local, session, tabs, calls, studio, staged, debug, browser, detached, updated, start };
}

test('watcher consent: the token-authenticated named chat continues without Allow', async t => {
  const x = await extension(t, { namedOnly: true });
  await x.staged(); const view = page(); x.tabs.set(1, view);
  assert.equal(await x.studio.tick(), 'submitted');
  assert.deepEqual(view.clicks, ['run']);
  assert.deepEqual(x.local.studioAllowed, []); // This pass never grants persistent permission.
  await x.studio.tick(); assert.ok(x.debug.includes('Page.setWebLifecycleState 1'));
  const status = await x.studio.control({ op: 'status', prompt: ID }) as any;
  assert.equal(status.allowed, true); assert.equal(status.watcherNamed, true);
  assert.equal((await x.studio.control({ op: 'status', prompt: 'another_chat_123' }) as any).allowed, false);
});

test('watcher consent: Stop survives a restart and takes precedence even over explicit Allow', async t => {
  const x = await extension(t, { namedOnly: true }); await x.staged(); x.tabs.set(1, page());
  await x.studio.control({ op: 'stop', prompt: ID });
  assert.deepEqual(x.local.studioStopped, [ID]);
  x.local.studioAllowed = [ID]; // Even if both lists contain it, Stop wins.
  const restarted = x.start();
  assert.equal(await restarted.tick(), 'not_allowed'); assert.deepEqual(x.calls, []);
  assert.equal((await restarted.control({ op: 'status', prompt: ID }) as any).allowed, false);
  await restarted.control({ op: 'allow', prompt: ID });
  assert.deepEqual(x.local.studioStopped, []); assert.deepEqual(x.local.studioAllowed, [ID]);
});

test('watcher consent: Stop during a held verify or authorize prevents Run', async t => {
  for (const route of ['/studio/verify', '/studio/authorize']) {
    let x!: Awaited<ReturnType<typeof extension>>;
    let held = false;
    x = await extension(t, { namedOnly: true, hold: async at => {
      if (at === route) { held = true; await x.studio.control({ op: 'stop', prompt: ID }); }
    } });
    await x.staged(); const view = page(); x.tabs.set(1, view);
    assert.equal(await x.studio.tick(), 'failed'); assert.ok(held, route);
    assert.equal(x.calls.includes('write'), route === '/studio/authorize');
    assert.deepEqual(view.clicks, []); assert.equal(view.composer.value, '');
    assert.match(x.watch.paused!, /revoked|no longer allowed/);
  }
});

test('watcher consent: Cancel on the debugging bar stops the watcher-named chat', async t => {
  const x = await extension(t, { namedOnly: true }); await x.staged(); x.tabs.set(1, page());
  assert.equal(await x.studio.tick(), 'submitted'); await x.studio.tick();
  assert.ok(x.debug.includes('attach 1')); x.debug.length = 0;
  x.detached.fire({ tabId: 1 }, 'canceled_by_user');
  await x.studio.tick(); assert.deepEqual(x.local.studioStopped, [ID]); assert.deepEqual(x.debug, []);
  await x.start().tick(); assert.deepEqual(x.debug, []);
});

test('watcher consent: background polling stays silent without Allow or an AI Studio tab', async t => {
  const routes: string[] = [];
  const x = await extension(t, { namedOnly: true, hold: at => { routes.push(at); } });
  const view = page(); view.url = 'https://example.org/'; x.tabs.set(1, view);
  await x.studio.tick(); assert.deepEqual(routes, []);
  view.url = 'https://aistudio.google.com/'; await x.studio.tick();
  assert.deepEqual(routes, ['/studio/hello', '/studio/next']);
  x.tabs.clear(); await x.studio.tick(); assert.equal(routes.length, 2);
  // A saved token permits a popup status request without a tab.
  await x.studio.control({ op: 'status' }); assert.deepEqual(routes.slice(2), ['/studio/next']);
});

test('the extension writes into the one empty composer and presses Run exactly once', async t => {
  const x = await extension(t); const message = await x.staged();
  const view = page(); x.tabs.set(1, view);
  let typed = '';
  const realWrite = x.calls.push.bind(x.calls);
  x.calls.push = (...items: string[]) => { if (items[0] === 'press') typed = view.composer.value; return realWrite(...items); };
  assert.equal(await x.studio.tick(), 'submitted');
  assert.equal(typed, message);
  assert.deepEqual(view.clicks, ['run']); assert.equal(x.session.studioInflight, undefined); assert.equal(x.watch.current!.state, 'submitted');
  assert.equal(await x.studio.tick(), 'idle'); assert.deepEqual(view.clicks, ['run']);
  assert.equal(x.f.fake.state.updates, 0);
  assert.equal(promptOf(view.url), ID); assert.equal(promptOf('https://aistudio.google.com/prompts/new_chat'), null); assert.equal(STUDIO_URL, 'http://127.0.0.1:4329');
});

test('the extension leaves a chat alone: two tabs, a draft, an attachment, generating, not allowed, two composers', async t => {
  const x = await extension(t); const message = await x.staged();
  x.tabs.set(1, page()); x.tabs.set(2, page());
  assert.equal(await x.studio.tick(), 'several_tabs');
  x.tabs.delete(2);
  for (const [view, word] of [[page({ composer: 'my own question' }), 'draft_present'], [page({ composer: message }), 'draft_present'], [page({ attachment: true }), 'draft_present'],
    [page({ generating: true }), 'busy']] as const) {
    x.tabs.set(1, view);
    assert.equal(await x.studio.tick(), word); assert.deepEqual(view.clicks, []);
  }
  assert.equal(x.tabs.get(1)!.composer.value, '');
  const twins = page(); twins.state.extraComposer = true; x.tabs.set(1, twins);
  assert.equal(await x.studio.tick(), 'no_composer');
  x.tabs.set(1, page({ prompt: 'another_chat_123' }));
  assert.equal(await x.studio.tick(), 'no_tab');
  x.tabs.set(1, page());
  await x.studio.control({ op: 'stop', prompt: ID });
  // The watcher can still name the open chat, but it must not be touched.
  assert.equal(await x.studio.tick(), 'not_allowed');
  assert.equal(x.watch.current!.state, 'ready'); assert.equal(x.watch.paused, null);
});

test('a moved focus, a second Run button, a closed tab or a restart mid-flight stops the click and pauses the watcher', async t => {
  const cases: [string, (x: Awaited<ReturnType<typeof extension>>, view: ReturnType<typeof page>) => void, RegExp][] = [
    ['focus', (_, view) => { view.state.focusStolen = true; }, /could not be focused/],
    ['second run', (x, view) => { const push = x.calls.push.bind(x.calls); x.calls.push = (...items: string[]) => { if (items[0] === 'press') view.state.extraRun = true; return push(...items); }; }, /right before Run/],
    ['closed', (x, view) => { const push = x.calls.push.bind(x.calls); x.calls.push = (...items: string[]) => { if (items[0] === 'press') view.state.closed = true; return push(...items); }; }, /closed or reloaded/],
  ];
  for (const [name, arrange, reason] of cases) {
    const x = await extension(t); await x.staged();
    const view = page(); x.tabs.set(1, view); arrange(x, view);
    assert.equal(await x.studio.tick(), 'failed', name);
    assert.deepEqual(view.clicks, [], name);
    if (name !== 'closed') assert.equal(view.composer.value, '', name);
    assert.match(x.watch.paused!, reason, name);
  }
  const y = await extension(t); await y.staged();
  const offer = y.watch.next().continuation!; y.watch.claim(offer.id);
  y.session.studioInflight = { id: offer.id, tab: 1, prompt: ID, sha256: offer.sha256, phase: 'permitted', at: 0 };
  const view = page(); y.tabs.set(1, view);
  assert.equal(await y.studio.tick(), 'failed'); assert.deepEqual(view.clicks, []);
  assert.match(y.watch.paused!, /restarted/);
});

test('stopping the chat during the hand-out or the permit, or a submission meanwhile, means no click', async t => {
  for (const route of ['/studio/claim', '/studio/authorize']) {
    let x!: Awaited<ReturnType<typeof extension>>;
    x = await extension(t, { hold: async at => { if (at === route) await x.studio.control({ op: 'stop', prompt: ID }); } });
    await x.staged();
    const view = page(); x.tabs.set(1, view);
    assert.equal(await x.studio.tick(), 'failed', route);
    assert.deepEqual(view.clicks, [], route); assert.equal(view.composer.value, '', route);
    assert.match(x.watch.paused!, /revoked|no longer allowed/, route);
  }
  let y!: Awaited<ReturnType<typeof extension>>;
  y = await extension(t, { hold: at => { if (at === '/studio/authorize') y.f.fake.save(userTurn('a question sent from another tab')); } });
  await y.staged();
  const view = page(); y.tabs.set(1, view);
  assert.equal(await y.studio.tick(), 'failed');
  assert.deepEqual(view.clicks, []); assert.equal(view.composer.value, '');
  assert.match(y.watch.paused!, /changed on Drive/);
});

test('the watcher accepts only its own bearer, never a pairing proof, and refuses web pages', async t => {
  const f = fixture(t);
  const port = 45000 + Math.floor(Math.random() * 900);
  const proof = createHash('sha256').update('test pairing').digest('base64url'), origin = `chrome-extension://${'a'.repeat(32)}`;
  fs.writeFileSync(path.join(path.dirname(f.directory), 'extension-pairings.json'), JSON.stringify({ approved: [
    { id: 'p'.repeat(32), code: 'ABCD-0123', origin, state: 'approved', created_at: 1, approved_at: 2, secret_hash: proof },
  ] }), { mode: 0o600 });
  const call = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${port}/studio/next`, { headers });
  const stop = new AbortController();
  await studioMain(['watch', '--root', f.root, '--drive', ID, '--port', String(port), '--state-dir', path.dirname(f.directory)], {},
    { runner: f.fake.runner, signal: stop.signal, log() {}, sleep: async () => {
      stop.abort();
      assert.equal((await call({ Authorization: `Bearer ${proof}`, Origin: origin })).status, 401);
      assert.equal((await call({ Authorization: `Bearer ${proof}` })).status, 401);
      const hello = await fetch(`http://127.0.0.1:${port}/studio/hello`, { method: 'POST', headers: { Origin: origin }, body: JSON.stringify({ nonce: 'c'.repeat(64) }) });
      assert.equal((await hello.json()).proofs.length, 1, 'only the watcher token may prove identity');
      const auth = { Authorization: `Bearer ${extensionToken(f.directory)}` };
      assert.equal((await call({ ...auth, Origin: 'https://aistudio.google.com' })).status, 403);
      assert.equal((await call(auth)).status, 200);
    } });
  assert.ok(stop.signal.aborted);
});

test('review of the merge: a paste during the check is never erased, a reload keeps no permit, allow and stop never lose each other', async t => {
  // The person pastes the very message while the watcher checks: the write refuses, and their paste stays.
  let x!: Awaited<ReturnType<typeof extension>>; let view!: ReturnType<typeof page>; let message = '';
  x = await extension(t, { hold: at => { if (at === '/studio/verify') view.composer.value = message; } });
  message = await x.staged(); view = page(); x.tabs.set(1, view);
  assert.equal(await x.studio.tick(), 'failed');
  assert.equal(view.composer.value, message); assert.deepEqual(view.clicks, []);
  assert.match(x.watch.paused!, /page changed before Crossfeed wrote/);

  // The tab reloads after the write and AI Studio restores the text: the new document gets no click.
  let y!: Awaited<ReturnType<typeof extension>>; let first!: ReturnType<typeof page>;
  y = await extension(t, { hold: at => { if (at === '/studio/authorize') { const restored = page({ composer: first.composer.value }); y.tabs.set(1, restored); } } });
  await y.staged(); first = page(); y.tabs.set(1, first);
  assert.equal(await y.studio.tick(), 'failed');
  assert.deepEqual(first.clicks, []); assert.deepEqual(y.tabs.get(1)!.clicks, []);
  assert.match(y.watch.paused!, /closed or reloaded/);

  // Stop on one chat and allow on another at the same moment: both take effect.
  const z = await extension(t);
  await Promise.all([z.studio.control({ op: 'stop', prompt: ID }), z.studio.control({ op: 'allow', prompt: 'other_chat_1234' })]);
  assert.deepEqual(z.local.studioAllowed, ['other_chat_1234']);
});

test('paired but tokenless: Stop, Allow, an open tab and old report receipts never grant Studio network access', async t => {
  let calls = 0;
  const x = await extension(t, { hold: () => { calls++; } });
  x.local.key = 'k'.repeat(43); delete x.local.studioToken;
  await x.studio.control({ op: 'port', port: '4400' });
  assert.deepEqual(await x.studio.control({ op: 'port' }), { port: '4400' });
  for (const port of ['evil.example', '00001', '1024', '70000']) assert.equal(((await x.studio.control({ op: 'port', port })) as any).ok, false);
  x.tabs.set(1, page());
  x.session.studioReports = [{ id: 'old', endpoint: { url: x.local.studioURL, secret: createHash('sha256').update(x.local.key).digest('base64url') } }];
  await x.studio.control({ op: 'stop', prompt: ID });
  await x.studio.control({ op: 'allow', prompt: ID });
  await new Promise(resolve => setImmediate(resolve));
  await x.studio.tick();
  const status = await x.studio.control({ op: 'status', prompt: ID }) as any;
  assert.equal(calls, 0); assert.equal(status.watcherNamed, false); assert.equal(status.body.error, 'no_credential');
  assert.deepEqual(x.calls, []); assert.deepEqual(x.debug, []);
});

test('removing the token during authorization discards the outstanding Run permit', async t => {
  const routes: string[] = [];
  const x = await extension(t, { hold: async at => {
    routes.push(at);
    if (at === '/studio/authorize') await x.studio.control({ op: 'token', token: '' });
  } });
  await x.staged(); const view = page(); x.tabs.set(1, view);
  assert.equal(await x.studio.tick(), 'failed'); assert.deepEqual(view.clicks, []); assert.equal(view.composer.value, '');
  assert.equal(routes.at(-1), '/studio/authorize');
});

test('Studio rejects a validly shaped reply when Web Crypto does not verify its MAC', async t => {
  const x = await extension(t);
  const verify = crypto.subtle.verify.bind(crypto.subtle);
  let replies = 0;
  t.mock.method(crypto.subtle, 'verify', (...args: Parameters<typeof verify>) => {
    if (JSON.parse(new TextDecoder().decode(args[3]))[1] === 'reply') {
      assert.equal((args[2] as Uint8Array).byteLength, 32); replies++; return Promise.resolve(false);
    }
    return verify(...args);
  });
  const status = await x.studio.control({ op: 'status', prompt: ID }) as any;
  assert.equal(replies, 1); assert.equal(status.watcherNamed, false); assert.equal(status.body.error, 'unverified_watcher');
});

test('re-review: Stop never waits behind a slow status read, and a port change mid-message keeps its watcher', async t => {
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  let holding = false;
  const x = await extension(t, { hold: async at => { if (holding && at === '/studio/next') await held; } });
  holding = true;
  const status = x.studio.control({ op: 'status' });
  await x.studio.control({ op: 'stop', prompt: ID });
  assert.deepEqual(x.local.studioAllowed, []);
  holding = false; release(); await status;

  let y!: Awaited<ReturnType<typeof extension>>;
  y = await extension(t, { hold: async at => { if (at === '/studio/verify') await y.studio.control({ op: 'port', port: '5999' }); } });
  await y.staged();
  const view = page(); y.tabs.set(1, view);
  assert.equal(await y.studio.tick(), 'submitted');
  assert.deepEqual(view.clicks, ['run']); assert.equal(y.watch.current!.state, 'submitted');
  assert.equal(y.local.studioURL, 'http://127.0.0.1:5999');
});

test('final review: a message keeps its watcher address and credential, and a report that did not arrive is sent again', async t => {
  let y!: Awaited<ReturnType<typeof extension>>;
  y = await extension(t, { hold: async at => { if (at === '/studio/verify') { y.local.studioToken = 'changed-meanwhile'; y.local.studioURL = 'http://127.0.0.1:5999'; } } });
  await y.staged();
  const view = page(); y.tabs.set(1, view);
  assert.equal(await y.studio.tick(), 'submitted');
  assert.deepEqual(view.clicks, ['run']); assert.equal(y.watch.current!.state, 'submitted');

  // The watcher is unreachable when the report goes out: the record stays and the next pass delivers it.
  let down = false;
  let z!: Awaited<ReturnType<typeof extension>>;
  z = await extension(t, { hold: at => { if (at === '/studio/report' && down) throw new Error('unreachable'); if (at === '/studio/authorize') down = true; } });
  await z.staged();
  const other = page(); z.tabs.set(1, other);
  assert.equal(await z.studio.tick(), 'submitted');
  assert.equal(z.session.studioInflight.pending.outcome, 'submitted'); assert.equal(z.watch.current!.state, 'authorized');
  down = false;
  assert.equal(await z.studio.tick(), 'failed');
  assert.equal(z.session.studioInflight, undefined); assert.equal(z.watch.current!.state, 'submitted');

  // A port saved by an older version outside 1025-65535 is not used.
  const x = await extension(t);
  x.local.studioURL = 'http://127.0.0.1:1024';
  assert.deepEqual(await x.studio.control({ op: 'port' }), { port: '4329' });
});

test('live: a save that leaves Drive version unchanged is still seen, so the next request is offered', async t => {
  const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
  f.fake.state.frozen = true;
  f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'read', path: 'README.md' }] }));
  assert.equal(await watch.tick(), 'waiting');
  const offer = watch.next().continuation!;
  const claimed = watch.claim(offer.id); watch.verify(offer.id);
  f.fake.save(data => { data.chunkedPrompt.pendingInputs = [{ text: claimed.message, role: 'user' }]; });
  watch.authorize(offer.id); watch.report(offer.id, 'submitted', undefined);
  f.fake.save(userTurn(claimed.message));
  f.fake.say('model', block({ task: TASK, request: 'r2', ops: [{ op: 'list', path: '.' }] }));
  assert.equal(f.fake.state.version, 1);
  assert.equal(await watch.tick(), 'waiting');
  assert.equal(watch.next().continuation?.request, 'r2');
});

test('live: while Gemini answers, the extension keeps the chat tab active without capturing it, and lets it go once the answer is on Drive', async t => {
  const x = await extension(t); const message = await x.staged();
  const view = page(); x.tabs.set(1, view);
  assert.equal(await x.studio.tick(), 'submitted');
  assert.deepEqual(x.debug, []);
  // The answer is pending: each pass asks Chrome to keep the page active, attaching only once.
  await x.studio.tick(); await x.studio.tick();
  assert.deepEqual(x.debug, ['attach 1', 'Emulation.setFocusEmulationEnabled 1', 'Page.setWebLifecycleState 1', 'Page.setWebLifecycleState 1']);
  // Stopping the chat lets the tab go at once.
  x.local.studioStopped = [ID];
  await x.studio.tick();
  assert.equal(x.debug.at(-1), 'detach 1');
  x.local.studioStopped = []; x.debug.length = 0;
  await x.studio.tick();
  assert.deepEqual(x.debug, ['attach 1', 'Emulation.setFocusEmulationEnabled 1', 'Page.setWebLifecycleState 1']);
  // Drive shows the message and the next request: the watcher moves on, and the tab is let go.
  x.f.fake.save(userTurn(message));
  x.f.fake.say('model', block({ task: TASK, request: 'r2', ops: [{ op: 'list', path: '.' }] }));
  await x.watch.tick();
  assert.equal(x.watch.next().state, 'ready');
  await x.studio.tick();
  assert.equal(x.debug.includes('detach 1'), true);
});

async function pending(t: import('node:test').TestContext) {
  const x = await extension(t); const message = await x.staged();
  x.tabs.set(1, page()); assert.equal(await x.studio.tick(), 'submitted');
  return { ...x, message };
}

test('delivery keeps the tab awake through partial saves and a watcher restart, but never offers the message', async t => {
  const x = await pending(t);
  x.f.fake.save(userTurn(x.message)); await x.watch.tick();
  assert.deepEqual(x.watch.next(), { prompt: ID, state: 'answering', paused: null, continuation: null });
  assert.throws(() => x.watch.claim('anything'), /not available/);
  await x.studio.tick(); assert.ok(x.debug.includes('Page.setWebLifecycleState 1'));
  const other = x.f.make(); t.after(() => other.close());
  assert.equal(other.next().state, 'answering');
  x.f.fake.save(d => d.chunkedPrompt.chunks.push({ role: 'model', text: 'partial' }));
  await other.tick(); assert.equal(other.next().state, 'answering');
  x.f.advance(90 * 60_000); await other.tick();
  x.f.fake.save(d => { d.chunkedPrompt.chunks.at(-1).text += '…'; }); await other.tick();
  assert.equal(other.next().state, 'answering');
  assert.equal(x.f.events.filter(e => e.event === 'slow').length, 1);
  x.f.fake.save(d => { d.chunkedPrompt.chunks.at(-1).finishReason = 'STOP'; });
  await other.tick(); assert.equal(other.next().state, 'idle');
  assert.equal(x.f.make().next().state, 'idle');
});

test('a conversation edit ends answering without re-offering the delivered message', async t => {
  const x = await pending(t);
  x.f.fake.save(userTurn(x.message)); await x.watch.tick();
  assert.equal(x.watch.next().state, 'answering');
  x.f.fake.save(d => { d.chunkedPrompt.chunks[0].text = 'Changed'; });
  await x.watch.tick(); assert.notEqual(x.watch.next().state, 'answering'); assert.equal(x.watch.next().continuation, null);
});

test('unconfirmed Run pauses durably at the hard limit; a slow note is not confirmation', async t => {
  const x = await pending(t);
  x.f.advance(15 * 60_000 + 1); await x.watch.tick(); await x.watch.tick();
  assert.equal(x.f.events.filter(e => e.event === 'slow').length, 1);
  assert.equal(x.watch.next().state, 'submitted');
  x.f.advance(45 * 60_000); assert.equal(await x.watch.tick(), 'paused');
  assert.match(x.watch.paused!, /not confirmed on Drive/);
  assert.equal(x.f.make().next().state, 'paused'); assert.equal(x.watch.next().continuation, null);
});

test('a second tab appearing during authorize prevents Run and clears only our composer', async t => {
  let x!: Awaited<ReturnType<typeof extension>>;
  x = await extension(t, { hold: route => { if (route === '/studio/authorize') x.tabs.set(2, page({ composer: 'mine' })); } });
  await x.staged(); const view = page(); x.tabs.set(1, view);
  assert.equal(await x.studio.tick(), 'failed');
  assert.deepEqual(view.clicks, []); assert.equal(view.composer.value, ''); assert.equal(x.tabs.get(2)!.composer.value, 'mine');
  assert.match(x.watch.paused!, /one tab/);
});

for (const action of ['Stop', 'navigation'] as const) test(action + ' releases a wake while a CDP command is blocked', async t => {
  const x = await pending(t);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const command = x.browser.debugger.sendCommand;
  x.browser.debugger.sendCommand = async (...args) => { await command(...args); entered.resolve(); await resume.promise; };
  const pass = x.studio.tick(); await entered.promise;
  try {
    if (action === 'Stop') await x.studio.control({ op: 'stop', prompt: ID });
    else { x.tabs.get(1)!.url = 'https://example.org/'; x.updated.fire(1, { url: x.tabs.get(1)!.url }); }
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(x.debug.includes('detach 1'));
  } finally { resume.resolve(); await pass; }
  assert.ok(!x.debug.includes('Page.setWebLifecycleState 1'));
});

for (const change of ['url', 'allow', 'duplicate'] as const) test('attach rechecks ' + change + ' before waking', async t => {
  const x = await pending(t);
  x.browser.debugger.attach = async () => {
    if (change === 'url') x.tabs.get(1)!.url = 'https://example.org/';
    if (change === 'allow') x.local.studioStopped = [ID];
    if (change === 'duplicate') x.tabs.set(2, page());
  };
  await x.studio.tick();
  assert.deepEqual(x.debug, ['detach 1']);
});

test('unknown debugger contention is reported and never detached or retried in that pass', async t => {
  const x = await pending(t);
  x.browser.debugger.attach = async () => { x.debug.push('contended'); throw Error('already attached'); };
  assert.equal(await x.studio.tick(), 'wake_unavailable');
  assert.deepEqual(x.debug, ['contended']); assert.equal(x.session.studioWake, undefined);
});

test('a new background releases only the recorded wake lease, even with no chat allowed', async t => {
  const x = await pending(t); await x.studio.tick();
  assert.deepEqual(x.session.studioWake, { tab: 1, prompt: ID, state: 'held' });
  x.local.studioStopped = [ID]; x.local.studioAllowed = []; x.debug.length = 0; x.tabs.set(2, page({ prompt: 'not_our_chat123' }));
  const restarted = x.start(); await restarted.tick(); await restarted.tick();
  assert.deepEqual(x.debug, ['detach 1']); assert.equal(x.session.studioWake, undefined);
});

test('Cancel on the debugging bar revokes just its chat until explicitly allowed again', async t => {
  const x = await pending(t); await x.studio.tick(); x.debug.length = 0;
  x.detached.fire({ tabId: 2 }, 'canceled_by_user');
  await x.studio.tick(); assert.deepEqual(x.debug, ['Page.setWebLifecycleState 1']); x.debug.length = 0;
  x.detached.fire({ tabId: 1 }, 'canceled_by_user');
  await x.studio.tick(); await x.studio.tick(); assert.deepEqual(x.debug, []);
  assert.deepEqual(await x.studio.control({ op: 'allowed', prompt: ID }), { allowed: false });
  assert.equal(x.session.studioWake, undefined);
  await x.studio.control({ op: 'allow', prompt: ID });
  for (let tries = 0; !x.debug.includes('Page.setWebLifecycleState 1') && tries < 50; tries++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(x.debug.includes('Page.setWebLifecycleState 1'));
});

test('an unresponsive debugger command expires and its late reply cannot wake the page', async t => {
  const x = await pending(t); const resume = Promise.withResolvers<void>();
  x.browser.debugger.sendCommand = async (_, method) => { x.debug.push(method); await resume.promise; };
  const pass = x.studio.tick();
  let timer: ReturnType<typeof setTimeout>;
  try {
    assert.equal(await Promise.race([pass, new Promise(resolve => { timer = setTimeout(() => resolve('still blocked'), 6500); })]), 'wake_unavailable');
  } finally { clearTimeout(timer!); resume.resolve(); await pass; }
  assert.ok(x.debug.includes('detach 1')); assert.ok(!x.debug.includes('Page.setWebLifecycleState'));
});

// Interrupt the last permission read with a completed Stop (and possibly a later Allow).
for (const route of ['/studio/verify', '/studio/authorize']) for (const allowAgain of [false, true])
  test('last gate: stale consent ' + route + ' allowAgain=' + allowAgain, async t => {
    let armed = false;
    const x = await extension(t, { hold: at => { if (at === route) armed = true; } });
    await x.staged(); const view = page(); x.tabs.set(1, view);
    const get = x.browser.storage.local.get;
    x.browser.storage.local.get = async keys => {
      const snapshot = await get(keys);
      if (armed && keys.length === 2 && keys.includes('studioStopped')) {
        armed = false; await x.studio.control({ op: 'stop', prompt: ID });
        if (allowAgain) await x.studio.control({ op: 'allow', prompt: ID });
      }
      return snapshot;
    };
    assert.equal(await x.studio.tick(), 'failed'); assert.equal(armed, false);
    assert.equal(x.calls.includes('write'), route === '/studio/authorize');
    assert.deepEqual(view.clicks, []);
  });

for (const route of ['/studio/verify', '/studio/authorize']) test('last gate: duplicate during final consent read ' + route, async t => {
  let armed = false;
  const x = await extension(t, { hold: at => { if (at === route) armed = true; } });
  await x.staged(); const view = page(); x.tabs.set(1, view);
  const get = x.browser.storage.local.get;
  x.browser.storage.local.get = async keys => {
    if (armed && keys.length === 2 && keys.includes('studioStopped')) { armed = false; x.tabs.set(2, page({ composer: 'mine' })); }
    return get(keys);
  };
  assert.equal(await x.studio.tick(), 'failed');
  assert.equal(x.calls.includes('write'), route === '/studio/authorize'); assert.deepEqual(view.clicks, []);
  assert.equal(x.tabs.get(2)!.composer.value, 'mine');
});

for (const route of ['/studio/verify', '/studio/authorize']) test('last gate: Stop and Allow while the final tab query is pending ' + route, async t => {
  let armed = false;
  const x = await extension(t, { hold: at => { if (at === route) armed = true; } });
  await x.staged(); const view = page(); x.tabs.set(1, view);
  const query = x.browser.tabs.query;
  x.browser.tabs.query = async filter => {
    const snapshot = await query(filter);
    if (armed) {
      armed = false;
      await x.studio.control({ op: 'stop', prompt: ID }); await x.studio.control({ op: 'allow', prompt: ID });
    }
    return snapshot;
  };
  assert.equal(await x.studio.tick(), 'failed'); assert.equal(armed, false);
  assert.equal(x.calls.includes('write'), route === '/studio/authorize'); assert.deepEqual(view.clicks, []);
});

test('recovery: Cancel while reconciling a saved lease is durable before reattach', async t => {
  const x = await pending(t); await x.studio.tick();
  x.detached.reset(); x.updated.reset(); x.debug.length = 0;
  const detach = x.browser.debugger.detach;
  x.browser.debugger.detach = async target => { x.detached.fire(target, 'canceled_by_user'); await detach(target); };
  const studio = x.start(); await studio.tick();
  assert.deepEqual(x.local.studioStopped, [ID]); assert.deepEqual(x.debug, ['detach 1']);
  await studio.tick(); assert.deepEqual(x.debug, ['detach 1']);
});

for (const url of ['https://chatgpt.com/', 'unreadable']) test('recovery: never detach an uncertain target ' + url, async t => {
  const x = await pending(t); await x.studio.tick(); x.debug.length = 0;
  x.detached.reset(); x.updated.reset();
  if (url === 'unreadable') x.browser.tabs.get = async () => { throw Error('tab unavailable'); };
  else x.tabs.get(1)!.url = url;
  await x.start().tick(); assert.deepEqual(x.debug, []);
});

test('release: retain the releasing record and never reuse an unconfirmed debugger', async t => {
  const x = await pending(t); await x.studio.tick();
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  x.browser.debugger.detach = async () => { entered.resolve(); await resume.promise; throw Error('uncertain'); };
  await x.studio.control({ op: 'stop', prompt: ID }); await entered.promise;
  const during = structuredClone(x.session.studioWake); resume.resolve();
  await x.studio.control({ op: 'allow', prompt: ID });
  await new Promise(resolve => setImmediate(resolve));
  await x.studio.tick();
  assert.deepEqual(during, { tab: 1, prompt: ID, state: 'releasing' });
  assert.deepEqual(x.session.studioWake, during);
  assert.equal(x.debug.filter(s => s === 'attach 1').length, 1);
});

for (const action of ['write', 'clear']) for (const event of ['focus', 'input']) test('draft restored during ' + action + ' ' + event, async t => {
  let view!: ReturnType<typeof page>;
  const restore = () => {
    if (event === 'focus') {
      const focus = view.composer.focus;
      view.composer.focus = () => { focus(); view.composer.value = 'restored draft'; };
    } else view.doc.execCommand = () => { view.composer.value = 'restored draft'; return true; };
  };
  const x = await extension(t, { hold: at => {
    if (action === 'clear' && at === '/studio/authorize') { restore(); x.local.studioStopped = [ID]; }
  } });
  await x.staged(); view = page(); x.tabs.set(1, view); if (action === 'write') restore();
  // Exercise the native value setter fallback as a browser would (not an undefined global).
  class TextArea { set value(text: string) { Object.assign(this, { value: text }); } }
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'HTMLTextAreaElement');
  Object.defineProperty(globalThis, 'HTMLTextAreaElement', { configurable: true, value: TextArea });
  try { assert.equal(await x.studio.tick(), 'failed'); }
  finally { if (descriptor) Object.defineProperty(globalThis, 'HTMLTextAreaElement', descriptor); else Reflect.deleteProperty(globalThis, 'HTMLTextAreaElement'); }
  assert.deepEqual(view.clicks, []); assert.equal(view.composer.value, 'restored draft');
  if (event === 'focus') assert.equal(view.composer.selectionStart, view.composer.selectionEnd, 'refusal must not select the restored draft');
});

test('startup: persisted pause explains safe recovery and preserves the sent record', async t => {
  const x = await pending(t);
  x.watch.pause('uncertain delivery', 'uncertain');
  const before = fs.readFileSync(x.watch.file, 'utf8'), logs: string[] = [];
  const result: any = await studioMain(['watch', '--root', x.f.root, '--drive', ID, '--state-dir', path.dirname(x.f.directory),
    '--port', String(49000 + Math.floor(Math.random() * 500))], {}, { runner: x.f.fake.runner, log: s => logs.push(s) });
  assert.equal(result.exitCode, 2); assert.equal(fs.readFileSync(x.watch.file, 'utf8'), before);
  const paused = logs.map(line => JSON.parse(line)).find(e => e.event === 'paused');
  assert.equal(paused?.reason, 'uncertain delivery'); assert.match(paused.next, /check the chat/i);
  assert.ok(paused.next.includes(x.watch.file)); assert.match(paused.next, /move .* aside/i); assert.match(paused.next, /nothing is resent/i);
});

for (const problem of ['no tab', 'duplicates', 'attach refused']) test('popup and one warning: ' + problem, async t => {
  const x = await pending(t); x.local.studioAllowed = [];
  if (problem === 'no tab') x.tabs.clear();
  if (problem === 'duplicates') x.tabs.set(2, page());
  if (problem === 'attach refused') x.browser.debugger.attach = async () => { throw Error('busy'); };
  const logs = t.mock.method(console, 'warn', () => {});
  await x.studio.tick(); await x.studio.tick();
  const status = await x.studio.control({ op: 'status' }) as any;
  assert.match(status.wakeIssue, problem === 'no tab' ? /open .*tab/i : problem === 'duplicates' ? /close .*tab/i : /debugger/i);
  assert.equal(logs.mock.callCount(), 1); assert.ok(logs.mock.calls[0].arguments.join(' ').includes(status.wakeIssue));
});

test('popup explains a missing tab with only a token on cold start', async t => {
  const x = await pending(t); x.local.studioAllowed = []; x.tabs.clear();
  const log = t.mock.method(console, 'warn', () => {});
  const studio = x.start();
  for (let i = 0; i < 2; i++) assert.match((await studio.control({ op: 'status' }) as any).wakeIssue, /open .*tab/i);
  assert.equal(log.mock.callCount(), 1);
});


for (const action of ['write', 'clear']) test('R3: attachment restored by ' + action + ' focus is never edited', async t => {
  let view!: ReturnType<typeof page>;
  const attachOnFocus = () => {
    const focus = view.composer.focus;
    view.composer.focus = () => { focus(); view.state.attachment = true; };
  };
  const x = await extension(t, { hold: route => {
    if (action === 'clear' && route === '/studio/authorize') { attachOnFocus(); x.local.studioStopped = [ID]; }
  } });
  const message = await x.staged(); view = page(); x.tabs.set(1, view);
  if (action === 'write') attachOnFocus();
  let edits = 0;
  const edit = view.doc.execCommand;
  view.doc.execCommand = (...args: any[]) => { edits++; return edit(...args); };
  assert.equal(await x.studio.tick(), 'failed');
  assert.equal(edits, action === 'write' ? 0 : 1); assert.equal(view.composer.value, action === 'write' ? '' : message);
  assert.deepEqual(view.clicks, []); assert.ok(x.watch.paused);
});

test('R3: Cancel waking a worker between attach dispatch and held persistence stops the chat', async t => {
  const x = await pending(t);
  const entered = Promise.withResolvers<void>(), set = x.browser.storage.session.set;
  x.browser.storage.session.set = async values => {
    if (values.studioWake?.state === 'held') { entered.resolve(); await new Promise(() => {}); }
    return set(values);
  };
  void x.studio.tick(); await entered.promise;
  assert.ok(x.debug.includes('attach 1'));
  x.detached.reset(); x.updated.reset(); const restarted = x.start();
  x.detached.fire({ tabId: 1 }, 'canceled_by_user'); await restarted.tick();
  assert.deepEqual(x.local.studioStopped, [ID]); assert.equal(x.session.studioWake, undefined);
  assert.equal((await restarted.control({ op: 'status', prompt: ID }) as any).allowed, false);
});

test('R3: recovered attaching intent never licenses detach, even on the right chat', async t => {
  const x = await pending(t); x.local.studioStopped = [ID];
  x.session.studioWake = { state: 'attaching', prompt: ID, tab: 1 };
  let attached = true;
  Object.assign(x.browser.debugger, { getTargets: async () => [{ tabId: 1, attached }] });
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const studio = x.start(); await studio.tick(); now += 70_000; await studio.tick();
  assert.deepEqual(x.debug, []); assert.equal(x.session.studioWake.state, 'attaching');
  attached = false; now += 70_000; await studio.tick();
  assert.equal(x.session.studioWake, undefined); assert.deepEqual(x.debug, []);
});

test('R3: rejected detach stays visible while stopped and retries only with positive ownership', async t => {
  const x = await pending(t); await x.studio.tick();
  let calls = 0, now = Date.now(); t.mock.method(Date, 'now', () => now);
  x.browser.debugger.detach = async () => { if (++calls === 1) throw Error('temporary'); };
  await x.studio.control({ op: 'stop', prompt: ID }); await x.studio.tick();
  const status = () => x.studio.control({ op: 'status', prompt: ID }) as Promise<any>;
  assert.match((await status()).wakeIssue, /releas/i); assert.equal(calls, 1);
  const tab = x.tabs.get(1)!, url = tab.url;
  tab.url = 'https://chatgpt.com/'; now += 70_000; await x.studio.tick();
  assert.equal(calls, 1); assert.equal(x.session.studioWake.state, 'releasing');
  tab.url = url; await x.studio.tick(); assert.equal(calls, 1); // backoff
  now += 70_000; await x.studio.tick(); assert.equal(calls, 2); assert.equal(x.session.studioWake, undefined);
  assert.equal((await status()).wakeIssue, '');
});

test('R3: recovery revisits an unreadable saved target after backoff', async t => {
  const x = await pending(t); await x.studio.tick();
  x.local.studioStopped = [ID]; x.debug.length = 0; x.detached.reset(); x.updated.reset();
  const get = x.browser.tabs.get; x.browser.tabs.get = async () => { throw Error('unreadable'); };
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const studio = x.start(); await studio.tick();
  assert.deepEqual(x.debug, []); assert.equal(x.session.studioWake.state, 'releasing');
  x.browser.tabs.get = get; now += 70_000; await studio.tick();
  assert.deepEqual(x.debug, ['detach 1']); assert.equal(x.session.studioWake, undefined);
});

for (const paired of [false, true]) test('R3: listener without watcher proof gets no bearer, consent or action; paired=' + paired, async t => {
  const x = await extension(t); if (paired) { x.local.key = 'k'.repeat(43); delete x.local.studioToken; }
  await x.staged(); x.tabs.set(1, page());
  const fake = x.watch.next(), paths: string[] = [];
  let credentialSent = false;
  const studio = x.start(async (url, init) => {
    paths.push(new URL(url).pathname);
    credentialSent ||= !!init.headers.Authorization;
    return { ok: true, status: 200, json: async () => fake };
  });
  x.local.studioAllowed = ['another_chat_123'];
  const status = await studio.control({ op: 'status', prompt: ID }) as any;
  assert.equal(credentialSent, false); assert.equal(status.allowed, false); assert.equal(status.watcherNamed, false);
  x.local.studioAllowed = [ID]; await studio.tick();
  if (paired) assert.deepEqual(paths, []);
  else assert.ok(paths.length >= 2 && paths.every(path => path === '/studio/hello'));
  assert.equal(credentialSent, false);
  assert.deepEqual(x.calls, []); assert.deepEqual(x.debug, []);
});

test('R3: a listener replacing a verified watcher cannot use its cached ticket to forge consent', async t => {
  const x = await extension(t); await x.staged(); x.tabs.set(1, page()); x.local.studioAllowed = [];
  let fake = false, leaked = false; const routes: string[] = [];
  const studio = x.start(async (url, init) => {
    if (!fake) return fetch(url, init);
    routes.push(new URL(url).pathname); leaked ||= JSON.stringify(init).includes(x.local.studioToken);
    return { ok: true, status: 200, json: async () => x.watch.next() };
  });
  const status = () => studio.control({ op: 'status', prompt: ID }) as Promise<any>;
  assert.equal((await status()).watcherNamed, true);
  fake = true; assert.equal((await status()).watcherNamed, false); await studio.tick();
  assert.equal(leaked, false); assert.deepEqual(routes, ['/studio/next', '/studio/hello']); assert.deepEqual(x.calls, []);
});

test('R3: watcher answers a fresh nonce, binds the proof to this port and refuses web origins', async t => {
  const x = await extension(t);
  const { createHmac } = await import('node:crypto');
  const { port } = new URL(x.local.studioURL), origin = 'chrome-extension://' + 'a'.repeat(32);
  const call = (route: string, body: unknown, from: string, auth?: string) => fetch(x.local.studioURL + route, {
    method: 'POST', headers: { Origin: from, ...(auth ? { Authorization: auth } : {}) }, body: JSON.stringify(body),
  });
  const nonce = 'c'.repeat(64);
  const mac = (...fields: unknown[]) => createHmac('sha256', x.local.studioToken).update(JSON.stringify(['crossfeed-studio-v1', ...fields])).digest('hex');
  assert.equal((await call('/studio/hello', { nonce }, 'https://aistudio.google.com')).status, 403);
  const hello = await call('/studio/hello', { nonce }, origin); assert.equal(hello.status, 200);
  const { ticket, proofs } = await hello.json();
  assert.ok(proofs.includes(mac('hello', port, nonce, ticket))); assert.ok(!proofs.includes(mac('hello', '999', nonce, ticket)));
  const auth = 'Studio ' + ticket + '.' + mac('call', port, ticket, '/studio/next', {});
  assert.equal((await call('/studio/next', {}, 'https://aistudio.google.com', auth)).status, 403);
  assert.equal((await call('/studio/next', {}, origin, auth)).status, 200);
  assert.equal((await call('/studio/next', {}, origin, auth)).status, 401);
});

test('R3: a competing pendingUrl in the final tab query blocks Run', async t => {
  let armed = false;
  const x = await extension(t, { hold: route => { if (route === '/studio/authorize') armed = true; } });
  await x.staged(); const view = page(); x.tabs.set(1, view);
  const query = x.browser.tabs.query;
  x.browser.tabs.query = async filter => {
    const tabs = await query(filter);
    if (armed) tabs.push({ id: 2, url: 'https://example.org/', pendingUrl: view.url } as any);
    return tabs;
  };
  assert.equal(await x.studio.tick(), 'failed'); assert.deepEqual(view.clicks, []); assert.equal(view.composer.value, '');
});

test('R3: undeliverable reports retry at their own endpoint without blocking a different offer', async t => {
  let oldDown = true, oldCalls = 0, now = Date.now(); t.mock.method(Date, 'now', () => now);
  const a = await extension(t, { namedOnly: true, hold: route => {
    if (route === '/studio/report' && oldDown) { oldCalls++; throw Error('old watcher offline'); }
  } });
  await a.staged(); a.tabs.set(1, page()); await a.studio.tick(); a.tabs.clear();
  await a.studio.tick(); await a.studio.tick(); assert.equal(oldCalls, 2);
  const b = await extension(t); fs.writeFileSync(path.join(b.f.root, 'README.md'), 'different offer'); await b.staged();
  a.local.studioURL = b.local.studioURL; a.local.studioToken = b.local.studioToken; a.tabs.set(1, page());
  oldDown = false; // Its retry is not due yet; the new watcher's report must arrive at B, not A.
  assert.equal(await a.studio.tick(), 'submitted');
  assert.equal(b.watch.current!.state, 'submitted'); assert.equal(a.watch.current!.state, 'authorized');
  const status = () => a.studio.control({ op: 'status' }) as Promise<any>;
  assert.deepEqual((await status()).pendingReports, [{ port: new URL(a.session.studioReports[0].endpoint.url).port, outcome: 'submitted' }]);
  assert.notEqual(a.session.studioReports[0].endpoint.url, a.local.studioURL);
  now += 70_000; a.tabs.clear(); await a.studio.tick();
  assert.equal(a.watch.current!.state, 'submitted'); assert.deepEqual((await status()).pendingReports, []);
  const c = await extension(t); await c.staged(); a.local.studioURL = c.local.studioURL; a.local.studioToken = c.local.studioToken;
  const view = page(); a.tabs.set(1, view);
  assert.equal(await a.start().tick(), 'already_handled'); assert.deepEqual(view.clicks, []);
});

test('R3: popup tracks the current offer refusal and clears it on submission', async t => {
  const x = await extension(t); await x.staged();
  const status = () => x.studio.control({ op: 'status' }) as Promise<any>;
  const check = async (expected: string) => { assert.equal(await x.studio.tick(), expected); assert.equal((await status()).offerIssue, expected); };
  await check('no_tab'); x.tabs.set(1, page({ composer: 'mine' })); x.tabs.set(2, page());
  await check('several_tabs'); x.tabs.delete(2);
  assert.equal((await status()).offerIssue, 'draft_present'); // No intervening background pass.
  x.tabs.get(1)!.composer.value = ''; assert.equal((await status()).offerIssue, '');
  x.tabs.get(1)!.composer.value = 'mine'; await check('draft_present');
  x.local.studioStopped = [ID]; await check('not_allowed');
  x.local.studioStopped = []; x.tabs.set(1, page()); assert.equal(await x.studio.tick(), 'submitted');
  assert.equal((await status()).offerIssue, '');
});

test('R3: usage states the Stop, final-tab and cleanup limits and the watcher identity check', () => {
  const usage = fs.readFileSync(new URL('../docs/usage.md', import.meta.url), 'utf8');
  assert.match(usage, /already dispatched to Chrome cannot be recalled/i);
  assert.match(usage, /tab opened after the final tab check/i);
  assert.match(usage, /navigated or user-modified composer may not be safe to clear/i);
  assert.match(usage, /listener on that port to prove it knows the watcher token/i);
});

test('help distinguishes manual Run, Drive write race and best-effort hidden-window wake', async () => {
  const lines: string[] = []; await studioMain(['--help'], {}, { log: s => lines.push(s) });
  assert.match(lines[0], /you press Run/i); assert.match(lines[0], /check-then-write/i); assert.match(lines[0], /do not type/i);
  assert.match(lines[0], /extension .*continues/i); assert.match(lines[0], /hidden-window wake is best effort/i);
});

test('live: a slow answer is noted, not paused, and the watch carries on when Drive shows it', async t => {
  const f = fixture(t); const watch = f.make(); t.after(() => watch.close());
  f.fake.say('user', 'Go'); f.fake.say('model', block({ task: TASK, request: 'r1', ops: [{ op: 'read', path: 'README.md' }] }));
  await watch.tick();
  const offer = watch.next().continuation!;
  const claimed = watch.claim(offer.id); watch.verify(offer.id);
  f.fake.save(data => { data.chunkedPrompt.pendingInputs = [{ text: claimed.message, role: 'user' }]; });
  watch.authorize(offer.id); watch.report(offer.id, 'submitted', undefined);
  f.advance(20 * 60_000);
  assert.equal(await watch.tick(), 'waiting');
  assert.equal(watch.paused, null); assert.equal(f.events.at(-1).event, 'slow');
  f.fake.save(userTurn(claimed.message));
  f.fake.say('model', block({ task: TASK, request: 'r2', ops: [{ op: 'list', path: '.' }] }));
  assert.equal(await watch.tick(), 'waiting');
  assert.equal(watch.next().continuation?.request, 'r2');
});
