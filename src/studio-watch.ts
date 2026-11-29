// AI Studio bridge, phase 3: keep one AI Studio conversation going. The watcher reads the
// conversation from Drive, runs and stages each request (as `studio step` does), and offers the
// staged message to the Crossfeed Studio browser extension, which reloads the registered chat,
// checks the composer and presses Run once. A continuation is handed out once and never re-offered.
import fs from 'node:fs';
import http from 'node:http';
import type { Server } from 'node:http';
import path from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Workbench } from './workbench.ts';
import { check, Fault, object, privateDirectory } from './security.ts';
import { DriveSource } from './studio-drive.ts';
import { DEFAULT_LIMITS, StudioLedger, parsePrompt, planStep, withPending } from './studio.ts';

export interface Continuation {
  id: string; prompt: string; request: string; sha256: string; bytes: number; message: string; header: string;
  state: 'ready' | 'claimed' | 'submitted' | 'failed' | 'uncertain'; created_at: number; claimed_at?: number; reported_at?: number; detail?: string;
}
export interface WatchOptions {
  root: string; drive: DriveSource; directory: string; task?: string; maxTurns?: number;
  claimTimeoutMs?: number; submitTimeoutMs?: number; now?: () => number; log?: (event: Record<string, unknown>) => void;
}
export type TickResult = 'waiting' | 'final' | 'paused' | 'limit';
const sha = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

export function extensionToken(directory: string) {
  privateDirectory(directory);
  const file = path.join(directory, 'extension-token');
  try { fs.writeFileSync(file, randomBytes(32).toString('base64url'), { mode: 0o600, flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(file);
  check(stat.isFile() && !(stat.mode & 0o077), 'The extension token file must be private', 500);
  return fs.readFileSync(file, 'utf8').trim();
}

export class StudioWatch {
  declare options: Required<Omit<WatchOptions, 'task'>> & { task?: string }; declare ledger: StudioLedger; declare file: string;
  declare current: Continuation | null; declare lastVersion: string | null; declare turns: number; declare paused: string | null;
  declare final: string | null; declare bench: Workbench | null; declare lastNote: string;
  constructor(options: WatchOptions) {
    this.options = { maxTurns: 40, claimTimeoutMs: 3 * 60_000, submitTimeoutMs: 15 * 60_000, now: Date.now, log: () => {}, ...options };
    this.ledger = new StudioLedger(options.directory);
    this.file = path.join(options.directory, `watch-${options.drive.id}.json`);
    this.current = null; this.lastVersion = null; this.turns = 0; this.paused = null; this.final = null; this.bench = null; this.lastNote = '';
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (object(saved)) {
        this.turns = Number(saved.turns) || 0;
        const current = saved.current as Continuation | null;
        // A hand-out that was never reported may or may not have been submitted: never offer it again.
        if (current && current.state === 'claimed') { current.state = 'uncertain'; current.detail = 'the watcher stopped while the extension held this continuation'; }
        this.current = current;
        if (current && (current.state === 'failed' || current.state === 'uncertain')) this.paused = current.detail ?? current.state;
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Fault(500, 'studio_watch', 'Watch state is unreadable; move it aside to start over'); }
  }
  save() {
    const temporary = `${this.file}.${process.pid}.tmp`;
    try { fs.writeFileSync(temporary, JSON.stringify({ turns: this.turns, current: this.current }), { mode: 0o600, flag: 'wx' }); fs.renameSync(temporary, this.file); }
    finally { fs.rmSync(temporary, { force: true }); }
  }
  note(event: Record<string, unknown>) {
    const key = JSON.stringify(event);
    if (key !== this.lastNote) { this.lastNote = key; this.options.log({ time: new Date(this.options.now()).toISOString(), ...event }); }
  }
  pause(reason: string, state: 'failed' | 'uncertain' = 'uncertain') {
    if (this.current) { this.current.state = state; this.current.detail = reason; this.save(); }
    this.paused = reason; this.note({ event: 'paused', reason });
  }
  workbench() { return this.bench ??= new Workbench({ roots: [this.options.root], directory: path.join(this.options.directory, 'workbench') }); }

  /** One look at the conversation. Safe to call repeatedly; only a changed Drive version is read. */
  async tick(): Promise<TickResult> {
    const { drive, now } = this.options;
    if (this.final !== null) return 'final';
    if (this.paused) return 'paused';
    const current = this.current;
    if (current?.state === 'claimed' && now() - current.claimed_at! > this.options.claimTimeoutMs) { this.pause('the extension claimed the message but never reported; check the chat before restarting'); return 'paused'; }
    const meta = drive.meta();
    if (meta.version === this.lastVersion) {
      if (current?.state === 'submitted' && now() - current.reported_at! > this.options.submitTimeoutMs) { this.pause('the message was submitted but Drive never showed it; check the chat'); return 'paused'; }
      return 'waiting';
    }
    const source = drive.download();
    const prompt = parsePrompt(source);
    if (current) {
      const seen = prompt.turns.some(turn => turn.role === 'user' && turn.text.split('\n')[0] === current.header);
      if (!seen) {
        if (current.state === 'submitted' && now() - current.reported_at! > this.options.submitTimeoutMs) { this.pause('the message was submitted but Drive never showed it; check the chat'); return 'paused'; }
        this.lastVersion = meta.version;
        return 'waiting';
      }
      this.note({ event: 'delivered', request: current.request });
      this.current = null; this.save();
    }
    const plan = await planStep(prompt, `drive:${drive.id}`, this.ledger, () => this.workbench(), { task: this.options.task, limits: DEFAULT_LIMITS });
    if (plan.state === 'final') { this.final = plan.final ?? ''; this.note({ event: 'final', task: plan.task }); return 'final'; }
    let message: string | undefined, version = meta.version;
    if (plan.state === 'staged' || plan.state === 'protocol_error' || plan.state === 'restage') {
      if (this.turns >= this.options.maxTurns) { this.note({ event: 'limit', turns: this.turns }); return 'limit'; }
      message = plan.message!;
      version = drive.upload(meta.version, withPending(prompt, message)).version;
      this.turns++;
    } else if (plan.state === 'already_staged') message = prompt.pending;
    else this.note({ event: plan.state, request: plan.request, error: plan.error });
    if (message) {
      this.current = { id: randomBytes(16).toString('base64url'), prompt: drive.id, request: plan.request!, sha256: sha(message), bytes: Buffer.byteLength(message), message,
        header: message.split('\n')[0], state: 'ready', created_at: now() };
      this.save();
      this.note({ event: 'staged', request: plan.request, state: plan.state, ops: plan.ops, turn: this.turns });
    }
    this.lastVersion = version;
    return 'waiting';
  }

  /** What the extension sees and does. Every call is authenticated by the caller. */
  next() {
    const current = this.current;
    return { prompt: this.options.drive.id, state: this.final !== null ? 'final' : this.paused ? 'paused' : current?.state ?? 'idle', paused: this.paused,
      continuation: current?.state === 'ready' ? { id: current.id, prompt: current.prompt, request: current.request, sha256: current.sha256, bytes: current.bytes, header: current.header } : null };
  }
  claim(id: unknown) {
    const current = this.current;
    check(!this.paused && current && current.id === id && current.state === 'ready', 'That continuation is not available', 409, 'studio_claim');
    current.state = 'claimed'; current.claimed_at = this.options.now(); this.save();
    this.note({ event: 'claimed', request: current.request });
    return { id: current.id, message: current.message, sha256: current.sha256 };
  }
  report(id: unknown, outcome: unknown, detail: unknown) {
    const current = this.current;
    check(current && current.id === id && current.state === 'claimed', 'That continuation is not claimed', 409, 'studio_report');
    check(outcome === 'submitted' || outcome === 'failed', 'Outcome must be submitted or failed');
    const text = typeof detail === 'string' ? detail.slice(0, 300) : undefined;
    current.reported_at = this.options.now();
    if (outcome === 'submitted') { current.state = 'submitted'; current.detail = text; this.save(); this.note({ event: 'submitted', request: current.request }); }
    else this.pause(`the extension could not submit: ${text ?? 'no detail'}`, 'failed');
    return { ok: true };
  }
  async close() { await this.bench?.close(); }
}

/** Local HTTP endpoint for the extension: 127.0.0.1 only, bearer token, no CORS, Host checked against DNS rebinding. */
export function serveWatch(watch: StudioWatch, token: string, port: number) {
  const expected = Buffer.from(`Bearer ${token}`);
  const server = http.createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (request, response) => {
    const send = (status: number, body: unknown) => { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(body)); };
    const host = request.headers.host ?? '';
    const auth = Buffer.from(String(request.headers.authorization ?? ''));
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host) || auth.length !== expected.length || !timingSafeEqual(auth, expected)) return send(401, { error: 'unauthorized' });
    const url = new URL(request.url ?? '/', `http://${host}`);
    if (request.method === 'GET' && url.pathname === '/studio/next') return send(200, watch.next());
    if (request.method !== 'POST' || !['/studio/claim', '/studio/report'].includes(url.pathname)) return send(404, { error: 'not_found' });
    void (async () => {
      try {
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of request) { size += chunk.length; check(size <= 4096, 'Request too large', 413); chunks.push(chunk); }
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        send(200, url.pathname === '/studio/claim' ? watch.claim(input.id) : watch.report(input.id, input.outcome, input.detail));
      } catch (error) { send(error instanceof Fault ? error.status : 400, { error: error instanceof Fault ? error.code : 'invalid_request', message: error instanceof Fault ? error.message : 'Invalid request' }); }
    })();
  });
  return new Promise<Server>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(server)); });
}

