// Crossfeed Studio controller: the page logic, written against a small environment so it runs
// the same in the AI Studio tab (content.js) and in Node tests.
// Safety rests on two one-shot permits outside the page: the background worker hands a claim to
// exactly one tab, and grants the click once (after rechecking that the chat is still allowed);
// the watcher authorizes it once more against the current conversation. Everything visible is
// checked again right before the click; any surprise is reported and the watcher pauses.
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

  /** One pass over the tab. Returns a short state word, for status and tests. */
  async function cycle(env) {
    const prompt = promptId(env.location.pathname);
    if (!prompt) return 'no_prompt';
    const held = await env.send({ type: 'inflight' });
    if (held && held.mine) return held.inflight.prompt === prompt ? finish(env, held.inflight) : abandon(env, held.inflight, 'the tab left the chat before Run');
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
    // A person typing in this chat keeps it: only an empty composer or exactly the staged text is taken over.
    if (composer.value !== '' && await env.sha256(composer.value) !== offer.sha256) return 'draft_present';
    const claim = await env.send({ type: 'claim', id: offer.id, prompt, sha256: offer.sha256 });
    if (!claim || !claim.ok) return 'claim_refused';
    env.reload();
    return 'reloading';
  }

  async function abandon(env, inflight, detail) {
    await env.send({ type: 'report', id: inflight.id, outcome: 'failed', detail });
    return 'failed';
  }

  async function finish(env, inflight) {
    if (inflight.phase !== 'reload') return abandon(env, inflight, 'the page reloaded after Run was pressed; the outcome is unknown');
    const composer = await waitFor(env, () => !busy(env.doc) && findComposer(env.doc), 30000);
    if (!composer) return abandon(env, inflight, 'the composer did not appear after reload');
    // Drive's staged copy must be in the composer exactly; anything else is left alone.
    if (composer.value !== inflight.message || await env.sha256(composer.value) !== inflight.sha256) return abandon(env, inflight, 'the composer does not hold exactly the staged text');
    const run = await waitFor(env, () => { const button = findRun(env.doc); return button && !button.disabled ? button : null; }, 5000);
    if (!run) return abandon(env, inflight, 'the Run button is not available');
    const permit = await env.send({ type: 'permit', id: inflight.id });
    if (!permit || !permit.ok) return abandon(env, inflight, `no permit to press Run (${permit && permit.error ? permit.error : 'no answer'})`);
    // Last look, with no waiting in between: same chat, same text, not generating, same button.
    if (promptId(env.location.pathname) !== inflight.prompt || findComposer(env.doc) !== composer || composer.value !== inflight.message || busy(env.doc) || findRun(env.doc) !== run || run.disabled)
      return abandon(env, inflight, 'the page changed right before Run');
    run.click();
    const started = await waitFor(env, () => busy(env.doc) || composer.value === '', 15000);
    await env.send({ type: 'report', id: inflight.id, outcome: started ? 'submitted' : 'failed', detail: started ? undefined : 'Run was pressed but nothing started; check the chat' });
    return started ? 'submitted' : 'failed';
  }

  root.CrossfeedStudio = { promptId, findComposer, findRun, busy, cycle };
})(typeof globalThis !== 'undefined' ? globalThis : this);
