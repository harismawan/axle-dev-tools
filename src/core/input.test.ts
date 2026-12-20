import { expect, test } from "bun:test";
import { blockInput, booleanInput, numberInput, textInput } from "./input";
import { asBlock } from "./raw";
import { raw } from "./raw";

test("typed numbers become numbers", () => {
  expect(numberInput("5000", true)).toBe(5000);
  expect(numberInput(" 0.25 ", false)).toBe(0.25);
  expect(numberInput("1e3", false)).toBe(1000);
  expect(numberInput("1_000", true)).toBe(1000);
  expect(numberInput("0x10", true)).toBe(16);
  expect(numberInput("1e20", false)).toBe(1e20);
  // Reported as "Expected a whole number" rather than rounded.
  expect(numberInput("1.5", true)).toBe(1.5);
});

test("clearing a number field removes the value", () => {
  expect(numberInput("", true)).toBeUndefined();
  expect(numberInput("   ", false)).toBeUndefined();
});

test("anything else typed into a number field is kept unquoted, as typed", () => {
  expect(numberInput("${RATE:-100}", false)).toBe(raw("${RATE:-100}"));
  expect(numberInput("lots", true)).toBe(raw("lots"));
  // Kept with its spaces so the problem can be reported instead of silently changed.
  expect(numberInput("${A} ", true)).toBe(raw("${A} "));
  expect(numberInput("99999999999999999999", true)).toBe(raw("99999999999999999999"));
});

test("on/off fields", () => {
  expect(booleanInput("true")).toBe(true);
  expect(booleanInput("FALSE")).toBe(false);
  expect(booleanInput("${ON:-true}")).toBe(raw("${ON:-true}"));
  expect(booleanInput("")).toBeUndefined();
});

test("text fields, quoted or not, never keep the editor's reserved characters", () => {
  expect(textInput("${HOST}", false)).toBe("${HOST}");
  expect(textInput("${HOST}", true)).toBe(raw("${HOST}"));
  expect(textInput("a\uE000b\uE002", false)).toBe("ab");
});

test("text typed into a block field reads back exactly as typed", () => {
  expect(blockInput("a ${X}")).toBe(asBlock("a ${X}", "-", true));
  expect(blockInput("a ${X}\n")).toBe(asBlock("a ${X}\n", "", true));
  expect(blockInput("a ${X}\n\n")).toBe(asBlock("a ${X}\n\n", "+", true));
  expect(blockInput("a\r\nb ${X}")).toBe(asBlock("a\nb ${X}", "-", true));
});
