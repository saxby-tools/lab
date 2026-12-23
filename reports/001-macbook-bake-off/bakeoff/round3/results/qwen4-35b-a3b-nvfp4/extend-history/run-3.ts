/**
 * Maps the current state plus an action to the next state.
 */
export type Reducer<S, A> = (state: S, action: A) => S;

export type Listener = () => void;

export interface StoreOptions {
  /**
   * The most undo steps kept. Defaults to 100.
   * Must be an integer of 1 or more, otherwise `createStore` throws a
   * `RangeError`.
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
  const limit = options?.limit ?? DEFAULT_LIMIT;

  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(
      `Store "limit" must be an integer of 1 or more, received ${String(limit)}`,
    );
  }

  let state = initial;
  let reducing = false;
  let batchDepth = 0;

  /** States the store had earlier, oldest first. Newest undo step is last. */
  const undoStack: S[] = [];
  /** States undone away from, oldest first. Newest redo step is last. */
  const redoStack: S[] = [];
  const listeners = new Set<Listener>();

  function getState(): S {
    return state;
  }

  /**
   * Calls every listener once, with no arguments, with no state or history
   * mutation happening here. The listeners to call are fixed for the duration
   * of the notification.
   */
  function notify(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  /** Pushes an undo step, dropping the oldest ones past `limit`. */
  function pushUndoStep(snapshot: S): void {
    undoStack.push(snapshot);

    while (undoStack.length > limit) {
      undoStack.shift();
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

    if (Object.is(next, state)) {
      return;
    }

    const previous = state;
    state = next;

    if (batchDepth > 0) {
      // The state is already in place. The outermost batch owns the history
      // step and the notification.
      return;
    }

    pushUndoStep(previous);
    redoStack.length = 0;
    notify();
  }

  function subscribe(listener: Listener): () => void {
    listeners.add(listener);

    return () => {
      listeners.delete(listener);
    };
  }

  function undo(): boolean {
    if (batchDepth > 0) {
      throw new Error("Cannot undo while batching");
    }

    if (undoStack.length === 0) {
      return false;
    }

    const next = undoStack.pop() as S;
    const previous = state;

    state = next;
    redoStack.push(previous);
    notify();

    return true;
  }

  function redo(): boolean {
    if (batchDepth > 0) {
      throw new Error("Cannot redo while batching");
    }

    if (redoStack.length === 0) {
      return false;
    }

    const next = redoStack.pop() as S;
    const previous = state;

    state = next;
    pushUndoStep(previous);
    notify();

    return true;
  }

  function canUndo(): boolean {
    return undoStack.length > 0;
  }

  function canRedo(): boolean {
    return redoStack.length > 0;
  }

  function batch(fn: () => void): void {
    const before = state;

    batchDepth += 1;

    let completed = false;

    try {
      fn();
      completed = true;
    } finally {
      batchDepth -= 1;

      if (!completed) {
        // Roll back to where this batch started. No step is added, the redo
        // list is left alone and no listener is called. A nested batch is part
        // of the enclosing one, which carries on when it catches the error.
        state = before;
      } else if (batchDepth === 0 && !Object.is(state, before)) {
        // Only the end of the outermost batch records history and notifies.
        pushUndoStep(before);
        redoStack.length = 0;
        notify();
      }
    }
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
