/** The exact files a delta may read for added-suppression evidence. */
export interface DeltaReadScope {
  newlyDead: readonly { file: string }[];
  newlyDeadFiles: readonly string[];
}

/**
 * Only newly dead symbols and newly dead files can add a suppression finding.
 * Return that union once, sorted, so the base-source and suppression readers
 * never widen to the rest of the repository.
 */
export function deltaRelevantFiles(delta: DeltaReadScope): string[] {
  return [...new Set([
    ...delta.newlyDead.map((item) => item.file),
    ...delta.newlyDeadFiles,
  ])].sort();
}
