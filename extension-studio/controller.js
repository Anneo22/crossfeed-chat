// Crossfeed Studio controller: the page logic, written against a small environment so it runs
// the same in the AI Studio tab (content.js) and in Node tests.
// Safety rests on two one-shot permits outside the page: the background worker hands a claim to
// exactly one tab, and grants the click once (after rechecking that the chat is still allowed);
// the watcher authorizes it once more after checking Drive still holds the conversation the
// message answers. The controller writes only into an empty composer, checks everything visible
// again right before the click, and reports any surprise, which pauses the watcher.
(function (root) {
  'use strict';
  const PROMPT = /\/prompts\/([A-Za-z0-9_-]{10,128})(?:[/?#]|$)/;

  function promptId(pathname) {
    const match = PROMPT.exec(pathname || '');
    return match && match[1] !== 'new_chat' ? match[1] : null;
  }
  function label(element) {
    return String((element.getAttribute && element.getAttribute('aria-label')) || element.textContent || '').replace(/\s+/g, ' ').trim();
  }
  function findComposer(doc) {
    return doc.querySelector('textarea[aria-label="Enter a prompt"]')
      || doc.querySelector('ms-prompt-input-wrapper textarea')
      || doc.querySelector('ms-chunk-input textarea')
      || [...doc.querySelectorAll('textarea')].find(area => /prompt/i.test(String(area.getAttribute('placeholder') || area.getAttribute('aria-label') || ''))) || null;
  }
  function buttons(doc) { return [...doc.querySelectorAll('button')]; }
  function findRun(doc) {
    return buttons(doc).find(button => button.getAttribute('aria-label') === 'Run')
      || buttons(doc).find(button => /^Run(\s|$)/.test(label(button)) && !/settings/i.test(label(button))) || null;
  }
  function busy(doc) {
    return buttons(doc).some(button => /(^|\s)Stop$/.test(label(button)) || /Cancel generation/i.test(label(button)));
  }
  async function waitFor(env, test, ms) {
    const until = env.now() + ms;
    for (;;) { const value = test(); if (value) return value; if (env.now() >= until) return null; await env.sleep(250); }
  }

  // Attached files, images or recordings sit beside the textarea; any of them means the composer is not empty.
  function attachments(composer) {
    const box = composer.closest ? composer.closest('ms-prompt-input-wrapper, ms-chunk-input, form') : null;
    return !!(box && box.querySelector('img, video, audio, ms-media-chip, ms-file-chip, [class*="attachment"], [class*="file-chip"], [class*="media-chip"]'));
  }

  /** One pass over the tab. Returns a short state word, for status and tests. */
  async function cycle(env) {
    const prompt = promptId(env.location.pathname);
    if (!prompt) return 'no_prompt';
    const held = await env.send({ type: 'inflight' });
    // This page started after a message was claimed for it: it reloaded or navigated mid-flight, so the outcome is unknown.
    if (held && held.mine) return abandon(env, held.inflight.id, 'the page reloaded while it held a message');
    if (held && held.other) return 'other_inflight';
    const registered = await env.send({ type: 'registered', prompt });
    if (!registered || !registered.registered) return 'not_registered';
    const next = await env.send({ type: 'next' });
    if (!next || !next.ok) return 'watcher_unreachable';
    const offer = next.body && next.body.continuation;
    if (!offer || offer.prompt !== prompt) return 'idle';
    if (busy(env.doc)) return 'busy';
    const composer = findComposer(env.doc);
    if (!composer) return 'no_composer';
    // A person's draft is never touched: only an empty composer, or one already holding exactly this message, is used.
    const ready = composer.value === '' || await env.sha256(composer.value) === offer.sha256;
    if (!ready || attachments(composer)) return 'draft_present';
    const claim = await env.send({ type: 'claim', id: offer.id, prompt, sha256: offer.sha256 });
    if (!claim || !claim.ok) return 'claim_refused';
    return submit(env, prompt, offer.id, claim.message, composer);
  }

  async function abandon(env, id, detail) {
    await env.send({ type: 'report', id, outcome: 'failed', detail });
    return 'failed';
  }

  async function submit(env, prompt, id, message, composer) {
    const still = () => promptId(env.location.pathname) === prompt && findComposer(env.doc) === composer && !busy(env.doc) && !attachments(composer);
    if (!still() || (composer.value !== '' && composer.value !== message)) return abandon(env, id, 'the page changed before Crossfeed wrote the message');
    let wrote = false;
    if (composer.value === '') { env.insert(composer, message); wrote = true; }
    if (composer.value !== message) return abandon(env, id, 'the composer did not take the message exactly; check the chat');
    const undo = async detail => { if (wrote && composer.value === message) env.insert(composer, ''); return abandon(env, id, detail); };
    const run = await waitFor(env, () => { const button = findRun(env.doc); return button && !button.disabled ? button : null; }, 5000);
    if (!run) return undo('the Run button is not available');
    const permit = await env.send({ type: 'permit', id });
    if (!permit || !permit.ok) return undo(`no permit to press Run (${permit && permit.error ? permit.error : 'no answer'})`);
    // Last look, with no waiting in between: same chat, same composer holding exactly the message, not generating, same button.
    if (!still() || composer.value !== message || findRun(env.doc) !== run || run.disabled) return undo('the page changed right before Run');
    run.click();
    const started = await waitFor(env, () => busy(env.doc) || composer.value === '', 15000);
    await env.send({ type: 'report', id, outcome: started ? 'submitted' : 'failed', detail: started ? undefined : 'Run was pressed but nothing started; check the chat' });
    return started ? 'submitted' : 'failed';
  }

  root.CrossfeedStudio = { promptId, findComposer, findRun, busy, attachments, cycle };
})(typeof globalThis !== 'undefined' ? globalThis : this);
