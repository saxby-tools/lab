/** Maps a state plus an action to the next state. */
export type Reducer<S, A> = (state: S, action: A) => S;

/** Called after the store has changed, with no arguments. */
export type Listener = () => void;

export interface StoreOptions {
  /**
   * The maximum number of undo steps to keep. Defaults to 100.
   * Must be an integer of 1 or more, otherwise `createStore` throws a
   * `RangeError`.
   */
  limit?: number;
}

export interface Store<S, A> {
  /** The current state. */
  getState(): S;
  /** Runs the reducer and, if the state changed, records a step and notifies. */
  dispatch(action: A): void;
  /** Registers a listener; the returned function removes it again. */
  subscribe(listener: Listener): () => void;
  /** Steps back one undo step. `false` when there is none. */
  undo(): boolean;
  /** Steps forward one redo step. `false` when there is none. */
  redo(): boolean;
  /** Whether at least one undo step is available. */
  canUndo(): boolean;
  /** Whether at least one redo step is available. */
  canRedo(): boolean;
  /** Runs `fn`, treating every dispatch inside it as a single change. */
  batch(fn: () => void): void;
}

const DEFAULT_LIMIT = 100;

export function createStore<S, A>(
  reducer: Reducer<S, A>,
  initial: S,
  options?: StoreOptions,
): Store<S, A> {
  const limit = options?.limit === undefined ? DEFAULT_LIMIT : options.limit;

  if (!Number.isInteger(limit) || (limit as number) < 1) {
    throw new RangeError(
      `Store limit must be an integer of 1 or more, got ${String(limit)}`,
    );
  }

  let state = initial;

  // Guards a dispatch made from inside the reducer.
  let reducing = false;

  // Nesting depth of the currently running batch, and the state the
  // outermost batch started from.
  let batchDepth = 0;
  let batchStart = initial;

  // Newest undo step last, newest redo step last.
  const undoStack: S[] = [];
  const redoStack: S[] = [];

  const listeners = new Set<Listener>();

  function getState(): S {
    return state;
  }

  function canUndo(): boolean {
    return undoStack.length > 0;
  }

  function canRedo(): boolean {
    return redoStack.length > 0;
  }

  /**
   * Calls the listeners that were registered when this started, once each,
   * with no arguments. Listeners added or removed during the notification
   * only take effect for the next one.
   */
  function notify(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  /** Records `previous` as an undo step and drops the redo steps. */
  function record(previous: S): void {
    undoStack.push(previous);

    if (undoStack.length > limit) {
      undoStack.shift();
    }

    redoStack.length = 0;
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

    // A dispatch that changes nothing changes nothing, not even the history.
    if (Object.is(next, state)) {
      return;
    }

    // Inside a batch the state moves at once, but no step is recorded and no
    // listener is called yet.
    if (batchDepth > 0) {
      state = next;
      return;
    }

    const previous = state;

    state = next;
    record(previous);
    notify();
  }

  function undo(): boolean {
    if (batchDepth > 0) {
      throw new Error("Cannot undo or redo while batching");
    }

    if (undoStack.length === 0) {
      return false;
    }

    const previous = state;
    const next = undoStack.pop()!;

    state = next;
    redoStack.push(previous);
    notify();

    return true;
  }

  function redo(): boolean {
    if (batchDepth > 0) {
      throw new Error("Cannot undo or redo while batching");
    }

    if (redoStack.length === 0) {
      return false;
    }

    const previous = state;
    const next = redoStack.pop()!;

    state = next;
    undoStack.push(previous);
    notify();

    return true;
  }

  function batch(fn: () => void): void {
    const start = state;

    if (batchDepth === 0) {
      batchStart = start;
    }

    batchDepth += 1;

    try {
      fn();
    } catch (error) {
      batchDepth -= 1;

      // Put this batch's own state back. The history was never touched while
      // batching, so there is nothing else to roll back, and no listener runs.
      state = start;

      throw error;
    }

    batchDepth -= 1;

    // A nested batch is part of the one around it.
    if (batchDepth > 0) {
      return;
    }

    // The outermost batch is a single change, but only if anything changed.
    if (Object.is(state, batchStart)) {
      return;
    }

    const previous = batchStart;

    record(previous);
    notify();
  }

  function subscribe(listener: Listener): () => void {
    listeners.add(listener);

    return () => {
      listeners.delete(listener);
    };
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
