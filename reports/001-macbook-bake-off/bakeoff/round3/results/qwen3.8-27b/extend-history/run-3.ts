export type Reducer<S, A> = (state: S, action: A) => S;
export type Listener = () => void;

export interface StoreOptions {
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

export function createStore<S, A>(
  reducer: Reducer<S, A>,
  initial: S,
  options?: StoreOptions,
): Store<S, A> {
  const limit = options?.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(
      `limit must be an integer >= 1, got ${limit}`,
    );
  }

  let state = initial;
  let reducing = false;
  const listeners = new Set<Listener>();

  const undoStack: S[] = [];
  const redoStack: S[] = [];

  // Each element is the state snapshot when that batch level began.
  // batchStack.length is the current nesting depth.
  const batchStack: S[] = [];

  function getState(): S {
    return state;
  }

  function notify(): void {
    const snapshot = [...listeners];
    for (const listener of snapshot) {
      listener();
    }
  }

  function capUndo(): void {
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

    const prev = state;
    state = next;

    // Inside a batch: state is updated but history / listeners are deferred
    // to the outermost batch boundary.
    if (batchStack.length > 0) {
      return;
    }

    undoStack.push(prev);
    capUndo();
    redoStack.length = 0;
    notify();
  }

  function undo(): boolean {
    if (batchStack.length > 0) {
      throw new Error("Cannot undo while batching");
    }
    if (undoStack.length === 0) {
      return false;
    }
    const prev = undoStack.pop()!;
    redoStack.push(state);
    state = prev;
    notify();
    return true;
  }

  function redo(): boolean {
    if (batchStack.length > 0) {
      throw new Error("Cannot redo while batching");
    }
    if (redoStack.length === 0) {
      return false;
    }
    const next = redoStack.pop()!;
    undoStack.push(state);
    capUndo();
    state = next;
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
    batchStack.push(state);
    try {
      fn();
    } catch (err) {
      // Restore state to what this batch level started with, then
      // rethrow so the caller (or an enclosing batch) sees the error.
      state = batchStack.pop()!;
      throw err;
    }
    const start = batchStack.pop()!;

    // Only the outermost batch boundary commits.
    if (batchStack.length > 0) {
      return;
    }

    if (Object.is(start, state)) {
      return;
    }

    undoStack.push(start);
    capUndo();
    redoStack.length = 0;
    notify();
  }

  function subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return { getState, dispatch, subscribe, undo, redo, canUndo, canRedo, batch };
}
