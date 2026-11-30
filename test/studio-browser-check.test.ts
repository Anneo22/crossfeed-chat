import test from 'node:test';
import assert from 'node:assert/strict';
import { passed } from '../scripts/studio-browser-outcome.ts';

for (const mode of ['E2E_DRAFT', 'E2E_FOCUS_DRAFT']) test(mode + ': an unstaged offer or transient edit is not a pass', () => {
  const modes = { [mode]: 'mine' };
  const result = { events: ['staged'], runs: 0, typed: 0, path: '', composer: 'mine', watcherExit: mode === 'E2E_DRAFT' ? null : 2, final: null };
  assert.equal(passed(result, modes), true);
  for (const change of [{ events: [] }, { typed: 1 }, { typed: null }, { runs: 1 }])
    assert.equal(passed({ ...result, ...change }, modes), false);
});
