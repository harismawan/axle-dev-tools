import { expect, test } from "bun:test";
import { isFloatLiteral, isNonFinite, isNullText, parseBoolean, parseInteger, parseNumber } from "./scalar";

// Each expectation below was observed from axle itself (see axle-check/).

test("null spellings", () => {
  for (const text of ["", "~", "null", "Null", "NULL"]) expect(isNullText(text)).toBe(true);
  for (const text of ["nUll", "none", "nil", " "]) expect(isNullText(text)).toBe(false);
});

test("booleans are true/false only", () => {
  expect(["true", "True", "TRUE"].map(parseBoolean)).toEqual([true, true, true]);
  expect(["false", "False", "FALSE"].map(parseBoolean)).toEqual([false, false, false]);
  for (const text of ["yes", "no", "on", "off", "y", "1", "tRue"]) expect(parseBoolean(text)).toBeUndefined();
});

test("integers: decimal, based, and underscores between digits", () => {
  const ok: [string, bigint][] = [
    ["0", 0n],
    ["+0", 0n],
    ["5", 5n],
    ["+5", 5n],
    ["-5", -5n],
    ["1_000", 1000n],
    ["10_00", 1000n],
    ["1_000_000", 1000000n],
    ["0x1F", 31n],
    ["0X1F", 31n],
    ["0x1_F", 31n],
    ["0b101", 5n],
    ["0B11", 3n],
    ["0b1_0", 2n],
    ["0o17", 15n],
    ["0O7", 7n],
    ["0o1_7", 15n],
    ["-0x10", -16n],
    ["+0x10", 16n],
    ["18446744073709551615", 18446744073709551615n],
  ];
  for (const [text, value] of ok) expect(parseInteger(text)).toBe(value);
  for (const text of [
    "010",
    "00",
    "0_1",
    "0_0",
    "1__0",
    "_1",
    "1_",
    "0x_1F",
    "0b",
    "0x",
    "0b2",
    "0b_1",
    "1e3",
    "1.0",
    "1,000",
    "",
  ]) {
    expect(parseInteger(text)).toBeUndefined();
  }
});

test("numbers: integers plus decimal floats, finite only", () => {
  const ok: [string, number][] = [
    ["5", 5],
    ["1_000", 1000],
    ["0x10", 16],
    ["0b101", 5],
    [".5", 0.5],
    ["-.5", -0.5],
    ["+1.5", 1.5],
    ["1.", 1],
    ["1e3", 1000],
    ["1.5e3", 1500],
    ["010", 10],
    ["1e-7", 1e-7],
    ["1e+20", 1e20],
  ];
  for (const [text, value] of ok) expect(parseNumber(text)).toBe(value);
  for (const text of [
    "1_0.5",
    "1_0e1",
    ".inf",
    "-.inf",
    ".nan",
    "inf",
    "nan",
    "Infinity",
    "1e400",
    "abc",
    "",
    "--1",
    "+",
    ".",
  ]) {
    expect(parseNumber(text)).toBeUndefined();
  }
});

test("float literals are told apart from integer literals", () => {
  for (const text of ["1.0", "1.", "1e3", "010", ".5", "0.0"]) expect(isFloatLiteral(text)).toBe(true);
  for (const text of ["1", "0x10", "1_000", "abc", ".inf"]) expect(isFloatLiteral(text)).toBe(false);
});

test("non-finite spellings", () => {
  for (const text of [".inf", "-.inf", "+.inf", ".Inf", ".INF", ".nan", ".NaN", ".NAN", "1e400", "-1e400"]) {
    expect(isNonFinite(text)).toBe(true);
  }
  for (const text of ["inf", "nan", "Infinity", "1e300", "0", "x"]) expect(isNonFinite(text)).toBe(false);
});
