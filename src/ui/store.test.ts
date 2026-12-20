import { expect, test } from "bun:test";
import type { JsonObject } from "../core/types";
import type { Action, History } from "./store";
import { emptyHistory, reduce } from "./store";

const set = (name: string, key: string | null, at: number): Action => ({
  type: "edit",
  edit: (doc: JsonObject) => ({ ...doc, name }),
  key,
  at,
});
const run = (...actions: Action[]): History => actions.reduce(reduce, emptyHistory);

test("typing in one field within a second is a single undo step", () => {
  const typed = run(set("a", "name", 0), set("ab", "name", 300), set("abc", "name", 900));
  expect(typed.present).toEqual({ name: "abc" });
  expect(reduce(typed, { type: "undo" }).present).toEqual({});
});

test("a pause, another field, or a structural edit starts a new step", () => {
  const paused = run(set("a", "name", 0), set("ab", "name", 2000));
  expect(reduce(paused, { type: "undo" }).present).toEqual({ name: "a" });

  const other = run(set("a", "name", 0), set("b", "other", 100));
  expect(reduce(other, { type: "undo" }).present).toEqual({ name: "a" });

  const structural = run(set("a", null, 0), set("b", null, 100));
  expect(reduce(structural, { type: "undo" }).present).toEqual({ name: "a" });
});

test("undo and redo walk the steps, and a new edit drops the redo stack", () => {
  const two = run(set("a", null, 0), set("b", null, 10));
  const undone = reduce(two, { type: "undo" });
  expect(undone.present).toEqual({ name: "a" });
  expect(reduce(undone, { type: "redo" }).present).toEqual({ name: "b" });
  const branched = reduce(undone, set("c", null, 20));
  expect(reduce(branched, { type: "redo" })).toBe(branched);
  expect(reduce(emptyHistory, { type: "undo" })).toBe(emptyHistory);
});

test("an edit that changes nothing is not a step", () => {
  const same: Action = { type: "edit", edit: doc => doc, key: null, at: 0 };
  expect(reduce(emptyHistory, same)).toBe(emptyHistory);
});

test("typing right after an undo does not merge into the step before it", () => {
  const state = run(set("a", "name", 0), set("b", "other", 100), { type: "undo" }, set("ab", "name", 200));
  expect(reduce(state, { type: "undo" }).present).toEqual({ name: "a" });
});

test("opening a file clears the history and bumps the epoch", () => {
  const state = reduce(run(set("a", null, 0)), { type: "reset", doc: { name: "fresh" } });
  expect(state.present).toEqual({ name: "fresh" });
  expect(state.past).toEqual([]);
  expect(state.epoch).toBe(1);
});
