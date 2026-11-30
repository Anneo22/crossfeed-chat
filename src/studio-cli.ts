// crossfeed-chat studio ...: the offline AI Studio bridge commands. They need no running server and no API key.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { defaultDirectory } from './config.ts';
import { check, Fault } from './security.ts';
import { Workbench } from './workbench.ts';
import { DriveSource, listConversations, gwsRunner, changeKey } from './studio-drive.ts';
import { StudioWatch, extensionToken, serveWatch } from './studio-watch.ts';
import { Pairing } from './pairing.ts';
import type { Runner } from './studio-drive.ts';
import { StudioLedger, instructions, newTask, parsePrompt, planStep, withPending, writeLocal, DEFAULT_LIMITS } from './studio.ts';

export const studioHelp = `Crossfeed Chat · AI Studio bridge
  studio instructions --root REPO [--task ID]
        Print the instructions to paste into an AI Studio chat, with a new task id.
  studio list [--name TEXT]
        List AI Studio conversations on Google Drive (needs gws signed in).
  studio step --root REPO (--file PATH | --drive FILE_ID) [--task ID] [--dry-run] [--print] [--state-dir PATH]
        Read the saved conversation. If Gemini's last finished answer holds a crossfeed-request
        block, run its read-only operations on REPO and stage the real results in the
        conversation's composer (pendingInputs). Then reopen the chat in AI Studio, check the
        composer; you press Run. Drive staging is a best-effort check-then-write: do not type in that chat while step runs.
  studio watch --root REPO --drive FILE_ID [--task ID] [--port 4329] [--interval 5] [--max-turns 40] [--submit-timeout 60] [--out FILE]
        Keep the conversation going until Gemini's crossfeed-final answer: each finished request
        is run, and the extension continues the chat: it types the results into the empty composer
        and presses Run once. Never writes Drive. --submit-timeout limits the minutes to confirm delivery.
        Hidden-window wake is best effort. Pauses (exit 2) instead of guessing when anything is uncertain.
  studio token
        Print the token for the Crossfeed Chat extension's popup (not needed when it is paired with the local server).
  All Drive commands accept --gws-config DIR to use a separate gws sign-in (the AI Studio account).`;

export interface StudioIO { log: (message: string) => void; runner?: Runner; signal?: AbortSignal; sleep?: (ms: number) => Promise<void> }
export async function studioMain(argv: string[], env: Record<string, string | undefined>, io: StudioIO) {
  const { values: flags, positionals } = parseArgs({ args: argv, allowPositionals: true, strict: true, options: {
    root: { type: 'string' }, task: { type: 'string' }, file: { type: 'string' }, drive: { type: 'string' }, name: { type: 'string' },
    'dry-run': { type: 'boolean' }, print: { type: 'boolean' }, 'state-dir': { type: 'string' }, help: { type: 'boolean' },
    'gws-config': { type: 'string' }, port: { type: 'string' }, interval: { type: 'string' }, 'max-turns': { type: 'string' }, 'submit-timeout': { type: 'string' }, out: { type: 'string' },
  } });
  const [command] = positionals;
  if (flags.help || !command) { io.log(studioHelp); return; }
  check(positionals.length === 1 && ['instructions', 'list', 'step', 'watch', 'token'].includes(command), 'Use studio instructions, list, step, watch or token');
  const directory = path.join(flags['state-dir'] ?? defaultDirectory(env), 'studio');
  const runner = io.runner ?? gwsRunner('gws', flags['gws-config'] ? path.resolve(flags['gws-config']) : undefined);
  if (command === 'token') { io.log(extensionToken(directory)); return; }
  const root = () => { check(flags.root, 'Pass --root with the repository Gemini may read'); return fs.realpathSync(flags.root); };
  if (command === 'instructions') {
    const repository = path.basename(root()), task = flags.task ?? newTask();
    check(/^cf-[A-Za-z0-9_-]{4,60}$/.test(task), 'A task id looks like cf- followed by 4-60 letters, digits, dash or underscore');
    const unlock = StudioLedger.lock(directory);
    try { const ledger = new StudioLedger(directory); ledger.issued[task] = new Date().toISOString(); ledger.save(); } finally { unlock(); }
    io.log(instructions(task, repository));
    return;
  }
  if (command === 'list') { io.log(JSON.stringify(listConversations(runner, flags.name), null, 2)); return; }
  if (command === 'watch') return watchMain(flags, directory, runner, io);
  check(!!flags.file !== !!flags.drive, 'Pass exactly one of --file PATH or --drive FILE_ID');
  const repository = root();
  const unlock = StudioLedger.lock(directory);
  const ledger = new StudioLedger(directory);
  let bench: Workbench | undefined;
  const workbench = () => bench ??= new Workbench({ roots: [repository], directory: path.join(directory, 'workbench') });
  try {
    let before: string, sourceKey: string, write: (next: string) => unknown;
    if (flags.file) {
      const file = fs.realpathSync(flags.file);
      check(!file.startsWith(repository + '/'), 'Keep the conversation file outside the repository');
      before = fs.readFileSync(file, 'utf8'); sourceKey = `file:${file}`;
      write = next => writeLocal(file, before, next, path.join(directory, 'backups'));
    } else {
      const drive = new DriveSource(flags.drive!, path.join(directory, 'drive'), runner);
      const meta = drive.meta(); before = drive.download(); sourceKey = `drive:${meta.id}`;
      const backups = path.join(directory, 'backups');
      write = next => {
        fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(backups, `${new Date().toISOString().replace(/[:.]/g, '-')}-${meta.id}.json`), before, { mode: 0o600, flag: 'wx' });
        return drive.upload(changeKey(meta), next, before);
      };
    }
    const prompt = parsePrompt(before);
    const plan = await planStep(prompt, sourceKey, ledger, workbench, { task: flags.task, limits: DEFAULT_LIMITS, dryRun: flags['dry-run'] });
    const stage = ['staged', 'protocol_error', 'restage'].includes(plan.state) && !flags['dry-run'];
    if (stage) {
      // Recorded before the write: whatever happens next, a watcher never offers this message on its own.
      const digestOf = createHash('sha256').update(Buffer.from(plan.message!, 'utf8')).digest('hex');
      const source = ledger.sources[sourceKey];
      check(source, 'The step has no ledger record to note the staged message in', 500, 'studio_ledger');
      const byHand = source.byHand ??= [];
      if (!byHand.includes(digestOf)) { byHand.push(digestOf); ledger.save(); }
      write(withPending(prompt, plan.message!));
    }
    const next: Record<string, string> = {
      staged: 'Reopen the conversation in AI Studio, check that the composer starts with "crossfeed-results", then press Run.',
      restage: 'Results were staged again from the record (nothing re-ran). Reopen the conversation, check the composer, press Run.',
      protocol_error: 'A format correction is staged for Gemini. Reopen the conversation, check the composer, press Run.',
      already_staged: 'The results are already in the composer. Reopen the conversation and press Run.',
      awaiting_model: 'The last turn is yours; wait for Gemini to answer and for AI Studio to save, then run step again.',
      unfinished: 'Gemini\'s last answer is not saved as finished yet; wait, then run step again.',
      no_request: 'Gemini\'s last answer asks for nothing. Reply in AI Studio yourself.',
      final: 'Gemini gave its final answer.',
      empty: 'The conversation is empty. Paste the instructions and your question, then press Run.',
      would_execute: 'Dry run: nothing executed or written.',
      refused: 'Nothing was executed or written.',
    };
    const summary = { state: plan.state, task: plan.task, request: plan.request, ops: plan.ops, error: plan.error,
      bytes: plan.message ? Buffer.byteLength(plan.message) : undefined, written: stage, next: next[plan.state] };
    io.log(JSON.stringify(summary, null, 2));
    if (flags.print && plan.message) io.log(plan.message);
    if (flags.print && plan.final) io.log(plan.final);
    return summary;
  } finally { await bench?.close(); unlock(); }
}

interface WatchFlags { root?: string; drive?: string; task?: string; port?: string; interval?: string; 'max-turns'?: string; 'submit-timeout'?: string; out?: string }
async function watchMain(flags: WatchFlags, directory: string, runner: Runner, io: StudioIO) {
  check(flags.root && flags.drive, 'Use studio watch --root REPO --drive FILE_ID');
  const port = Number(flags.port ?? 4329), interval = Number(flags.interval ?? 5), maxTurns = Number(flags['max-turns'] ?? 40);
  const submitMinutes = Number(flags['submit-timeout'] ?? 60);
  check(Number.isSafeInteger(submitMinutes * 60_000) && submitMinutes > 0, '--submit-timeout must be a positive number of minutes');
  check(Number.isInteger(port) && port > 1024 && port < 65536, 'Invalid --port');
  check(Number.isFinite(interval) && interval >= 1 && interval <= 300, '--interval is 1 to 300 seconds');
  check(Number.isInteger(maxTurns) && maxTurns >= 1 && maxTurns <= 500, '--max-turns is 1 to 500');
  const repository = fs.realpathSync(flags.root);
  const unlock = StudioLedger.lock(directory);
  let watch: StudioWatch | undefined, server: Awaited<ReturnType<typeof serveWatch>> | undefined;
  try {
  const sleep = io.sleep ?? (ms => new Promise<void>(resolve => { const timer = setTimeout(resolve, ms); io.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); }));
  watch = new StudioWatch({ root: repository, drive: new DriveSource(flags.drive, path.join(directory, 'drive'), runner), directory, task: flags.task, maxTurns, submitHardLimitMs: submitMinutes * 60_000,
    log: event => io.log(JSON.stringify(event)) });
  // A Crossfeed Chat extension paired with the local server in the same state folder needs no token: it sends the SHA-256 of its pairing
  // secret, never the secret. Pairings are re-read on each request, so a revoke applies at once.
  const pairings = path.dirname(directory);
  server = await serveWatch(watch, extensionToken(directory), port, (secret, origin) => { try { return new Pairing(pairings).authenticateProof(secret, origin); } catch { return false; } });
  if (watch.paused) watch.note({ event: 'paused', reason: watch.paused,
    next: `Check the chat. To start over, move ${watch.file} aside and keep the ledger; nothing is resent automatically.` });
  else io.log(JSON.stringify({ event: 'watching', drive: flags.drive, port, next: 'Open the chat in one AI Studio tab. The extension continues it unless you choose Stop.' }));
  let result: string = 'waiting', failures = 0;
    while (!io.signal?.aborted) {
      try { result = await watch.tick(); failures = 0; }
      catch (error) {
        // Drive or gws hiccups are retried; three in a row stop the watch with the reason.
        if (++failures >= 3) { io.log(JSON.stringify({ event: 'stopped', reason: error instanceof Fault ? error.message : 'unexpected error' })); result = 'paused'; break; }
        io.log(JSON.stringify({ event: 'retry', reason: error instanceof Fault ? error.message : 'unexpected error' }));
      }
      if (result !== 'waiting') break;
      await sleep(interval * 1000);
    }
    if (result === 'final') {
      if (flags.out) fs.writeFileSync(flags.out, watch.final + '\n', { mode: 0o600 });
      io.log(watch.final ?? '');
    }
    return { state: result, turns: watch.turns, final: watch.final, exitCode: result === 'final' ? 0 : result === 'limit' ? 3 : 2 };
  } finally {
    try { if (server) await new Promise<void>(resolve => server!.close(() => resolve())); }
    finally { try { await watch?.close(); } finally { unlock(); } }
  }
}
