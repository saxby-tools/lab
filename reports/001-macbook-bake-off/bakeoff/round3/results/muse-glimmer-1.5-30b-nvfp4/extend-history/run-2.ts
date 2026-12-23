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
  const rawLimit = options?.limit;
  const limit = rawLimit === undefined ? 100 : rawLimit;

  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError("limit must be an integer of 1 or more");
  }

  let state = initial;
  let reducing = false;
  let batchDepth = 0;

  const listeners = new Set<Listener>();
  const undoStack: S[] = [];
  const redoStack: S[] = [];

  function pushUndo(previousState: S): void {
    undoStack.push(previousState);
    while (undoStack.length > limit) {
      undoStack.shift();
    }
  }

  function notify(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function getState(): S {
    return state;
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

    const previousState = state;
    state = next;

    if (batchDepth > 0) {
      return;
    }

    pushUndo(previousState);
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
      throw new Error("Cannot undo during a batch");
    }

    if (undoStack.length === 0) {
      return false;
    }

    const previousState = undoStack.pop()!;
    redoStack.push(state);
    state = previousState;
    notify();
    return true;
  }

  function redo(): boolean {
    if (batchDepth > 0) {
      throw new Error("Cannot redo during a batch");
    }

    if (redoStack.length === 0) {
      return false;
    }

    const nextState = redoStack.pop()!;
    pushUndo(state);
    state = nextState;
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
    const outermost = batchDepth === 0;

    batchDepth++;

    try {
      fn();
    } catch (error) {
      batchDepth--;
      state = startState;
      throw error;
    }

    batchDepth--;

    if (!outermost) {
      return;
    }

    if (Object.is(state, startState)) {
      return;
    }

    pushUndo(startState);
    redoStack.length = 0;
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
