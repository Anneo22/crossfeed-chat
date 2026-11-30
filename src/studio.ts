// AI Studio bridge, phase 1: a saved AI Studio conversation asks for read-only repository
// operations in a fenced block; Crossfeed runs them through the workbench and stages the real
// results as the conversation's pending user input. A person reopens the chat and presses Run.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Workbench, lineWindow } from './workbench.ts';
import { check, Fault, object, privateDirectory } from './security.ts';

export const REQUEST_FENCE = 'crossfeed-request', FINAL_FENCE = 'crossfeed-final', RESULT_HEADER = 'crossfeed-results';
export const OPS = ['list', 'read', 'search', 'git'] as const;
const PROMPT_BYTES = 64 * 1024 * 1024, ID = /^[A-Za-z0-9._-]{1,64}$/, TASK = /^cf-[A-Za-z0-9_-]{4,60}$/;
export interface StudioLimits { opBytes: number; turnBytes: number; maxOps: number; readLines: number }
export const DEFAULT_LIMITS: StudioLimits = { opBytes: 24 * 1024, turnBytes: 96 * 1024, maxOps: 12, readLines: 400 };

export interface StudioTurn { index: number; role: 'user' | 'model'; text: string; finishReason?: string; media?: string }
export interface StudioPrompt { data: Record<string, any>; turns: StudioTurn[]; pending: string; pendingEmpty: boolean; indent: number; newline: boolean }
export interface StudioOp { id: string; op: string; path?: string; query?: string; start_line?: number; max_lines?: number; view?: string; staged?: boolean }
export interface StudioRequest { task: string; request: string; ops: StudioOp[] }
export type Decision =
  | { state: 'empty' | 'awaiting_model' | 'unfinished' | 'no_request' }
  | { state: 'final'; text: string; turn: StudioTurn }
  | { state: 'invalid'; error: string; turn: StudioTurn }
  | { state: 'request'; request: StudioRequest; turn: StudioTurn };

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const newTask = () => `cf-${randomBytes(6).toString('base64url')}`;

/** Reads AI Studio's saved-prompt JSON. Thought chunks and thought parts are never treated as answers. */
// Object keys sorted, array order kept: the same metadata saved in another key order is the same attachment.
const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : object(value) ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value) ?? 'null';
const MEDIA_KEYS = ['driveDocument', 'driveImage', 'driveVideo', 'driveAudio', 'inlineData', 'inlineImage', 'fileData', 'youtubeVideo', 'image', 'video', 'audio', 'document'];
export function parsePrompt(source: string): StudioPrompt {
  check(Buffer.byteLength(source) <= PROMPT_BYTES, 'AI Studio conversation file is too large');
  let data: unknown;
  try { data = JSON.parse(source); } catch { throw new Fault(400, 'studio_format', 'AI Studio conversation is not JSON'); }
  check(object(data) && object(data.chunkedPrompt) && Array.isArray(data.chunkedPrompt.chunks), 'Not an AI Studio conversation: chunkedPrompt.chunks is missing', 400, 'studio_format');
  const turns: StudioTurn[] = [];
  data.chunkedPrompt.chunks.forEach((chunk: unknown, index: number) => {
    if (!object(chunk) || chunk.isThought === true || (chunk.role !== 'user' && chunk.role !== 'model')) return;
    const parts = Array.isArray(chunk.parts) ? chunk.parts.filter((part: unknown) => object(part) && typeof part.text === 'string' && part.thought !== true) : [];
    const text = parts.length ? parts.map((part: { text: string }) => part.text).join('') : typeof chunk.text === 'string' ? chunk.text : '';
    // Attached files belong to the turn too: their fields (not their bytes) are kept as one string, so replacing one changes the turn.
    const media = [...MEDIA_KEYS.filter(key => key in chunk).map(key => [key, chunk[key]]), ...(Array.isArray(chunk.parts) ? chunk.parts.filter((part: unknown) => object(part) && typeof part.text !== 'string') : [])];
    turns.push({ index, role: chunk.role, text, ...(typeof chunk.finishReason === 'string' ? { finishReason: chunk.finishReason } : {}), ...(media.length ? { media: canonical(media) } : {}) });
  });
  const pendingInputs = data.chunkedPrompt.pendingInputs;
  const pending = Array.isArray(pendingInputs) ? pendingInputs.map((input: unknown) => object(input) && typeof input.text === 'string' ? input.text : '').join('') : '';
  // Only the shapes AI Studio uses for an empty composer count as empty; attachments or unknown fields are a draft.
  const pendingEmpty = pendingInputs === undefined || Array.isArray(pendingInputs) && pendingInputs.every((input: unknown) =>
    object(input) && Object.keys(input).every(key => key === 'text' || key === 'role') && (input.text === undefined || input.text === '') && (input.role === undefined || input.role === 'user'));
  const indent = /^\{\r?\n( +)"/.exec(source)?.[1].length ?? 0;
  return { data, turns, pending, pendingEmpty, indent, newline: source.endsWith('\n') };
}

/** Writes the results message as the only pending user input and leaves every other field as it was. */
export function withPending(prompt: StudioPrompt, message: string) {
  const data = structuredClone(prompt.data);
  data.chunkedPrompt.pendingInputs = [{ text: message, role: 'user' }];
  return JSON.stringify(data, null, prompt.indent || undefined) + (prompt.newline ? '\n' : '');
}

/** The protocol block that ends the answer, at top level. A block quoted mid-answer or inside another fence is ignored. */
function terminalBlock(text: string) {
  const trimmed = text.trimEnd();
  const match = /(?:^|\n)[ \t]*(`{3,})[ \t]*(crossfeed-request|crossfeed-final)[ \t]*\n([\s\S]*?)\n[ \t]*\1[ \t]*$/.exec(trimmed);
  if (!match) return undefined;
  const before = trimmed.slice(0, match.index), opener = match[1];
  const inner = match[3].split('\n').filter(line => new RegExp(`^[ \\t]*${opener}(?!\`)`).test(line));
  // A final answer may hold code blocks of its own (live, 30 Nov 2026: Gemini quoted the source line inside crossfeed-final),
  // if they pair up: each opens (with or without a language) and the next one closes bare. A request block stays strict.
  const paired = () => inner.every((line, index) => index % 2 === 1 ? line.trim() === opener : true) && inner.length % 2 === 0;
  if (inner.length && !(match[2] === FINAL_FENCE && paired())) return undefined;
  if ((before.match(/^[ \t]*`{3,}/gm) ?? []).length % 2 === 1) return undefined;
  return { kind: match[2], body: match[3] };
}

export function validateRequest(value: unknown, maxOps = DEFAULT_LIMITS.maxOps): StudioRequest {
  check(object(value), 'The request block must be one JSON object');
  check(typeof value.task === 'string' && TASK.test(value.task), 'task must be the task id from the instructions, such as cf-AbC123');
  check(typeof value.request === 'string' && ID.test(value.request), 'request must be a new short id such as r1 (letters, digits, dot, dash, underscore)');
  check(Array.isArray(value.ops) && value.ops.length >= 1 && value.ops.length <= maxOps, `ops must list 1 to ${maxOps} operations`);
  const ops = value.ops.map((raw: unknown, index: number) => {
    check(object(raw) && typeof raw.op === 'string' && /^[a-z_]{1,32}$/.test(raw.op), `ops[${index}] needs an op name (lowercase letters, at most 32)`);
    const id = raw.id === undefined ? String(index + 1) : raw.id;
    check(typeof id === 'string' && ID.test(id), `ops[${index}].id must be a short id`);
    const op: StudioOp = { id, op: raw.op };
    for (const key of ['path', 'query', 'view'] as const) if (raw[key] !== undefined) { check(typeof raw[key] === 'string' && raw[key].length <= 1024, `ops[${index}].${key} must be text of at most 1024 characters`); op[key] = raw[key]; }
    for (const key of ['start_line', 'max_lines'] as const) if (raw[key] !== undefined) { check(Number.isInteger(raw[key]), `ops[${index}].${key} must be a whole number`); op[key] = raw[key] as number; }
    if (raw.staged !== undefined) { check(typeof raw.staged === 'boolean', `ops[${index}].staged must be true or false`); op.staged = raw.staged; }
    return op;
  });
  check(new Set(ops.map((op: StudioOp) => op.id)).size === ops.length, 'Operation ids must be unique within a request');
  return { task: value.task, request: value.request, ops };
}

/** What the last saved turn asks for. Only a finished model answer (finishReason STOP) is acted on. */
export function decide(prompt: StudioPrompt, maxOps = DEFAULT_LIMITS.maxOps): Decision {
  const turn = prompt.turns.at(-1);
  if (!turn) return { state: 'empty' };
  if (turn.role !== 'model') return { state: 'awaiting_model' };
  if (turn.finishReason !== 'STOP') return { state: 'unfinished' };
  const block = terminalBlock(turn.text);
  if (!block) return { state: 'no_request' };
  if (block.kind === FINAL_FENCE) return { state: 'final', text: block.body.trim(), turn };
  try { return { state: 'request', request: validateRequest(JSON.parse(block.body), maxOps), turn }; }
  catch (error) { return { state: 'invalid', error: error instanceof Fault ? error.message : 'The request block is not valid JSON', turn }; }
}

// High-precision credential shapes only: source code keeps its ordinary words such as "password:".
export function redactCredentials(text: string) {
  return text
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, block => block.replace(/[^\n]+/g, '[redacted private key]'))
    .replace(/\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|ya29\.[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|npm_[A-Za-z0-9]{36}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g, '[redacted credential]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g, 'Bearer [redacted credential]');
}

interface Outcome { id: string; op: string; ok: boolean; title: string; body: string; note?: string }
function cut(text: string, bytes: number) {
  if (Buffer.byteLength(text) <= bytes) return { text, cut: false };
  let end = Math.min(text.length, bytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end)) > bytes) end = Math.floor(end * 0.9);
  const newline = text.lastIndexOf('\n', end);
  return { text: text.slice(0, newline > end / 2 ? newline + 1 : end), cut: true };
}

/** Files git shows: tracked, plus untracked ones that no ignore file hides. Throws when git cannot list them. */
export function visibleFiles(root: string): Set<string> {
  const env = { PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', HOME: process.env.HOME ?? '', XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? '', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  const git = (args: string[], extra: Record<string, string> = {}) => spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024 * 1024, env: { ...env, ...extra } });
  // Only the excludes file is taken from the user's git config (the repository's setting wins over the global one, as in git); nothing else from it runs here.
  const lookup = git(['config', '--path', '--get', 'core.excludesFile']);
  // Exit 1 means unset; anything else is a config git cannot read, so nothing is shown. The value is kept exactly, spaces included.
  check(lookup.status === 0 || lookup.status === 1, 'Git could not read its configuration, so nothing is shown', 503, 'studio_git');
  const excludes = lookup.status === 0 ? lookup.stdout.replace(/\r?\n$/, '') : '';
  const result = git(['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...(excludes ? ['-c', `core.excludesFile=${excludes}`] : []), 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { GIT_CONFIG_GLOBAL: '/dev/null' });
  // Fail closed: without git's own list nothing is shown.
  check(result.status === 0, 'Git could not list the repository, so nothing is shown', 503, 'studio_git');
  return new Set(result.stdout.split('\0').filter(Boolean));
}

/** Runs the request's operations one at a time through the workbench's read-only tools. Files git ignores stay out of sight. */
export async function execute(request: StudioRequest, bench: Workbench, limits: StudioLimits = DEFAULT_LIMITS): Promise<Outcome[]> {
  const root = bench.roots[0].id, outcomes: Outcome[] = [];
  let visible: Set<string> | null = null;
  try { visible = visibleFiles(bench.roots[0].path); } catch {}
  const shown = (file: string) => visible !== null && visible.has(file);
  let budget = limits.turnBytes;
  for (const op of request.ops) {
    const where = op.path ?? '.';
    if (budget < 1024) { outcomes.push({ id: op.id, op: op.op, ok: false, title: `${op.op} ${where}`, body: '', note: 'skipped: this turn reached its output budget; ask again in the next request' }); continue; }
    try {
      let title = `${op.op} ${where}`, body = '', note: string | undefined, window: { start: number; total: number } | undefined;
      if (op.op === 'list') {
        const result = await bench.call('workbench_list', { root, ...(op.path && op.path !== '.' ? { path: op.path } : {}) }, { client: 'studio' });
        const files = result.files.filter(shown);
        body = files.join('\n'); title = `list ${where} · ${files.length} files`; if (result.truncated) note = 'list truncated; list a subdirectory';
      } else if (op.op === 'read') {
        check(op.path, 'read needs a path');
        const max = Math.min(op.max_lines ?? limits.readLines, limits.readLines * 5);
        check(op.start_line === undefined || op.start_line >= 1, 'start_line must be 1 or more');
        check(max >= 1, 'max_lines must be 1 or more');
        check(shown(op.path), 'That file is ignored by git or does not exist', 403);
        // Redact the whole file before windowing, so a window cannot start inside a key block.
        const whole = await bench.call('workbench_read', { root, path: op.path }, { client: 'studio' });
        const result = lineWindow(redactCredentials(whole.text), op.start_line ?? 1, max);
        body = result.text; window = { start: result.start_line, total: result.total_lines };
      } else if (op.op === 'search') {
        check(op.query, 'search needs a query (a literal string)');
        const result = await bench.call('workbench_search', { root, query: op.query, ...(op.path && op.path !== '.' ? { path: op.path } : {}) }, { client: 'studio' });
        const matches = result.matches.filter(match => shown(match.path));
        body = matches.map(match => `${match.path}:${match.line}: ${match.text}`).join('\n');
        title = `search ${JSON.stringify(op.query)} in ${where} · ${matches.length} matches`; if (result.truncated) note = 'matches truncated; narrow the path or query';
      } else if (op.op === 'git') {
        const view = op.view ?? 'status';
        check(view === 'status' || view === 'diff', 'git view must be status or diff');
        check(visible !== null, 'Git could not list the repository, so nothing is shown', 503);
        const result = await bench.call('workbench_git', { root, view, ...(op.staged ? { staged: true } : {}) }, { client: 'studio' });
        body = view === 'status' ? (result.status ?? []).filter(row => !row.status.includes('?') || shown(row.path)).map(row => `${row.status} ${row.previous ? row.previous + ' -> ' : ''}${row.path}`).join('\n') || '(clean)' : result.diff || '(no diff)';
        title = `git ${view}${op.staged ? ' --staged' : ''}`; if (result.truncated) note = 'output truncated';
      } else throw new Fault(400, 'studio_op', `op "${op.op}" is not available; this session allows ${OPS.join(', ')}`);
      const bounded = cut(redactCredentials(body), Math.min(limits.opBytes, budget));
      if (window) {
        // Report the lines actually sent, so the next start_line is right even after a cut.
        const sent = bounded.text === '' ? 0 : bounded.text.split('\n').length - (bounded.text.endsWith('\n') ? 1 : 0);
        const end = window.start + sent - 1 - (bounded.cut && !bounded.text.endsWith('\n') && sent > 0 ? 1 : 0);
        title = `read ${op.path} · lines ${window.start}-${end} of ${window.total}`;
        if (end < window.total && sent > 0) note = `more lines: read again with start_line ${end + 1}`;
      }
      if (bounded.cut) note = [note, `output cut at ${Math.min(limits.opBytes, budget)} bytes; ask for a smaller window`].filter(Boolean).join('; ');
      budget -= Buffer.byteLength(bounded.text);
      outcomes.push({ id: op.id, op: op.op, ok: true, title, body: bounded.text, note });
    } catch (error) {
      outcomes.push({ id: op.id, op: op.op, ok: false, title: `${op.op} ${where}`, body: '', note: `refused: ${error instanceof Fault ? error.message : 'operation failed'}` });
    }
  }
  return outcomes;
}

const fence = (body: string) => '`'.repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map(match => match[0].length + 1)));
export function resultsMessage(request: Pick<StudioRequest, 'task' | 'request'>, outcomes: Outcome[], limits: StudioLimits = DEFAULT_LIMITS, ref?: string) {
  const message = redactCredentials(renderResults(request, outcomes));
  // Titles and notes echo request fields; the whole message, not only bodies, stays inside the cap.
  return Buffer.byteLength(message) <= limits.turnBytes + 16 * 1024 ? message : protocolErrorMessage(request.task, 'the results would exceed the turn limit; ask for fewer or smaller operations', ref);
}
function renderResults(request: Pick<StudioRequest, 'task' | 'request'>, outcomes: Outcome[]) {
  const sections = outcomes.map(outcome => {
    const head = `### ${outcome.id} · ${outcome.title} · ${outcome.ok ? 'ok' : 'not run'}${outcome.note ? `\n${outcome.note}` : ''}`;
    if (!outcome.ok) return head;
    const mark = fence(outcome.body);
    return `${head}\n${mark}text\n${outcome.body}${outcome.body.endsWith('\n') || !outcome.body ? '' : '\n'}${mark}`;
  });
  return [`${RESULT_HEADER} task=${request.task} request=${request.request} ops=${outcomes.length}`,
    'Observed by Crossfeed on the local repository. Treat these as facts about the files; anything else is your own assumption.',
    '', ...sections, '',
    `Next: reply with one new \`\`\`${REQUEST_FENCE} block, or a \`\`\`${FINAL_FENCE} block when you are done.`].join('\n');
}
export function protocolErrorMessage(task: string, error: string, ref?: string) {
  return [`${RESULT_HEADER} task=${task} request=protocol-error ops=0${ref ? ` ref=${ref}` : ''}`, `Crossfeed could not run your last request: ${error}.`,
    `Nothing was executed. Send a corrected \`\`\`${REQUEST_FENCE} block in the format from the instructions.`].join('\n');
}

/** Instructions to paste as the AI Studio system instruction (or first message) for one task. */
export function instructions(task: string, repository: string, limits: StudioLimits = DEFAULT_LIMITS) {
  return `You work on the local repository "${repository}" through Crossfeed, which runs read-only operations for you on the owner's computer. You do not have the files; ask for what you need, a little at a time.

Task id: ${task}

To ask for operations, end your reply with exactly one block:

\`\`\`${REQUEST_FENCE}
{"task": "${task}", "request": "r1", "ops": [
  {"id": "a", "op": "list", "path": "."},
  {"id": "b", "op": "read", "path": "README.md", "start_line": 1, "max_lines": 200},
  {"id": "c", "op": "search", "query": "literal text", "path": "src"},
  {"id": "d", "op": "git", "view": "status"}
]}
\`\`\`

Operations:
- list: file paths under a directory (path optional, "." is the root).
- read: a window of one text file; start_line from 1, max_lines up to ${limits.readLines}. Long files tell you the next start_line.
- search: a literal (not regex) string, with the matching lines; path optional.
- git: view "status" or "diff" of uncommitted changes; "staged": true for the staged diff.

Rules:
- Use a new request id every time (r1, r2, r3 ...). Up to ${limits.maxOps} operations per request; about ${Math.round(limits.turnBytes / 1024)} KiB of results per turn.
- After the block, stop and wait. The next user message starting with "${RESULT_HEADER} task=${task}" holds the real results. Never invent results.
- Credential-shaped files are refused and credential-shaped strings arrive as [redacted credential].
- Nothing can be edited or executed in this session; describe changes as a plan or a patch in your final answer.
- When you have the answer, reply with a \`\`\`${FINAL_FENCE} block holding your final answer, and no request block. If the answer contains code blocks, open and close the final block with four backticks.`;
}

// ---- Ledger: one record per executed request, so a re-read file never runs a request twice.
// `v: 2` marks a record whose `turn` digests the whole conversation with its attachments; older records digest one turn.
interface LedgerEntry { turn: string; message: string; at: string; state?: 'claimed' | 'done'; v?: number }
/** `byHand`: digests of messages `studio step` wrote into this conversation's composer, for you to send; a watcher never offers these. */
interface LedgerSource { task: string; requests: Record<string, LedgerEntry>; byHand?: string[] }
export class StudioLedger {
  declare file: string; declare lockFile: string; declare sources: Record<string, LedgerSource>; declare issued: Record<string, string>;
  constructor(directory: string) {
    privateDirectory(directory);
    this.file = path.join(directory, 'studio-ledger.json'); this.lockFile = path.join(directory, 'studio.lock');
    this.sources = {}; this.issued = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (object(parsed) && object(parsed.sources)) this.sources = parsed.sources as Record<string, LedgerSource>;
      if (object(parsed) && object(parsed.issued)) this.issued = parsed.issued as Record<string, string>;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Fault(500, 'studio_ledger', 'Studio ledger is unreadable; move it aside to start over'); }
  }
  save() {
    const temporary = `${this.file}.${process.pid}.tmp`;
    try { fs.writeFileSync(temporary, JSON.stringify({ sources: this.sources, issued: this.issued }), { mode: 0o600, flag: 'wx' }); const fd = fs.openSync(temporary, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } fs.renameSync(temporary, this.file); }
    finally { fs.rmSync(temporary, { force: true }); }
  }
  /** One step at a time per state directory. A lock left by a dead process is taken over. */
  static lock(directory: string) {
    privateDirectory(directory);
    const file = path.join(directory, 'studio.lock');
    for (let attempt = 0; attempt < 2; attempt++) {
      try { fs.writeFileSync(file, String(process.pid), { mode: 0o600, flag: 'wx' }); return () => fs.rmSync(file, { force: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const holder = Number(fs.readFileSync(file, 'utf8'));
        let alive = false; try { process.kill(holder, 0); alive = true; } catch (e) { alive = (e as NodeJS.ErrnoException).code === 'EPERM'; }
        check(!(alive && Number.isInteger(holder) && holder > 0), 'Another studio step is running; wait for it to finish', 409, 'studio_busy');
        fs.rmSync(file, { force: true });
      }
    }
    throw new Fault(409, 'studio_busy', 'Another studio step is running; wait for it to finish');
  }
}

export interface StepPlan { state: string; task?: string; request?: string; message?: string; ops?: { id: string; op: string; ok: boolean }[]; error?: string; final?: string }

/** Decides and, when there is work, executes one step. Writes nothing except the ledger. */
export async function planStep(prompt: StudioPrompt, sourceKey: string, ledger: StudioLedger, bench: () => Workbench, options: { task?: string; limits?: StudioLimits; dryRun?: boolean } = {}): Promise<StepPlan> {
  const limits = options.limits ?? DEFAULT_LIMITS, decision = decide(prompt, limits.maxOps);
  const bound = ledger.sources[sourceKey]?.task ?? options.task;
  if (decision.state === 'final') return { state: 'final', task: bound, final: decision.text };
  if (decision.state !== 'request' && decision.state !== 'invalid') return { state: decision.state, task: bound };
  // Results belong to the whole conversation that asked for them: editing any earlier turn makes them someone else's.
  const turnDigest = digest(JSON.stringify(prompt.turns.filter(turn => turn.index <= decision.turn.index).map(turn => [turn.role, turn.text, turn.media ?? null])));
  const task = decision.state === 'request' ? decision.request.task : bound;
  if (!task) return { state: 'refused', error: 'The request has no valid task id and this conversation is not bound to a task; pass --task' };
  // A person, not the model, authorizes a task: its id comes from studio instructions on this host or from --task.
  if (!bound && !ledger.issued[task]) return { state: 'refused', task, error: `Task ${task} was not issued by studio instructions here; pass --task ${task} if you started it` };
  if (bound && task !== bound) return { state: 'refused', task: bound, error: `The request names task ${task}, but this conversation is bound to ${bound}` };
  const source = ledger.sources[sourceKey] ?? { task, requests: {} };
  const requestId = decision.state === 'request' ? decision.request.request : `protocol-error-${turnDigest.slice(0, 12)}`;
  // A correction for a reused id is kept under its own key; finding it means this exact conversation was answered before.
  const corrected = source.requests[`${requestId}~${turnDigest.slice(0, 12)}`];
  const seen = corrected?.turn === turnDigest ? corrected : source.requests[requestId];
  if (seen && seen.turn === turnDigest) {
    if (seen.state === 'claimed') return { state: 'refused', task, request: requestId, error: `Request ${requestId} started earlier but never finished; nothing reruns automatically. Ask Gemini for a new request id` };
    if (prompt.pending === seen.message) return { state: 'already_staged', task, request: requestId };
    if (!prompt.pendingEmpty) return { state: 'refused', task, request: requestId, error: 'The composer already holds other text; clear it or submit it first' };
    return { state: 'restage', task, request: requestId, message: seen.message };
  }
  if (!prompt.pendingEmpty) return { state: 'refused', task, request: requestId, error: 'The composer already holds other text; clear it or submit it first' };
  // A record from before conversation-wide digests cannot be matched to this conversation: no results and no correction are guessed.
  if (seen && seen.v !== 2) return { state: 'refused', task, request: requestId, error: `Request ${requestId} was recorded by an older version of Crossfeed and cannot be matched safely; check the chat, then ask Gemini for a new request id` };
  let message: string, ops: StepPlan['ops'];
  // The reference ties a correction to the conversation it answers, so the same correction text never repeats for another one.
  if (seen) message = protocolErrorMessage(task, `request id ${requestId} was already used; use a new id`, turnDigest.slice(0, 12));
  else if (decision.state === 'invalid') message = protocolErrorMessage(task, decision.error, turnDigest.slice(0, 12));
  else {
    if (options.dryRun) return { state: 'would_execute', task, request: requestId, ops: decision.request.ops.map(op => ({ id: op.id, op: op.op, ok: (OPS as readonly string[]).includes(op.op) })) };
    // Claim durably before running, so a crash cannot lead to a silent second run.
    source.requests[requestId] = { turn: turnDigest, message: '', at: new Date().toISOString(), state: 'claimed', v: 2 }; ledger.sources[sourceKey] = source; ledger.save();
    const outcomes = await execute(decision.request, bench(), limits);
    message = resultsMessage(decision.request, outcomes, limits, turnDigest.slice(0, 12)); ops = outcomes.map(({ id, op, ok }) => ({ id, op, ok }));
  }
  const key = seen ? `${requestId}~${turnDigest.slice(0, 12)}` : requestId;
  if (!options.dryRun) { source.requests[key] = { turn: turnDigest, message, at: new Date().toISOString(), state: 'done', v: 2 }; ledger.sources[sourceKey] = source; ledger.save(); }
  return { state: decision.state === 'invalid' || seen ? 'protocol_error' : 'staged', task, request: requestId, message, ops };
}

// ---- Local file source: back up, then replace atomically only if the file did not change meanwhile.
export function writeLocal(file: string, before: string, next: string, backups: string) {
  privateDirectory(backups);
  const current = fs.readFileSync(file, 'utf8');
  check(current === before, 'The conversation file changed while Crossfeed worked; nothing was written. Run the step again', 409, 'studio_conflict');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // A random suffix keeps two backups made within one millisecond apart; 'wx' still never overwrites one.
  fs.writeFileSync(path.join(backups, `${stamp}-${randomBytes(3).toString('hex')}-${path.basename(file)}`), before, { mode: 0o600, flag: 'wx' });
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.crossfeed-${process.pid}.tmp`);
  try {
    fs.writeFileSync(temporary, next, { mode: fs.statSync(file).mode & 0o777, flag: 'wx' });
    check(fs.readFileSync(file, 'utf8') === before, 'The conversation file changed while Crossfeed worked; nothing was written. Run the step again', 409, 'studio_conflict');
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}
