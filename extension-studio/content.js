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
    // Typed through the editing pipeline, so AI Studio sees it as input; '' clears what Crossfeed wrote.
    // Writes only when focus really landed on the composer; returns whether it wrote.
    insert: (element, text) => {
      element.focus();
      if (document.activeElement !== element) return false;
      element.select();
      if (element.selectionStart !== 0 || element.selectionEnd !== element.value.length) return false;
      const done = text === '' ? document.execCommand('delete') : document.execCommand('insertText', false, text);
      if (!done || element.value !== text) {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(element, text);
        element.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return true;
    },
    send: message => chrome.runtime.sendMessage(message).catch(() => null),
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
