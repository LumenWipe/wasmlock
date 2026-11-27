/** The process exit codes of `wasmlock check`. */
export const EXIT = {
  clean: 0,
  drift: 1,
  pending: 2,
  incomplete: 3,
  usage: 4,
} as const;

export type Status = "clean" | "drift" | "pending" | "incomplete";

/**
 * The exit code for a set of contract statuses. Precedence when mixed: drift over pending over
 * incomplete, and incomplete is never 0. An empty set is 0: there is nothing to doubt. Usage,
 * lockfile and configuration errors (4) never come from statuses.
 */
export function exitCodeOf(statuses: Iterable<Status>): 0 | 1 | 2 | 3 {
  let pending = false;
  let incomplete = false;
  for (const status of statuses) {
    if (status === "drift") return EXIT.drift;
    if (status === "pending") pending = true;
    else if (status === "incomplete") incomplete = true;
  }
  if (pending) return EXIT.pending;
  if (incomplete) return EXIT.incomplete;
  return EXIT.clean;
}
