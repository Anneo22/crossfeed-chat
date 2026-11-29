// Runs the controller in AI Studio tabs every few seconds. All watcher traffic goes through the
// background worker, which alone holds the token.
(function () {
  'use strict';
  const studio = globalThis.CrossfeedStudio;
  let running = false;
  const env = {
    doc: document,
    location,
    now: () => Date.now(),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    reload: () => location.reload(),
    send: message => chrome.runtime.sendMessage(message).catch(() => null),
    getInflight: async () => (await chrome.storage.local.get('inflight')).inflight || null,
    setInflight: value => value ? chrome.storage.local.set({ inflight: value }) : chrome.storage.local.remove('inflight'),
    setValue: (element, text) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(element, text);
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
    },
    sha256: async text => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(byte => byte.toString(16).padStart(2, '0')).join(''),
  };
  let last = '';
  async function tick() {
    if (running) return;
    running = true;
    try { last = await studio.cycle(env); } catch (error) { last = 'error'; } finally { running = false; }
  }
  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message && message.type === 'whoami') reply({ prompt: studio.promptId(location.pathname), state: last });
  });
  setInterval(tick, 3000);
  tick();
})();
