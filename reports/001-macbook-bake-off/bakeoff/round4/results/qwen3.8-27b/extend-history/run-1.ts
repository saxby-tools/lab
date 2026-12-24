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

  let state: S = initial;
  let reducing = false;
  const listeners = new Set<Listener>();
  const undoStack: S[] = [];
  const redoStack: S[] = [];
  let batchDepth = 0;
  const batchSnapshots: S[] = [];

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

  function undo(): boolean {
    if (batchDepth > 0) {
      throw new Error("Cannot undo while a batch is running");
    }
    if (undoStack.length === 0) {
      return false;
    }
    const prev = state;
    state = undoStack.pop()!;
    redoStack.push(prev);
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
    const prev = state;
    state = redoStack.pop()!;
    pushUndo(prev);
    notify();
    return true;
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

  function batch(fn: () => void): void {
    batchSnapshots.push(state);
    batchDepth++;

    let threw = false;
    let error: unknown;

    try {
      fn();
    } catch (e) {
      threw = true;
      error = e;
    } finally {
      batchDepth--;
      const snapshot = batchSnapshots.pop()!;

      if (threw) {
        state = snapshot;
        throw error;
      }

      if (batchDepth === 0 && !Object.is(state, snapshot)) {
        pushUndo(snapshot);
        redoStack.length = 0;
        notify();
      }
    }
  }

  return { getState, dispatch, subscribe, undo, redo, canUndo, canRedo, batch };
}
