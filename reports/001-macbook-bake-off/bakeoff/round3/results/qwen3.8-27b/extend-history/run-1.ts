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
    throw new RangeError("limit must be an integer of 1 or more");
  }

  let state = initial;
  let reducing = false;
  const listeners = new Set<Listener>();
  const undoStack: S[] = [];
  const redoStack: S[] = [];
  let batchDepth = 0;
  const batchStack: S[] = [];

  function getState(): S {
    return state;
  }

  function notify(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function pushUndo(prev: S): void {
    undoStack.push(prev);
    if (undoStack.length > limit) {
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

    if (batchDepth > 0) {
      return;
    }

    pushUndo(prev);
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
    const prev = undoStack.pop()!;
    redoStack.push(state);
    state = prev;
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
    const next = redoStack.pop()!;
    pushUndo(state);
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
    batchDepth++;

    try {
      fn();
    } catch (err) {
      const before = batchStack.pop()!;
      batchDepth--;
      state = before;
      throw err;
    }

    const before = batchStack.pop()!;
    batchDepth--;

    if (batchDepth > 0) {
      return;
    }

    if (Object.is(before, state)) {
      return;
    }

    pushUndo(before);
    redoStack.length = 0;
    notify();
  }

  return { getState, dispatch, subscribe, undo, redo, canUndo, canRedo, batch };
}
