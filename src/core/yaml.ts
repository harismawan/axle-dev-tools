// Reading and writing axle.yaml.
//
// Axle substitutes `${VAR}` placeholders in the raw text before it parses YAML, and its YAML
// reader decides what an unquoted value is from the type of the field it lands in. Both are
// reproduced here so that opening a file and saving it does not change what axle loads:
//
// - Placeholders are masked before parsing and put back afterwards (see `placeholder.ts`).
// - The file is parsed without YAML's own typing; `typePlain` then types each unquoted value
//   by the field's schema, the way axle does.
// - Unquoted values that cannot be held as plain data (an unquoted placeholder, an integer
//   beyond 2^53) are kept verbatim (see `raw.ts`).
//
// Writing produces a canonical file: schema field order, defaults omitted, text quoted,
// comments and anchors gone.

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
import type { Token } from "./placeholder";
import {
  blockToken,
  hasPlaceholder,
  hasReservedCharacters,
  interpolate,
  isFlowSafe,
  isPlainSafe,
  maskLogical,
  maskPlaceholders,
  restore,
  scanLogical,
  substitutionRefused,
  tokenText,
  unmask,
  variableNames,
  variableUses,
  verbatimToken,
} from "./placeholder";
import { asBlock, blockChomp, isBlock, isRaw, isRawFlow, raw, RESERVED, rawFlow, textOf } from "./raw";
import {
  isFloatLiteral,
  isNonFinite,
  isNullText,
  isSafeInteger,
  parseBoolean,
  parseInteger,
  parseNumber,
} from "./scalar";
import type { View } from "./schema";
import { accepts, branchFor, propView, rootView, view } from "./schema";
import type { Json, JsonObject, Path } from "./types";
import { deepEqual, formatPath, isObject } from "./types";
import { getIn } from "./edit";
import type { Risk } from "./risk";
import { kindName } from "./validate";

export type LoadResult =
  | {
      ok: true;
      doc: JsonObject;
      /** Comments in the file. They are not kept. */
      comments: number;
      /** Aliases and merge keys in the file. They are written out in full. */
      expanded: number;
      /**
       * Variables whose placeholder the editor cannot write back exactly, so that saving could
       * change what axle loads for some value of the variable. Empty when saving is safe.
       */
      risks: Risk[];
    }
  | { ok: false; errors: string[] };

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

// ---------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------

/** A problem that stops the file from being opened. */
class LoadError extends Error {}

/** More values than any real config has; stops alias "bombs" from exhausting memory. */
const MAX_VALUES = 1_000_000;

const TAG = "tag:yaml.org,2002:";
const TEXT_TAGS = new Set(["!", `${TAG}str`]);
const PLAIN_TAGS = new Set([`${TAG}int`, `${TAG}float`, `${TAG}bool`, `${TAG}null`]);
const UNSUPPORTED_TAGS = new Set([`${TAG}binary`, `${TAG}set`, `${TAG}omap`, `${TAG}pairs`, `${TAG}timestamp`]);

interface ReadContext {
  doc: Document;
  /** The masked text the document was parsed from. */
  text: string;
  tokens: Token[];
  errors: string[];
  remaining: number;
  /** Collections being read right now, to detect an alias that points at its own parent. */
  active: Set<unknown>;
  expanded: number;
}

/** Text after axle's substitution, for text without placeholders: every `$$` becomes `$`. */
function literalOf(logical: string): string {
  if (!logical.includes("$$")) return logical;
  let out = "";
  let last = 0;
  for (const span of scanLogical(logical)) {
    if (!span.escape) continue;
    out += `${logical.slice(last, span.start)}$`;
    last = span.end;
  }
  return out + logical.slice(last);
}

type PlainKind = "text" | "integer" | "number" | "boolean" | "any";

function plainKind(target: View | undefined): PlainKind {
  if (!target || target.kind === "any") return "any";
  if (target.kind === "integer" || target.kind === "number" || target.kind === "boolean") return target.kind;
  if (target.kind === "union") return accepts(target, "string") && !accepts(target, "number") ? "text" : "any";
  return "text";
}

/** The value axle reads from an unquoted scalar without placeholders, given the field it is in. */
function typePlain(logical: string, target: View | undefined): Json {
  const text = literalOf(logical);
  if (isNullText(text)) return null;
  switch (plainKind(target)) {
    case "text":
      return logical;
    case "boolean":
      return parseBoolean(text) ?? raw(logical);
    case "number":
      return parseNumber(text) ?? raw(logical);
    case "integer": {
      const integer = parseInteger(text);
      // `-0` is kept as written: axle rejects it where a count is expected.
      const exact = integer !== undefined && isSafeInteger(integer) && !(integer === 0n && text.startsWith("-"));
      return exact ? Number(integer) : raw(logical);
    }
    case "any": {
      const boolean = parseBoolean(text);
      if (boolean !== undefined) return boolean;
      const integer = parseInteger(text);
      if (integer !== undefined) return isSafeInteger(integer) ? Number(integer) : raw(logical);
      // Not a value axle can load; kept unquoted so it is reported rather than turned into text.
      if (isNonFinite(text)) return raw(logical);
      if (!isFloatLiteral(text)) return logical;
      // `1.0` is a float to axle; as a plain number it would be written back as the integer `1`.
      const number = Number(text);
      return Number.isFinite(number) && !Number.isInteger(number) ? number : raw(logical);
    }
  }
}

/** The source text of a node, as written (with tokens in place of placeholders). */
function sourceOf(node: { range?: [number, number, number] | null }, context: ReadContext): string {
  return node.range ? context.text.slice(node.range[0], node.range[1]) : "";
}

const TOKEN_TEXT = /\uE000[0-9a-z]+\uE001/g;

/**
 * Refuse a scalar whose decoded text holds reserved characters that are not placeholder tokens
 * written literally in the file (they would arrive through an escape such as `\uE000`).
 */
function checkReserved(node: Scalar, path: Path, context: ReadContext, what: string) {
  const value = String(node.value);
  if (!RESERVED.test(value)) return;
  const literal = new Set(sourceOf(node, context).match(TOKEN_TEXT) ?? []);
  const rest = value.replace(TOKEN_TEXT, token => (literal.has(token) ? "" : token));
  if (RESERVED.test(rest)) {
    throw new LoadError(
      `${formatPath(path)}: ${what} contains characters this editor reserves for itself (U+E000 to U+E004)`,
    );
  }
}

function readScalar(node: Scalar, target: View | undefined, path: Path, context: ReadContext): Json {
  if (typeof node.value !== "string" || (node.tag && UNSUPPORTED_TAGS.has(node.tag))) {
    throw new LoadError(
      `${formatPath(path)}: the YAML tag ${node.tag ?? "on this value"} is not supported by this editor`,
    );
  }
  checkReserved(node, path, context, "the value");
  let quoted = node.type !== Scalar.PLAIN;
  if (node.tag && TEXT_TAGS.has(node.tag)) quoted = true;
  else if (node.tag && PLAIN_TAGS.has(node.tag)) {
    // `!!int 5` where axle wants text (or `!!float` where it wants a whole number) is rejected by
    // axle; keep the tag so the problem is reported instead of silently dropped.
    const kind = plainKind(target);
    // What axle (serde-saphyr) accepts for each kind of field, checked against axle by test:axle.
    const accepted: Record<PlainKind, string[]> = {
      text: ["null"],
      integer: ["int", "null"],
      number: ["float", "null"],
      boolean: ["bool", "null"],
      any: ["int", "float", "bool", "null"],
    };
    const conflicts = !accepted[kind].includes(node.tag.slice(TAG.length));
    if (conflicts) {
      const written = unmaskSource(sourceOf(node, context).trim(), context.tokens);
      return raw(`!!${node.tag.slice(TAG.length)} ${written}`);
    }
    quoted = false;
  }

  const logical = unmask(node.value, context.tokens);
  if (node.type === Scalar.BLOCK_LITERAL && hasPlaceholder(logical) && !node.tag) {
    // Axle pastes the variable's lines into the block; keep it a block so chomping still applies.
    const header = /^\|([1-9]?)([+-]?)/.exec(sourceOf(node, context).replace(/^\|[1-9]?([+-])[1-9]/, "|$1"));
    return asBlock(logical, header?.[2] ?? "");
  }
  if (quoted) return logical;
  // An unquoted placeholder: what it becomes depends on the variable, so it is kept as written.
  if (hasPlaceholder(logical)) return raw(logical);
  return typePlain(logical, target);
}

function resolveAlias(node: unknown, path: Path, context: ReadContext): unknown {
  if (!isAlias(node)) return node;
  context.expanded += 1;
  const resolved = node.resolve(context.doc);
  if (resolved === undefined) throw new LoadError(`${formatPath(path)}: the alias *${node.source} has no anchor`);
  return resolved;
}

function readKey(node: unknown, path: Path, context: ReadContext): { key: string; merge: boolean } {
  const resolved = resolveAlias(node, path, context);
  if (!isScalar(resolved) || typeof resolved.value !== "string") {
    throw new LoadError(`${formatPath(path)}: keys must be plain text`);
  }
  const plain = resolved.type === Scalar.PLAIN && !resolved.tag;
  if (plain && resolved.value === "<<") return { key: "<<", merge: true };
  checkReserved(resolved, path, context, "a key");
  const key = unmask(resolved.value, context.tokens);
  if (plain && isNullText(literalOf(key))) throw new LoadError(`${formatPath(path)}: a key cannot be empty or null`);
  if (key === "__proto__") throw new LoadError(`${formatPath(path)}: '__proto__' cannot be used as a key`);
  // An unquoted key with a placeholder is kept unquoted: quoting would keep spaces axle trims.
  return { key: plain && hasPlaceholder(key) ? raw(key) : key, merge: false };
}

function readMap(node: YAMLMap, target: View | undefined, path: Path, context: ReadContext): JsonObject {
  if (context.active.has(node)) throw new LoadError(`${formatPath(path)}: an alias refers to the block it is inside`);
  context.active.add(node);
  const pairs = node.items.map(pair => ({ ...readKey(pair.key, path, context), value: pair.value as unknown }));
  const explicit = new Set(pairs.filter(pair => !pair.merge).map(pair => pair.key));
  const out: JsonObject = {};

  for (const pair of pairs) {
    if (!pair.merge) {
      if (Object.hasOwn(out, pair.key)) {
        throw new LoadError(`${formatPath(path)}: the key ${textOf(pair.key)} appears twice`);
      }
      // The field a placeholder key stands for is unknown, so an unquoted value under it is kept
      // exactly as written: axle types it by whatever field the key turns out to be.
      if (isRaw(pair.key)) {
        out[pair.key] = readUnderDynamicKey(pair.value, [...path, pair.key], context);
        continue;
      }
      out[pair.key] = read(pair.value, childView(target, out, pair.key), [...path, pair.key], context);
      continue;
    }
    // `<<: *anchor` copies the anchor's keys in, without overriding keys written here.
    context.expanded += 1;
    const merged = resolveAlias(pair.value, path, context);
    const sources = isSeq(merged) ? merged.items.map(item => resolveAlias(item, path, context)) : [merged];
    for (const source of sources) {
      if (!isMap(source)) {
        throw new LoadError(`${formatPath(path)}: a merge key (<<) must refer to a mapping or a list of mappings`);
      }
      for (const [key, value] of Object.entries(readMap(source, target, path, context))) {
        if (!explicit.has(key) && !Object.hasOwn(out, key)) out[key] = value;
      }
    }
  }
  context.active.delete(node);
  return out;
}

function read(input: unknown, target: View | undefined, path: Path, context: ReadContext): Json {
  const node = resolveAlias(input, path, context);
  context.remaining -= 1;
  if (context.remaining < 0) {
    throw new LoadError("The file expands to more than a million values (check its anchors and aliases)");
  }
  if (node === null || node === undefined) return null;
  if (isScalar(node)) return readScalar(node, target, path, context);
  if ((isMap(node) || isSeq(node)) && node.flow && path.length > 0 && hasUnquotedPlaceholder(node, context)) {
    // Axle substitutes before it sees the list, so the variable decides how many items there are.
    // Kept as written when it can stand on its own: one line, no alias to an anchor elsewhere.
    const source = sourceOf(node, context);
    if (!/[\n\r]/.test(source) && !hasAlias(node)) return rawFlow(unmaskSource(source, context.tokens));
  }
  if (isMap(node)) return readMap(node, target, path, context);
  if (isSeq(node)) {
    if (context.active.has(node)) throw new LoadError(`${formatPath(path)}: an alias refers to the list it is inside`);
    context.active.add(node);
    const parent: Json = [];
    const items = node.items.map((item, index) =>
      read(item, childView(target, parent, index), [...path, index], context),
    );
    context.active.delete(node);
    return items;
  }
  throw new LoadError(`${formatPath(path)}: this YAML construct is not supported by this editor`);
}

function hasAlias(node: unknown): boolean {
  if (isAlias(node)) return true;
  if (isSeq(node)) return node.items.some(hasAlias);
  if (isMap(node)) return node.items.some(pair => hasAlias(pair.key) || hasAlias(pair.value));
  return false;
}

/** A value under a key that is itself a placeholder: unquoted scalars are kept verbatim. */
function readUnderDynamicKey(input: unknown, path: Path, context: ReadContext): Json {
  const node = resolveAlias(input, path, context);
  if (isScalar(node) && node.type === Scalar.PLAIN && !node.tag && typeof node.value === "string") {
    const logical = unmask(node.value, context.tokens);
    return isNullText(literalOf(logical)) ? null : raw(logical);
  }
  return read(node, undefined, path, context);
}

/** Whether a flow collection holds an unquoted placeholder anywhere inside it. */
function hasUnquotedPlaceholder(node: unknown, context: ReadContext): boolean {
  if (isScalar(node))
    return (
      node.type === Scalar.PLAIN && typeof node.value === "string" && hasPlaceholder(unmask(node.value, context.tokens))
    );
  if (isSeq(node)) return node.items.some(item => hasUnquotedPlaceholder(item, context));
  if (isMap(node))
    return node.items.some(
      pair => hasUnquotedPlaceholder(pair.key, context) || hasUnquotedPlaceholder(pair.value, context),
    );
  return false;
}

/** YAML source with the original placeholders put back, for a value written back verbatim. */
function unmaskSource(source: string, tokens: readonly Token[]): string {
  return source.replace(/\uE000([0-9a-z]+)\uE001/g, (match, id: string) => tokens[parseInt(id, 36)]?.raw ?? match);
}

function countComments(text: string): number {
  let count = 0;
  for (const token of new Lexer().lex(text)) if (token.startsWith("#")) count += 1;
  return count;
}

/** Parse the text of an axle.yaml file. Never throws. */
export function loadYaml(source: string): LoadResult {
  const result = readYaml(source, { literal: false });
  return result.ok ? { ...result, risks: savingRisks(source, result.doc) } : result;
}

/**
 * Read YAML into a document. With `literal`, the text has no placeholders (it is the result of
 * substitution): every `$` is literal and kept as written.
 */
function readYaml(source: string, options: { literal: boolean }): LoadResult {
  try {
    if (hasReservedCharacters(source)) {
      return { ok: false, errors: ["The file contains characters this editor reserves for itself (U+E000 to U+E004)"] };
    }
    const forbidden = /[\u007f-\u0084\u0086-\u009f\ufffe\uffff]/.exec(source);
    if (forbidden && !options.literal) {
      const line = source.slice(0, forbidden.index).split("\n").length;
      const code = forbidden[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0");
      return {
        ok: false,
        errors: [
          `Line ${line} contains the character U+${code}, which axle rejects anywhere in the file (even in a comment). Remove it, or write it as \\u${code} inside double quotes.`,
        ],
      };
    }
    const masked = options.literal ? { text: source, tokens: [] as Token[] } : maskPlaceholders(source);
    const docs = parseAllDocuments(masked.text, {
      version: "1.2",
      schema: "failsafe",
      // Several `<<:` merge keys in one mapping are allowed; any other repeated key is not.
      uniqueKeys: (a, b) =>
        isScalar(a) && isScalar(b) && a.value === b.value && !(a.type === Scalar.PLAIN && a.value === "<<" && !a.tag),
    });
    if (docs.length > 1) return { ok: false, errors: ["The file contains more than one YAML document"] };
    const doc = docs[0];
    const comments = countComments(masked.text);
    if (!doc) return { ok: true, doc: {}, comments, expanded: 0, risks: [] };
    if (doc.errors.length > 0) {
      return { ok: false, errors: doc.errors.map(error => restore(error.message, masked.tokens)) };
    }
    if (doc.contents === null) return { ok: true, doc: {}, comments, expanded: 0, risks: [] };

    const context: ReadContext = {
      doc,
      text: masked.text,
      tokens: masked.tokens,
      errors: [],
      remaining: MAX_VALUES,
      active: new Set(),
      expanded: 0,
    };
    const value = read(doc.contents, rootView, [], context);
    if (!isObject(value)) {
      return {
        ok: false,
        errors: [`The top level of axle.yaml must be a mapping (key: value), not ${kindName(value)}`],
      };
    }
    return { ok: true, doc: value, comments, expanded: context.expanded, risks: [] };
  } catch (error) {
    if (error instanceof LoadError) return { ok: false, errors: [error.message] };
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, errors: [`The file could not be read: ${detail}`] };
  }
}

// ---------------------------------------------------------------------------------------------
// Leaving out defaults
// ---------------------------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------------

const SIMPLE_KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function plain(text: string): Scalar {
  const scalar = new Scalar(text);
  scalar.type = Scalar.PLAIN;
  return scalar;
}

/** Characters axle's YAML reader rejects when they appear literally; written as escapes. */
const UNSAFE_LITERAL = /[\u007f-\u009f\ufffe\uffff]/g;

/** Mask placeholders, and route characters that must be escaped through tokens too. */
function maskText(logical: string, tokens: Token[]): string {
  const masked = maskLogical(logical, tokens);
  return masked.replace(UNSAFE_LITERAL, ch => {
    tokens.push({ raw: ch, context: "double", logical: ch });
    return tokenText(tokens.length - 1);
  });
}

function quotedText(logical: string, tokens: Token[]): Scalar {
  const scalar = new Scalar(maskText(logical, tokens));
  // A block (`|`) keeps multi-line text readable. Not with a placeholder in it: axle would paste
  // the variable's lines into the block, where the result differs from the quoted text.
  const readable =
    logical.includes("\n") && !hasPlaceholder(logical) && !/[^\n\t\x20-\x7e\u00a1-\ud7ff\ue000-\ufffd]/.test(logical);
  scalar.type = readable ? Scalar.BLOCK_LITERAL : Scalar.QUOTE_DOUBLE;
  return scalar;
}

function keyNode(key: string, tokens: Token[]): Scalar {
  if (isRaw(key) && isPlainSafe(textOf(key))) return plain(verbatimToken(textOf(key), tokens));
  key = textOf(key);
  const simple = SIMPLE_KEY.test(key) && !isNullText(key) && parseBoolean(key) === undefined;
  if (simple) return plain(key);
  const scalar = new Scalar(maskText(key, tokens));
  scalar.type = Scalar.QUOTE_DOUBLE;
  return scalar;
}

function isShortScalarList(items: Json[]): boolean {
  if (items.length === 0 || items.length > 8) return false;
  let width = 0;
  for (const item of items) {
    if (item === null || typeof item === "object") return false;
    // Placeholders stay out of `[a, b]` lists, where a substituted comma would split the item.
    if (typeof item === "string" && (isRaw(item) || /[$\n\r]/.test(item))) return false;
    width += String(item).length + 4;
  }
  return width <= 64;
}

function toNode(value: Json, target: View | undefined, tokens: Token[]): Node {
  if (typeof value === "string") {
    if (isBlock(value)) {
      const text = textOf(value);
      return hasPlaceholder(text) ? plain(blockToken(text, blockChomp(value), tokens)) : quotedText(text, tokens);
    }
    if (isRawFlow(value) && isFlowSafe(textOf(value))) return plain(verbatimToken(textOf(value), tokens));
    if (!isRaw(value)) return quotedText(value, tokens);
    const text = textOf(value);
    // Written exactly as it is. If that would not be one plain YAML value, quoting is the
    // closest safe form (the Problems list reports it).
    return isPlainSafe(text) ? plain(verbatimToken(text, tokens)) : quotedText(text, tokens);
  }
  if (Array.isArray(value)) {
    const seq = new YAMLSeq();
    seq.items = value.map((item, index) => toNode(item, childView(target, value, index), tokens));
    seq.flow = value.length === 0 || isShortScalarList(value);
    return seq;
  }
  if (isObject(value)) {
    const map = new YAMLMap();
    for (const [key, child] of Object.entries(value)) {
      map.items.push(new Pair(keyNode(key, tokens), toNode(child, childView(target, value, key), tokens)));
    }
    return map;
  }
  return plain(String(value));
}

/** The YAML text for a document. An empty config is an empty file. */
export function toYaml(doc: JsonObject): string {
  const pruned = prune(doc);
  if (Object.keys(pruned).length === 0) return "";
  const tokens: Token[] = [];
  const document = new Document(toNode(pruned, rootView, tokens), { version: "1.2", schema: "failsafe" });
  const text = document.toString({
    lineWidth: 0,
    indent: 2,
    flowCollectionPadding: false,
    // Keep double-quoted text on one line: a placeholder inside it must not be wrapped.
    doubleQuotedMinMultiLineLength: Number.MAX_SAFE_INTEGER,
  });
  return restore(text, tokens);
}

// ---------------------------------------------------------------------------------------------
// Free-form JSON values (a backend's static `fallback`)
// ---------------------------------------------------------------------------------------------

/** A JSON number literal for a kept-verbatim number, or `undefined` if the text is not a number. */
function jsonNumber(text: string): string | undefined {
  const integer = parseInteger(text);
  if (integer !== undefined) return integer.toString();
  const number = parseNumber(text);
  if (number === undefined) return undefined;
  const digits = String(number);
  return /[.e]/.test(digits) ? digits : `${digits}.0`;
}

/** True when the value holds an unquoted placeholder, which JSON text cannot express. */
export function hasRawPlaceholder(value: Json): boolean {
  if (typeof value === "string") return isRaw(value) && jsonNumber(literalOf(textOf(value))) === undefined;
  if (Array.isArray(value)) return value.some(hasRawPlaceholder);
  return isObject(value) && Object.values(value).some(hasRawPlaceholder);
}

/** Pretty-printed JSON. Numbers kept verbatim (`1.0`, integers beyond 2^53) are printed as numbers. */
export function toJsonText(value: Json, indent = ""): string {
  if (typeof value === "string") {
    if (isRaw(value)) return jsonNumber(literalOf(textOf(value))) ?? JSON.stringify(textOf(value));
    return JSON.stringify(value);
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[\n${value.map(item => inner + toJsonText(item, inner)).join(",\n")}\n${indent}]`;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return "{}";
  return `{\n${entries.map(([key, child]) => `${inner}${JSON.stringify(key)}: ${toJsonText(child, inner)}`).join(",\n")}\n${indent}}`;
}

/** Parse JSON text, keeping numbers a JavaScript number would change. Throws on invalid JSON. */
export function fromJsonText(text: string): Json {
  // The third reviver argument (the literal's source text) is missing in older browsers; numbers
  // are then read the ordinary way.
  const reviver = (_key: string, value: unknown, context?: { source?: string }): unknown => {
    const source = context?.source;
    if (typeof value === "number" && !Number.isFinite(value))
      throw new SyntaxError(`${source ?? "number"} is out of range`);
    if (typeof value === "string" && RESERVED.test(value)) throw new SyntaxError("contains reserved characters");
    if (typeof value !== "number" || source === undefined) return value;
    const integerLiteral = /^-?\d+$/.test(source);
    if (integerLiteral ? !Number.isSafeInteger(value) : Number.isInteger(value)) return raw(source);
    return value;
  };
  const parsed = JSON.parse(text, reviver as (key: string, value: unknown) => unknown) as Json;
  const clean = (value: Json): Json => {
    if (Array.isArray(value)) return value.map(clean);
    if (!isObject(value)) return value;
    const out: JsonObject = {};
    for (const [key, child] of Object.entries(value)) {
      if (RESERVED.test(key)) throw new SyntaxError("contains reserved characters");
      if (key !== "__proto__") out[key] = clean(child);
    }
    return out;
  };
  return clean(parsed);
}

// ---------------------------------------------------------------------------------------------
// Does saving keep the meaning?
// ---------------------------------------------------------------------------------------------

/**
 * Environment values that tend to expose differences: unset, empty, plain text, numbers and
 * booleans, and text with spaces, YAML punctuation, quotes, backslashes, and line breaks.
 */
const PROBES: (string | undefined)[] = [
  undefined,
  "x",
  "5",
  "true",
  "null",
  " lead",
  "trail ",
  "a b",
  "a #b",
  "k: v",
  "*star",
  "x,y",
  'say "hi"',
  "it's",
  "back\\slash",
  // A backslash escape that is valid inside YAML double quotes, so a value pasted unescaped is seen.
  "a\\nb",
  "line\nbreak",
  "end\n",
];

function sortKeys(value: Json): Json {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map(key => [key, sortKeys(value[key]!)]),
  );
}

/** What axle would load once substituted, or `null` if axle would refuse the file. */
interface Meaning {
  text: string;
  value: Json;
}

/**
 * What axle would load once the variables are substituted. Without placeholders the editor reads
 * a file the way axle does (that is what `bun run test:axle` checks), so its reading stands in for
 * axle's here. The substituted text is read as literal text: a `${...}` that a `$$` produced is
 * not a placeholder any more.
 */
function meaning(source: string, lookup: (name: string) => string | undefined): Meaning | null {
  const substituted = interpolate(source, lookup);
  if (!substituted.ok) return null;
  const read = readYaml(substituted.text, { literal: true });
  if (!read.ok) return null;
  const value = sortKeys(prune(read.doc));
  return { text: JSON.stringify(value), value };
}

/** Paths (in the documents being compared) where `a` and `b` differ, at most `limit` of them. */
function differences(a: Json | undefined, b: Json | undefined, path: Path = [], out: Path[] = [], limit = 20): Path[] {
  if (out.length >= limit || JSON.stringify(a) === JSON.stringify(b)) return out;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let index = 0; index < Math.max(a.length, b.length); index++)
      differences(a[index], b[index], [...path, index], out, limit);
    return out;
  }
  if (isObject(a) && isObject(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
      differences(a[key], b[key], [...path, key], out, limit);
    return out;
  }
  out.push(path);
  return out;
}

/**
 * The stored values in `doc` at or under the place `path` points to. The path comes from a
 * substituted reading, so it may run past the end of the document (an extra list item) or through
 * a key that is a placeholder; it is shortened until it lands on something.
 */
function valuesAt(doc: JsonObject, path: Path): string[] {
  for (let length = path.length; length > 0; length--) {
    const node = getIn(doc, path.slice(0, length));
    if (node === undefined) continue;
    const found: string[] = [];
    const collect = (value: Json) => {
      if (typeof value === "string") found.push(value);
      else if (Array.isArray(value)) value.forEach(collect);
      else if (isObject(value)) {
        for (const [key, child] of Object.entries(value)) {
          if (key.includes("$") || isRaw(key)) found.push(key);
          collect(child);
        }
      }
    };
    collect(node);
    return found;
  }
  return [];
}

/**
 * Compare the opened file with what the editor would write, with variables set to probe values
 * while the others keep distinct ordinary values. Returns the variables whose placeholder cannot
 * be written back exactly; empty when saving is safe.
 *
 * - A probe that axle would refuse in the opened file is skipped for that variable: the file does
 *   not work with that value anyway, so writing it differently cannot break a working deployment.
 * - A variable none of whose probes could be compared is reported, so the user is never told a
 *   file is safe when it was not checked.
 * - For speed, variables are probed in groups and split only when a group differs or cannot be
 *   read; values the quoting cannot hold are ruled out without reading the file at all. A group is
 *   only cleared when it was read and agreed, so a variable that makes the file fail cannot hide
 *   what another one does.
 */
export function savingRisks(source: string, doc: JsonObject): Risk[] {
  const names = variableNames(source);
  if (names.length === 0) return [];
  let output: string;
  try {
    output = toYaml(doc);
  } catch {
    return names.map(name => ({ name, values: [] }));
  }
  // Distinct ordinary values, so two placeholder keys never collide by accident.
  const neutral = new Map(names.map((name, index) => [name, `v${index + 1}`]));
  const uses = variableUses(source);

  const risky = new Set<string>();
  const compared = new Set<string>();
  /** For each risky variable, the stored values where the two readings differed. */
  const places = new Map<string, Set<string>>();
  const record = (names: string[], before: Meaning, after: Meaning | null) => {
    const paths = after === null ? [[]] : differences(before.value, after.value);
    const found = paths.flatMap(path => valuesAt(doc, path));
    for (const name of names) {
      const set = places.get(name) ?? new Set<string>();
      found.forEach(value => set.add(value));
      places.set(name, set);
    }
  };

  /** Probe `group` with `probe`; the rest keep their ordinary values. */
  const check = (group: string[], probe: string | undefined) => {
    if (group.length === 0) return;
    const chosen = new Set(group);
    const lookup = (name: string) => (chosen.has(name) ? probe : neutral.get(name));
    const before = meaning(source, lookup);
    const after = before === null ? null : meaning(output, lookup);
    if (before !== null && after !== null && before.text === after.text) {
      group.forEach(name => compared.add(name));
      return;
    }
    if (group.length === 1) {
      // Unreadable with this value: axle refuses the opened file, so nothing to protect.
      if (before === null) return;
      compared.add(group[0]!);
      risky.add(group[0]!);
      record(group, before, after);
      return;
    }
    const half = Math.ceil(group.length / 2);
    const risksBefore = risky.size;
    check(group.slice(0, half), probe);
    check(group.slice(half), probe);
    // The group differs, but no variable on its own does: they only differ together.
    if (before !== null && risky.size === risksBefore) {
      group.forEach(name => risky.add(name));
      record(group, before, after);
    }
  };

  for (const probe of PROBES) {
    check(
      names.filter(name => !risky.has(name) && !substitutionRefused(uses.get(name) ?? [], probe)),
      probe,
    );
  }
  for (const name of names) if (!compared.has(name)) risky.add(name);
  // A variable that was never compared has no place; its warning covers the whole file.
  return names.filter(name => risky.has(name)).map(name => ({ name, values: [...(places.get(name) ?? [])] }));
}
