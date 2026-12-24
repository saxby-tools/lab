/** Maps a state and an action onto the next state. */
export type Reducer<S, A> = (state: S, action: A) => S;

/** Called after the store has changed; receives no arguments. */
export type Listener = () => void;

export interface StoreOptions {
  /**
   * Maximum number of undo steps the store keeps.
   * Must be an integer of 1 or more; defaults to 100.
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
      `StoreOptions.limit must be an integer of 1 or more, got ${
        String(requested)
      }`,
    );
  }

  let state = initial;
  let reducing = false;
  let batchDepth = 0;

  // Undo steps, oldest first, newest last. Never longer than `limit`.
  const undoStack: S[] = [];
  // Redo steps, oldest first, newest last.
  const redoStack: S[] = [];
  const listeners = new Set<Listener>();

  /** Pushes an undo step, dropping the oldest ones over the limit. */
  function rememberUndo(previous: S): void {
    undoStack.push(previous);

    if (undoStack.length > limit) {
      undoStack.splice(0, undoStack.length - limit);
    }
  }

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
   * Calls a fixed snapshot of the listeners, so that subscribing or
   * unsubscribing from within a listener only takes effect from the next
   * notification.
   */
  function notify(): void {
    for (const listener of [...listeners]) {
      listener();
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

    // Inside a batch the history and the listeners are handled once the
    // outermost batch ends.
    if (batchDepth > 0) {
      return;
    }

    rememberUndo(previous);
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
      throw new Error("Cannot undo while a batch is running");
    }

    if (undoStack.length === 0) {
      return false;
    }

    const current = state;

    // The length check above guarantees a value.
    state = undoStack.pop() as S;
    redoStack.push(current);

    notify();

    return true;
  }

  function redo(): boolean {
    if (batchDepth > 0) {
      throw new Error("Cannot redo while a batch is running");
    }

    if (redoStack.length === 0) {
      return false;
    }

    const current = state;

    // The length check above guarantees a value.
    state = redoStack.pop() as S;
    rememberUndo(current);

    notify();

    return true;
  }

  function batch(fn: () => void): void {
    const base = state;

    batchDepth += 1;

    try {
      fn();
    } catch (error) {
      // Put this batch back the way it found the state, then rethrow.
      batchDepth -= 1;
      state = base;
      throw error;
    }

    batchDepth -= 1;

    // Only the end of the outermost batch counts as a single change.
    if (batchDepth === 0 && !Object.is(state, base)) {
      rememberUndo(base);
      redoStack.length = 0;

      notify();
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
