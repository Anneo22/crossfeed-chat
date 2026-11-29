// Holds the watcher address, the pairing token, the chats you allowed and the one message in
// flight, and relays the AI Studio tabs' requests to the local watcher. Every state change runs
// through one queue, so two tabs can never both claim a message or both get the permit to press Run.
const DEFAULT_URL = 'http://127.0.0.1:4329';
async function settings() {
  const stored = await chrome.storage.local.get(['url', 'token', 'registered', 'inflight']);
  return { url: stored.url || DEFAULT_URL, token: stored.token || '', registered: stored.registered || [], inflight: stored.inflight || null };
}
async function watcher(path, body) {
  const { url, token } = await settings();
  if (!token) return { ok: false, status: 0, body: { error: 'no_token' } };
  if (!/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(url)) return { ok: false, status: 0, body: { error: 'bad_url' } };
  try {
    const response = await fetch(url + path, { method: body ? 'POST' : 'GET', headers: Object.assign({ Authorization: `Bearer ${token}` }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
    return { ok: response.ok, status: response.status, body: await response.json().catch(() => null) };
  } catch (error) { return { ok: false, status: 0, body: { error: 'unreachable' } }; }
}
let queue = Promise.resolve();
const serial = task => (queue = queue.then(task, task));

async function handle(message, tab) {
  const { registered, inflight } = await settings();
  const mine = inflight && tab !== undefined && inflight.tab === tab;
  switch (message && message.type) {
    case 'registered': return { registered: registered.includes(message.prompt) };
    case 'register': await chrome.storage.local.set({ registered: [...new Set([...registered, message.prompt])].slice(-50) }); return { registered: true };
    case 'unregister': await chrome.storage.local.set({ registered: registered.filter(id => id !== message.prompt) }); return { registered: false };
    case 'next': return watcher('/studio/next');
    case 'inflight': return mine ? { mine: true, inflight } : inflight ? { other: true } : {};
    case 'claim': {
      if (tab === undefined || inflight) return { ok: false, error: 'busy' };
      if (!registered.includes(message.prompt)) return { ok: false, error: 'not_allowed' };
      const claim = await watcher('/studio/claim', { id: message.id });
      if (!claim.ok || !claim.body || claim.body.sha256 !== message.sha256) return { ok: false, error: 'refused' };
      await chrome.storage.local.set({ inflight: { id: message.id, tab, prompt: message.prompt, message: claim.body.message, sha256: claim.body.sha256, phase: 'reload', at: Date.now() } });
      return { ok: true };
    }
    case 'permit': {
      // One permit per message, for the claiming tab only, while the chat is still allowed and the watcher agrees.
      if (!mine || inflight.id !== message.id || inflight.phase !== 'reload') return { ok: false, error: 'not_yours' };
      await chrome.storage.local.set({ inflight: Object.assign({}, inflight, { phase: 'permitted' }) });
      if (!registered.includes(inflight.prompt)) return { ok: false, error: 'not_allowed' };
      const authorized = await watcher('/studio/authorize', { id: inflight.id });
      return authorized.ok ? { ok: true } : { ok: false, error: 'watcher_refused' };
    }
    case 'report': {
      if (!mine || inflight.id !== message.id) return { ok: false, error: 'not_yours' };
      await chrome.storage.local.remove('inflight');
      return watcher('/studio/report', { id: message.id, outcome: message.outcome, detail: message.detail });
    }
    default: return { error: 'unknown' };
  }
}
// A tab that closes with a message in flight leaves it unreported; the watcher pauses on its timeout.
chrome.tabs.onRemoved.addListener(tab => serial(async () => { const { inflight } = await settings(); if (inflight && inflight.tab === tab) await chrome.storage.local.remove('inflight'); }));
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  // Only this extension's own pages and its content scripts in AI Studio may talk to the watcher.
  const fromStudio = sender.url && sender.url.startsWith('https://aistudio.google.com/') && sender.tab;
  const fromSelf = sender.id === chrome.runtime.id && !sender.tab && (!sender.url || sender.url.startsWith(chrome.runtime.getURL('')));
  if (sender.id !== chrome.runtime.id || !(fromStudio || fromSelf)) return false;
  const tab = fromStudio ? sender.tab.id : undefined;
  if (!fromStudio && ['claim', 'permit', 'report', 'inflight'].includes(message && message.type)) return false;
  serial(() => handle(message, tab)).then(reply, () => reply({ error: 'failed' }));
  return true;
});
