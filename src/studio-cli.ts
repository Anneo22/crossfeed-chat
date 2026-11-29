// crossfeed-chat studio ...: the offline AI Studio bridge commands. They need no running server and no API key.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { defaultDirectory } from './config.ts';
import { check } from './security.ts';
import { Workbench } from './workbench.ts';
import { DriveSource, listConversations, gwsRunner } from './studio-drive.ts';
import type { Runner } from './studio-drive.ts';
import { StudioLedger, instructions, newTask, parsePrompt, planStep, withPending, writeLocal, DEFAULT_LIMITS } from './studio.ts';

export const studioHelp = `Crossfeed Chat · AI Studio bridge (phase 1: read-only, a person presses Run)
  studio instructions --root REPO [--task ID]
        Print the instructions to paste into an AI Studio chat, with a new task id.
  studio list [--name TEXT]
        List AI Studio conversations on Google Drive (needs gws signed in).
  studio step --root REPO (--file PATH | --drive FILE_ID) [--task ID] [--dry-run] [--print] [--state-dir PATH]
        Read the saved conversation. If Gemini's last finished answer holds a crossfeed-request
        block, run its read-only operations on REPO and stage the real results in the
        conversation's composer (pendingInputs). Then reopen the chat in AI Studio, check the
        composer and press Run. Never runs a request twice and never overwrites your own draft.`;

export interface StudioIO { log: (message: string) => void; runner?: Runner }
export async function studioMain(argv: string[], env: Record<string, string | undefined>, io: StudioIO) {
  const { values: flags, positionals } = parseArgs({ args: argv, allowPositionals: true, strict: true, options: {
    root: { type: 'string' }, task: { type: 'string' }, file: { type: 'string' }, drive: { type: 'string' }, name: { type: 'string' },
    'dry-run': { type: 'boolean' }, print: { type: 'boolean' }, 'state-dir': { type: 'string' }, help: { type: 'boolean' },
  } });
  const [command] = positionals;
  if (flags.help || !command) { io.log(studioHelp); return; }
  check(positionals.length === 1 && ['instructions', 'list', 'step'].includes(command), 'Use studio instructions, list or step');
  const directory = path.join(flags['state-dir'] ?? defaultDirectory(env), 'studio');
  const root = () => { check(flags.root, 'Pass --root with the repository Gemini may read'); return fs.realpathSync(flags.root); };
  if (command === 'instructions') {
    const repository = path.basename(root()), task = flags.task ?? newTask();
    check(/^cf-[A-Za-z0-9_-]{4,60}$/.test(task), 'A task id looks like cf- followed by 4-60 letters, digits, dash or underscore');
    const unlock = StudioLedger.lock(directory);
    try { const ledger = new StudioLedger(directory); ledger.issued[task] = new Date().toISOString(); ledger.save(); } finally { unlock(); }
    io.log(instructions(task, repository));
    return;
  }
  if (command === 'list') { io.log(JSON.stringify(listConversations(io.runner ?? gwsRunner(), flags.name), null, 2)); return; }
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
      const drive = new DriveSource(flags.drive!, path.join(directory, 'drive'), io.runner ?? gwsRunner());
      const meta = drive.meta(); before = drive.download(); sourceKey = `drive:${meta.id}`;
      const backups = path.join(directory, 'backups');
      write = next => {
        fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(backups, `${new Date().toISOString().replace(/[:.]/g, '-')}-${meta.id}.json`), before, { mode: 0o600, flag: 'wx' });
        return drive.upload(meta.version, next);
      };
    }
    const prompt = parsePrompt(before);
    const plan = await planStep(prompt, sourceKey, ledger, workbench, { task: flags.task, limits: DEFAULT_LIMITS, dryRun: flags['dry-run'] });
    const stage = ['staged', 'protocol_error', 'restage'].includes(plan.state) && !flags['dry-run'];
    if (stage) write(withPending(prompt, plan.message!));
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
