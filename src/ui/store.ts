import { useReducer } from "react";
import type { JsonObject } from "../core/types";

export interface History {
  past: JsonObject[];
  present: JsonObject;
  future: JsonObject[];
  /** What the last edit touched, so a burst of typing in one field is a single undo step. */
  lastKey: string | null;
  lastAt: number;
  /** Bumped whenever the document is replaced other than by a form edit. */
  epoch: number;
}

export type Action =
  | { type: "edit"; edit: (doc: JsonObject) => JsonObject; key: string | null; at: number }
  | { type: "undo" }
  | { type: "redo" }
  | { type: "reset"; doc: JsonObject };

const MAX_STEPS = 200;
const BURST_MS = 1000;

export function reduce(state: History, action: Action): History {
  switch (action.type) {
    case "edit": {
      const next = action.edit(state.present);
      if (next === state.present) return state;
      const sameBurst =
        action.key !== null &&
        action.key === state.lastKey &&
        action.at - state.lastAt < BURST_MS &&
        state.past.length > 0;
      return {
        ...state,
        past: sameBurst ? state.past : [...state.past, state.present].slice(-MAX_STEPS),
        present: next,
        future: [],
        lastKey: action.key,
        lastAt: action.at,
      };
    }
    case "undo": {
      const previous = state.past.at(-1);
      if (!previous) return state;
      return {
        past: state.past.slice(0, -1),
        present: previous,
        future: [state.present, ...state.future],
        lastKey: null,
        lastAt: 0,
        epoch: state.epoch + 1,
      };
    }
    case "redo": {
      const [next, ...rest] = state.future;
      if (!next) return state;
      return {
        past: [...state.past, state.present],
        present: next,
        future: rest,
        lastKey: null,
        lastAt: 0,
        epoch: state.epoch + 1,
      };
    }
    case "reset":
      return { past: [], present: action.doc, future: [], lastKey: null, lastAt: 0, epoch: state.epoch + 1 };
  }
}

export const emptyHistory: History = { past: [], present: {}, future: [], lastKey: null, lastAt: 0, epoch: 0 };

export function useHistory() {
  const [state, dispatch] = useReducer(reduce, emptyHistory);
  return {
    doc: state.present,
    epoch: state.epoch,
    canUndo: state.past.length > 0,
    canRedo: state.future.length > 0,
    edit: (edit: (doc: JsonObject) => JsonObject, key: string | null = null) =>
      dispatch({ type: "edit", edit, key, at: Date.now() }),
    undo: () => dispatch({ type: "undo" }),
    redo: () => dispatch({ type: "redo" }),
    reset: (doc: JsonObject) => dispatch({ type: "reset", doc }),
  };
}
