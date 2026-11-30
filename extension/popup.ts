// The toolbar popup: allow or stop the AI Studio chat in the current tab, and see the watcher's state.
import { promptOf } from './studio.ts';

const studio = (message: Record<string, string>) => chrome.runtime.sendMessage({ type: 'studio', ...message } as never) as unknown as Promise<any>;
const chat = document.querySelector('#chat') as HTMLElement, toggle = document.querySelector('#toggle') as HTMLButtonElement, watcher = document.querySelector('#watcher') as HTMLElement;
const [tab] = await (chrome as any).tabs.query({ active: true, currentWindow: true }) as { url?: string }[];
const prompt = promptOf(tab?.url);
let revision = 0;
function render(allowed: boolean | null, watcherNamed = false) {
  chat.textContent = allowed === null ? 'Checking the watcher…' : watcherNamed ? 'Crossfeed continues this chat (started by studio watch)'
    : allowed ? 'Crossfeed continues this chat while studio watch runs.' : 'Crossfeed leaves this chat alone.';
  toggle.textContent = allowed === false ? 'Allow Crossfeed to continue this chat' : 'Stop';
  toggle.hidden = false;
  toggle.onclick = async () => {
    ++revision;
    const result = await studio({ op: allowed === false ? 'allow' : 'stop', prompt: prompt! });
    render(result.allowed); await refresh();
  };
}
// Stop is available even while the first watcher lookup is in flight.
if (prompt) render(null);
const number = document.querySelector('#number') as HTMLInputElement;
number.value = (await studio({ op: 'port' })).port ?? '';
number.addEventListener('input', () => number.setCustomValidity(''));
(document.querySelector('#port') as HTMLFormElement).addEventListener('submit', async event => {
  event.preventDefault();
  const saved = await studio({ op: 'port', port: number.value.trim() });
  if (!saved?.ok) number.setCustomValidity(saved?.error ?? 'Not saved'); else { number.setCustomValidity(''); await refresh(); }
  number.reportValidity();
});
(document.querySelector('#token') as HTMLFormElement).addEventListener('submit', async event => {
  event.preventDefault();
  await studio({ op: 'token', token: (document.querySelector('#value') as HTMLInputElement).value });
  (document.querySelector('#value') as HTMLInputElement).value = ''; await refresh();
});
async function refresh() {
  const request = ++revision;
  const next = await studio({ op: 'status', ...(prompt ? { prompt } : {}) });
  if (request !== revision) return;
  if (prompt) render(next.allowed, next.watcherNamed);
  const body = next?.body;
  watcher.textContent = next?.ok ? `Watcher: ${body.state}${body.paused ? ` (${body.paused})` : ''}${prompt && body.prompt && body.prompt !== prompt ? '; it watches another chat' : ''}`
  : next?.body?.error === 'nothing_allowed' && next.wakeIssue ? 'Last known watcher: awaiting an answer.'
  : next?.body?.error === 'nothing_allowed' ? 'Allow a chat to connect to the watcher.'
  : next?.body?.error === 'unverified_watcher' ? 'Watcher proof failed. Check the port, token or pairing and update the watcher.'
  : next?.status === 401 ? 'The watcher does not recognise this extension: pair it with the local server, or paste the watcher token below.'
  : 'No watcher running. Start crossfeed-chat studio watch for this chat.';
  if (next?.offerIssue) watcher.textContent += ` Offer waiting: ${next.offerIssue.replaceAll('_', ' ')}.`;
  for (const report of next?.pendingReports ?? []) watcher.textContent += ` Pending ${report.outcome} report for watcher port ${report.port ?? '(unknown)'}. The message will not be resent.`;
  if (next?.wakeIssue) watcher.textContent += ` ${next.wakeIssue}`;
}
// Keep an open popup current without stacking status calls behind a slow watcher.
async function pollStatus() { try { await refresh(); } finally { setTimeout(() => void pollStatus(), 3000); } }
await pollStatus();
