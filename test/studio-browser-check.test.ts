import test from 'node:test';
import assert from 'node:assert/strict';
import { passed } from '../scripts/studio-browser-outcome.ts';

for (const mode of ['E2E_DRAFT', 'E2E_FOCUS_DRAFT']) test(mode + ': an unstaged offer or transient edit is not a pass', () => {
  const modes = { [mode]: 'mine' };
  const result = { selectionCollapsed: true, needsToken: false, events: ['staged'], runs: 0, typed: 0, path: '', composer: 'mine', watcherExit: mode === 'E2E_DRAFT' ? null : 2, final: null };
  assert.equal(passed(result, modes), true);
  if (mode === 'E2E_FOCUS_DRAFT') assert.equal(passed({ ...result, selectionCollapsed: false }, modes), false);
  for (const change of [{ events: [] }, { typed: 1 }, { typed: null }, { runs: 1 }])
    assert.equal(passed({ ...result, ...change }, modes), false);
});
