// Checks a document against the axle schema: structure, types, enums, and single-field
// ranges. Cross-field rules are left to `axle check`.

import { MAX_DURATION, parseDuration } from "./duration";
import { hasPlaceholder, isFlowSafe, isPlainSafe } from "./placeholder";
import { isBlock, isRaw, isRawFlow, textOf } from "./raw";
import { isNonFinite, parseBoolean, parseInteger, parseNumber } from "./scalar";
import type { JsonKind, Kind, View } from "./schema";
import { accepts, branchFor, jsonKind, rootView, view } from "./schema";
import type { Json, JsonObject, Path } from "./types";
import { isObject } from "./types";

export interface Issue {
  path: Path;
  message: string;
  severity: "error" | "warning";
  /** For a "saving may change this value" warning: the value, so it can be accepted as shown. */
  accept?: string;
}

const EXPECTED: Record<Kind, string> = {
  struct: "an object",
  map: "an object",
  list: "a list",
  string: "text",
  integer: "a number",
  number: "a number",
  boolean: "true or false",
  union: "",
  any: "anything",
};

const GOT: Record<JsonKind, string> = {
  null: "nothing",
  boolean: "true/false",
  number: "a number",
  string: "text",
  list: "a list",
  object: "an object",
};

/** "a list", "text", ... for messages about what a value is. */
export function kindName(value: Json): string {
  return GOT[jsonKind(value)];
}

/** "a list", "text or an object", ... for messages about what a field accepts. */
export function expectedName(target: View): string {
  if (target.kind !== "union") return EXPECTED[target.kind];
  return (target.branches ?? []).map(branch => expectedName(view(branch))).join(" or ");
}

/** The schema marks a duration that must not be zero with this sentence (axle's tests keep it true). */
const NON_ZERO = "Must be greater than 0";

/** A PEM block that is fine to keep in the file (public key or certificate). */
function isPublicPem(text: string): boolean {
  return text.includes("-----BEGIN ") && !text.includes("PRIVATE KEY");
}

type Report = (message: string) => void;

function checkRange(value: number | bigint, target: View, error: Report) {
  if (target.minimum !== undefined && value < target.minimum) error(`Must be at least ${target.minimum}`);
  if (target.maximum !== undefined && value > target.maximum) error(`Must be at most ${target.maximum}`);
  if (target.exclusiveMinimum !== undefined && value <= target.exclusiveMinimum) {
    error(`Must be greater than ${target.exclusiveMinimum}`);
  }
}

/** An unquoted value that is kept exactly as written (see `raw.ts`). */
function isNullSpelling(text: string): boolean {
  return text === "~" || text === "null" || text === "Null" || text === "NULL";
}

function checkRaw(text: string, target: View, error: Report) {
  if (/^!![a-z]+ /.test(text)) {
    error(`The YAML tag ${text.split(" ")[0]} does not match this field, so axle rejects it. Remove the tag`);
    return;
  }
  if (!isPlainSafe(text)) {
    error(
      "Cannot be written without quotes as it is. Remove spaces at the ends, line breaks, and YAML punctuation outside the ${...}",
    );
    return;
  }
  // What an unquoted placeholder becomes is only known once the variable is set.
  if (hasPlaceholder(text)) return;
  if (isNullSpelling(text)) {
    if (!target.nullable) error("Written without quotes this means no value, which this field does not accept");
    return;
  }
  if (isNonFinite(text)) {
    error("Infinity and NaN are not accepted by axle");
    return;
  }
  switch (target.kind) {
    case "integer": {
      const integer = parseInteger(text);
      if (integer === 0n && text.startsWith("-")) {
        error("Write 0 without the minus sign");
        return;
      }
      if (integer === undefined) {
        error(parseNumber(text) === undefined ? "Expected a number, got text" : "Expected a whole number");
        return;
      }
      if (target.enum && !target.enum.includes(Number(integer))) error(`Must be one of: ${target.enum.join(", ")}`);
      checkRange(integer, target, error);
      return;
    }
    case "number": {
      const number = parseNumber(text);
      if (number === undefined) error("Expected a number, got text");
      else checkRange(number, target, error);
      return;
    }
    case "boolean":
      error(
        /^(yes|no|on|off|y|n)$/i.test(text) || parseBoolean(text.toLowerCase()) !== undefined
          ? "Expected true or false, exactly (axle does not accept yes, no, on or off)"
          : "Expected true or false, got text",
      );
      return;
    case "string":
    case "any":
      return;
    default:
      error(`Expected ${expectedName(target)}, got text`);
  }
}

/** Free-form JSON (a backend's `fallback`): anything goes, except values axle cannot load. */
function checkFreeForm(value: Json, path: Path, out: Issue[]) {
  if (typeof value === "string" && isRaw(value) && !isRawFlow(value) && !isPlainSafe(textOf(value))) {
    const tag = /^!![a-z]+ /.exec(textOf(value));
    const message = tag
      ? `The YAML tag ${tag[0].trim()} does not fit this value, so axle rejects it. Remove the tag`
      : "This value from the file can no longer be written as it was";
    out.push({ path, message, severity: "error" });
    return;
  }
  if (typeof value === "string") {
    if (isRaw(value) && isNonFinite(textOf(value))) {
      out.push({ path, message: "Infinity and NaN are not accepted by axle", severity: "error" });
    }
    const integer = isRaw(value) ? parseInteger(textOf(value)) : undefined;
    if (integer !== undefined && (integer > 18446744073709551615n || integer < -9223372036854775808n)) {
      out.push({ path, message: "Too large for axle (whole numbers must fit in 64 bits)", severity: "error" });
    }
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => checkFreeForm(item, [...path, index], out));
  } else if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) checkFreeForm(child, [...path, key], out);
  }
}

function check(value: Json, target: View, path: Path, out: Issue[]) {
  const error = (message: string, at: Path = path) => out.push({ path: at, message, severity: "error" });
  const warning = (message: string, at: Path = path) => out.push({ path: at, message, severity: "warning" });

  if (target.kind === "any") {
    checkFreeForm(value, path, out);
    return;
  }
  if (value === null) {
    if (!target.nullable) error("Cannot be empty (null)");
    return;
  }
  if (typeof value === "string" && isRawFlow(value)) {
    // A `[ ]` or `{ }` with a placeholder in it: its items are only known once axle substitutes.
    if (!isFlowSafe(textOf(value))) error("This list or block from the file can no longer be written as it was");
    else if (target.kind !== "list" && target.kind !== "map" && target.kind !== "struct" && target.kind !== "union") {
      error(`Expected ${expectedName(target)}, got a list or block`);
    }
    return;
  }
  if (typeof value === "string" && isRaw(value)) {
    checkRaw(textOf(value), target, error);
    return;
  }
  if (typeof value === "string" && isBlock(value)) {
    if (target.kind !== "string" && target.kind !== "union") error(`Expected ${expectedName(target)}, got text`);
    return;
  }
  if (target.kind === "union") {
    const branch = branchFor(target, value);
    if (branch) check(value, branch, path, out);
    else error(`Expected ${expectedName(target)}, got ${kindName(value)}`);
    return;
  }

  if (
    typeof value === "string" &&
    (target.kind === "integer" || target.kind === "number" || target.kind === "boolean")
  ) {
    const wanted = target.kind === "boolean" ? "true or false" : "a number";
    // Axle substitutes first and then reads `"5"`, which is text, not a number.
    if (hasPlaceholder(value))
      error(`Quoted, so axle reads text where it needs ${wanted}. Write the \${...} without quotes`);
    else error(`Expected ${wanted}, got text`);
    return;
  }
  if (!accepts(target, jsonKind(value))) {
    error(`Expected ${expectedName(target)}, got ${kindName(value)}`);
    return;
  }

  if (typeof value === "string") {
    const dynamic = hasPlaceholder(value);
    if (target.writeOnly && !dynamic && value.trim() !== "" && !isPublicPem(value)) {
      warning("Secret written in plain text. Prefer a ${VAR} placeholder");
    }
    if (dynamic) return;
    if (target.enum && !target.enum.includes(value)) error(`Must be one of: ${target.enum.join(", ")}`);
    if (target.format === "axle-duration") {
      const duration = parseDuration(value);
      if (duration === null) error("Not a valid duration (examples: 50ms, 3s, 1m 30s, 12h)");
      else if (duration > MAX_DURATION) error("Longer than the 365 days axle allows");
      else if (duration === 0n && target.description?.includes(NON_ZERO)) error("Must be greater than 0");
    }
    return;
  }

  if (typeof value === "number") {
    if (target.kind === "integer") {
      if (!Number.isInteger(value)) return void error("Expected a whole number");
      if (!Number.isSafeInteger(value)) return void error("Too large for this editor to represent exactly");
    }
    if (target.enum && !target.enum.includes(value)) error(`Must be one of: ${target.enum.join(", ")}`);
    checkRange(value, target, error);
    return;
  }

  if (Array.isArray(value)) {
    if (target.minItems !== undefined && value.length < target.minItems) {
      error(`Needs at least ${target.minItems} item${target.minItems === 1 ? "" : "s"}`);
    }
    if (target.maxItems !== undefined && value.length > target.maxItems) {
      error(`Can have at most ${target.maxItems} items`);
    }
    if (target.items) {
      const itemView = view(target.items);
      value.forEach((item, index) => check(item, itemView, [...path, index], out));
    }
    return;
  }

  if (!isObject(value)) return;

  if (target.kind === "map") {
    if (target.additional) {
      const valueView = view(target.additional);
      for (const [key, child] of Object.entries(value)) check(child, valueView, [...path, key], out);
    }
    return;
  }

  const properties = target.properties ?? {};
  for (const [key, node] of Object.entries(properties)) {
    const at = [...path, key];
    const isRequired = target.required.includes(key);
    if (!Object.hasOwn(value, key)) {
      if (isRequired) error("Required", at);
      continue;
    }
    const child = value[key]!;
    if (isRequired && child === "") warning("Required, but empty", at);
    check(child, view(node), at, out);
  }
  for (const key of Object.keys(value)) {
    if (Object.hasOwn(properties, key)) continue;
    if (isRaw(key) || hasPlaceholder(key)) {
      warning("The field name comes from a variable, so it cannot be checked here", [...path, key]);
    } else error("Unknown field", [...path, key]);
  }
}

/** Every problem in the document, in the order the fields appear in the schema. */
export function validate(doc: JsonObject): Issue[] {
  const out: Issue[] = [];
  check(doc, rootView, [], out);
  return out;
}
