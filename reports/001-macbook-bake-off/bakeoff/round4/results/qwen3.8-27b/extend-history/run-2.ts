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
  let limit: number;
  if (options?.limit !== undefined) {
    if (!Number.isInteger(options.limit) || options.limit < 1) {
      throw new RangeError("limit must be an integer >= 1");
    }
    limit = options.limit;
  } else {
    limit = 100;
  }

  let state = initial;
  let reducing = false;
  const listeners = new Set<Listener>();
  const undoStack: S[] = [];
  const redoStack: S[] = [];
  const batchStack: S[] = [];

  function getState(): S {
    return state;
  }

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

    const prev = state;
    state = next;

    if (batchStack.length > 0) {
      return;
    }

    undoStack.push(prev);
    if (undoStack.length > limit) {
      undoStack.shift();
    }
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
    if (undoStack.length > limit) {
      undoStack.shift();
    }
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
    const startState = state;
    batchStack.push(startState);
    try {
      fn();
    } catch (err) {
      batchStack.pop();
      state = startState;
      throw err;
    }
    batchStack.pop();
    if (batchStack.length === 0) {
      if (!Object.is(state, startState)) {
        undoStack.push(startState);
        if (undoStack.length > limit) {
          undoStack.shift();
        }
        redoStack.length = 0;
        notify();
      }
    }
  }

  function subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return { getState, dispatch, subscribe, undo, redo, canUndo, canRedo, batch };
}
