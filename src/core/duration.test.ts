import { expect, test } from "bun:test";
import { parseDuration, sameDuration } from "./duration";

test("parses the units axle accepts", () => {
  expect(parseDuration("50ms")).toBe(50_000_000n);
  expect(parseDuration("3s")).toBe(3_000_000_000n);
  expect(parseDuration("1m 30s")).toBe(90_000_000_000n);
  expect(parseDuration("1h30m")).toBe(5_400_000_000_000n);
  expect(parseDuration("12h")).toBe(43_200_000_000_000n);
  expect(parseDuration(" 2 days ")).toBe(172_800_000_000_000n);
  expect(parseDuration("0s")).toBe(0n);
  expect(parseDuration("1M")).toBe(2_630_016_000_000_000n);
  expect(parseDuration("5us")).toBe(5_000n);
});

test("rejects what axle rejects", () => {
  for (const bad of ["", "   ", "3", "s", "3 parsecs", "1.5s", "-1s", "3s extra", "ms50"]) {
    expect(parseDuration(bad)).toBeNull();
  }
});

test("compares durations by length, not spelling", () => {
  expect(sameDuration("300s", "5m")).toBe(true);
  expect(sameDuration("3s", "3000ms")).toBe(true);
  expect(sameDuration("3s", "4s")).toBe(false);
  expect(sameDuration("3s", "soon")).toBe(false);
});
