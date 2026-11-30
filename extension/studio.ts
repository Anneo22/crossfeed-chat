// Continues the Google AI Studio chat chosen by `crossfeed-chat studio watch`, unless stopped.
// The background is the only actor: it asks the local watcher for the next message, then runs
// short, self-contained checks in the one AI Studio tab showing that chat (no content script,
// no messages from pages). It writes only into an empty composer, needs two Drive-checked
// permits from the watcher (before writing, and once Run is ready), presses Run once and reports.
// Anything unexpected is reported as failed, which pauses the watcher.

export interface StudioTab { id?: number; url?: string; pendingUrl?: string }
export interface StudioArea {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<unknown>;
  remove(key: string): Promise<unknown>;
}
export interface StudioBrowser {
  storage: { local: StudioArea; session: StudioArea };
  tabs: { query(filter: { url: string }): Promise<StudioTab[]>; get(id: number): Promise<StudioTab>;
    onUpdated?: { addListener(listener: (id: number, change: { url?: string; status?: string }) => void): void } };
  scripting: { executeScript(options: { target: { tabId: number; documentIds?: string[] }; func: (...args: any[]) => unknown; args: unknown[] }): Promise<{ result?: unknown; documentId?: string }[]> };
  debugger?: {
    onDetach?: { addListener(listener: (source: { tabId?: number }, reason: string) => void): void };
    attach(target: { tabId: number }, version: string): Promise<unknown>;
    detach(target: { tabId: number }): Promise<unknown>;
    getTargets?(): Promise<{ tabId?: number; attached: boolean }[]>;
    sendCommand(target: { tabId: number }, method: string, params: Record<string, unknown>): Promise<unknown>;
  };
}
type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; cache: 'no-store'; credentials: 'omit'; redirect: 'error'; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
interface Offer { id: string; prompt: string; sha256: string }
interface Endpoint { url: string; secret: string }
interface Inflight { id: string; tab: number; prompt: string; sha256: string; phase: 'claimed' | 'permitted'; at: number; endpoint?: Endpoint }
interface Page { prompt: string | null; composer: 'none' | 'many' | 'one'; empty: boolean; same: boolean; attachments: boolean; busy: boolean; run: 'none' | 'many' | 'ready' | 'disabled' }

export const STUDIO_URL = 'http://127.0.0.1:4329';
const PROMPT = /^https:\/\/aistudio\.google\.com\/(?:u\/\d+\/)?prompts\/([A-Za-z0-9_-]{10,128})(?:[/?#]|$)/;
export const promptOf = (url: string | undefined) => { const match = PROMPT.exec(url ?? ''); return match && match[1] !== 'new_chat' ? match[1] : null; };

/**
 * Runs inside the AI Studio tab. It must stay self-contained: Chrome serializes it.
 * `inspect` only reads; `write` fills an empty composer and marks it; `press` checks everything once more, including the mark,
 * and clicks Run in the same step; `clear` removes the message from the composer it marked, and nothing else.
 */
export function studioPage(action: 'inspect' | 'write' | 'press' | 'clear', expected: string | null, message: string, mark = ''): unknown {
  const label = (element: Element) => String(element.getAttribute('aria-label') || element.textContent || '').replace(/\s+/g, ' ').trim();
  const only = <T>(list: T[]): T | 'none' | 'many' => { const unique = [...new Set(list)]; return unique.length === 1 ? unique[0] : unique.length ? 'many' : 'none'; };
  const composer = only<HTMLTextAreaElement>([
    ...['textarea[aria-label="Enter a prompt"]', 'ms-prompt-input-wrapper textarea', 'ms-chunk-input textarea'].flatMap(selector => [...document.querySelectorAll<HTMLTextAreaElement>(selector)]),
    ...[...document.querySelectorAll<HTMLTextAreaElement>('textarea')].filter(area => /prompt/i.test(String(area.getAttribute('placeholder') || area.getAttribute('aria-label') || ''))),
  ]);
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')];
  // AI Studio's own run control, or a button labelled Run: every rule must point at the same single button.
  const run = only([...document.querySelectorAll<HTMLButtonElement>('ms-run-button button'),
    ...buttons.filter(button => button.getAttribute('aria-label') === 'Run' || (/^Run(\s|$)/.test(label(button)) && !/settings/i.test(label(button))))]);
  const busy = buttons.some(button => /(^|\s)Stop$/.test(label(button)) || /Cancel generation/i.test(label(button)));
  const box = typeof composer === 'object' && composer.closest ? composer.closest('ms-prompt-input-wrapper, ms-chunk-input, form') : null;
  const attachments = !!(box && box.querySelector('img, video, audio, ms-media-chip, ms-file-chip, [class*="attachment"], [class*="file-chip"], [class*="media-chip"]'));
  const match = /\/prompts\/([A-Za-z0-9_-]{10,128})(?:[/?#]|$)/.exec(location.pathname);
  const prompt = match && match[1] !== 'new_chat' ? match[1] : null;
  const page = { prompt, composer: typeof composer === 'object' ? 'one' : composer, empty: typeof composer === 'object' && composer.value === '',
    same: typeof composer === 'object' && composer.value === message, attachments, busy,
    run: typeof run === 'object' ? (run.disabled ? 'disabled' : 'ready') : run };
  if (action === 'inspect') return page;
  if (typeof composer !== 'object' || prompt !== expected || busy || attachments) return { ok: false, page };
  const owned = () => composer.getAttribute('data-crossfeed') === mark && mark !== '';
  const unclaimed = () => composer.value === '' && composer.getAttribute('data-crossfeed') === null;
  const ours = () => owned() && composer.value === message;
  // Focus, selection and native editing can run the page's draft-restoration handlers.
  // Never follow up a refused or transformed edit by assigning the textarea's value.
  const fill = (text: string) => (text === '' ? document.execCommand('delete') : document.execCommand('insertText', false, text)) && composer.value === text;
  const focused = () => {
    composer.focus();
    if (document.activeElement !== composer) return false;
    composer.select();
    return document.activeElement === composer && composer.selectionStart === 0 && composer.selectionEnd === composer.value.length;
  };
  // `wrote` is true only when this call put text into the composer; nothing else is ever cleared.
  if (action === 'write') {
    if (!mark || !unclaimed() || !focused() || !unclaimed() || !fill(message) || composer.getAttribute('data-crossfeed') !== null) return { ok: false, wrote: false, page };
    composer.setAttribute('data-crossfeed', mark);
    return { ok: true, wrote: true, page };
  }
  if (action === 'clear') {
    if (!ours() || !focused() || !ours()) return { ok: false, page };
    const cleared = fill('');
    if (!owned()) return { ok: false, page };
    composer.removeAttribute('data-crossfeed');
    return { ok: cleared, page };
  }
  // press: the marked composer holding exactly the message, nothing generating, one enabled Run, in this very step.
  if (!ours() || typeof run !== 'object' || run.disabled) return { ok: false, page };
  run.click();
  if (owned()) composer.removeAttribute('data-crossfeed');
  return { ok: true, page };
}

export function makeStudio(browser: StudioBrowser, fetcher: Fetch = fetch as unknown as Fetch, pause: (ms: number) => Promise<unknown> = ms => new Promise(resolve => setTimeout(resolve, ms)),
  sha256: (text: string) => Promise<string> = async text => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(byte => byte.toString(16).padStart(2, '0')).join('')) {
  const ids = (value: unknown): string[] => Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  const local = async () => {
    const stored = await browser.storage.local.get(['studioURL', 'studioToken', 'studioAllowed', 'studioStopped', 'key']);
    const port = typeof stored.studioURL === 'string' && /^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(stored.studioURL) ? Number(stored.studioURL.slice(17)) : 0;
    return { url: port >= 1025 && port <= 65535 ? stored.studioURL as string : STUDIO_URL,
      // The watcher's own token, or proof of this extension's pairing with the local Crossfeed server: the pairing secret's
      // SHA-256, which the server keeps on disk and never accepts in place of the secret. The secret itself never leaves for the watcher.
      secret: typeof stored.studioToken === 'string' && stored.studioToken ? stored.studioToken : typeof stored.key === 'string' && stored.key ? await pairingProof(stored.key) : '',
      hasToken: typeof stored.studioToken === 'string' && !!stored.studioToken, allowed: ids(stored.studioAllowed), stopped: ids(stored.studioStopped) };
  };
  const pairingProof = async (key: string) => btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  // Stop invalidates the in-flight pass immediately, before its queued allowlist write.
  const stopping = new Map<string, symbol>();
  let generation = 0;
  const revokedAt = new Map<string, number>();
  const current = (prompt: string, pass: number) => !stopping.has(prompt) && (revokedAt.get(prompt) ?? 0) <= pass;
  // Only this authenticated response names a chat; never copy it to the user's allowlist.
  const allowed = async (prompt: string, watcherPrompt: unknown) => {
    const lists = await browser.storage.local.get(['studioAllowed', 'studioStopped']);
    return !stopping.has(prompt) && !ids(lists.studioStopped).includes(prompt)
      && (prompt === watcherPrompt || ids(lists.studioAllowed).includes(prompt));
  };
  const studioTabs = () => browser.tabs.query({ url: 'https://aistudio.google.com/*' });
  const canPoll = async (settings: Awaited<ReturnType<typeof local>>) => settings.allowed.length > 0 || (await studioTabs()).length > 0;
  const chatTabs = async (prompt: string) => (await studioTabs())
    .filter(tab => tab.id !== undefined && promptOf(tab.url) === prompt);
  const sameTab = (tab: StudioTab, prompt: string) => promptOf(tab.url) === prompt && (!tab.pendingUrl || promptOf(tab.pendingUrl) === prompt);
  const unique = async (tab: number, prompt: string) => {
    const tabs = await chatTabs(prompt);
    return !(wake?.tab === tab && wake.state === 'releasing') && tabs.length === 1 && tabs[0].id === tab && sameTab(tabs[0], prompt);
  };
  // `at` pins a message's calls to the watcher that handed it out, address and credential together, whatever changes meanwhile.
  async function watcher(route: string, body?: Record<string, unknown>, at?: Endpoint) {
    const { url, secret } = at ?? await local();
    if (!secret) return { ok: false, status: 0, body: { error: 'no_credential' } as any };
    try {
      const response = await fetcher(url + route, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${secret}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000) });
      return { ok: response.ok, status: response.status, body: await response.json().catch(() => null) as any };
    } catch { return { ok: false, status: 0, body: { error: 'unreachable' } as any }; }
  }
  // Every call after the first is pinned to the document first inspected: a reload or navigation makes it fail, never act elsewhere.
  const page = async (tab: number, documentId: string | null, action: 'inspect' | 'write' | 'press' | 'clear', expected: string | null, message = '', mark = '') => {
    const [injection] = await browser.scripting.executeScript({ target: { tabId: tab, ...(documentId ? { documentIds: [documentId] } : {}) }, func: studioPage, args: [action, expected, message, mark] });
    if (documentId && injection?.documentId !== documentId) throw Error('document_changed');
    return Object.assign({}, injection?.result as any, { documentId: injection?.documentId });
  };
  // The record of a message in flight is dropped only once its watcher has the report (or no longer knows the message).
  const report = async (id: string, outcome: 'submitted' | 'failed', detail: string | undefined, at: Endpoint | undefined) => {
    const answer = await watcher('/studio/report', { id, outcome, detail }, at);
    if (answer.ok || answer.status === 409 || answer.status === 404) await browser.storage.session.remove('studioInflight');
    else await browser.storage.session.set({ studioInflight: { id, tab: -1, prompt: '', sha256: '', phase: 'permitted', at: Date.now(), endpoint: at, pending: { outcome, detail } } });
  };
  const until = async (test: () => Promise<boolean>, ms: number) => { for (let waited = 0; ; waited += 250) { if (await test()) return true; if (waited >= ms) return false; await pause(250); } };

  async function submit(offer: Offer, tab: number, documentId: string, at: Endpoint, pass: number, stillAllowed: () => Promise<boolean>): Promise<string> {
    const claim = await watcher('/studio/claim', { id: offer.id }, at);
    if (!claim.ok || typeof claim.body?.message !== 'string' || claim.body.sha256 !== offer.sha256 || await sha256(claim.body.message) !== offer.sha256) return 'claim_refused';
    const message: string = claim.body.message;
    const mark = [...crypto.getRandomValues(new Uint8Array(12))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    const inflight: Inflight = { id: offer.id, tab, prompt: offer.prompt, sha256: offer.sha256, phase: 'claimed', at: Date.now(), endpoint: at };
    await browser.storage.session.set({ studioInflight: inflight });
    let wrote = false;
    const fail = async (detail: string) => {
      // Take back only what this pass wrote, in the composer it marked, if nobody changed it; then the watcher pauses.
      if (wrote) await page(tab, documentId, 'clear', offer.prompt, message, mark).catch(() => null);
      await report(offer.id, 'failed', detail, at);
      return 'failed';
    };
    try {
      if (!(await stillAllowed())) return fail('the chat was revoked while Crossfeed took the message');
      // Checked before anything is written, so a refusal leaves the page exactly as it was.
      const verified = await watcher('/studio/verify', { id: offer.id }, at);
      if (!verified.ok) return fail('the watcher did not clear the message for writing');
      if (!(await stillAllowed())) return fail('the chat was revoked while Crossfeed took the message');
      if (!await unique(tab, offer.prompt)) return fail('the chat is no longer shown in exactly one tab');
      if (!current(offer.prompt, pass)) return fail('the chat is no longer allowed');
      const written = await page(tab, documentId, 'write', offer.prompt, message, mark);
      wrote = written.wrote === true;
      if (!written.ok) return fail(wrote ? 'the composer did not take the message exactly; check the chat' : 'the page changed before Crossfeed wrote the message, or the composer could not be focused');
      if (!(await until(async () => { const seen: Page = await page(tab, documentId, 'inspect', null, message); return seen.run === 'ready' && seen.same && !seen.busy; }, 5000))) return fail('the Run button is not available');
      // The one-shot permit, once Run is ready: check consent on both sides of the watcher's Drive read.
      if (!(await stillAllowed())) return fail('the chat is no longer allowed');
      await browser.storage.session.set({ studioInflight: { ...inflight, phase: 'permitted' } });
      const permit = await watcher('/studio/authorize', { id: offer.id }, at);
      if (!permit.ok) return fail('no permit to press Run');
      if (!(await stillAllowed())) return fail('the chat is no longer allowed');
      // A tab opened in the instant between the final query and the click is a residual browser race.
      // No credential, storage or other async work between that query, the generation fence and dispatch.
      if (!await unique(tab, offer.prompt)) return fail('the chat is no longer shown in exactly one tab');
      if (!current(offer.prompt, pass)) return fail('the chat is no longer allowed');
      const pressed = await page(tab, documentId, 'press', offer.prompt, message, mark);
      if (!pressed.ok) return fail('the page changed right before Run');
      wrote = false;
      const started = await until(async () => { const seen: Page = await page(tab, documentId, 'inspect', null, message); return seen.busy || seen.empty; }, 15000);
      if (started) await session.set({ studioAwaiting: offer.prompt });
      await report(offer.id, started ? 'submitted' : 'failed', started ? undefined : 'Run was pressed but nothing started; check the chat', at);
      return started ? 'submitted' : 'failed';
    } catch {
      // A tab that closed or reloaded mid-flight: the outcome is unknown, so it is reported, never retried.
      await report(offer.id, 'failed', 'the AI Studio tab closed or reloaded while it held the message', at);
      return 'failed';
    }
  }

  let running = false;
  /** One pass: at most one message, from one tab. Returns a short state word, for status and tests. */
  async function tick(): Promise<string> {
    if (running) return 'running';
    running = true;
    const pass = generation;
    try {
      await recovered;
      // A message still held when a pass starts was left by an extension that stopped mid-flight.
      const { studioInflight, studioAwaiting } = await browser.storage.session.get(['studioInflight', 'studioAwaiting']) as { studioAwaiting?: string; studioInflight?: Inflight & { pending?: { outcome: 'submitted' | 'failed'; detail?: string } } };
      if (studioInflight) {
        // A report that never arrived is sent again as it was; otherwise the extension stopped mid-flight and the outcome is unknown.
        const pending = studioInflight.pending;
        await report(studioInflight.id, pending?.outcome ?? 'failed', pending ? pending.detail : 'the extension restarted while it held a message', studioInflight.endpoint);
        return 'failed';
      }
      const settings = await local();
      if (!await canPoll(settings)) {
        if (wake) void release(wake);
        // Stay silent on the wire without an open Studio tab or explicit Allow, but
        // explain a missing tab for the last known pending answer (also after restart).
        return issue(studioAwaiting && !settings.stopped.includes(studioAwaiting) ? noTab : '') ? 'idle' : 'wake_unavailable';
      }
      // Pin only the endpoint and credential (not the permission lists) for this offer and its two permits.
      const at: Endpoint = { url: settings.url, secret: settings.secret };
      const next = await watcher('/studio/next', {}, at);
      if (!next.ok) { await keepAwake(undefined, pass); return next.status === 401 ? 'unauthorized' : 'unreachable'; }
      const pending = answering(next.body) ? next.body.prompt : null;
      if (typeof pending === 'string' && pending !== studioAwaiting) await session.set({ studioAwaiting: pending });
      else if (!pending && studioAwaiting) await session.remove('studioAwaiting');
      if (!await keepAwake(next.body, pass)) return 'wake_unavailable';
      const offer: Offer | null = next.body?.continuation ?? null;
      if (!offer || typeof offer.id !== 'string' || typeof offer.prompt !== 'string' || typeof offer.sha256 !== 'string') return 'idle';
      const named = next.body.prompt;
      const stillAllowed = async () => await allowed(offer.prompt, named) && current(offer.prompt, pass);
      if (offer.prompt !== named || !await stillAllowed()) return 'not_allowed';
      const tabs = await chatTabs(offer.prompt);
      // Two tabs of one chat: one may hold your typing, so neither is used.
      if (tabs.length !== 1) return tabs.length ? 'several_tabs' : 'no_tab';
      const tab = tabs[0].id!;
      if (wake?.tab === tab && wake.state === 'releasing') return 'wake_unavailable';
      const seen: (Page & { documentId?: string }) | null = await page(tab, null, 'inspect', null).catch(() => null);
      if (!seen || seen.prompt !== offer.prompt || !seen.documentId) return 'no_tab';
      if (seen.busy) return 'busy';
      if (seen.composer !== 'one') return 'no_composer';
      if (!seen.empty || seen.attachments) return 'draft_present';
      return await submit(offer, tab, seen.documentId, at, pass, stillAllowed);
    } finally { running = false; }
  }

  // One tab-bound, non-capturing debugger lease. Keep its identity visible to onDetach
  // through confirmed detach AND durable Cancel, even when a timed-out call settles late.
  interface Lease {
    tab: number; prompt: string; state: 'held' | 'releasing'; owned: boolean; focused?: boolean;
    detached?: boolean; stop?: Promise<unknown>; saved?: Promise<unknown>; retiring?: Promise<void>; finished?: Promise<void>;
  }
  const debug = browser.debugger, session = browser.storage.session;
  let wake: Lease | null = null, wakeIssue = '';
  const noTab = 'Open the watched chat in one AI Studio tab to keep it awake.';
  const duplicateTabs = 'Close duplicate tabs of the watched chat, leaving one open.';
  const answering = (body?: { state?: unknown } | null) => body?.state === 'submitted' || body?.state === 'answering';
  function issue(message = '') {
    if (message && wakeIssue !== message) console.warn('Crossfeed Studio:', message);
    wakeIssue = message;
    return !message;
  }
  async function bounded<T>(call: Promise<T>) {
    let timer: ReturnType<typeof setTimeout>;
    try { return await Promise.race([call, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('debugger timeout')), 5000); })]); }
    finally { clearTimeout(timer!); }
  }
  function saveLease(lease: Lease) {
    const { tab, prompt, state } = lease;
    return lease.saved = session.set({ studioWake: { tab, prompt, state } });
  }
  function confirmed(lease: Lease) {
    lease.state = 'releasing';
    lease.detached = true;
    return lease.finished ??= (async () => {
      await lease.saved;
      await lease.stop;
      await session.remove('studioWake');
      await lease.stop; // Cancel may itself have woken this worker during cleanup.
      if (wake === lease) wake = null;
    })();
  }
  function release(lease: Lease, recovering = false): Promise<void> {
    lease.state = 'releasing';
    if (!lease.owned) return Promise.resolve(); // attach callback owns late-success cleanup
    if (lease.detached) return confirmed(lease);
    return lease.retiring ??= (async () => {
      await lease.saved;
      if (lease.detached) return confirmed(lease);
      await saveLease(lease);
      if (recovering) {
        // The ChatGPT poller uses the same extension debugger. A saved tab ID alone is
        // not proof that a currently attached debugger on that tab belongs to Studio.
        const targets = await debug!.getTargets?.();
        if (targets && !targets.some(target => target.tabId === lease.tab && target.attached)) {
          await confirmed(lease); return;
        }
        if (!sameTab(await browser.tabs.get(lease.tab), lease.prompt)) return;
      }
      if (!lease.detached) await debug!.detach({ tabId: lease.tab });
      await confirmed(lease);
    })().catch(() => { /* Unknown detach outcome: retain the releasing record until onDetach or recovery. */ });
  }
  function detached(lease: Lease, reason: string) {
    lease.detached = true;
    if (reason === 'canceled_by_user') lease.stop = control({ op: 'stop', prompt: lease.prompt });
    if (lease.owned) void confirmed(lease);
  }

  // makeStudio is called at module scope: register before the very first recovery read.
  // Until storage identifies the lease, buffer startup events (a Cancel must stick).
  let startup: Map<number, string> | null = new Map();
  debug?.onDetach?.addListener(({ tabId }, reason) => {
    if (tabId === undefined) return;
    if (wake?.tab === tabId) detached(wake, reason);
    else if (startup?.get(tabId) !== 'canceled_by_user') startup?.set(tabId, reason);
  });
  const recovered = debug ? session.get(['studioWake']).then(async ({ studioWake }) => {
    const saved = studioWake as Lease | undefined;
    const reason = saved && startup?.get(saved.tab);
    startup = null;
    if (!saved || !Number.isInteger(saved.tab) || typeof saved.prompt !== 'string') return;
    const lease: Lease = wake = { tab: saved.tab, prompt: saved.prompt, state: 'releasing', owned: true };
    if (reason) detached(lease, reason);
    await bounded(release(lease, true)).catch(() => {});
  }) : Promise.resolve();
  browser.tabs?.onUpdated?.addListener((tab, change) => {
    if (wake?.tab === tab && (change.status === 'loading' || change.url !== undefined && promptOf(change.url) !== wake.prompt)) void release(wake);
  });

  async function keepAwake(body: { state?: unknown; prompt?: unknown } | undefined, pass: number) {
    let lease = wake;
    try {
      const prompt = body?.prompt;
      const pending = typeof prompt === 'string' && answering(body)
        && await allowed(prompt, prompt) && current(prompt, pass);
      const tabs = pending ? await chatTabs(prompt) : [];
      const tab = tabs.length === 1 ? tabs[0].id : undefined;
      if (lease && (lease.state === 'releasing' || lease.tab !== tab || lease.prompt !== prompt)) await bounded(release(lease));
      if (!pending) return issue();
      if (tab === undefined) return issue(tabs.length ? duplicateTabs : noTab);
      if (!debug || wake?.state === 'releasing') return issue('Could not keep the tab awake: the debugger is unavailable or still releasing.');
      const target = { tabId: tab };
      const eligible = async () => await allowed(prompt, prompt) && await unique(tab, prompt);
      if (!wake) {
        if (!await eligible() || !current(prompt, pass)) return issue();
        const candidate: Lease = lease = wake = { tab, prompt, state: 'held', owned: false };
        await bounded(debug.attach(target, '1.3').then(async () => {
          candidate.owned = true;
          if (candidate.detached) await confirmed(candidate);
          else if (candidate.state === 'releasing') await release(candidate);
          else await saveLease(candidate);
        }, error => { if (wake === candidate) wake = null; throw error; }));
      }
      const held = wake;
      if (!held || held !== lease) return issue();
      const valid = async () => await eligible() && current(prompt, pass) && wake === held && held.state === 'held' && !held.detached;
      if (!held.focused) {
        if (!await valid()) { await bounded(release(held)); return issue(); }
        await bounded(debug.sendCommand(target, 'Emulation.setFocusEmulationEnabled', { enabled: true }));
        held.focused = true;
      }
      if (!await valid()) { await bounded(release(held)); return issue(); }
      await bounded(debug.sendCommand(target, 'Page.setWebLifecycleState', { state: 'active' }));
      return issue();
    } catch {
      if (lease && wake === lease) void release(lease);
      return issue('Could not keep the tab awake: the debugger may be busy or unavailable.');
    }
  }

  /** Keeps passing while the watcher answers; stops when it is unreachable (the alarm starts it again). */
  let looping = false;
  async function loop(): Promise<void> {
    if (looping) return;
    looping = true;
    try { for (;;) { const state = await tick(); if (state === 'unreachable' || state === 'unauthorized') return; await pause(3000); } }
    finally { looping = false; }
  }

  /** The popup's requests, one at a time: allow or stop a chat (at once, never waiting on a pass), the status, the watcher port, the optional token. */
  let queue: Promise<unknown> = Promise.resolve();
  function control(message: { op?: string; prompt?: string; token?: string; port?: string }, ready: Promise<unknown> = Promise.resolve()): Promise<unknown> {
    // Reads (status, the allow state, the port) never wait in line, so Stop is never held up by a slow watcher.
    if (message.op === 'status' || message.op === 'allowed' || (message.op === 'port' && message.port === undefined)) return ready.then(() => read(message));
    const prompt = message.op === 'stop' && message.prompt;
    const mark = Symbol();
    if (prompt) {
      revokedAt.set(prompt, ++generation);
      stopping.set(prompt, mark);
      if (wake?.prompt === prompt && !wake.detached) void release(wake);
    }
    const run = queue.then(() => ready).then(() => change(message)).finally(() => {
      if (prompt && stopping.get(prompt) === mark) stopping.delete(prompt);
    });
    queue = run.catch(() => {});
    return run;
  }
  async function change(message: { op?: string; prompt?: string; token?: string; port?: string }) {
    const { allowed: list, stopped } = await local();
    const prompt = typeof message.prompt === 'string' && /^[A-Za-z0-9_-]{10,128}$/.test(message.prompt) ? message.prompt : null;
    if (message.op === 'allow' && prompt) { await browser.storage.local.set({ studioAllowed: [...new Set([...list, prompt])].slice(-50), studioStopped: stopped.filter(id => id !== prompt) }); void loop(); return { allowed: true }; }
    if (message.op === 'stop' && prompt) { await browser.storage.local.set({ studioAllowed: list.filter(id => id !== prompt), studioStopped: [...new Set([...stopped, prompt])] }); return { allowed: false }; }
    if (message.op === 'token' && typeof message.token === 'string' && message.token.length <= 128) { await browser.storage.local.set({ studioToken: message.token.trim() }); void loop(); return { ok: true }; }
    if (message.op === 'port') {
      const port = typeof message.port === 'string' && /^[1-9]\d{3,4}$/.test(message.port) ? Number(message.port) : 0;
      if (port < 1025 || port > 65535) return { ok: false, error: 'Use a port from 1025 to 65535' };
      await browser.storage.local.set({ studioURL: `http://127.0.0.1:${port}` }); void loop(); return { ok: true };
    }
    return { error: 'unknown' };
  }
  async function read(message: { op?: string; prompt?: string }) {
    const settings = await local();
    const prompt = typeof message.prompt === 'string' && /^[A-Za-z0-9_-]{10,128}$/.test(message.prompt) ? message.prompt : null;
    if (message.op === 'port') return { port: new URL(settings.url).port };
    if (message.op === 'status' || message.op === 'allowed' && prompt) {
      const next = settings.hasToken || await canPoll(settings) ? await watcher('/studio/next', {}, settings)
        : { ok: false, status: 0, body: { error: 'nothing_allowed' } };
      const named = next.ok ? next.body?.prompt : undefined;
      const permitted = !!prompt && await allowed(prompt, named);
      if (message.op === 'allowed') return { allowed: permitted };
      // A token also permits a popup-only lookup with no open tabs, before the first wake pass.
      if (answering(next.body) && typeof named === 'string' && await allowed(named, named)) {
        const tabs = await chatTabs(named);
        if (tabs.length !== 1) issue(tabs.length ? duplicateTabs : noTab);
        else if (wakeIssue === noTab || wakeIssue === duplicateTabs) issue();
      } else if (next.ok) issue();
      return { ...next, wakeIssue, allowed: permitted, watcherNamed: permitted && prompt === named };
    }
    return { error: 'unknown' };
  }
  return { tick, loop, control };
}
