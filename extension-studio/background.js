// Holds the watcher address, the pairing token, the chats you allowed and the one message in
// flight, and relays the AI Studio tabs' requests to the local watcher. Claims, permits and
// reports run through one queue, so two tabs can never both hold a message or both get the
// permit to press Run. Allowing or revoking a chat takes effect at once, even mid-permit.
const DEFAULT_URL = 'http://127.0.0.1:4329';
async function settings() {
  const stored = await chrome.storage.local.get(['url', 'token', 'registered']);
  // The message in flight lives in session storage: it ends with the browser, and pages cannot read it.
  const { inflight } = await chrome.storage.session.get(['inflight']);
  return { url: stored.url || DEFAULT_URL, token: stored.token || '', registered: stored.registered || [], inflight: inflight || null };
}
const setInflight = value => value ? chrome.storage.session.set({ inflight: value }) : chrome.storage.session.remove('inflight');
async function watcher(path, body) {
  const { url, token } = await settings();
  if (!token) return { ok: false, status: 0, body: { error: 'no_token' } };
  if (!/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(url)) return { ok: false, status: 0, body: { error: 'bad_url' } };
  try {
    const response = await fetch(url + path, { method: body ? 'POST' : 'GET', headers: Object.assign({ Authorization: `Bearer ${token}` }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
    return { ok: response.ok, status: response.status, body: await response.json().catch(() => null) };
  } catch (error) { return { ok: false, status: 0, body: { error: 'unreachable' } }; }
}
const queue = () => { let tail = Promise.resolve(); return task => (tail = tail.then(task, task)); };
const serial = queue(), registrations = queue();
const allowed = async prompt => (await settings()).registered.includes(prompt);
const tabExists = tab => chrome.tabs.get(tab).then(() => true, () => false);

// A tab that closed or vanished while it held a message is reported, never handed the message again.
async function release(inflight, detail) {
  await setInflight(null);
  await watcher('/studio/report', { id: inflight.id, outcome: 'failed', detail });
}

async function handle(message, tab) {
  let { inflight } = await settings();
  if (inflight && !(await tabExists(inflight.tab))) { await release(inflight, 'the tab holding the message closed'); inflight = null; }
  const mine = inflight && tab !== undefined && inflight.tab === tab;
  switch (message && message.type) {
    case 'inflight': return mine ? { mine: true, inflight } : inflight ? { other: true } : {};
    case 'claim': {
      if (tab === undefined || inflight) return { ok: false, error: 'busy' };
      if (!(await allowed(message.prompt))) return { ok: false, error: 'not_allowed' };
      const claim = await watcher('/studio/claim', { id: message.id });
      if (!claim.ok || !claim.body || claim.body.sha256 !== message.sha256 || typeof claim.body.message !== 'string') return { ok: false, error: 'refused' };
      // Revoked while the watcher answered: the message is not passed on, and the watcher hears why.
      if (!(await allowed(message.prompt))) { await watcher('/studio/report', { id: message.id, outcome: 'failed', detail: 'the chat was revoked while Crossfeed took the message' }); return { ok: false, error: 'not_allowed' }; }
      await setInflight({ id: message.id, tab, prompt: message.prompt, sha256: claim.body.sha256, phase: 'claimed', at: Date.now() });
      if (!(await allowed(message.prompt))) { await release({ id: message.id }, 'the chat was revoked while Crossfeed took the message'); return { ok: false, error: 'not_allowed' }; }
      return { ok: true, message: claim.body.message };
    }
    case 'precheck': {
      // Before anything is written: still this tab's claim, still allowed, and the watcher sees the same conversation on Drive.
      if (!mine || inflight.id !== message.id || inflight.phase !== 'claimed') return { ok: false, error: 'not_yours' };
      if (!(await allowed(inflight.prompt))) return { ok: false, error: 'not_allowed' };
      const checked = await watcher('/studio/verify', { id: inflight.id });
      if (!checked.ok) return { ok: false, error: 'watcher_refused' };
      return (await allowed(inflight.prompt)) ? { ok: true } : { ok: false, error: 'not_allowed' };
    }
    case 'permit': {
      // One permit per message, for the claiming tab only; the chat must be allowed before and after the watcher agrees.
      if (!mine || inflight.id !== message.id || inflight.phase !== 'claimed') return { ok: false, error: 'not_yours' };
      await setInflight(Object.assign({}, inflight, { phase: 'permitted' }));
      if (!(await allowed(inflight.prompt))) return { ok: false, error: 'not_allowed' };
      const authorized = await watcher('/studio/authorize', { id: inflight.id });
      if (!authorized.ok) return { ok: false, error: 'watcher_refused' };
      return (await allowed(inflight.prompt)) ? { ok: true } : { ok: false, error: 'not_allowed' };
    }
    case 'report': {
      if (!mine || inflight.id !== message.id) return { ok: false, error: 'not_yours' };
      await setInflight(null);
      return watcher('/studio/report', { id: message.id, outcome: message.outcome, detail: message.detail });
    }
    default: return { error: 'unknown' };
  }
}
async function register(message) {
  const { registered } = await settings();
  if (message.type === 'registered') return { registered: registered.includes(message.prompt) };
  const next = message.type === 'register' ? [...new Set([...registered, message.prompt])].slice(-50) : registered.filter(id => id !== message.prompt);
  await chrome.storage.local.set({ registered: next });
  return { registered: message.type === 'register' };
}
chrome.tabs.onRemoved.addListener(tab => serial(async () => { const { inflight } = await settings(); if (inflight && inflight.tab === tab) await release(inflight, 'the tab holding the message closed'); }));
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  // Only this extension's own pages and its content scripts in AI Studio may talk to the watcher.
  const fromStudio = sender.url && sender.url.startsWith('https://aistudio.google.com/') && sender.tab;
  const fromSelf = sender.id === chrome.runtime.id && !sender.tab && (!sender.url || sender.url.startsWith(chrome.runtime.getURL('')));
  if (sender.id !== chrome.runtime.id || !(fromStudio || fromSelf)) return false;
  const type = message && message.type, tab = fromStudio ? sender.tab.id : undefined;
  if (!fromStudio && ['claim', 'permit', 'report', 'inflight'].includes(type)) return false;
  if (fromStudio && ['register', 'unregister'].includes(type)) return false;
  // Reading the watcher's status and the allowlist never waits behind a claim or a permit.
  const run = type === 'next' ? watcher('/studio/next') : ['registered', 'register', 'unregister'].includes(type) ? registrations(() => register(message)) : serial(() => handle(message, tab));
  run.then(reply, () => reply({ error: 'failed' }));
  return true;
});
