import { expect, test } from "bun:test";
import { parseNumberInput } from "./scalars";

test("typed numbers become numbers", () => {
  expect(parseNumberInput("5000")).toBe(5000);
  expect(parseNumberInput(" 0.25 ")).toBe(0.25);
  expect(parseNumberInput("-1")).toBe(-1);
  expect(parseNumberInput("1e3")).toBe(1000);
});

test("clearing the field removes the value", () => {
  expect(parseNumberInput("")).toBeUndefined();
  expect(parseNumberInput("   ")).toBeUndefined();
});

test("anything else stays text so it can be flagged or used as ${VAR}", () => {
  expect(parseNumberInput("${RATE:-100}")).toBe("${RATE:-100}");
  expect(parseNumberInput("lots")).toBe("lots");
  expect(parseNumberInput("0x10")).toBe("0x10");
  expect(parseNumberInput("1.")).toBe("1.");
  expect(parseNumberInput("Infinity")).toBe("Infinity");
});
