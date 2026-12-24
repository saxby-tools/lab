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
  let limit = 100;

  if (options?.limit !== undefined) {
    if (!Number.isInteger(options.limit) || options.limit < 1) {
      throw new RangeError("limit must be an integer of 1 or more");
    }
    limit = options.limit;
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

  function notifyListeners(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function pushUndo(previous: S): void {
    undoStack.push(previous);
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

    if (batchDepth > 0) {
      state = next;
      return;
    }

    pushUndo(state);
    redoStack.length = 0;
    state = next;
    notifyListeners();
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
      throw new Error("Cannot undo while batching");
    }

    if (undoStack.length === 0) {
      return false;
    }

    const previous = undoStack.pop()!;
    redoStack.push(state);
    state = previous;
    notifyListeners();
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
    notifyListeners();
    return true;
  }

  function batch(fn: () => void): void {
    const startState = state;
    batchDepth++;

    try {
      fn();
    } catch (error) {
      batchDepth--;
      state = startState;
      throw error;
    }

    batchDepth--;

    if (batchDepth > 0) {
      return;
    }

    if (Object.is(state, startState)) {
      return;
    }

    pushUndo(startState);
    redoStack.length = 0;
    notifyListeners();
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
