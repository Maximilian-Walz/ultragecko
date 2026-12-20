/**
 * Queue shortcuts, as registered in input.ts (`CTRL_ACTIONS`): commands use Ctrl+letter so
 * that plain letters always type into the search.
 */
export const KEYS = {
  /** Song select: add the focused song to the queue. */
  add: "Ctrl A",
  /** Song select and results: sing the next queued song. */
  next: "Ctrl N",
  /** Song select: open the queue list (reorder, remove, clear). */
  open: "Ctrl L",
} as const;
