const url = document.getElementById('url'), token = document.getElementById('token'), status = document.getElementById('status');
const stored = await chrome.storage.local.get(['url', 'token']);
url.value = stored.url || 'http://127.0.0.1:4329';
token.value = stored.token || '';
document.getElementById('save').onclick = async () => {
  if (!/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(url.value.trim())) { status.textContent = 'The address must be http://127.0.0.1:PORT'; return; }
  await chrome.storage.local.set({ url: url.value.trim(), token: token.value.trim() });
  const next = await chrome.runtime.sendMessage({ type: 'next' });
  status.textContent = next && next.ok ? `Saved. Watcher: ${next.body.state}.` : `Saved, but the watcher did not answer (${next && next.body ? next.body.error || next.status : 'no answer'}).`;
};
