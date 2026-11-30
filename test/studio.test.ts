import { tempPrefix } from './temp.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { decide, parsePrompt, redactCredentials, withPending, validateRequest, visibleFiles } from '../src/studio.ts';
import { DriveSource, PROMPT_MIME, changeKey } from '../src/studio-drive.ts';
import { studioMain } from '../src/studio-cli.ts';
import { main } from '../src/cli.ts';
import { Workbench, lineWindow } from '../src/workbench.ts';

test('Studio usage explains the manual write race and how to stop hidden-tab wake', () => {
  const usage = fs.readFileSync(new URL('../docs/usage.md', import.meta.url), 'utf8');
  const manual = usage.split('### Let Crossfeed continue the chat')[0].slice(-2000);
  assert.ok(/best-effort check-then-write/i.test(manual) && /do not type|don.t type/i.test(manual));
  const hidden = usage.split('**Works in a hidden window.**')[1]?.split('\n')[0] ?? '';
  assert.ok(/focus emulation/i.test(hidden) && /Cancel/.test(hidden));
});

const TASK = 'cf-Test1234';
const fakeKey = 'sk-' + 'A'.repeat(40);
function fixture(t: import('node:test').TestContext) {
  const base = fs.mkdtempSync(tempPrefix('crossfeed-studio-'));
  const root = path.join(base, 'repo'), state = path.join(base, 'state');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true }); fs.mkdirSync(state, { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'README.md'), Array.from({ length: 30 }, (_, i) => `readme line ${i + 1}`).join('\n') + '\n');
  fs.writeFileSync(path.join(root, 'src', 'app.ts'), `export const gateway = 1;\nconst key = "${fakeKey}";\n`);
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n');
  assert.equal(spawnSync('/usr/bin/git', ['init', '-q', root]).status, 0);
  assert.equal(spawnSync('/usr/bin/git', ['-C', root, 'add', 'README.md', 'src/app.ts']).status, 0);
  assert.equal(spawnSync('/usr/bin/git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Fixture']).status, 0);
  fs.writeFileSync(path.join(root, 'src', 'new.ts'), 'export {};\n');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, root, state, file: path.join(base, 'Probe.json') };
}
const issue = (f: ReturnType<typeof fixture>, task = TASK) => studioMain(['instructions', '--root', f.root, '--task', task, '--state-dir', f.state], {}, { log: () => {} });
const thought = (text: string) => ({ text, role: 'model', isThought: true, thinkingBudget: -1, tokenCount: 9 });
const requestBlock = (body: unknown, fenceMark = '```') => `I will look around first.\n\n${fenceMark}crossfeed-request\n${JSON.stringify(body, null, 1)}\n${fenceMark}`;
function conversation(chunks: unknown[], pending = '') {
  return JSON.stringify({ runSettings: { model: 'models/gemini-test', thinkingBudget: -1, temperature: 1 }, systemInstruction: { text: 'instructions' },
    chunkedPrompt: { chunks, pendingInputs: [{ text: pending, role: 'user' }] } }, null, 2);
}
const ask = (ops: unknown[], request = 'r1', task = TASK) => [{ text: 'Review the repo', role: 'user', tokenCount: 3 }, thought('thinking about it'),
  { text: requestBlock({ task, request, ops }), role: 'model', finishReason: 'STOP', tokenCount: 40 }];
const step = (f: ReturnType<typeof fixture>, extra: string[] = []) => {
  const logs: string[] = [];
  return studioMain(['step', '--root', f.root, '--file', f.file, '--state-dir', f.state, ...extra], {}, { log: message => logs.push(message) }).then(summary => ({ summary: summary as any, logs }));
};
const pendingOf = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')).chunkedPrompt.pendingInputs[0].text as string;

test('parsePrompt skips thoughts, reads parts and keeps the file layout', () => {
  const source = conversation([{ text: 'hi', role: 'user' }, thought('secret plan'),
    { role: 'model', finishReason: 'STOP', parts: [{ text: 'thinking', thought: true }, { text: 'Hello' }, { text: ' there' }] }], 'draft') + '\n';
  const prompt = parsePrompt(source);
  assert.deepEqual(prompt.turns.map(turn => [turn.role, turn.text]), [['user', 'hi'], ['model', 'Hello there']]);
  assert.equal(prompt.pending, 'draft');
  const next = JSON.parse(withPending(prompt, 'results'));
  assert.deepEqual(next.chunkedPrompt.pendingInputs, [{ text: 'results', role: 'user' }]);
  assert.deepEqual(next.runSettings, JSON.parse(source).runSettings);
  assert.deepEqual(next.chunkedPrompt.chunks, JSON.parse(source).chunkedPrompt.chunks);
  assert.ok(withPending(prompt, 'x').startsWith('{\n  "runSettings"') && withPending(prompt, 'x').endsWith('}\n'));
  assert.throws(() => parsePrompt('{"chunks": []}'), /chunkedPrompt/);
});

test('decide acts only on a finished model answer and reads final and malformed blocks', () => {
  const user = { text: 'go', role: 'user' };
  assert.equal(decide(parsePrompt(conversation([]))).state, 'empty');
  assert.equal(decide(parsePrompt(conversation([user]))).state, 'awaiting_model');
  assert.equal(decide(parsePrompt(conversation([user, { text: requestBlock({ task: TASK, request: 'r1', ops: [{ op: 'list' }] }), role: 'model' }]))).state, 'unfinished');
  assert.equal(decide(parsePrompt(conversation([user, { text: 'Just chatting', role: 'model', finishReason: 'STOP' }]))).state, 'no_request');
  const final = decide(parsePrompt(conversation([user, { text: 'Done.\n```crossfeed-final\nThe plan.\n```', role: 'model', finishReason: 'STOP' }])));
  assert.deepEqual([final.state, final.state === 'final' && final.text], ['final', 'The plan.']);
  assert.equal(decide(parsePrompt(conversation([user, { text: '```crossfeed-request\n{not json\n```', role: 'model', finishReason: 'STOP' }]))).state, 'invalid');
  const four = decide(parsePrompt(conversation([user, { text: requestBlock({ task: TASK, request: 'r1', ops: [{ op: 'read', path: 'a' }] }, '````'), role: 'model', finishReason: 'STOP' }])));
  assert.equal(four.state, 'request');
  assert.throws(() => validateRequest({ task: 'nope', request: 'r1', ops: [{ op: 'list' }] }), /task/);
  assert.throws(() => validateRequest({ task: TASK, request: 'r1', ops: [{ op: 'list', id: 'a' }, { op: 'list', id: 'a' }] }), /unique/);
});

test('a step runs real read-only operations, stages bounded results and backs up the file', async t => {
  const f = fixture(t); await issue(f);
  fs.writeFileSync(f.file, conversation(ask([
    { id: 'a', op: 'list' }, { id: 'b', op: 'read', path: 'README.md', start_line: 1, max_lines: 10 },
    { id: 'c', op: 'search', query: 'gateway', path: 'src' }, { id: 'd', op: 'git', view: 'status' },
    { id: 'e', op: 'read', path: '.env' }, { id: 'f', op: 'run', path: 'rm -rf /' }, { id: 'g', op: 'read', path: '../outside' },
    { id: 'h', op: 'read', path: 'src/app.ts' },
  ])));
  const original = fs.readFileSync(f.file, 'utf8');
  const { summary } = await step(f);
  assert.equal(summary.state, 'staged'); assert.equal(summary.written, true);
  assert.deepEqual(summary.ops.map((op: any) => [op.id, op.ok]), [['a', true], ['b', true], ['c', true], ['d', true], ['e', false], ['f', false], ['g', false], ['h', true]]);
  const message = pendingOf(f.file);
  assert.match(message, /^crossfeed-results task=cf-Test1234 request=r1 ops=8\n/);
  assert.match(message, /### a · list \. · 3 files[\s\S]*README\.md\nsrc\/app\.ts\nsrc\/new\.ts/);
  assert.match(message, /### b · read README\.md · lines 1-10 of 30 · ok\nmore lines: read again with start_line 11\n```text\nreadme line 1\n[\s\S]*readme line 10\n```/);
  assert.doesNotMatch(message, /readme line 11/);
  assert.match(message, /src\/app\.ts:1: export const gateway = 1;/);
  assert.match(message, /### d · git status · ok\n```text\n\?\? src\/new\.ts\n```/);
  assert.match(message, /### e · read \.env · not run\nrefused: /);
  assert.match(message, /### f · run rm -rf \/ · not run\nrefused: op "run" is not available/);
  assert.doesNotMatch(message, new RegExp(fakeKey)); assert.match(message, /\[redacted credential\]/);
  assert.doesNotMatch(message, /SECRET=1/);
  const after = JSON.parse(fs.readFileSync(f.file, 'utf8')), before = JSON.parse(original);
  assert.deepEqual(after.chunkedPrompt.chunks, before.chunkedPrompt.chunks); assert.deepEqual(after.runSettings, before.runSettings);
  const backups = fs.readdirSync(path.join(f.state, 'studio', 'backups'));
  assert.equal(backups.length, 1); assert.equal(fs.readFileSync(path.join(f.state, 'studio', 'backups', backups[0]), 'utf8'), original);

  // Re-reading the same save neither re-runs nor rewrites.
  assert.equal((await step(f)).summary.state, 'already_staged');
  // If the composer was cleared, the recorded results come back without running again.
  fs.writeFileSync(path.join(f.root, 'README.md'), 'changed\n');
  fs.writeFileSync(f.file, original);
  const again = await step(f);
  assert.equal(again.summary.state, 'restage'); assert.equal(pendingOf(f.file), message);
});

test('a step never overwrites a draft, a foreign task or a reused request id', async t => {
  const f = fixture(t); await issue(f);
  fs.writeFileSync(f.file, conversation(ask([{ op: 'list' }]), 'my own words'));
  const original = fs.readFileSync(f.file, 'utf8');
  const draft = await step(f);
  assert.equal(draft.summary.state, 'refused'); assert.equal(draft.summary.written, false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), original);

  fs.writeFileSync(f.file, conversation(ask([{ op: 'list' }])));
  assert.equal((await step(f)).summary.state, 'staged');
  const first = pendingOf(f.file);
  // Gemini answers the results but reuses r1.
  const chunks = [...ask([{ op: 'list' }]), { text: first, role: 'user' }, { text: requestBlock({ task: TASK, request: 'r1', ops: [{ op: 'git' }] }), role: 'model', finishReason: 'STOP' }];
  fs.writeFileSync(f.file, conversation(chunks));
  const reused = await step(f);
  assert.equal(reused.summary.state, 'protocol_error');
  assert.match(pendingOf(f.file), /request=protocol-error[\s\S]*r1 was already used/);

  fs.writeFileSync(f.file, conversation(ask([{ op: 'list' }], 'r9', 'cf-Other9999')));
  const foreign = await step(f);
  assert.equal(foreign.summary.state, 'refused'); assert.match(foreign.summary.error, /bound to cf-Test1234/);
});

test('dry run executes and writes nothing; a malformed block stages a correction', async t => {
  const f = fixture(t); await issue(f);
  fs.writeFileSync(f.file, conversation(ask([{ op: 'read', path: 'README.md' }])));
  const original = fs.readFileSync(f.file, 'utf8');
  const dry = await step(f, ['--dry-run']);
  assert.equal(dry.summary.state, 'would_execute'); assert.equal(fs.readFileSync(f.file, 'utf8'), original);
  assert.equal(JSON.stringify(JSON.parse(fs.readFileSync(path.join(f.state, 'studio', 'studio-ledger.json'), 'utf8')).sources), '{}');
  fs.writeFileSync(f.file, conversation([{ text: 'go', role: 'user' }, { text: '```crossfeed-request\n{"task": "cf-Test1234", "ops": []}\n```', role: 'model', finishReason: 'STOP' }]));
  const bad = await step(f, ['--task', TASK]);
  assert.equal(bad.summary.state, 'protocol_error');
  assert.match(pendingOf(f.file), /Nothing was executed/);
});

test('a turn stays inside its output budget', async t => {
  const f = fixture(t); await issue(f);
  fs.writeFileSync(path.join(f.root, 'big.txt'), ('x'.repeat(99) + '\n').repeat(2000));
  fs.writeFileSync(f.file, conversation(ask([{ id: 'a', op: 'read', path: 'big.txt', max_lines: 2000 }, { id: 'b', op: 'read', path: 'big.txt', start_line: 300, max_lines: 2000 },
    { id: 'c', op: 'read', path: 'big.txt', start_line: 600, max_lines: 2000 }, { id: 'd', op: 'read', path: 'big.txt', start_line: 900, max_lines: 2000 }, { id: 'e', op: 'read', path: 'README.md' }])));
  await step(f);
  const message = pendingOf(f.file);
  assert.ok(Buffer.byteLength(message) < 100 * 1024, `message is ${Buffer.byteLength(message)} bytes`);
  assert.match(message, /### a · read big\.txt · lines 1-245 of 2000 · ok\nmore lines: read again with start_line 246; output cut at 24576 bytes/);
  assert.match(message, /### e · read README\.md · not run\nskipped: this turn reached its output budget/);
});

test('instructions carry the task id and the CLI runs studio without an API key', async t => {
  const f = fixture(t);
  const logs: string[] = [];
  // Its own state folder, never the default one, which a running watcher may hold.
  await main(['studio', 'instructions', '--root', f.root, '--task', TASK], { CROSSFEED_HOME: path.join(f.base, 'home') }, { fetch: () => { throw new Error('no network'); }, log: message => logs.push(message) });
  assert.match(logs[0], /Task id: cf-Test1234/); assert.match(logs[0], /"repo"/); assert.doesNotMatch(logs[0], new RegExp(f.base));
  await assert.rejects(main(['status'], {}, { fetch: () => { throw new Error('no'); }, log: () => {} }), /CROSSFEED_API_KEY/);
});

test('Drive uploads only over the version that was read, with the prompt type, and proves it landed', t => {
  const base = fs.mkdtempSync(tempPrefix('crossfeed-studio-drive-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  let version = '7', content = conversation([{ text: 'go', role: 'user' }]); const calls: string[][] = [];
  const runner = (args: string[], cwd?: string) => {
    calls.push(args);
    const params = JSON.parse(args[args.indexOf('--params') + 1]);
    // Like gws: transfer paths must be relative names inside the working directory.
    for (const flag of ['--output', '--upload']) if (args.includes(flag)) assert.ok(cwd && !path.isAbsolute(args[args.indexOf(flag) + 1]));
    if (args[2] === 'get' && params.alt === 'media') { fs.writeFileSync(path.join(cwd!, args[args.indexOf('--output') + 1]), content); return { status: 0, stdout: '{"status":"success"}' }; }
    if (args[2] === 'get') return { status: 0, stdout: 'Using keyring backend: keyring\n' + JSON.stringify({ id: 'file_ABCDEFGHIJ', name: 'Probe', mimeType: PROMPT_MIME, version, modifiedTime: 'now' }) };
    if (args[2] === 'update') { content = fs.readFileSync(path.join(cwd!, args[args.indexOf('--upload') + 1]), 'utf8'); version = String(Number(version) + 1); return { status: 0, stdout: '{}' }; }
    return { status: 1, stdout: '' };
  };
  const drive = new DriveSource('file_ABCDEFGHIJ', path.join(base, 'drive'), runner);
  assert.equal(drive.download(), content);
  const read = changeKey(drive.meta());
  version = '8';
  assert.throws(() => drive.upload(read, 'next'), /saved the conversation while Crossfeed worked/);
  // Same metadata but different content (a save Drive did not count): still refused when the content read is given.
  assert.throws(() => drive.upload(changeKey(drive.meta()), 'next', 'not what Drive holds'), /saved the conversation while Crossfeed worked/);
  assert.equal(calls.some(args => args[2] === 'update'), false);
  const landed = drive.upload(changeKey(drive.meta()), 'next', content);
  assert.equal(landed.version, '9'); assert.equal(content, 'next');
  const update = calls.find(args => args[2] === 'update')!;
  assert.equal(update[update.indexOf('--upload-content-type') + 1], PROMPT_MIME);
  assert.deepEqual(fs.readdirSync(path.join(base, 'drive')), []);
  assert.throws(() => new DriveSource('bad id!', path.join(base, 'drive'), runner), /Drive file id/);
});

test('workbench_read windows long files for ChatGPT chats and keeps its old shape without a window', async t => {
  const f = fixture(t);
  const bench = new Workbench({ roots: [f.root], directory: path.join(f.state, 'bench') }); t.after(() => bench.close());
  assert.deepEqual(Object.keys(await bench.call('workbench_read', { root: 'root1', path: 'README.md' })), ['path', 'text']);
  const window = await bench.call('workbench_read', { root: 'root1', path: 'README.md', start_line: 29, max_lines: 5 });
  assert.deepEqual(window, { path: 'README.md', text: 'readme line 29\nreadme line 30\n', start_line: 29, end_line: 30, total_lines: 30 });
  assert.equal((await bench.call('workbench_read', { root: 'root1', path: 'README.md', max_lines: 2 })).next_start_line, 3);
  await assert.rejects(bench.call('workbench_read', { root: 'root1', path: 'README.md', start_line: 0 }));
  assert.deepEqual(lineWindow('', 1, 5), { text: '', start_line: 1, end_line: 0, total_lines: 0 });
  assert.equal(lineWindow('a\nb', 2, 1).text, 'b');
  assert.equal(redactCredentials('Authorization: Bearer abcdefghijklmnopqrstuvwxyz'), 'Authorization: Bearer [redacted credential]');
  assert.equal(redactCredentials('password: string'), 'password: string');
});

test('review regressions: terminal top-level blocks only, real drafts, owner-issued tasks, no silent rerun', async t => {
  const f = fixture(t);
  const user = { text: 'go', role: 'user' };
  const body = JSON.stringify({ task: TASK, request: 'r1', ops: [{ op: 'list' }] });
  assert.equal(decide(parsePrompt(conversation([user, { text: '```crossfeed-request\n' + body + '\n```\nThen I will continue.', role: 'model', finishReason: 'STOP' }]))).state, 'no_request');
  assert.equal(decide(parsePrompt(conversation([user, { text: 'Example:\n````markdown\n```crossfeed-request\n' + body + '\n```\n````', role: 'model', finishReason: 'STOP' }]))).state, 'no_request');
  assert.equal(decide(parsePrompt(conversation([user, { text: 'Example:\n```\nopen\n```crossfeed-request\n' + body + '\n```', role: 'model', finishReason: 'STOP' }]))).state, 'no_request');
  // Live, 30 Nov: a final answer quoting code inside the final block. Paired inner fences are part of the answer; a request block stays strict.
  const quoted = 'By default **4329**, set here:\n\n```ts\nconst port = 4329;\n```\n\nAlso in the help.';
  const live = decide(parsePrompt(conversation([user, { text: '```crossfeed-final\n' + quoted + '\n```', role: 'model', finishReason: 'STOP' }])));
  assert.equal(live.state, 'final'); assert.equal((live as { text: string }).text, quoted);
  assert.equal((decide(parsePrompt(conversation([user, { text: '````crossfeed-final\n' + quoted + '\n````', role: 'model', finishReason: 'STOP' }]))) as { text: string }).text, quoted);
  assert.equal(decide(parsePrompt(conversation([user, { text: '```crossfeed-final\nunpaired\n```ts\nx\n```', role: 'model', finishReason: 'STOP' }]))).state, 'no_request');
  assert.equal(decide(parsePrompt(conversation([user, { text: '```crossfeed-request\n```json\n' + body + '\n```\n```', role: 'model', finishReason: 'STOP' }]))).state, 'no_request');
  assert.equal(parsePrompt(conversation([], ' ')).pendingEmpty, false);
  const attachment = JSON.parse(conversation([])); attachment.chunkedPrompt.pendingInputs = [{ role: 'user', driveImage: { id: 'x' } }];
  assert.equal(parsePrompt(JSON.stringify(attachment)).pendingEmpty, false);
  assert.equal(parsePrompt(conversation([])).pendingEmpty, true);

  // A task that studio instructions never issued does not bind the conversation.
  fs.writeFileSync(f.file, conversation(ask([{ op: 'list' }], 'r1', 'cf-Foreign123')));
  const foreign = await step(f);
  assert.equal(foreign.summary.state, 'refused'); assert.match(foreign.summary.error, /not issued/);
  assert.equal(pendingOf(f.file), '');

  // An interrupted claim never reruns by itself.
  await issue(f);
  fs.writeFileSync(f.file, conversation(ask([{ op: 'list' }])));
  const ledgerFile = path.join(f.state, 'studio', 'studio-ledger.json');
  const prompt = parsePrompt(fs.readFileSync(f.file, 'utf8'));
  const ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  const turn = prompt.turns.at(-1)!;
  const { createHash } = await import('node:crypto');
  ledger.sources['file:' + fs.realpathSync(f.file)] = { task: TASK, requests: { r1: { turn: createHash('sha256').update(JSON.stringify(prompt.turns.filter(item => item.index <= turn.index).map(item => [item.role, item.text, item.media ?? null]))).digest('hex'), message: '', at: 'x', state: 'claimed' } } };
  fs.writeFileSync(ledgerFile, JSON.stringify(ledger), { mode: 0o600 });
  const interrupted = await step(f);
  assert.equal(interrupted.summary.state, 'refused'); assert.match(interrupted.summary.error, /never finished/);

  // A held lock from a live process stops a second step.
  fs.writeFileSync(path.join(f.state, 'studio', 'studio.lock'), String(process.pid), { mode: 0o600 });
  await assert.rejects(step(f), /Another studio step is running/);
  fs.writeFileSync(path.join(f.state, 'studio', 'studio.lock'), '999999', { mode: 0o600 });
  assert.equal((await step(f)).summary.state, 'refused');
  assert.equal(fs.existsSync(path.join(f.state, 'studio', 'studio.lock')), false);
});

test('review regressions: key interiors stay hidden in windows and oversized fields are refused', async t => {
  const f = fixture(t); await issue(f);
  const pem = ['-----BEGIN PRIVATE KEY-----', ...Array.from({ length: 6 }, (_, i) => 'MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA' + i), '-----END PRIVATE KEY-----'].join('\n');
  fs.writeFileSync(path.join(f.root, 'src', 'fixture.txt'), 'line one\n' + pem + '\nafter\n');
  fs.writeFileSync(f.file, conversation(ask([{ id: 'a', op: 'read', path: 'src/fixture.txt', start_line: 4, max_lines: 3 }, { id: 'b', op: 'read', path: 'src/fixture.txt', start_line: 9, max_lines: 5 }])));
  await step(f);
  const message = pendingOf(f.file);
  assert.doesNotMatch(message, /MIIBVQ/);
  assert.match(message, /### a · read src\/fixture\.txt · lines 4-6 of 10[\s\S]*\[redacted private key\]\n\[redacted private key\]/);
  assert.match(message, /### b · read src\/fixture\.txt · lines 9-10 of 10 · ok\n```text\n\[redacted private key\]\nafter\n```/);
  assert.throws(() => validateRequest({ task: TASK, request: 'r2', ops: [{ op: 'x'.repeat(110000) }] }), /op name/);
  assert.throws(() => validateRequest({ task: TASK, request: 'r2', ops: [{ op: 'read', path: 'p'.repeat(2000) }] }), /1024/);
});

test('files git ignores stay out of list, read and search', async t => {
  const f = fixture(t); await issue(f);
  fs.writeFileSync(path.join(f.root, '.gitignore'), 'scratch/\n');
  fs.mkdirSync(path.join(f.root, 'scratch')); fs.writeFileSync(path.join(f.root, 'scratch', 'notes.txt'), 'gateway private notes\n');
  fs.writeFileSync(f.file, conversation(ask([{ id: 'a', op: 'list' }, { id: 'b', op: 'read', path: 'scratch/notes.txt' }, { id: 'c', op: 'search', query: 'gateway' }])));
  await step(f);
  const message = pendingOf(f.file);
  assert.doesNotMatch(message, /private notes/); assert.match(message, /list \. · 4 files/);
  assert.match(message, /### b · read scratch\/notes\.txt · not run\nrefused: That file is ignored by git/);
  assert.match(message, /src\/app\.ts:1: export const gateway = 1;/);
  assert.match(message, /\.gitignore/);
});

test('the user global git excludes hide files too, and a git failure shows nothing', async t => {
  const f = fixture(t); await issue(f);
  const home = path.join(f.base, 'home'); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'global-ignore'), '*.secretnotes\n');
  fs.writeFileSync(path.join(home, '.gitconfig'), `[core]\n\texcludesFile = ${path.join(home, 'global-ignore')}\n`);
  fs.writeFileSync(path.join(f.root, 'plan.secretnotes'), 'gateway hidden plan\n');
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home; delete process.env.XDG_CONFIG_HOME;
  t.after(() => { process.env.HOME = saved.HOME; if (saved.XDG_CONFIG_HOME !== undefined) process.env.XDG_CONFIG_HOME = saved.XDG_CONFIG_HOME; });
  fs.writeFileSync(f.file, conversation(ask([{ id: 'a', op: 'list' }, { id: 'b', op: 'search', query: 'hidden plan' }])));
  await step(f);
  const message = pendingOf(f.file);
  assert.doesNotMatch(message, /secretnotes|gateway hidden plan/);
  assert.match(message, /search "hidden plan" in \. · 0 matches/);
  // git status does not list a globally ignored file as untracked either.
  fs.writeFileSync(f.file, conversation(ask([{ id: 'a', op: 'git', view: 'status' }], 'r2')));
  await step(f);
  assert.doesNotMatch(pendingOf(f.file), /secretnotes/);
  // The repository's own excludes file wins over the global one, as in git.
  fs.writeFileSync(path.join(f.root, 'repo-ignore'), '*.localsecret\n');
  fs.writeFileSync(path.join(f.root, 'mine.localsecret'), 'x\n');
  assert.equal(spawnSync('/usr/bin/git', ['-C', f.root, 'config', 'core.excludesFile', path.join(f.root, 'repo-ignore')]).status, 0);
  assert.equal(visibleFiles(f.root).has('mine.localsecret'), false);
  // An excludes file whose name ends in spaces is used as named, not trimmed into another file.
  fs.writeFileSync(path.join(f.root, 'spaced-ignore  '), '*.spaced\n');
  fs.writeFileSync(path.join(f.root, 'note.spaced'), 'x\n');
  assert.equal(spawnSync('/usr/bin/git', ['-C', f.root, 'config', 'core.excludesFile', path.join(f.root, 'spaced-ignore  ')]).status, 0);
  assert.equal(visibleFiles(f.root).has('note.spaced'), false);
  fs.renameSync(path.join(f.root, '.git'), path.join(f.root, 'git-moved'));
  assert.throws(() => visibleFiles(f.root), /nothing is shown/);
});

test('a correction for a reused request id is found again, not issued anew', async t => {
  const f = fixture(t); await issue(f);
  const first = ask([{ id: 'a', op: 'list' }], 'r1');
  fs.writeFileSync(f.file, conversation(first));
  await step(f);
  const results = pendingOf(f.file);
  const reused = [...first, { text: results, role: 'user' }, { text: requestBlock({ task: TASK, request: 'r1', ops: [{ id: 'b', op: 'list' }] }), role: 'model', finishReason: 'STOP' }];
  fs.writeFileSync(f.file, conversation(reused));
  const corrected = await step(f);
  assert.equal(corrected.summary.state, 'protocol_error'); assert.match(pendingOf(f.file), /already used/);
  const correction = pendingOf(f.file);
  // AI Studio re-saved the chat with an empty composer: the same correction comes back from the record.
  fs.writeFileSync(f.file, conversation(reused));
  const again = await step(f);
  assert.equal(again.summary.state, 'restage'); assert.equal(pendingOf(f.file), correction);
});
