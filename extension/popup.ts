// The toolbar popup: allow or stop the AI Studio chat in the current tab, and see the watcher's state.
import { promptOf } from './studio.ts';

const studio = (message: Record<string, string>) => chrome.runtime.sendMessage({ type: 'studio', ...message } as never) as unknown as Promise<any>;
const chat = document.querySelector('#chat') as HTMLElement, toggle = document.querySelector('#toggle') as HTMLButtonElement, watcher = document.querySelector('#watcher') as HTMLElement;
const [tab] = await (chrome as any).tabs.query({ active: true, currentWindow: true }) as { url?: string }[];
const prompt = promptOf(tab?.url);
function render(allowed: boolean) {
  chat.textContent = allowed ? 'Crossfeed continues this chat while studio watch runs.' : 'Crossfeed leaves this chat alone.';
  toggle.textContent = allowed ? 'Stop' : 'Allow Crossfeed to continue this chat';
  toggle.hidden = false;
  toggle.onclick = async () => { render((await studio({ op: allowed ? 'stop' : 'allow', prompt: prompt! })).allowed); await refresh(); };
}
// The allow/stop switch comes first; the watcher's status follows when it answers.
if (prompt) render((await studio({ op: 'allowed', prompt })).allowed);
const number = document.querySelector('#number') as HTMLInputElement;
number.value = (await studio({ op: 'port' })).port ?? '';
number.addEventListener('input', () => number.setCustomValidity(''));
(document.querySelector('#port') as HTMLFormElement).addEventListener('submit', async event => {
  event.preventDefault();
  const saved = await studio({ op: 'port', port: number.value.trim() });
  if (!saved?.ok) number.setCustomValidity(saved?.error ?? 'Not saved'); else number.setCustomValidity('');
  number.reportValidity();
});
(document.querySelector('#token') as HTMLFormElement).addEventListener('submit', async event => {
  event.preventDefault();
  await studio({ op: 'token', token: (document.querySelector('#value') as HTMLInputElement).value });
  (document.querySelector('#value') as HTMLInputElement).value = '';
});
async function refresh() {
const next = await studio({ op: 'status' });
const body = next?.body;
watcher.textContent = next?.ok ? `Watcher: ${body.state}${body.paused ? ` (${body.paused})` : ''}${prompt && body.prompt && body.prompt !== prompt ? '; it watches another chat' : ''}${next.wakeIssue ? `; ${next.wakeIssue}` : ''}`
  : next?.body?.error === 'nothing_allowed' ? 'Allow a chat to connect to the watcher.'
  : next?.status === 401 ? 'The watcher does not recognise this extension: pair it with the local server, or paste the watcher token below.'
  : 'No watcher running. Start crossfeed-chat studio watch for this chat.';
}
await refresh();
