// Crossfeed Studio controller: the page logic, written against a small environment so it runs
// the same in the AI Studio tab (content.js) and in Node tests. It never presses Run twice for one
// continuation: the phase is saved as "clicked" before the click, and a reload after that point is
// reported as uncertain instead of retried.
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
    const inflight = await env.getInflight();
    if (inflight && inflight.prompt === prompt) return finish(env, inflight);
    if (inflight) return 'other_inflight';
    const registered = await env.send({ type: 'registered', prompt });
    if (!registered || !registered.registered) return 'not_registered';
    const next = await env.send({ type: 'next' });
    if (!next || !next.ok) return 'watcher_unreachable';
    const offer = next.body && next.body.continuation;
    if (!offer || offer.prompt !== prompt) return 'idle';
    if (busy(env.doc)) return 'busy';
    const composer = findComposer(env.doc);
    if (!composer) return 'no_composer';
    // Someone typing in this chat keeps it: only an empty composer or the staged text is taken over.
    if (composer.value !== '' && !composer.value.startsWith(offer.header)) return 'draft_present';
    const claim = await env.send({ type: 'claim', id: offer.id });
    if (!claim || !claim.ok) return 'claim_refused';
    await env.setInflight({ id: offer.id, prompt, header: offer.header, sha256: offer.sha256, message: claim.body.message, phase: 'reload', at: env.now() });
    env.reload();
    return 'reloading';
  }

  async function report(env, inflight, outcome, detail) {
    await env.send({ type: 'report', id: inflight.id, outcome, detail });
    await env.setInflight(null);
    return outcome === 'submitted' ? 'submitted' : 'failed';
  }

  async function finish(env, inflight) {
    if (inflight.phase === 'clicked') return report(env, inflight, 'failed', 'the page reloaded after Run was pressed; the outcome is unknown');
    const composer = await waitFor(env, () => !busy(env.doc) && findComposer(env.doc), 30000);
    if (!composer) return report(env, inflight, 'failed', 'the composer did not appear after reload');
    let value = composer.value;
    // Drive's staged copy restores it; if AI Studio saved over it, or reformatted it, write the exact text.
    if (value === '' || (value !== inflight.message && value.startsWith(inflight.header))) { env.setValue(composer, inflight.message); value = composer.value; }
    if (value !== inflight.message || await env.sha256(value) !== inflight.sha256) return report(env, inflight, 'failed', 'the composer holds different text');
    const run = await waitFor(env, () => { const button = findRun(env.doc); return button && !button.disabled ? button : null; }, 5000);
    if (!run) return report(env, inflight, 'failed', 'the Run button is not available');
    await env.setInflight(Object.assign({}, inflight, { phase: 'clicked' }));
    run.click();
    const started = await waitFor(env, () => busy(env.doc) || (findComposer(env.doc) || {}).value === '', 15000);
    return report(env, inflight, started ? 'submitted' : 'failed', started ? undefined : 'Run was pressed but nothing started');
  }

  root.CrossfeedStudio = { promptId, findComposer, findRun, busy, cycle };
})(typeof globalThis !== 'undefined' ? globalThis : this);
