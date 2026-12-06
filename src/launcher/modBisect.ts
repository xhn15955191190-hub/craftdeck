/**
 * Pure binary-search (bisect) state machine for isolating a crashing/conflicting mod
 * in O(log2 N) test launches.
 */
export type ModBisectState = {
  /** Snapshot of all mod fileNames that were enabled before bisecting started. */
  initialEnabled: string[];
  /** Current suspect pool still containing the culprit. */
  suspects: string[];
  /** Current subset actively enabled for this test round. */
  activeHalf: string[];
  /** The complementary half temporarily disabled in this test round. */
  inactiveHalf: string[];
  step: number;
  maxSteps: number;
  status: 'testing' | 'found' | 'not_reproduced';
  culprit?: string;
};

export function createBisectSession(enabledModFiles: readonly string[]): ModBisectState {
  const unique = [...new Set(enabledModFiles)];
  if (unique.length < 2) {
    return {
      initialEnabled: unique,
      suspects: unique,
      activeHalf: unique,
      inactiveHalf: [],
      step: 1,
      maxSteps: 1,
      status: unique.length === 1 ? 'found' : 'not_reproduced',
      culprit: unique[0]
    };
  }
  const mid = Math.ceil(unique.length / 2);
  return {
    initialEnabled: unique,
    suspects: unique,
    activeHalf: unique.slice(0, mid),
    inactiveHalf: unique.slice(mid),
    step: 1,
    maxSteps: Math.ceil(Math.log2(unique.length)),
    status: 'testing'
  };
}

/**
 * Advance the bisect state based on the user's test result for `state.activeHalf`:
 * - `crashed = true`: the culprit is inside `activeHalf`
 * - `crashed = false`: `activeHalf` is clean, so the culprit is inside `inactiveHalf`
 */
export function recordBisectOutcome(state: ModBisectState, crashed: boolean): ModBisectState {
  if (state.status !== 'testing') return state;
  const nextSuspects = crashed ? state.activeHalf : state.inactiveHalf;
  if (nextSuspects.length === 0) {
    return {
      ...state,
      suspects: [],
      activeHalf: [],
      inactiveHalf: [],
      status: 'not_reproduced'
    };
  }
  if (nextSuspects.length === 1) {
    return {
      ...state,
      suspects: nextSuspects,
      activeHalf: nextSuspects,
      inactiveHalf: [],
      status: 'found',
      culprit: nextSuspects[0]
    };
  }
  const mid = Math.ceil(nextSuspects.length / 2);
  return {
    ...state,
    suspects: nextSuspects,
    activeHalf: nextSuspects.slice(0, mid),
    inactiveHalf: nextSuspects.slice(mid),
    step: state.step + 1,
    status: 'testing'
  };
}
