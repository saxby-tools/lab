/**
 * Maps the current state and an action to the next state.
 */
export type Reducer<S, A> = (state: S, action: A) => S;

/**
 * Called once per notification, with no arguments, after the new state is in
 * place.
 */
export type Listener = () => void;

export interface StoreOptions {
  /**
   * Maximum number of undo steps kept. An integer of 1 or more.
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
  const requested = options?.limit;
  const limit = requested === undefined ? DEFAULT_LIMIT : requested;

  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(
      `Store limit must be an integer of 1 or more, got ${String(limit)}`,
    );
  }

  let state = initial;
  let reducing = false;

  // Newest undo step last, newest redo step last.
  const undoSteps: S[] = [];
  const redoSteps: S[] = [];
  // State each open batch started from, outermost first.
  const openBatches: S[] = [];

  const listeners = new Set<Listener>();

  function getState(): S {
    return state;
  }

  /**
   * Calls a fixed snapshot of the listeners, so that subscribing or
   * unsubscribing while they run takes effect from the next notification.
   */
  function notify(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  /**
   * Moves the state to `next`, remembering `previous` as an undo step and
   * dropping every redo step. Never notifies on its own.
   */
  function record(next: S, previous: S): void {
    undoSteps.push(previous);
    if (undoSteps.length > limit) {
      undoSteps.shift();
    }
    redoSteps.length = 0;
    state = next;
  }

  function dispatch(action: A): void {
    if (reducing) {
      throw new Error("Cannot dispatch while reducing");
    }

    let next: S;

    reducing = true;

    try {
      next = reducer(state, action);
    } finally {
      reducing = false;
    }

    // Inside a batch the state moves right away, but nothing is notified and
    // the history is left to the outermost batch.
    if (openBatches.length > 0) {
      state = next;
      return;
    }

    if (Object.is(next, state)) {
      return;
    }

    record(next, state);
    notify();
  }

  function subscribe(listener: Listener): () => void {
    listeners.add(listener);

    return () => {
      listeners.delete(listener);
    };
  }

  function undo(): boolean {
    if (openBatches.length > 0) {
      throw new Error("Cannot undo while batching");
    }

    if (undoSteps.length === 0) {
      return false;
    }

    const previous = undoSteps.pop() as S;

    redoSteps.push(state);
    state = previous;
    notify();

    return true;
  }

  function redo(): boolean {
    if (openBatches.length > 0) {
      throw new Error("Cannot redo while batching");
    }

    if (redoSteps.length === 0) {
      return false;
    }

    const next = redoSteps.pop() as S;

    undoSteps.push(state);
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

    openBatches.push(start);

    try {
      fn();
    } catch (error) {
      // This batch (and only this one) is abandoned: put the state back and
      // let the same error travel on.
      openBatches.pop();
      state = start;
      throw error;
    }

    // Close this batch before committing, so the end of a batch is not still
    // "running" while listeners are called.
    openBatches.pop();

    // Only the outermost batch commits; a nested one is part of its parent.
    if (openBatches.length > 0) {
      return;
    }

    if (Object.is(state, start)) {
      return;
    }

    record(state, start);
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
