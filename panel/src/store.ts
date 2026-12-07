import { useEffect, useState } from "preact/hooks";
import { initialState, reducer, type Action, type PanelState } from "./state.ts";

/** A minimal synchronous store around `reducer`, so effects always read the current state. */
export interface Store {
	getState(): PanelState;
	dispatch(action: Action): void;
	subscribe(listener: () => void): () => void;
}

export function createStore(state: PanelState = initialState): Store {
	const listeners = new Set<() => void>();
	return {
		getState: () => state,
		dispatch(action) {
			const next = reducer(state, action);
			if (next === state) return;
			state = next;
			for (const listener of listeners) listener();
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

export function useStore(store: Store): PanelState {
	const [state, setState] = useState(store.getState());
	useEffect(() => {
		setState(store.getState());
		return store.subscribe(() => setState(store.getState()));
	}, [store]);
	return state;
}
