// AI Studio bridge, phase 3: keep one AI Studio conversation going. The watcher reads the
// conversation from Drive (it never writes it), runs each request as `studio step` does, and offers
// the results message to the Crossfeed Chat browser extension, which types it into the empty
// composer of a chat you allowed and presses Run once. An offer is bound to the exact conversation
// it answers, is handed out once, and is checked against Drive again right before Run.
import fs from 'node:fs';
import http from 'node:http';
import type { Server } from 'node:http';
import path from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { Workbench } from './workbench.ts';
import { transcript, isChallenge } from '../extension/studio-auth.ts';
import { check, equal, Fault, object, privateDirectory } from './security.ts';
import { DriveSource, changeKey } from './studio-drive.ts';
import { DEFAULT_LIMITS, StudioLedger, parsePrompt, planStep } from './studio.ts';
import type { StudioPrompt } from './studio.ts';

export interface Continuation {
  id: string; prompt: string; request: string; sha256: string; bytes: number; message: string; header: string;
  /** The conversation this message answers: how many turns it had and a digest of them. */
  count: number; identity: string; verified_at?: number;
  state: 'ready' | 'claimed' | 'authorized' | 'submitted' | 'failed' | 'uncertain'; created_at: number; claimed_at?: number; reported_at?: number; slow?: boolean; detail?: string;
}
export interface WatchOptions {
  root: string; drive: DriveSource; directory: string; task?: string; maxTurns?: number;
  claimTimeoutMs?: number; submitTimeoutMs?: number; submitHardLimitMs?: number; settleMs?: number; now?: () => number; log?: (event: Record<string, unknown>) => void;
}
export type TickResult = 'waiting' | 'final' | 'paused' | 'limit';
// AI Studio may trim trailing whitespace when it saves a submitted message; nothing else counts as the same text.
const same = (saved: string, sent: string) => saved === sent || saved.trimEnd() === sent.trimEnd();
const sha = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
// Thoughts are already left out by parsePrompt, so re-saving or re-thinking an answer does not change it.
// Freshness only: is Drive still showing the conversation an offer answers? Never-twice is keyed by the message itself (`sent`).
const digest = (prompt: StudioPrompt, count = prompt.turns.length) => sha(JSON.stringify(prompt.turns.slice(0, count).map(turn => [turn.role, turn.text, turn.finishReason ?? null, turn.media ?? null])));
// A receipt, not a continuation: the delivered user turn is part of the pinned history.
interface Answering { request: string; count: number; identity: string; since: number; slow?: boolean }
const SCHEMA = 2;

function requireToken(token: string) {
  check(token.length === 43 && Buffer.from(token, 'base64url').toString('base64url') === token,
    'Malformed Studio extension token: expected 32 bytes in unpadded base64url', 500);
  return token;
}

export function extensionToken(directory: string) {
  privateDirectory(directory);
  const file = path.join(directory, 'extension-token');
  const stat = () => fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat()) {
    // A fixed, exclusive staging name serializes first use by "token" and "watch".
    // Never overwrite a token another process just returned to its caller.
    const temp = file + '.new';
    let fd: number;
    try { fd = fs.openSync(temp, 'wx', 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw new Fault(409, 'studio_busy', 'Studio token creation in progress. Retry; if it was interrupted, move extension-token.new aside first.');
    }
    let published = false;
    try {
      try { fs.writeFileSync(fd, randomBytes(32).toString('base64url')); }
      finally { fs.closeSync(fd); }
      if (!stat()) { fs.renameSync(temp, file); published = true; }
    } finally { if (!published) fs.unlinkSync(temp); }
  }
  const saved = stat();
  check(saved && saved.isFile() && !(saved.mode & 0o077), 'The extension token file must be private', 500);
  check(saved.size === 43, 'Malformed Studio extension token file: expected 43 base64url characters', 500);
  return requireToken(fs.readFileSync(file, 'utf8'));
}

export class StudioWatch {
  declare options: Required<Omit<WatchOptions, 'task'>> & { task?: string }; declare ledger: StudioLedger; declare file: string;
  declare answering: Answering | null; declare current: Continuation | null; declare lastVersion: string | null; declare turns: number; declare paused: string | null;
  declare final: string | null; declare bench: Workbench | null; declare lastNote: string;
  /** Digests of every message handed to the extension, seen delivered, or staged by hand: none is ever offered again. */
  declare sent: string[];
  /** Digests of messages this watcher prepared and offered but nobody took yet: the only results it may offer again. */
  declare prepared: string[];
  constructor(options: WatchOptions) {
    this.options = { maxTurns: 40, claimTimeoutMs: 3 * 60_000, submitTimeoutMs: 15 * 60_000, submitHardLimitMs: 60 * 60_000, settleMs: 15_000, now: Date.now, log: () => {}, ...options };
    this.ledger = new StudioLedger(options.directory);
    this.file = path.join(options.directory, `watch-${options.drive.id}.json`);
    this.current = null; this.answering = null; this.lastVersion = null; this.turns = 0; this.paused = null; this.final = null; this.bench = null; this.lastNote = ''; this.sent = []; this.prepared = [];
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (object(saved)) {
        const strings = (value: unknown) => Array.isArray(value) ? value.filter((key: unknown): key is string => typeof key === 'string') : [];
        this.turns = Number(saved.turns) || 0;
        this.sent = strings(saved.sent); this.prepared = strings(saved.prepared);
        let current = saved.current as Continuation | null;
        // State from an earlier format cannot say what was already sent, so it is not trusted.
        if (saved.schema !== SCHEMA) current = { ...(current ?? {}), state: 'uncertain', detail: `this watch state is from an older version of Crossfeed; check the chat, then move ${this.file} aside` } as Continuation;
        // A hand-out that was never reported may or may not have been submitted: never offer it again.
        if (current && (current.state === 'claimed' || current.state === 'authorized')) { current.state = 'uncertain'; current.detail = 'the watcher stopped while the extension held this continuation'; }
        this.current = current;
        if (!current && saved.schema === SCHEMA) this.answering = (saved.answering ?? null) as Answering | null;
        if (current && (current.state === 'failed' || current.state === 'uncertain')) this.paused = current.detail ?? current.state;
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Fault(500, 'studio_watch', 'Watch state is unreadable; move it aside to start over'); }
    // Messages a manual `studio step` staged while this watcher was stopped count as sent; an open offer for one is dropped.
    for (const digestOf of this.ledger.sources[`drive:${options.drive.id}`]?.byHand ?? []) if (!this.sent.includes(digestOf)) this.sent.push(digestOf);
    if (this.current?.state === 'ready' && this.sent.includes(this.current.sha256)) { this.note({ event: 'handled_by_hand', request: this.current.request }); this.current = null; }
  }
  save() {
    const temporary = `${this.file}.${process.pid}.tmp`;
    try { fs.writeFileSync(temporary, JSON.stringify({ schema: SCHEMA, turns: this.turns, current: this.current, answering: this.answering, sent: this.sent, prepared: this.prepared }), { mode: 0o600, flag: 'wx' }); fs.renameSync(temporary, this.file); }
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

  /** One look at the conversation. Safe to call repeatedly; only a changed, settled Drive version is read. */
  async tick(): Promise<TickResult> {
    const { drive, now } = this.options;
    if (this.final !== null) return 'final';
    if (this.paused) return 'paused';
    const current = this.current;
    const held = current && (current.state === 'claimed' || current.state === 'authorized');
    if (held && now() - current.claimed_at! > this.options.claimTimeoutMs) { this.pause('the extension claimed the message but never reported; check the chat before restarting'); return 'paused'; }
    // Check for a delivery before timing it out, including on the first poll after a restart.
    const waiting = (): TickResult => {
      const pending = this.current?.state === 'submitted' ? this.current : this.answering;
      if (!pending) return 'waiting';
      const elapsed = now() - ('since' in pending ? pending.since : pending.reported_at!);
      if (!pending.slow && elapsed >= this.options.submitTimeoutMs) {
        pending.slow = true; this.save();
        this.note({ event: 'slow', request: pending.request, detail: 'since' in pending ? 'message delivered; still waiting for the finished answer' : 'Run was pressed but delivery is not confirmed on Drive' });
      }
      if (!('since' in pending) && elapsed >= this.options.submitHardLimitMs) {
        this.pause('Run was pressed but delivery was not confirmed on Drive by the submission deadline; check the chat before restarting');
        return 'paused';
      }
      return 'waiting';
    };
    const meta = drive.meta();
    const key = changeKey(meta);
    const deadline = current?.state === 'submitted' && now() - current.reported_at! >= this.options.submitHardLimitMs;
    if (!deadline && key === this.lastVersion) return waiting();
    // AI Studio saves in bursts right after an answer; read only once it has been quiet for a while.
    const age = now() - Date.parse(meta.modifiedTime);
    const settling = age < this.options.settleMs;
    if (settling && !deadline) return waiting();
    const prompt = parsePrompt(drive.download());
    if (current) {
      const kept = prompt.turns.length >= current.count && digest(prompt, current.count) === current.identity;
      const after = kept ? prompt.turns.slice(current.count) : [];
      if (kept && after.length === 0) { this.lastVersion = key; return waiting(); }
      if (kept && after[0].role === 'user' && same(after[0].text, current.message)) {
        // Delivered, by the extension or by hand: this message is never offered again.
        this.mark(current.sha256);
        if (current.state !== 'ready') this.answering = { request: current.request, count: current.count + 1, identity: digest(prompt, current.count + 1), since: now() };
        this.note({ event: 'delivered', request: current.request });
        this.current = null; this.save();
      } else if (current.state === 'ready') {
        // The conversation moved on or was edited before anyone took the offer: withdraw it and read what is there now.
        this.note({ event: 'withdrawn', request: current.request });
        this.current = null; this.save();
      } else {
        this.pause(kept ? 'the conversation moved on while the extension held a message; check the chat' : 'the conversation was edited while the extension held a message; check the chat');
        return 'paused';
      }
    }
    // At the deadline even an unsettled save can confirm delivery, but never run a request from it.
    if (settling) return waiting();
    if (this.answering) {
      const { count, identity } = this.answering;
      const reply = prompt.turns.slice(count);
      // Thoughts and partial model saves are not delivery of the answer. An edit or another user turn ends the wait.
      if (digest(prompt, count) === identity && reply.every(turn => turn.role === 'model' && (!turn.finishReason || turn.finishReason === 'FINISH_REASON_UNSPECIFIED'))) {
        this.lastVersion = key;
        this.note({ event: reply.length ? 'unfinished' : 'awaiting_model' });
        return waiting();
      }
      this.answering = null; this.save();
    }
    const plan = await planStep(prompt, `drive:${drive.id}`, this.ledger, () => this.workbench(), { task: this.options.task, limits: DEFAULT_LIMITS });
    if (plan.state === 'final') { this.final = plan.final ?? ''; this.note({ event: 'final', task: plan.task }); return 'final'; }
    this.lastVersion = key;
    if (plan.state !== 'staged' && plan.state !== 'protocol_error' && plan.state !== 'restage' && plan.state !== 'already_staged') {
      this.note({ event: plan.state, request: plan.request, error: plan.error });
      return 'waiting';
    }
    // Results a manual `studio step` already put in the composer are yours to send; the watcher only waits, and never offers them itself.
    if (plan.state === 'already_staged') { this.mark(sha(prompt.pending)); this.save(); this.note({ event: 'already_staged', request: plan.request }); return 'waiting'; }
    const message = plan.message!, digestOf = sha(message);
    if (this.sent.includes(digestOf)) { this.pause('this message was already sent or handed out once; check the chat'); return 'paused'; }
    // Results computed earlier may already have been sent by hand; only an offer this watcher made and nobody took is repeated.
    if (plan.state === 'restage' && !this.prepared.includes(digestOf)) { this.pause('these results were prepared earlier, outside this watch; check the chat and press Run yourself if they were never sent'); return 'paused'; }
    const identity = digest(prompt);
    if (this.turns >= this.options.maxTurns) { this.note({ event: 'limit', turns: this.turns }); return 'limit'; }
    if (!this.prepared.includes(digestOf)) { this.turns++; this.prepared.push(digestOf); }
    this.current = { id: randomBytes(16).toString('base64url'), prompt: drive.id, request: plan.request!, sha256: sha(message), bytes: Buffer.byteLength(message), message,
      header: message.split('\n')[0], count: prompt.turns.length, identity, state: 'ready', created_at: now() };
    this.save();
    this.note({ event: 'staged', request: plan.request, state: plan.state, ops: plan.ops, turn: this.turns });
    return 'waiting';
  }

  /** What the extension sees and does. Every call is authenticated by the caller. */
  next() {
    const current = this.current;
    return { prompt: this.options.drive.id, state: this.final !== null ? 'final' : this.paused ? 'paused' : current?.state ?? (this.answering ? 'answering' : 'idle'), paused: this.paused,
      continuation: current?.state === 'ready' ? { id: current.id, prompt: current.prompt, request: current.request, sha256: current.sha256, bytes: current.bytes, header: current.header } : null };
  }
  claim(id: unknown) {
    const current = this.current;
    check(!this.paused && current && current.id === id && current.state === 'ready', 'That continuation is not available', 409, 'studio_claim');
    current.state = 'claimed'; current.claimed_at = this.options.now();
    this.mark(current.sha256); this.save();
    this.note({ event: 'claimed', request: current.request });
    return { id: current.id, message: current.message, sha256: current.sha256 };
  }
  mark(digestOf: string) {
    if (!this.sent.includes(digestOf)) this.sent.push(digestOf);
    this.prepared = this.prepared.filter(item => item !== digestOf);
  }
  /** Drive still shows exactly the conversation the claimed message answers, nothing attached, and a composer that is empty (or, once written, holds this message). */
  fresh(current: Continuation, written: boolean) {
    try {
      const prompt = parsePrompt(this.options.drive.download());
      const inputs = prompt.data.chunkedPrompt.pendingInputs;
      const plain = prompt.pendingEmpty || (written && prompt.pending === current.message && Array.isArray(inputs)
        && inputs.every((input: unknown) => object(input) && Object.keys(input).every(key => key === 'text' || key === 'role') && (input.role === undefined || input.role === 'user')));
      return prompt.turns.length === current.count && digest(prompt) === current.identity && plain;
    } catch { return false; }
  }
  held(id: unknown, phase: 'verify' | 'authorize') {
    const current = this.current;
    check(!this.paused && current && current.id === id && current.state === 'claimed' && this.options.now() - current.claimed_at! <= this.options.claimTimeoutMs, 'Not authorized', 409, `studio_${phase}`);
    // Run is authorized only after the check before writing: an extension that skips it is out of date.
    if (phase === 'authorize' && current.verified_at === undefined) this.pause('the extension asked to press Run without the check before writing; update and reload the Crossfeed Chat extension');
    else if (!this.fresh(current, phase === 'authorize')) this.pause('the conversation changed on Drive after the message was prepared, or Drive could not be checked; nothing was submitted');
    check(!this.paused, 'Not authorized: the conversation changed', 409, `studio_${phase}`);
    return current;
  }
  /** Before the extension writes anything: the claim is current and Drive shows the same conversation with an empty composer. */
  verify(id: unknown) { const current = this.held(id, 'verify'); current.verified_at = this.options.now(); this.save(); return { ok: true }; }
  /** The last word, once, right before Run is pressed: Drive is read again with the message already in the composer. */
  authorize(id: unknown) {
    const current = this.held(id, 'authorize');
    current.state = 'authorized'; this.save();
    return { ok: true };
  }
  report(id: unknown, outcome: unknown, detail: unknown) {
    const current = this.current;
    check(current && current.id === id && (current.state === 'claimed' || current.state === 'authorized'), 'That continuation is not claimed', 409, 'studio_report');
    check(outcome === 'submitted' || outcome === 'failed', 'Outcome must be submitted or failed');
    const text = typeof detail === 'string' ? detail.slice(0, 300) : undefined;
    current.reported_at = this.options.now();
    if (outcome === 'submitted') {
      if (current.state !== 'authorized') { this.pause('the extension reported a submission it was never authorized for', 'uncertain'); return { ok: true }; }
      current.state = 'submitted'; current.detail = text; this.save(); this.note({ event: 'submitted', request: current.request }); }
    else this.pause(`the extension could not submit: ${text ?? 'no detail'}`, 'failed');
    return { ok: true };
  }
  async close() { await this.bench?.close(); }
}

/** Watcher-token bearer clients remain compatible. The extension itself sends only one-use MACs.
 * Each authenticated reply supplies the next watcher challenge, saving a hello round trip.
 * A different process taking over the port can neither use a call nor forge a reply. */
export function serveWatch(watch: StudioWatch, token: string, port: number) {
  requireToken(token);
  const challenges = new Set<string>();
  const challenge = () => {
    if (challenges.size >= 4096) challenges.delete(challenges.values().next().value!);
    const nonce = randomBytes(32).toString('hex'); challenges.add(nonce); return nonce;
  };
  const mac = (key: string, data: string) => createHmac('sha256', key).update(data).digest('hex');
  const server = http.createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (request, response) => {
    const send = (status: number, body: unknown) => { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(body)); };
    const host = request.headers.host ?? '', origin = request.headers.origin;
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) return send(401, { error: 'unauthorized' });
    if (origin !== undefined && !(typeof origin === 'string' && /^chrome-extension:\/\/[a-p]{32}$/.test(origin))) return send(403, { error: 'forbidden' });
    const route = request.url ?? '/', header = String(request.headers.authorization ?? ''), p = String(port);
    const hello = route === '/studio/hello' && request.method === 'POST';
    const signed = /^Studio ([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(header);
    let reply = send;
    try {
      if (!hello && !signed && !equal(header, 'Bearer ' + token)) return send(401, { error: 'unauthorized' });
      if (signed && (!challenges.has(signed[1]) || request.method !== 'POST')) return send(401, { error: 'unauthorized' });
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of request) { size += chunk.length; check(size <= 4096, 'Request too large', 413); chunks.push(chunk); }
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (hello) {
        check(isChallenge(input.nonce), 'Invalid watcher challenge');
        const ticket = challenge();
        return send(200, { ticket, proofs: [mac(token, transcript('hello', p, input.nonce, ticket))] });
      }
      if (signed) {
        const ticket = signed[1];
        if (!equal(signed[2], mac(token, transcript('call', p, ticket, route, input))) || !challenges.delete(ticket)) return send(401, { error: 'unauthorized' });
        reply = (status, body) => {
          const next = challenge();
          send(status, { body, ticket: next, proof: mac(token, transcript('reply', p, ticket, route, status, next, body)) });
        };
      }
      if (route === '/studio/next' && (request.method === 'GET' || request.method === 'POST')) return reply(200, watch.next());
      const routes: Record<string, () => unknown> = { '/studio/claim': () => watch.claim(input.id), '/studio/verify': () => watch.verify(input.id), '/studio/authorize': () => watch.authorize(input.id), '/studio/report': () => watch.report(input.id, input.outcome, input.detail) };
      if (request.method !== 'POST' || !Object.hasOwn(routes, route)) return reply(404, { error: 'not_found' });
      reply(200, routes[route]());
    } catch (error) { reply(error instanceof Fault ? error.status : 400, { error: error instanceof Fault ? error.code : 'invalid_request', message: error instanceof Fault ? error.message : 'Invalid request' }); }
  });
  return new Promise<Server>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(server)); });
}
