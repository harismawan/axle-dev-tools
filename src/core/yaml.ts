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
  visit,
  YAMLMap,
  YAMLSeq,
} from "yaml";
import { sameDuration } from "./duration";
import type { Token } from "./placeholder";
import {
  blockToken,
  hasPlaceholder,
  hasReservedCharacters,
  hasTokens,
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
import { asBlock, blockChomp, isBlock, isRaw, isRawFlow, isTypedBlock, raw, RESERVED, rawFlow, textOf } from "./raw";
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
import { deepEqual, formatPath, isObject, pathKey } from "./types";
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
      /** Internal: where the reader found constructs the detector must treat as risky. */
      structural?: string[];
      /** Internal: fields the reader knows it writes in a different shape than the file. */
      reshaped?: Path[];
    }
  | {
      ok: false;
      errors: string[];
      /** Internal: where in the text a YAML syntax error is, when that is known. */
      at?: number;
    };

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
  /** Places where the editor knows it cannot reproduce axle's reading for every value. */
  structural: Set<string>;
  /** Fields written in a different shape than the file (see `noteMovedValue`). */
  reshaped: Path[];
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
    const tag = node.tag.slice(TAG.length);
    const tagged = unmask(node.value, context.tokens);
    const content = literalOf(tagged);
    // The content must also be a valid value for the tag: axle rejects `!!int 5.0` or `!!null x`.
    let fits = true;
    if (!hasPlaceholder(tagged)) {
      if (tag === "int") fits = parseInteger(content) !== undefined;
      else if (tag === "float") fits = parseNumber(content) !== undefined;
      else if (tag === "bool") fits = parseBoolean(content) !== undefined;
      else if (tag === "null") fits = isNullText(content);
    }
    const conflicts = !accepted[kind].includes(tag) || !fits;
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

/** A placeholder in an anchor or alias name (`&${A}`, `*${A}`): which value is meant depends on it. */
function refusePlaceholderNames(doc: Document, tokens: readonly Token[]) {
  visit(doc, {
    Node(_key, node) {
      const name = isAlias(node) ? node.source : (node as { anchor?: string }).anchor;
      if (name !== undefined && hasTokens(name)) {
        const written = `${isAlias(node) ? "*" : "&"}${unmaskSource(name, tokens)}`;
        throw new LoadError(
          `The anchor or alias ${written} is built from a placeholder, which this editor does not support`,
        );
      }
    },
  });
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
  if (resolved.tag && !TEXT_TAGS.has(resolved.tag)) {
    throw new LoadError(`${formatPath(path)}: a key with the YAML tag ${resolved.tag} is not supported by this editor`);
  }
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
  const pairs = node.items.map(pair => ({
    ...readKey(pair.key, path, context),
    value: pair.value as unknown,
    node: pair,
  }));
  const explicit = new Set(pairs.filter(pair => !pair.merge).map(pair => pair.key));
  if (pairs.some(pair => pair.merge) && pairs.some(pair => !pair.merge && hasPlaceholder(textOf(pair.key)))) {
    // Whether a merged key or the placeholder key wins depends on the variable's value.
    context.structural.add(pathKey(path));
  }
  const out: JsonObject = {};

  for (const pair of pairs) {
    if (!pair.merge) {
      if (Object.hasOwn(out, pair.key)) {
        throw new LoadError(`${formatPath(path)}: the key ${textOf(pair.key)} appears twice`);
      }
      // The field a placeholder key stands for is unknown, so every unquoted value under it is kept
      // exactly as written: axle types it by whatever field the key turns out to be.
      if (hasPlaceholder(textOf(pair.key))) {
        // Under a map's key (a header name, say) the value's type does not depend on the key.
        const typed = target?.kind === "map" ? childView(target, out, pair.key) : undefined;
        if (plainKind(typed) === "any") noteMovedValue(pair.node, [...path, pair.key], context);
        out[pair.key] = readUnderDynamicKey(pair.value, [...path, pair.key], context);
        continue;
      }
      const child = childView(target, out, pair.key);
      if (plainKind(child) === "any") noteMovedValue(pair.node, [...path, pair.key], context);
      out[pair.key] = read(pair.value, child, [...path, pair.key], context);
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

/**
 * An unquoted placeholder written on the line after its key is written back on the key's line.
 * Where axle reads YAML structure from the value (free-form JSON, or under a placeholder key), a
 * variable set to `-` means a list on the next line but is rejected on the key's line.
 */
function noteMovedValue(pair: { key: unknown; value: unknown }, path: Path, context: ReadContext) {
  const { key, value } = pair as { key: { range?: [number, number, number] }; value: unknown };
  if (!isScalar(value) || value.type !== Scalar.PLAIN || value.tag || typeof value.value !== "string") return;
  if (!hasPlaceholder(unmask(value.value, context.tokens)) || !key?.range || !value.range) return;
  if (/[\n\r]/.test(context.text.slice(key.range[1], value.range[0]))) context.reshaped.push(path);
}

function hasAlias(node: unknown): boolean {
  if (isAlias(node)) return true;
  if (isSeq(node)) return node.items.some(hasAlias);
  if (isMap(node)) return node.items.some(pair => hasAlias(pair.key) || hasAlias(pair.value));
  return false;
}

/** A value under a key that is itself a placeholder: every unquoted scalar below is kept verbatim. */
function readUnderDynamicKey(input: unknown, path: Path, context: ReadContext): Json {
  const node = resolveAlias(input, path, context);
  context.remaining -= 1;
  if (context.remaining < 0) {
    throw new LoadError("The file expands to more than a million values (check its anchors and aliases)");
  }
  if (isScalar(node) && node.type === Scalar.PLAIN && !node.tag && typeof node.value === "string") {
    const logical = unmask(node.value, context.tokens);
    return isNullText(literalOf(logical)) ? null : raw(logical);
  }
  if (isSeq(node) && !(node.flow && hasUnquotedPlaceholder(node, context))) {
    if (context.active.has(node)) throw new LoadError(`${formatPath(path)}: an alias refers to the list it is inside`);
    context.active.add(node);
    const items = node.items.map((item, index) => readUnderDynamicKey(item, [...path, index], context));
    context.active.delete(node);
    return items;
  }
  if (isMap(node) && !(node.flow && hasUnquotedPlaceholder(node, context))) return readDynamicMap(node, path, context);
  return read(node, undefined, path, context);
}

/** A mapping under a placeholder key, merges included, with every unquoted value kept verbatim. */
function readDynamicMap(node: YAMLMap, path: Path, context: ReadContext): JsonObject {
  if (context.active.has(node)) throw new LoadError(`${formatPath(path)}: an alias refers to the block it is inside`);
  context.active.add(node);
  const pairs = node.items.map(pair => ({ ...readKey(pair.key, path, context), pair }));
  const explicit = new Set(pairs.filter(item => !item.merge).map(item => item.key));
  if (pairs.some(item => item.merge) && pairs.some(item => !item.merge && hasPlaceholder(textOf(item.key)))) {
    // Whether a merged key or the placeholder key wins depends on the variable's value.
    context.structural.add(pathKey(path));
  }
  const out: JsonObject = {};
  for (const { key, merge, pair } of pairs) {
    if (!merge) {
      if (Object.hasOwn(out, key)) throw new LoadError(`${formatPath(path)}: the key ${textOf(key)} appears twice`);
      noteMovedValue(pair, [...path, key], context);
      out[key] = readUnderDynamicKey(pair.value, [...path, key], context);
      continue;
    }
    // `<<: *anchor` copies the anchor's keys in, still keeping every value as written.
    context.expanded += 1;
    const merged = resolveAlias(pair.value, path, context);
    const sources = isSeq(merged) ? merged.items.map(item => resolveAlias(item, path, context)) : [merged];
    for (const source of sources) {
      if (!isMap(source)) {
        throw new LoadError(`${formatPath(path)}: a merge key (<<) must refer to a mapping or a list of mappings`);
      }
      for (const [mergedKey, value] of Object.entries(readDynamicMap(source, path, context))) {
        if (!explicit.has(mergedKey) && !Object.hasOwn(out, mergedKey)) out[mergedKey] = value;
      }
    }
  }
  context.active.delete(node);
  return out;
}

/** Whether the file may use an explicit key (`? key`); false positives (in quoted text) are fine. */
function hasExplicitKey(source: string): boolean {
  return /(^|[\s[{,])\?(\s|$)/m.test(maskPlaceholders(source).text);
}

/** Variables written as a whole unquoted key with no default, or an empty one (`${H}`, `${H:-}`). */
function wholeKeyPlaceholders(doc: Json): Set<string> {
  const found = new Set<string>();
  const visit = (value: Json) => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (isObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        const text = textOf(key);
        const spans = isRaw(key) ? scanLogical(text.trim()) : [];
        const span = spans[0];
        const whole = spans.length === 1 && span && !span.escape && span.start === 0 && span.end === text.trim().length;
        if (whole && (span.op === null || (span.op === ":-" && span.arg.trim() === ""))) found.add(span.name);
        visit(child);
      }
    }
  };
  visit(doc);
  return found;
}

/** For each variable that appears in mapping keys, the blocks (by path) whose keys use it. */
function variablesInKeys(doc: Json): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  const visit = (value: Json, path: Path) => {
    if (Array.isArray(value)) value.forEach((item, index) => visit(item, [...path, index]));
    else if (isObject(value)) {
      const block = pathKey(path);
      for (const [key, child] of Object.entries(value)) {
        for (const span of scanLogical(textOf(key))) {
          if (span.escape) continue;
          (found.get(span.name) ?? found.set(span.name, new Set()).get(span.name)!).add(block);
        }
        visit(child, [...path, key]);
      }
    }
  };
  visit(doc, []);
  return found;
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
  if (!result.ok) return result;
  const { structural = [], reshaped = [], ...rest } = result;
  return { ...rest, risks: savingRisks(source, rest.doc, structural, {}, reshaped) };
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
    const comments = options.literal ? 0 : countComments(masked.text);
    if (!doc) return { ok: true, doc: {}, comments, expanded: 0, risks: [] };
    if (doc.errors.length > 0) {
      return {
        ok: false,
        errors: doc.errors.map(error => restore(error.message, masked.tokens)),
        at: doc.errors[0]!.pos[0],
      };
    }
    if (doc.contents === null) return { ok: true, doc: {}, comments, expanded: 0, risks: [] };

    if (!options.literal) refusePlaceholderNames(doc, masked.tokens);
    const context: ReadContext = {
      doc,
      structural: new Set(),
      reshaped: [],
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
    return {
      ok: true,
      doc: value,
      comments,
      expanded: context.expanded,
      risks: [],
      structural: [...context.structural],
      reshaped: context.reshaped,
    };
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

/**
 * Whether a block holding `text` still reads as `text` once axle pastes in each placeholder's
 * default: the block's indentation is decided after substitution, so a default that starts with
 * spaces, or one that leaves a line blank or the block empty, changes it. (What a variable's own
 * value does to a block is what the checks on opening are for.)
 */
function blockKeepsDefaults(text: string): boolean {
  const spans = scanLogical(text);
  // A placeholder that runs over lines is not one inside a block: axle reads it as text.
  if (spans.some(span => text.slice(span.start, span.end).includes("\n"))) return false;
  const substitute = (unset: string) => {
    let out = "";
    let last = 0;
    for (const span of spans) {
      out += text.slice(last, span.start) + (span.escape ? "$" : span.op === ":-" ? span.arg : unset);
      last = span.end;
    }
    return out + text.slice(last);
  };
  const indented = (value: string) => /^[ \t]/.test(value.split("\n").find(line => line !== "") ?? "");
  const visible = (value: string) =>
    /\S/.test(value) && value.split("\n").every(line => line === "" || /\S/.test(line));
  // The chomping indicator is chosen from the line breaks at the end of the text as typed.
  const trailing = (value: string) => /\n*$/.exec(value)![0].length;
  // A variable with no default may be unset (nothing pasted) or set to something.
  return [substitute(""), substitute("x")].every(
    substituted =>
      visible(text) &&
      visible(substituted) &&
      indented(text) === indented(substituted) &&
      trailing(text) === trailing(substituted),
  );
}

/** Characters axle's YAML reader rejects when they appear literally; written as escapes. */
const UNSAFE_LITERAL = /[\u007f-\u009f\ufffe\uffff]/g;
const UNSAFE_LITERAL_TEST = /[\u007f-\u0084\u0086-\u009f\ufffe\uffff]/;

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
  // Every line needs something visible (or must be empty): a line of only spaces or tabs, and text
  // with nothing visible at all, do not survive a block's indentation rules.
  const visible = /\S/.test(logical) && logical.split("\n").every(line => line === "" || /\S/.test(line));
  const readable =
    visible &&
    logical.includes("\n") &&
    !hasPlaceholder(logical) &&
    !/[^\n\t\x20-\x7e\u00a1-\ud7ff\ue000-\ufffd]/.test(logical);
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
      // A block holds its text literally: characters axle rejects must be escaped, so they need
      // quotes; and a block with no visible content cannot keep its whitespace.
      // A block read from the file is written back as it was (what a variable can do to it is
      // checked when the file is opened); one typed into the form must also read as typed.
      const blockSafe =
        hasPlaceholder(text) && !UNSAFE_LITERAL_TEST.test(text) && (!isTypedBlock(value) || blockKeepsDefaults(text));
      return blockSafe ? plain(blockToken(text, blockChomp(value), tokens)) : quotedText(text, tokens);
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
  // A block's chomping (`|-`, `|+`) cannot be written in JSON either.
  if (typeof value === "string" && isBlock(value)) return true;
  if (typeof value === "string") return isRaw(value) && jsonNumber(literalOf(textOf(value))) === undefined;
  if (Array.isArray(value)) return value.some(hasRawPlaceholder);
  // An unquoted key (`${K}: 1`) cannot be written in JSON: quoting it would keep spaces axle trims.
  return isObject(value) && Object.entries(value).some(([key, child]) => isRaw(key) || hasRawPlaceholder(child));
}

/** Pretty-printed JSON. Numbers kept verbatim (`1.0`, integers beyond 2^53) are printed as numbers. */
export function toJsonText(value: Json, indent = ""): string {
  if (typeof value === "string") {
    if (isRaw(value)) return jsonNumber(literalOf(textOf(value))) ?? JSON.stringify(textOf(value));
    return JSON.stringify(textOf(value));
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[\n${value.map(item => inner + toJsonText(item, inner)).join(",\n")}\n${indent}]`;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return "{}";
  return `{\n${entries.map(([key, child]) => `${inner}${JSON.stringify(textOf(key))}: ${toJsonText(child, inner)}`).join(",\n")}\n${indent}}`;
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
  // A doubled quote: single-quoted YAML reads it as one quote, double-quoted YAML as two.
  "a''b",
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

/** How long opening a file may spend checking placeholders before reporting the rest unchecked. */
const TIME_BUDGET_MS = 1500;
/** How far the budget may grow for a large file. */
const MAX_BUDGET_MS = 6000;
/** Marks a risk that cannot be pinned to one field. */
const WHOLE_FILE = "\u0000whole-file";

/** What axle would load once substituted, or `null` if axle would refuse the file. */
interface Meaning {
  text: string;
  value: Json;
}
/** Text axle would refuse to read, with the variable pasted last before the YAML error, if any. */
interface Refused {
  refused: true;
  culprit?: string;
}
type Reading_ = Meaning | Refused;

/**
 * What axle would load once the variables are substituted. Without placeholders the editor reads
 * a file the way axle does (that is what `bun run test:axle` checks), so its reading stands in for
 * axle's here. The substituted text is read as literal text: a `${...}` that a `$$` produced is
 * not a placeholder any more.
 */
function meaning(
  source: string,
  lookup: (name: string) => string | undefined,
  cache?: Map<string, Meaning | number | null>,
): Reading_ {
  const substituted = interpolate(source, lookup);
  if (!substituted.ok) return { refused: true };
  let known = cache?.get(substituted.text);
  if (known === undefined) {
    const read = readYaml(substituted.text, { literal: true });
    if (read.ok) {
      const value = sortKeys(prune(read.doc));
      known = { text: JSON.stringify(value), value };
    } else {
      known = read.at ?? null;
    }
    cache?.set(substituted.text, known);
  }
  if (known !== null && typeof known === "object") return known;
  // The variable pasted last before the error is the likeliest cause (a guess: it only decides
  // how a group is split, never whether a variable is safe).
  const at = known;
  const before = at === null ? [] : substituted.pasted.filter(paste => paste.start <= at);
  return { refused: true, culprit: before.at(-1)?.name };
}

/** Paths (in the documents being compared) where `a` and `b` differ, at most `limit` of them. */
function differences(a: Json | undefined, b: Json | undefined, path: Path = [], out: Path[] = [], limit = 200): Path[] {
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
 * be written back exactly, with the values at the places that would read differently; empty when
 * saving is safe.
 *
 * - A probe that axle would refuse in the opened file is skipped for that variable: the file does
 *   not work with that value anyway, so writing it differently cannot break a working deployment.
 * - A variable none of whose probes could be compared, or one the time budget did not reach, is
 *   reported, so the user is never told a file is safe when it was not checked.
 * - Differences that already show with every variable at its ordinary value are subtracted, so a
 *   variable is only charged with the places it changes itself.
 * - For speed, variables are probed in groups, and each member of a group gets its own variant of
 *   the probe so placeholder keys built from different variables do not collide. A group is split
 *   only when it differs or cannot be read, and cleared only when it was read and agreed, so a
 *   variable that makes the file fail cannot hide what another one does.
 */
export function savingRisks(
  source: string,
  doc: JsonObject,
  structural: readonly string[] = [],
  limits: { ms?: number; checks?: number } = {},
  reshaped: readonly Path[] = [],
): Risk[] {
  const names = variableNames(source);
  if (names.length === 0) return [];
  let output: string;
  try {
    output = toYaml(doc);
  } catch {
    return names.map(name => ({ name, values: [] }));
  }
  const started = performance.now();
  let finished = true;
  let budget = limits.ms ?? TIME_BUDGET_MS;
  let checks = 0;
  const outOfTime = () => {
    checks += 1;
    if (performance.now() - started > budget || checks > (limits.checks ?? Infinity)) finished = false;
    return !finished;
  };

  // Distinct ordinary values, so two placeholder keys never collide by accident.
  const index = new Map(names.map((name, position) => [name, position + 1]));
  const neutral = (name: string) => `v${index.get(name)}`;
  const uses = variableUses(source);
  const keyBlocks = variablesInKeys(doc);
  const keyVariables = new Set(keyBlocks.keys());
  // A variable that is a whole unquoted key with nothing to fall back on (`${H}: v`): unset or
  // empty, the key is empty and axle refuses the file, whatever the other variables are. Those
  // probes can be skipped; they would only make every group unreadable.
  // Not after an explicit key (`? k`) with no value: an empty key line then becomes its value.
  const wholeKeyVariables = hasExplicitKey(source) ? new Set<string>() : wholeKeyPlaceholders(doc);
  /** Groups of key variables in which no two share a block. */
  const keyLayers = (candidates: string[]): string[][] => {
    const layers: { names: string[]; blocks: Set<string> }[] = [];
    for (const name of candidates) {
      const blocks = keyBlocks.get(name) ?? new Set<string>();
      let layer = layers.find(candidate => [...blocks].every(block => !candidate.blocks.has(block)));
      if (!layer) {
        layer = { names: [], blocks: new Set() };
        layers.push(layer);
      }
      layer.names.push(name);
      blocks.forEach(block => layer.blocks.add(block));
    }
    return layers.map(layer => layer.names);
  };

  // In a group of several variables, each variable used in a key gets the probe with its own
  // marker, so placeholder keys built from different variables do not collide; every other
  // variable gets the exact probe. The marker goes after the first character,
  // which keeps what each probe is about: its first and last characters, quotes, punctuation, and
  // line breaks. Unset and empty stay as they are, and a variable probed on its own always gets the
  // exact probe (so `true` and `null` are still tried as such).
  const variant = (probe: string | undefined, name: string) =>
    probe === undefined || probe === "" || !keyVariables.has(name)
      ? probe
      : `${probe.slice(0, 1)}${index.get(name)}${probe.slice(1)}`;

  interface Reading {
    readable: boolean;
    /** When unreadable: the variable that probably made it so. */
    culprit?: string;
    /** Each place where the two files differ, with what the two readings hold there. */
    paths: Path[];
    pairs: Map<string, string>;
  }
  // Groups that are split re-read the same text often; remember what each text means.
  const cache = new Map<string, Meaning | number | null>();
  const differ = (lookup: (name: string) => string | undefined): Reading => {
    const before = meaning(source, lookup, cache);
    if ("refused" in before) return { readable: false, culprit: before.culprit, paths: [], pairs: new Map() };
    const after = meaning(output, lookup, cache);
    if ("refused" in after) return { readable: true, paths: [[]], pairs: new Map([["", "refused"]]) };
    const paths = differences(before.value, after.value);
    const pairs = new Map(
      paths.map(path => [
        pathKey(path),
        JSON.stringify([getIn(before.value, path) ?? null, getIn(after.value, path) ?? null]),
      ]),
    );
    return { readable: true, paths, pairs };
  };
  // A large file takes longer to read once. Scale the budget so the probes can be read a few
  // times over (bounded), instead of giving up on an ordinary but big file.
  if (limits.ms === undefined) {
    const readStarted = performance.now();
    differ(neutral);
    const perProbe = performance.now() - readStarted;
    budget = Math.min(MAX_BUDGET_MS, Math.max(TIME_BUDGET_MS, perProbe * (PROBES.length + 1) * 3));
    // Not even one reading per probe fits: give up now rather than after the budget.
    if (perProbe * (PROBES.length + 1) > MAX_BUDGET_MS) finished = false;
  }
  // Places that already differ with every variable at its ordinary value. A probe is charged with
  // such a place only if it changes what the two readings hold there; otherwise the difference
  // belongs to some other variable (whose own probes find it).
  const baseline = differ(neutral);
  const own = (reading: Reading) =>
    reading.paths.filter(path => {
      const key = pathKey(path);
      return !baseline.pairs.has(key) || baseline.pairs.get(key) !== reading.pairs.get(key);
    });

  /**
   * The variables in `group` that make the file unreadable on their own with `probe`, found by
   * splitting the group while it stays unreadable. The variable pasted last before the YAML error
   * is split off first, so a single culprit costs a few readings. A group that is unreadable only
   * through two members together yields neither. Gives up (and finds none) after `limit` readings.
   */
  const breakers = (group: string[], probe: string | undefined, reading?: Reading, limit = Infinity): string[] => {
    const found: string[] = [];
    let readings = 0;
    const search = (part: string[], known?: Reading): boolean => {
      if (part.length === 0) return true;
      if (outOfTime() || (readings += known ? 0 : 1) > limit) return false;
      const chosen = new Set(part);
      const result = known ?? differ(name => (chosen.has(name) ? probe : neutral(name)));
      if (result.readable) return true;
      if (part.length === 1) {
        found.push(part[0]!);
        return true;
      }
      const culprit = result.culprit !== undefined && chosen.has(result.culprit) ? result.culprit : undefined;
      const halves =
        culprit !== undefined
          ? [[culprit], part.filter(name => name !== culprit)]
          : [part.filter((_, position) => position % 2 === 0), part.filter((_, position) => position % 2 === 1)];
      return halves.every(half => search(half));
    };
    // Cut short: report none, so the caller falls back to splitting the group another way.
    return search(group, reading) ? found : [];
  };
  const risky = new Set<string>();
  const compared = new Set<string>();
  const places = new Map<string, Set<string>>();
  const record = (group: string[], paths: Path[]) => {
    // A difference at the very top (the output would be refused) cannot be pinned to a field.
    const found =
      paths.length === 0 || paths.some(path => path.length === 0) ? [] : paths.flatMap(path => valuesAt(doc, path));
    for (const name of group) {
      const set = places.get(name) ?? new Set<string>();
      found.forEach(value => set.add(value));
      if (found.length === 0) set.add(WHOLE_FILE);
      places.set(name, set);
    }
  };

  /** The variables among `among` whose placeholders the document holds at (or around) `paths`. */
  const usedAt = (paths: Path[], among: Set<string>): Set<string> => {
    const found = new Set<string>();
    for (const path of paths) {
      if (path.length === 0) return new Set();
      for (const value of valuesAt(doc, path)) {
        for (const span of scanLogical(textOf(value))) if (!span.escape && among.has(span.name)) found.add(span.name);
      }
    }
    return found;
  };

  /**
   * Probe `group` with `probe`. Returns the places it accounted for: the differences it charged to
   * one of its members (or to the group as a whole).
   */
  const check = (group: string[], probe: string | undefined): Set<string> => {
    const explained = new Set<string>();
    if (group.length === 0 || outOfTime()) return explained;
    const chosen = new Set(group);
    const value = (name: string) => (group.length > 1 ? variant(probe, name) : probe);
    const result = differ(name => (chosen.has(name) ? value(name) : neutral(name)));
    const changed = own(result);
    if (result.readable && changed.length === 0) {
      group.forEach(name => compared.add(name));
      return explained;
    }
    if (group.length === 1) {
      // Unreadable with this value: axle refuses the opened file, so nothing to protect.
      if (!result.readable) return explained;
      compared.add(group[0]!);
      risky.add(group[0]!);
      record(group, changed);
      changed.forEach(path => explained.add(pathKey(path)));
      return explained;
    }
    // Split first into the members used at the places that differ and the rest: usually only a few
    // members are at fault, and the rest is then cleared with one reading. Otherwise split by
    // alternate positions: variables written next to each other (two placeholder keys in one
    // block, say) are the ones most likely to interfere, and this separates them at once.
    const suspects = result.readable
      ? usedAt(changed, chosen)
      : new Set(result.culprit !== undefined && chosen.has(result.culprit) ? [result.culprit] : []);
    const halves =
      suspects.size > 0 && suspects.size < group.length
        ? [group.filter(name => suspects.has(name)), group.filter(name => !suspects.has(name))]
        : [group.filter((_, position) => position % 2 === 0), group.filter((_, position) => position % 2 === 1)];
    for (const half of halves) for (const key of check(half, probe)) explained.add(key);
    // Out of time part-way, the halves were not all probed: what they left unexplained is not
    // known to need the whole group (the whole-file warning covers it).
    if (!result.readable || !finished) return explained;
    // Places that differ for the group but that no part of it explains: those variables differ
    // only together. Charge them to the whole group.
    const unexplained = changed.filter(path => !explained.has(pathKey(path)));
    if (unexplained.length > 0) {
      group.forEach(name => risky.add(name));
      record(group, unexplained);
      unexplained.forEach(path => explained.add(pathKey(path)));
    }
    return explained;
  };

  /**
   * Look for more places that variables already found risky change. They are probed together, and
   * each place that differs is charged to the variables written there; only when that does not
   * work (the file is unreadable, or a place holds none of them) is each probed on its own.
   */
  const recheck = (known: string[], probe: string | undefined) => {
    if (known.length === 0 || outOfTime()) return;
    if (known.length > 1) {
      const chosen = new Set(known);
      const result = differ(name => (chosen.has(name) ? variant(probe, name) : neutral(name)));
      if (result.readable) {
        const changed = own(result);
        const owners = changed.map(path => usedAt([path], chosen));
        if (owners.every(names => names.size > 0)) {
          changed.forEach((path, position) => record([...owners[position]!], [path]));
          return;
        }
      }
    }
    for (const name of known) check([name], probe);
  };

  // Every probe is tried for every variable, so all the places a variable changes are collected,
  // not just the first.
  for (const probe of finished ? PROBES : []) {
    const candidates = names.filter(
      name =>
        !substitutionRefused(uses.get(name) ?? [], probe) &&
        !((probe === undefined || probe === "") && wholeKeyVariables.has(name)),
    );
    if (probe === undefined || probe === "") {
      // All at once first. Unset or empty variables in keys of the same block can make those keys
      // equal and the file unreadable; then the key variables go in layers with at most one per
      // block, each layer together with every other variable, so variables that only differ when
      // unset together are still unset together. A layer that is still unreadable has variables
      // that break the file on their own (an empty key, a key that collides with a written one, a
      // default that is not valid YAML); they are left out of it, since axle refuses the file with
      // them unset anyway.
      let open = candidates.filter(name => !risky.has(name));
      const lookupFor = (group: string[]) => (name: string) => (group.includes(name) ? probe : neutral(name));
      let all = differ(lookupFor(open));
      if (!all.readable && open.some(name => keyVariables.has(name))) {
        // A few key variables may break the file on their own; without them, try all at once
        // again before splitting key variables of one block apart. The search is cut short (it
        // costs readings per variable) when it does not narrow things down quickly.
        const broken = breakers(open, probe, all, Math.max(48, Math.ceil(open.length / 2)));
        if (broken.length > 0 && broken.length < open.length) {
          const rest = open.filter(name => !broken.includes(name));
          const retried = differ(lookupFor(rest));
          if (retried.readable) {
            open = rest;
            all = retried;
          }
        }
      }
      if (all.readable) {
        check(open, probe);
      } else {
        const others = open.filter(name => !keyVariables.has(name));
        const layers = keyLayers(open.filter(name => keyVariables.has(name)));
        if (layers.length === 0) layers.push([]);
        for (const layer of layers) {
          let group = [...layer, ...others];
          const reading = differ(lookupFor(group));
          if (!reading.readable) {
            const broken = breakers(group, probe, reading);
            group = group.filter(name => !broken.includes(name));
          }
          check(group, probe);
        }
      }
      recheck(
        candidates.filter(name => risky.has(name)),
        probe,
      );
      continue;
    }
    // Variables already found risky are left out of the group: they would make it differ.
    const known = candidates.filter(name => risky.has(name));
    check(
      candidates.filter(name => !risky.has(name)),
      probe,
    );
    recheck(known, probe);
  }
  for (const name of names) if (!compared.has(name)) risky.add(name);
  // Out of time: a variable that passed the probes tried so far may still fail a later one.
  if (!finished) {
    // Not every probe was tried: any variable may change places that were not found yet.
    for (const name of names) {
      risky.add(name);
      (places.get(name) ?? places.set(name, new Set()).get(name)!).add(WHOLE_FILE);
    }
  }

  // Fields the reader knows it writes in a different shape.
  for (const path of reshaped) {
    const values = valuesAt(doc, path);
    for (const value of values) {
      for (const span of scanLogical(textOf(value))) {
        if (span.escape || !names.includes(span.name)) continue;
        risky.add(span.name);
        (places.get(span.name) ?? places.set(span.name, new Set()).get(span.name)!).add(value);
      }
    }
  }
  // Constructs the reader knows it cannot reproduce for every value.
  for (const key of structural) {
    for (const name of names) {
      risky.add(name);
      (places.get(name) ?? places.set(name, new Set()).get(name)!).add(WHOLE_FILE);
    }
    void key;
  }
  // A difference with every variable at its ordinary value: some placeholder misbehaves even for
  // ordinary values, and the probes did not single it out.
  if (risky.size === 0 && (!baseline.readable || baseline.paths.length > 0)) names.forEach(name => risky.add(name));
  // A variable with no place (never compared, or a difference that cannot be pinned to a field)
  // gets a warning for the whole file.
  return names
    .filter(name => risky.has(name))
    .map(name => {
      const found = places.get(name) ?? new Set<string>();
      const values = [...found].filter(value => value !== WHOLE_FILE);
      // Fields already pinned stay marked when the warning also covers the whole file.
      return found.has(WHOLE_FILE) && values.length > 0 ? { name, values, wholeFile: true } : { name, values };
    });
}
