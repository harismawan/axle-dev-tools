// Checks a document against the axle schema: structure, types, enums, and single-field
// ranges. Cross-field rules are left to `axle check`.

import { parseDuration } from "./duration";
import { hasEnvExpr } from "./env";
import type { JsonKind, Kind, View } from "./schema";
import { accepts, branchFor, jsonKind, rootView, view } from "./schema";
import type { Json, JsonObject, Path } from "./types";
import { isObject } from "./types";

export interface Issue {
  path: Path;
  message: string;
  severity: "error" | "warning";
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

const SCALAR_KINDS = new Set<Kind>(["string", "integer", "number", "boolean"]);

/** A PEM block that is fine to keep in the file (public key or certificate). */
function isPublicPem(text: string): boolean {
  return text.includes("-----BEGIN ") && !text.includes("PRIVATE KEY");
}

function check(value: Json, target: View, path: Path, out: Issue[]) {
  const error = (message: string, at: Path = path) => out.push({ path: at, message, severity: "error" });
  const warning = (message: string, at: Path = path) => out.push({ path: at, message, severity: "warning" });

  if (target.kind === "any") return;
  if (value === null) {
    if (!target.nullable) error("Cannot be empty (null)");
    return;
  }
  if (target.kind === "union") {
    const branch = branchFor(target, value);
    if (branch) check(value, branch, path, out);
    else error(`Expected ${expectedName(target)}, got ${kindName(value)}`);
    return;
  }

  // `${VAR}` is substituted before axle parses the file, so it may stand in for any scalar.
  const isExpr = typeof value === "string" && hasEnvExpr(value);
  if (isExpr && SCALAR_KINDS.has(target.kind) && target.kind !== "string") return;
  if (!accepts(target, jsonKind(value))) {
    error(`Expected ${expectedName(target)}, got ${kindName(value)}`);
    return;
  }

  if (typeof value === "string") {
    if (target.writeOnly && !isExpr && value.trim() !== "" && !isPublicPem(value)) {
      warning("Secret written in plain text. Prefer a ${VAR} placeholder");
    }
    if (isExpr) return;
    if (target.enum && !target.enum.includes(value)) error(`Must be one of: ${target.enum.join(", ")}`);
    if (target.format === "axle-duration" && parseDuration(value) === null) {
      error("Not a valid duration (examples: 50ms, 3s, 1m 30s, 12h)");
    }
    return;
  }

  if (typeof value === "number") {
    if (target.kind === "integer") {
      if (!Number.isInteger(value)) return void error("Expected a whole number");
      if (!Number.isSafeInteger(value)) return void error("Too large for this editor to represent exactly");
    }
    if (target.enum && !target.enum.includes(value)) error(`Must be one of: ${target.enum.join(", ")}`);
    if (target.minimum !== undefined && value < target.minimum) error(`Must be at least ${target.minimum}`);
    if (target.maximum !== undefined && value > target.maximum) error(`Must be at most ${target.maximum}`);
    if (target.exclusiveMinimum !== undefined && value <= target.exclusiveMinimum) {
      error(`Must be greater than ${target.exclusiveMinimum}`);
    }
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
    if (!Object.hasOwn(properties, key)) error("Unknown field", [...path, key]);
  }
}

/** Every problem in the document, in the order the fields appear in the schema. */
export function validate(doc: JsonObject): Issue[] {
  const out: Issue[] = [];
  check(doc, rootView, [], out);
  return out;
}
