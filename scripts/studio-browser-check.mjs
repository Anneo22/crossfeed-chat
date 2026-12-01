// Browser check for the AI Studio bridge: the real Crossfeed Chat extension (built with `npm run build`) in a
// real Chromium, a stand-in AI Studio page served at the real address, the real `studio watch` CLI and a fake gws.
// It needs playwright-core somewhere on disk; nothing is installed into this repository.
//   PLAYWRIGHT_CORE_DIR=/path/containing/node_modules/ CHROMIUM=/path/to/chromium node scripts/studio-browser-check.mjs
// Default (including E2E_TOKEN=1): save the token in the popup; Run must be pressed exactly once, with a final answer.
// E2E_PAIR_ONLY=1: an approved ChatGPT pairing without a Studio token must leave the offer untouched.
// With E2E_FOCUS_DRAFT="some text", focus restores a saved draft; the watcher must pause without typing or pressing Run.
// With E2E_FOCUS_ROUTE=1, focus navigates to a different chat in the same document.
// With E2E_DRAFT="some text" in the composer, passes when nothing is pressed and the text stays.
import fs from 'node:fs';
import { passed } from './studio-browser-outcome.ts';
import path from 'node:path';
import os from 'node:os';
import { execFile, fork, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
// Keep the deadline outside the fixture's event loop. The worker and its CLI
// children share a private process group; Playwright manages Chromium's group.
function killGroup(pid) {
  try { process.kill(-pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}

// Playwright starts Chromium in its own session. Record that group at exec,
// not after launch resolves: a stuck launch must be reapable too.
function cleanWorkspace(work) {
  const pidfile = path.join(work, 'chromium.pid');
  if (fs.existsSync(pidfile)) {
    const pid = Number(fs.readFileSync(pidfile, 'utf8'));
    if (Number.isSafeInteger(pid) && pid > 1) killGroup(pid);
  }
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}

async function supervise() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'crossfeed-studio-browser-'));
  try {
    const child = fork(import.meta.filename, ['--fixture'], { detached: true, env: { ...process.env, TMPDIR: work }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const exited = once(child, 'exit');
    let stopping = false, escalation;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      child.kill('SIGTERM');
      escalation = setTimeout(() => killGroup(child.pid), 2000);
    };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);
    const deadline = setTimeout(() => { console.error('Studio browser check timed out'); stop(); }, 120_000);
    try {
      child.send(work);
      const [status] = await exited;
      return stopping ? 1 : status ?? 1;
    } finally {
      clearTimeout(deadline);
      clearTimeout(escalation);
      if (child.pid) killGroup(child.pid);
    }
  } finally { cleanWorkspace(work); }
}

if (process.argv[2] !== '--fixture' || !process.send) process.exit(await supervise());

const [work] = await once(process, 'message');
process.once('disconnect', () => {
  // The launcher died, so its finally block cannot reap our group.
  process.once('exit', () => {
    try { cleanWorkspace(work); } finally { killGroup(process.pid); }
  });
  process.exit(1);
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1));

const require = createRequire(process.env.PLAYWRIGHT_CORE_DIR || import.meta.url);
const { chromium } = require('playwright-core');

const FAKE_GWS = "#!/usr/bin/env node\n// Fake gws for the browser end-to-end test: one AI Studio conversation kept in $FAKE_DRIVE.\nconst fs = require('fs'), path = require('path');\nconst store = process.env.FAKE_DRIVE, metaFile = store + '.meta';\nconst args = process.argv.slice(2), params = JSON.parse(args[args.indexOf('--params') + 1] || '{}');\nconst meta = () => fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : { version: 1 };\nconst out = value => process.stdout.write(JSON.stringify(value));\nif (args[2] === 'get' && params.alt === 'media') { fs.copyFileSync(store, path.join(process.cwd(), args[args.indexOf('--output') + 1])); out({ status: 'success' }); }\nelse if (args[2] === 'get') out({ id: params.fileId, name: 'E2E chat', mimeType: 'application/vnd.google-makersuite.prompt', version: String(meta().version), modifiedTime: new Date(Date.now() - 60000).toISOString() });\nelse if (args[2] === 'update') { fs.copyFileSync(path.join(process.cwd(), args[args.indexOf('--upload') + 1]), store); fs.writeFileSync(metaFile, JSON.stringify({ version: meta().version + 1 })); out({}); }\nelse process.exit(1);\n";
const repo = path.resolve(import.meta.dirname, '..');
if (!fs.existsSync(path.join(repo, 'extension', 'background.js'))) throw new Error('Run npm run build first');
const bin = path.join(work, 'bin'); fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'gws'), FAKE_GWS, { mode: 0o755 });
const state = path.join(work, 'state'); fs.mkdirSync(state, { mode: 0o700 });
const drive = path.join(work, 'drive.json');
const ID = 'e2ePromptABCDEFGHIJ', TASK = 'cf-E2eTest01', PORT = 4300 + Math.floor(Math.random() * 600);
const fence = (kind, body) => '```' + kind + '\n' + body + '\n```';
fs.writeFileSync(drive, JSON.stringify({ runSettings: { model: 'models/gemini-test' }, chunkedPrompt: { chunks: [
  { text: 'Go', role: 'user' },
  { text: 'Let me look.\n\n' + fence('crossfeed-request', JSON.stringify({ task: TASK, request: 'r1', ops: [{ op: 'read', path: 'README.md', max_lines: 3 }] })), role: 'model', finishReason: 'STOP' },
], pendingInputs: [{ text: '', role: 'user' }] } }, null, 2));
const env = { ...process.env, PATH: bin + ':' + process.env.PATH, FAKE_DRIVE: drive };
const cli = async (...args) => {
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [path.join(repo, 'src/cli.ts'), 'studio', ...args, '--state-dir', state],
      { env, timeout: 10_000, killSignal: 'SIGKILL' });
    return stdout.trim();
  } catch (error) {
    // The child's output may contain a token; report only its termination reason.
    throw new Error(`studio ${args[0]} failed: ${error.signal ?? error.code}`);
  }
};
await cli('instructions', '--root', repo, '--task', TASK);
const token = await cli('token');
if (!token) throw new Error('studio token returned no token');
const watcher = spawn(process.execPath, [path.join(repo, 'src/cli.ts'), 'studio', 'watch', '--root', repo, '--drive', ID, '--task', TASK, '--state-dir', state, '--port', String(PORT), '--interval', '1', '--out', path.join(work, 'final.md')], { env });
let log = ''; watcher.stdout.on('data', chunk => { log += chunk; }); watcher.stderr.on('data', chunk => { log += chunk; });
await once(watcher, 'spawn');

// The stand-in page: composer from Drive's pendingInputs, a Run button that "generates" and saves.
let runs = 0;
const save = mutate => { const data = JSON.parse(fs.readFileSync(drive, 'utf8')); mutate(data); fs.writeFileSync(drive, JSON.stringify(data, null, 2)); const meta = JSON.parse(fs.existsSync(drive + '.meta') ? fs.readFileSync(drive + '.meta', 'utf8') : '{"version":1}'); fs.writeFileSync(drive + '.meta', JSON.stringify({ version: meta.version + 1 })); };
const html = () => {
  const pending = JSON.parse(fs.readFileSync(drive, 'utf8')).chunkedPrompt.pendingInputs.map(input => input.text || '').join('');
  return `<!doctype html><title>Stand-in AI Studio</title><textarea aria-label="Enter a prompt"></textarea><button aria-label="Run">Run keyboard_return</button><button>Run settings</button>
<script>
const area = document.querySelector('textarea'); area.value = ${JSON.stringify(process.env.E2E_DRAFT || pending)};
if (${JSON.stringify(!!process.env.E2E_FOCUS_DRAFT)}) area.addEventListener('focus', () => { area.value = ${JSON.stringify(process.env.E2E_FOCUS_DRAFT || '')}; }, { once: true });
if (${JSON.stringify(!!process.env.E2E_FOCUS_ROUTE)}) area.addEventListener('focus', () => history.replaceState({}, '', '/prompts/other_studio_chat'), { once: true });
area.addEventListener('input', () => { window.typed = (window.typed || 0) + 1; });
const run = document.querySelector('button[aria-label="Run"]');
run.addEventListener('click', async () => {
  const text = area.value; area.value = ''; run.removeAttribute('aria-label'); run.textContent = 'progress_activity Stop';
  await fetch('/__run', { method: 'POST', body: text });
  setTimeout(() => { run.setAttribute('aria-label', 'Run'); run.textContent = 'Run keyboard_return'; }, 1500);
});
</script>`;
};

// A copy of the extension whose ChatGPT side points at a closed port, so this check never pairs with a real local server.
const extension = path.join(work, 'extension');
fs.cpSync(path.join(repo, 'extension'), extension, { recursive: true });
const pairing = path.join(extension, 'pairing.js');
fs.writeFileSync(pairing, fs.readFileSync(pairing, 'utf8').replace("'http://127.0.0.1:4319'", "'http://127.0.0.1:9'"));
const profile = fs.mkdtempSync(path.join(work, 'profile-'));
const launcher = path.join(bin, 'chromium');
fs.writeFileSync(launcher, '#!/bin/sh\nprintf "%s\\n" "$$" > "$FIXTURE_PIDFILE" || exit 1\nexec "$FIXTURE_CHROMIUM" "$@"\n', { mode: 0o700 });
const browser = await chromium.launchPersistentContext(profile, { executablePath: launcher,
  env: { ...process.env, FIXTURE_PIDFILE: path.join(work, 'chromium.pid'), FIXTURE_CHROMIUM: process.env.CHROMIUM || chromium.executablePath() },
  channel: 'chromium', headless: true, args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
let result;
try {
  await browser.route('https://aistudio.google.com/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/__run') {
      runs++;
      const text = route.request().postData();
      save(data => { data.chunkedPrompt.chunks.push({ text, role: 'user' }); data.chunkedPrompt.pendingInputs = [{ text: '', role: 'user' }]; });
      setTimeout(() => save(data => data.chunkedPrompt.chunks.push({ text: 'Read it.\n\n' + fence('crossfeed-final', 'README starts with the Crossfeed Chat header.'), role: 'model', finishReason: 'STOP' })), 1000);
      return route.fulfill({ status: 200, body: 'ok' });
    }
    return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html() });
  });
  let [worker] = browser.serviceWorkers();
  worker ??= await browser.waitForEvent('serviceworker');
  const pairOnly = !!process.env.E2E_PAIR_ONLY;
  await worker.evaluate(url => chrome.storage.local.set({ studioURL: url }), `http://127.0.0.1:${PORT}`);
  if (pairOnly) {
    let key;
    for (let tries = 0; !key && tries < 50; tries++) { key = await worker.evaluate(async () => (await chrome.storage.local.get(['key'])).key); if (!key) await new Promise(resolve => setTimeout(resolve, 100)); }
    const origin = `chrome-extension://${new URL(worker.url()).host}`;
    const secret_hash = createHash('sha256').update(key).digest('base64url');
    fs.writeFileSync(path.join(state, 'extension-pairings.json'), JSON.stringify({ approved: [{ id: 'e2e'.padEnd(32, 'x'), code: 'ABCD-0123', origin, state: 'approved', created_at: 1, approved_at: 2, secret_hash }] }), { mode: 0o600 });
  }
  const page = await browser.newPage();
  await page.goto(`https://aistudio.google.com/u/6/prompts/${ID}`);
  const popup = await browser.newPage();
  await popup.goto(new URL('popup.html', worker.url()).href);
  await popup.waitForFunction(() => document.querySelector('#watcher').textContent.includes('studio token'));
  if (!pairOnly) {
    await popup.evaluate(value => {
      document.querySelector('#value').value = value;
      document.querySelector('#token').requestSubmit();
    }, token);
    await popup.waitForFunction(() => document.querySelector('#watcher').textContent.startsWith('Watcher:'));
  }
  const deadline = Date.now() + (pairOnly ? 35000 : process.env.E2E_DRAFT ? 20000 : 60000);
  const states = [];
  while (Date.now() < deadline && watcher.exitCode === null && !watcher.signalCode) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    const seen = await page.evaluate(() => `${document.querySelector('button[aria-label="Run"]') ? 'idle' : 'generating'}:${document.querySelector('textarea').value ? 'text' : 'empty'}`).catch(() => 'reloading');
    if (states.at(-1) !== seen) states.push(seen);
  }
  if (watcher.signalCode) throw new Error(`Studio watcher died: ${watcher.signalCode}`);
  const composer = await page.evaluate(() => document.querySelector('textarea').value).catch(() => null);
  const typed = await page.evaluate(() => window.typed || 0).catch(() => null);
  const selectionCollapsed = await page.locator('textarea').evaluate(area => area.selectionStart === area.selectionEnd);
  const needsToken = (await popup.locator('#watcher').innerText()).includes('studio token');
  result = { selectionCollapsed, needsToken, path: new URL(page.url()).pathname, watcherExit: watcher.exitCode, runs, typed, states, composer, final: fs.existsSync(path.join(work, 'final.md')) ? fs.readFileSync(path.join(work, 'final.md'), 'utf8').trim() : null,
    events: log.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line).event; } catch { return line.slice(0, 80); } }) };
} finally {
  await browser.close();
}
fs.writeSync(1, JSON.stringify(result, null, 2) + '\n');
process.exit(passed(result, process.env) ? 0 : 1);
