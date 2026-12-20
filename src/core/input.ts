// What the user types into a form control, as the value to store.

import { hasPlaceholder } from "./placeholder";
import { asBlock, raw, stripReserved } from "./raw";
import { parseBoolean, parseNumber } from "./scalar";
import type { Json } from "./types";

/**
 * Text typed into a number field. A number is stored as a number. Anything else is stored
 * unquoted and verbatim: a `${VAR}` works that way, and a typo is reported as a problem.
 * `whole` is true for fields that only take whole numbers.
 */
export function numberInput(typed: string, whole: boolean): Json | undefined {
  const text = stripReserved(typed);
  if (text.trim() === "") return undefined;
  const number = hasPlaceholder(text) ? undefined : parseNumber(text.trim());
  if (number === undefined) return raw(text);
  // A whole number too large for JavaScript is kept as its digits so none are lost.
  return whole && Number.isInteger(number) && !Number.isSafeInteger(number) ? raw(text.trim()) : number;
}

/** Text typed into an on/off field in place of the switch: a `${VAR}`, stored unquoted. */
export function booleanInput(typed: string): Json | undefined {
  const text = stripReserved(typed);
  if (text.trim() === "") return undefined;
  return parseBoolean(text.trim()) ?? raw(text);
}

/** Text typed into a text field, stored quoted unless `unquoted` is chosen. */
export function textInput(typed: string, unquoted: boolean): string {
  const text = stripReserved(typed);
  return unquoted ? raw(text) : text;
}

/**
 * Text that was a `|` block in the file stays a block while it is edited. The chomping indicator
 * follows the text, so the block reads back exactly as typed: `|-` with no line break at the end,
 * `|` with one, `|+` with more.
 */
export function blockInput(typed: string): string {
  const text = stripReserved(typed).replace(/\r\n?/g, "\n");
  const trailing = /\n*$/.exec(text)![0].length;
  return asBlock(text, trailing === 0 ? "-" : trailing === 1 ? "" : "+", true);
}
