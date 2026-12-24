/**
 * A tiny state store with time travel (undo / redo) and batching.
 *
 * The store holds a single state value, produced by a reducer. Every change
 * that the reducer produces is remembered as an undo step, so the state can be
 * walked back and forth without ever re-running the reducer.
 */

/** Reduces the current state and an action into the next state. */
export type Reducer<S, A> = (state: S, action: A) => S;

/** Notified after the state has changed. Called without arguments. */
export type Listener = () => void;

export interface StoreOptions {
  /**
   * How many undo steps to keep at most.
   * Must be an integer of 1 or more.
   *
   * @default 100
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

function resolveLimit(options?: StoreOptions): number {
  if (options === undefined || options.limit === undefined) {
    return DEFAULT_LIMIT;
  }

  const { limit } = options;

  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(
      `Store limit must be an integer of 1 or more, received ${String(limit)}`,
    );
  }

  return limit;
}

export function createStore<S, A>(
  reducer: Reducer<S, A>,
  initial: S,
  options?: StoreOptions,
): Store<S, A> {
  const limit = resolveLimit(options);

  let state = initial;
  /** Set while the reducer runs, so it cannot dispatch again. */
  let reducing = false;
  /** How many batches are currently open. */
  let batchDepth = 0;

  /** States we can go back to, oldest first. Length is at most `limit`. */
  const undoStack: S[] = [];
  /** States we can go forward to, oldest first. */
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

  function subscribe(listener: Listener): () => void {
    listeners.add(listener);

    return () => {
      listeners.delete(listener);
    };
  }

  /**
   * Notifies listeners. The set of listeners to call is fixed when the
   * notification starts, so changes made by a listener take effect from the
   * next notification. Listeners are always called with no arguments.
   */
  function notify(): void {
    const notifying = [...listeners];

    for (const listener of notifying) {
      listener();
    }
  }

  /**
   * Records a state on the undo stack as the newest step, dropping the oldest
   * one when the store goes over its limit.
   */
  function pushUndo(previous: S): void {
    undoStack.push(previous);

    const excess = undoStack.length - limit;

    if (excess > 0) {
      undoStack.splice(0, excess);
    }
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

    // Nothing changed: no state, no history, no notification.
    if (Object.is(next, state)) {
      return;
    }

    const previous = state;
    state = next;

    // Inside a batch the state moves now, but the change is recorded and
    // announced once, at the end of the outermost batch.
    if (batchDepth > 0) {
      return;
    }

    pushUndo(previous);
    redoStack.length = 0;

    notify();
  }

  function undo(): boolean {
    if (batchDepth > 0) {
      throw new Error("Cannot undo inside a batch");
    }

    if (undoStack.length === 0) {
      return false;
    }

    const last = undoStack.length - 1;
    const previous = undoStack[last] as S;
    undoStack.length = last;

    redoStack.push(state);
    state = previous;

    notify();

    return true;
  }

  function redo(): boolean {
    if (batchDepth > 0) {
      throw new Error("Cannot redo inside a batch");
    }

    if (redoStack.length === 0) {
      return false;
    }

    const last = redoStack.length - 1;
    const next = redoStack[last] as S;
    redoStack.length = last;

    pushUndo(state);
    state = next;

    notify();

    return true;
  }

  function batch(fn: () => void): void {
    const before = state;
    let completed = false;

    batchDepth += 1;

    try {
      fn();
      completed = true;
    } finally {
      batchDepth -= 1;

      if (!completed) {
        // The body threw: this batch leaves no trace. The state goes back to
        // what it was when this batch started, no step is added and nobody is
        // notified. The error keeps traveling.
        state = before;
      } else if (batchDepth === 0 && !Object.is(state, before)) {
        // End of the outermost batch: one change for everything it did.
        pushUndo(before);
        redoStack.length = 0;

        notify();
      }
    }
  }

  return { getState, dispatch, subscribe, undo, redo, canUndo, canRedo, batch };
}
