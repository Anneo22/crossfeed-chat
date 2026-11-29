// Holds the watcher address, the pairing token and the chats you allowed, and relays the
// content script's requests to the local watcher.
const DEFAULT_URL = 'http://127.0.0.1:4329';
async function settings() {
  const stored = await chrome.storage.local.get(['url', 'token', 'registered']);
  return { url: stored.url || DEFAULT_URL, token: stored.token || '', registered: stored.registered || [] };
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
async function handle(message) {
  const { registered } = await settings();
  switch (message && message.type) {
    case 'registered': return { registered: registered.includes(message.prompt) };
    case 'register': return chrome.storage.local.set({ registered: [...new Set([...registered, message.prompt])].slice(-50) }).then(() => ({ registered: true }));
    case 'unregister': return chrome.storage.local.set({ registered: registered.filter(id => id !== message.prompt) }).then(() => ({ registered: false }));
    case 'next': return watcher('/studio/next');
    case 'claim': return watcher('/studio/claim', { id: message.id });
    case 'report': return watcher('/studio/report', { id: message.id, outcome: message.outcome, detail: message.detail });
    default: return { error: 'unknown' };
  }
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  // Only this extension's own pages and its content scripts in AI Studio may talk to the watcher.
  const fromStudio = sender.url && sender.url.startsWith('https://aistudio.google.com/');
  const fromSelf = sender.id === chrome.runtime.id && (!sender.url || sender.url.startsWith(chrome.runtime.getURL('')));
  if (sender.id !== chrome.runtime.id || !(fromStudio || fromSelf)) return false;
  handle(message).then(reply, () => reply({ error: 'failed' }));
  return true;
});
