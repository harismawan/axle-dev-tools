// Reading and writing axle.yaml.
//
// Reading keeps `${VAR}` expressions as plain text (nothing is substituted) and drops comments.
// Writing produces a canonical file: schema field order, defaults omitted, text quoted.

import type { Node } from "yaml";
import {
  Document,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  Lexer,
  Pair,
  parseAllDocuments,
  Scalar,
  YAMLMap,
  YAMLSeq,
} from "yaml";
import { sameDuration } from "./duration";
import { hasEnvExpr } from "./env";
import type { View } from "./schema";
import { accepts, branchFor, propView, rootView, view } from "./schema";
import type { Json, JsonObject, Path } from "./types";
import { deepEqual, formatPath, isObject } from "./types";
import { kindName } from "./validate";

export type LoadResult = { ok: true; doc: JsonObject; comments: number } | { ok: false; errors: string[] };

/** The view of a child value, given the view of its parent. */
function childView(parent: View | undefined, value: Json, key: string | number): View | undefined {
  if (!parent) return undefined;
  switch (parent.kind) {
    case "struct":
      return typeof key === "string" ? propView(parent, key) : undefined;
    case "map":
      return parent.additional && view(parent.additional);
    case "list":
      return parent.items && view(parent.items);
    case "union":
      return childView(branchFor(parent, value), value, key);
    default:
      return undefined;
  }
}

/** True when the field holds text, so axle reads `123` or `true` there as the text "123" / "true". */
function readsAsText(target: View | undefined): boolean {
  if (!target) return false;
  if (target.kind === "union") return accepts(target, "string") && !accepts(target, "number");
  return target.kind === "string";
}

function countComments(text: string): number {
  let count = 0;
  for (const token of new Lexer().lex(text)) if (token.startsWith("#")) count += 1;
  return count;
}

function convert(node: unknown, target: View | undefined, path: Path, doc: Document, errors: string[]): Json {
  if (isAlias(node)) return convert(node.resolve(doc), target, path, doc, errors);

  if (isScalar(node)) {
    const value = node.value;
    const source = typeof node.source === "string" ? node.source : String(value);
    if (typeof value === "string" || value === null) return value;
    if (typeof value === "boolean") return readsAsText(target) ? source : value;
    if (typeof value === "number") {
      if (readsAsText(target) || !Number.isFinite(value)) return source;
      if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
        errors.push(`${formatPath(path)}: ${source} is too large for this editor to represent exactly`);
      }
      return value;
    }
    return source;
  }

  if (isSeq(node)) {
    const itemParent: Json = [];
    return node.items.map((item, index) =>
      convert(item, childView(target, itemParent, index), [...path, index], doc, errors),
    );
  }

  if (isMap(node)) {
    const out: JsonObject = {};
    for (const pair of node.items) {
      const keyNode = isAlias(pair.key) ? pair.key.resolve(doc) : pair.key;
      if (!isScalar(keyNode)) {
        errors.push(`${formatPath(path)}: keys must be plain text`);
        continue;
      }
      const key = typeof keyNode.source === "string" ? keyNode.source : String(keyNode.value);
      if (key === "__proto__") {
        errors.push(`${formatPath(path)}: '__proto__' cannot be used as a key`);
        continue;
      }
      out[key] = convert(pair.value, childView(target, out, key), [...path, key], doc, errors);
    }
    return out;
  }

  return null;
}

/** Parse the text of an axle.yaml file. */
export function loadYaml(text: string): LoadResult {
  const docs = parseAllDocuments(text, { version: "1.2", uniqueKeys: true });
  if (docs.length > 1) return { ok: false, errors: ["The file contains more than one YAML document"] };
  const doc = docs[0];
  const comments = countComments(text);
  if (!doc) return { ok: true, doc: {}, comments };
  if (doc.errors.length > 0) return { ok: false, errors: doc.errors.map(error => error.message) };
  if (doc.contents === null) return { ok: true, doc: {}, comments };

  const errors: string[] = [];
  const value = convert(doc.contents, rootView, [], doc, errors);
  if (!isObject(value)) {
    return { ok: false, errors: [`The top level of axle.yaml must be a mapping (key: value), not ${kindName(value)}`] };
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, doc: value, comments };
}

function equalsDefault(value: Json, target: View): boolean {
  const fallback = target.default ?? null;
  if (target.format === "axle-duration" && typeof value === "string" && typeof fallback === "string") {
    return sameDuration(value, fallback);
  }
  return deepEqual(value, fallback);
}

/** A field that can be left out of the file without changing what axle loads. */
function isRedundant(value: Json, target: View): boolean {
  if (target.hasDefault) return equalsDefault(value, target);
  // An always-present block such as `server` or `logging` with nothing left inside it.
  return target.kind === "struct" && !target.nullable && isObject(value) && Object.keys(value).length === 0;
}

function pruneValue(value: Json, target: View | undefined): Json {
  if (!target || value === null) return value;
  if (target.kind === "union") return pruneValue(value, branchFor(target, value));
  if (Array.isArray(value)) {
    return target.kind === "list"
      ? value.map((item, index) => pruneValue(item, childView(target, value, index)))
      : value;
  }
  if (!isObject(value)) return value;
  if (target.kind === "map") {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, pruneValue(child, childView(target, value, key))]),
    );
  }
  if (target.kind !== "struct") return value;

  const properties = target.properties ?? {};
  const out: JsonObject = {};
  for (const key of Object.keys(properties)) {
    if (!Object.hasOwn(value, key)) continue;
    const child = propView(target, key)!;
    const pruned = pruneValue(value[key]!, child);
    if (target.required.includes(key) || !isRedundant(pruned, child)) out[key] = pruned;
  }
  for (const [key, child] of Object.entries(value)) {
    if (!Object.hasOwn(properties, key)) out[key] = child;
  }
  return out;
}

/**
 * The document as it is written to disk: fields in schema order, and every field that equals
 * its default left out. Required fields, list items, and unknown fields are always kept.
 */
export function prune(doc: JsonObject): JsonObject {
  return pruneValue(doc, rootView) as JsonObject;
}

const NUMERIC = new Set(["integer", "number", "boolean"]);

function isShortScalarList(items: Json[]): boolean {
  if (items.length === 0 || items.length > 8) return false;
  let width = 0;
  for (const item of items) {
    if (item === null || typeof item === "object") return false;
    if (typeof item === "string" && (item.includes("${") || item.includes("\n"))) return false;
    width += String(item).length + 4;
  }
  return width <= 64;
}

function toNode(value: Json, target: View | undefined): Node {
  if (typeof value === "string") {
    const scalar = new Scalar(value);
    // Unquoted, so the substituted value is read as a number or boolean rather than as text.
    if (target && NUMERIC.has(target.kind) && hasEnvExpr(value)) scalar.type = Scalar.PLAIN;
    else if (value.includes("\n")) scalar.type = Scalar.BLOCK_LITERAL;
    else scalar.type = Scalar.QUOTE_DOUBLE;
    return scalar;
  }
  if (Array.isArray(value)) {
    const seq = new YAMLSeq();
    seq.items = value.map((item, index) => toNode(item, childView(target, value, index)));
    seq.flow = isShortScalarList(value);
    return seq;
  }
  if (isObject(value)) {
    const map = new YAMLMap();
    for (const [key, child] of Object.entries(value)) {
      map.items.push(new Pair(new Scalar(key), toNode(child, childView(target, value, key))));
    }
    return map;
  }
  return new Scalar(value);
}

/** The YAML text for a document. An empty config is an empty file. */
export function toYaml(doc: JsonObject): string {
  const pruned = prune(doc);
  if (Object.keys(pruned).length === 0) return "";
  return new Document(toNode(pruned, rootView)).toString({ lineWidth: 0, indent: 2, flowCollectionPadding: false });
}
