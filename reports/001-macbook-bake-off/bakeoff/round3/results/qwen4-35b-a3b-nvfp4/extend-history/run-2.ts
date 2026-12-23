/**
 * A tiny state store with undo, redo and batching.
 */

export type Reducer<S, A> = (state: S, action: A) => S;
export type Listener = () => void;

export interface StoreOptions {
  /**
   * Most undo steps kept. Must be an integer of 1 or more.
   * Defaults to 100.
   */
  limit?: number;
}

export interface Store<S, A> {
  getState(): S;
  dispatch(action: A): void;
  subscribe(listener: Listener): () => void;
  undo(): boolean;
  redo(): boolean;
  canUndo(): boolean;
  canRedo(): boolean;
  batch(fn: () => void): void;
}

const DEFAULT_LIMIT = 100;

export function createStore<S, A>(
  reducer: Reducer<S, A>,
  initial: S,
  options?: StoreOptions,
): Store<S, A> {
  const limit = options?.limit === undefined ? DEFAULT_LIMIT : options.limit;

  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(
      `Store limit must be an integer of 1 or more, got ${String(limit)}`,
    );
  }

  let state = initial;
  let reducing = false;

  const listeners = new Set<Listener>();

  /**
   * Undo steps, oldest first and newest last. At most `limit` long.
   */
  const undoSteps: S[] = [];

  /**
   * Redo steps, oldest first and newest last. Any state-changing dispatch
   * or batched change empties this.
   */
  const redoSteps: S[] = [];

  /**
   * One entry per running batch: the state the store had when that batch
   * started, outermost first. A non-empty stack means a batch is running.
   */
  const batchStarts: S[] = [];

  function getState(): S {
    return state;
  }

  /**
   * Calls every listener currently subscribed, exactly once, with no
   * arguments. The set is snapshotted up front, so listeners added or
   * removed during the notification only take effect next time.
   */
  function notify(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  /**
   * Records `previous` as the newest undo step and drops the redo steps.
   */
  function recordUndo(previous: S): void {
    undoSteps.push(previous);

    if (undoSteps.length > limit) {
      undoSteps.shift();
    }

    redoSteps.length = 0;
  }

  function inBatch(): boolean {
    return batchStarts.length > 0;
  }

  function dispatch(action: A): void {
    if (reducing) {
      throw new Error("Cannot dispatch while reducing");
    }

    reducing = true;

    let next: S;

    try {
      next = reducer(state, action);
    } finally {
      reducing = false;
    }

    if (Object.is(next, state)) {
      return;
    }

    const previous = state;
    state = next;

    // Inside a batch the state moves at once, but the history and the
    // listeners wait for the outermost batch to finish.
    if (inBatch()) {
      return;
    }

    recordUndo(previous);
    notify();
  }

  function subscribe(listener: Listener): () => void {
    listeners.add(listener);

    return () => {
      listeners.delete(listener);
    };
  }

  function undo(): boolean {
    if (inBatch()) {
      throw new Error("Cannot undo while a batch is running");
    }

    if (undoSteps.length === 0) {
      return false;
    }

    const next = undoSteps.pop() as S;

    redoSteps.push(state);
    state = next;

    notify();

    return true;
  }

  function redo(): boolean {
    if (inBatch()) {
      throw new Error("Cannot redo while a batch is running");
    }

    if (redoSteps.length === 0) {
      return false;
    }

    const next = redoSteps.pop() as S;

    undoSteps.push(state);

    if (undoSteps.length > limit) {
      undoSteps.shift();
    }

    state = next;

    notify();

    return true;
  }

  function canUndo(): boolean {
    return undoSteps.length > 0;
  }

  function canRedo(): boolean {
    return redoSteps.length > 0;
  }

  function batch(fn: () => void): void {
    const start = state;
    batchStarts.push(start);

    let failed = false;
    let error: unknown;

    try {
      fn();
    } catch (thrown) {
      failed = true;
      error = thrown;
    } finally {
      // Leave the batch before notifying, so listeners may use the store.
      batchStarts.pop();
    }

    if (failed) {
      // Put the state back, add no step, touch neither list, notify nobody.
      state = start;

      throw error;
    }

    // Nested batches are part of the outer one; only the outermost commits.
    if (inBatch()) {
      return;
    }

    if (Object.is(state, start)) {
      return;
    }

    recordUndo(start);
    notify();
  }

  return {
    getState,
    dispatch,
    subscribe,
    undo,
    redo,
    canUndo,
    canRedo,
    batch,
  };
}
