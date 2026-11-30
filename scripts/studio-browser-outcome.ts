// An unchanged draft is not evidence if the watcher never offered a message, or if an
// intervening edit happened to restore the same text. A failed DOM read (null) isn't zero.
export function passed(result: { events: string[]; runs: number; typed: number | null; path: string; composer: string | null;
  selectionCollapsed: boolean; needsToken: boolean; watcherExit: number | null; final: string | null }, modes: Record<string, string | undefined>) {
  const untouched = result.events.includes('staged') && result.runs === 0 && result.typed === 0;
  if (modes.E2E_PAIR_ONLY) return untouched && result.needsToken && result.watcherExit === null && result.composer === '' && !result.events.includes('claimed');
  if (modes.E2E_FOCUS_ROUTE) return untouched && result.path === '/prompts/other_studio_chat' && result.composer === '' && result.watcherExit === 2;
  if (modes.E2E_FOCUS_DRAFT) return untouched && result.selectionCollapsed && result.composer === modes.E2E_FOCUS_DRAFT && result.watcherExit === 2;
  if (modes.E2E_DRAFT) return untouched && result.composer === modes.E2E_DRAFT;
  return result.watcherExit === 0 && result.runs === 1 && !!result.final;
}
