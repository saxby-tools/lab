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
  let batchDepth = 0;
  const listeners = new Set<Listener>();
  const undoStack: S[] = [];
  const redoStack: S[] = [];

  function getState(): S {
    return state;
  }

  function notify() {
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

    const prevState = state;
    state = next;

    if (batchDepth === 0) {
      undoStack.push(prevState);
      if (undoStack.length > limit) {
        undoStack.shift();
      }
      redoStack.length = 0;
      notify();
    }
  }

  function subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function canUndo(): boolean {
    return undoStack.length > 0;
  }

  function canRedo(): boolean {
    return redoStack.length > 0;
  }

  function undo(): boolean {
    if (batchDepth > 0) {
      throw new Error("Cannot call undo while a batch is running");
    }
    if (undoStack.length === 0) {
      return false;
    }

    const prevState = state;
    state = undoStack.pop()!;
    redoStack.push(prevState);

    notify();
    return true;
  }

  function redo(): boolean {
    if (batchDepth > 0) {
      throw new Error("Cannot call redo while a batch is running");
    }
    if (redoStack.length === 0) {
      return false;
    }

    const prevState = state;
    state = redoStack.pop()!;
    undoStack.push(prevState);
    if (undoStack.length > limit) {
      undoStack.shift();
    }

    notify();
    return true;
  }

  function batch(fn: () => void): void {
    const stateAtStart = state;
    batchDepth++;

    try {
      fn();
    } catch (e) {
      state = stateAtStart;
      batchDepth--;
      throw e;
    }

    batchDepth--;
    if (batchDepth === 0) {
      if (!Object.is(state, stateAtStart)) {
        undoStack.push(stateAtStart);
        if (undoStack.length > limit) {
          undoStack.shift();
        }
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
