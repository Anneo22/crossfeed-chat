const chat = document.getElementById('chat'), toggle = document.getElementById('toggle'), watcherLine = document.getElementById('watcher');
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
let who = null;
try { who = await chrome.tabs.sendMessage(tab.id, { type: 'whoami' }); } catch {}
if (!who || !who.prompt) chat.textContent = 'Open a saved AI Studio chat (its address ends in /prompts/<id>) to allow it.';
else {
  const render = registered => {
    chat.textContent = registered ? `Crossfeed may continue this chat (${who.state || 'idle'}).` : 'Crossfeed does not continue this chat.';
    toggle.textContent = registered ? 'Stop continuing this chat' : 'Let Crossfeed continue this chat';
    toggle.hidden = false;
    toggle.onclick = async () => render((await chrome.runtime.sendMessage({ type: registered ? 'unregister' : 'register', prompt: who.prompt })).registered);
  };
  render((await chrome.runtime.sendMessage({ type: 'registered', prompt: who.prompt })).registered);
}
// The allow/stop switch is shown first; the watcher's status follows when it answers.
const next = await chrome.runtime.sendMessage({ type: 'next' });
watcherLine.textContent = next && next.ok ? `Watcher: ${next.body.state}${next.body.paused ? ` (${next.body.paused})` : ''}, watching ${next.body.prompt}` : `Watcher not reachable (${next && next.body ? next.body.error || next.status : 'no answer'}). Start crossfeed-chat studio watch and set the token.`;
