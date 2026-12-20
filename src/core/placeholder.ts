// `${VAR}` placeholders, handled the way axle handles them.
//
// Axle substitutes `${VAR}`, `${VAR:-default}`, `${VAR:?message}` and `$$` in the raw text of
// the file, aware of YAML quoting, *before* the text is parsed as YAML. So a placeholder may
// contain ` #`, `: `, `,` or braces that would otherwise be YAML syntax. To read such a file
// with an ordinary YAML parser, every placeholder is first swapped for an inert token
// (`maskPlaceholders`), and swapped back afterwards (`unmask`, `restore`).
//
// `scan` below is a port of `interpolate_yaml_env_with` in axle's `src/config/mod.rs`. Keep the
// two in step; `axle-check/roundtrip.test.ts` compares the result against axle itself.
//
// Two spellings of a placeholder appear in this file:
// - "raw": as written in the YAML source, including the escapes its quoting style needs.
// - "logical": the same placeholder with those escapes removed. This is what the document
//   model stores and what the form shows; it does not depend on how the value is quoted.

import { parseDocument } from "yaml";

export type Context = "plain" | "double" | "single" | "block";

export interface Token {
  /** The text in the YAML source. */
  raw: string;
  /** Quoting style of the YAML scalar the text sits in. */
  context: Context;
  /** `raw` with the escapes of its context removed. */
  logical: string;
  /** Written back exactly as `logical`, whatever the context. Used for whole unquoted values. */
  verbatim?: boolean;
  /** Written back as a `|` block scalar with this chomping indicator (`""`, `"-"` or `"+"`). */
  block?: string;
}

export interface Masked {
  text: string;
  tokens: Token[];
}

const OPEN = "\uE000";
const CLOSE = "\uE001";
const TOKEN = /\uE000([0-9a-z]+)\uE001/g;

/** True when the text already uses the characters the editor reserves for itself. */
export function hasReservedCharacters(text: string): boolean {
  return /[\uE000-\uE004]/.test(text);
}

export function tokenText(id: number): string {
  return `${OPEN}${id.toString(36)}${CLOSE}`;
}

export function hasTokens(text: string): boolean {
  return text.includes(OPEN);
}

// ---------------------------------------------------------------------------------------------
// Placeholders in a logical string
// ---------------------------------------------------------------------------------------------

export interface Span {
  start: number;
  end: number;
  /** `$$`, an escaped dollar sign. */
  escape: boolean;
  name: string;
  op: ":-" | ":?" | null;
  arg: string;
}

const NAME = /^[A-Za-z0-9_]*/;

/**
 * A placeholder starting at `text[start]` (which must be `${`), or `null`.
 * `stop` decides where a quoting style forces the placeholder to end early.
 */
function placeholderAt(text: string, start: number, context: Context | "logical"): Span | null {
  const name = NAME.exec(text.slice(start + 2))?.[0] ?? "";
  let p = start + 2 + name.length;
  if (!/^[A-Za-z_]/.test(name) || p >= text.length) return null;
  if (text[p] === "}") return { start, end: p + 1, escape: false, name, op: null, arg: "" };

  const op = text.slice(p, p + 2);
  if (op !== ":-" && op !== ":?") return null;
  p += 2;
  const argStart = p;
  let depth = 0;
  while (p < text.length) {
    const ch = text[p]!;
    if (context !== "logical" && (ch === "\n" || ch === "\r")) return null;
    if (context === "double") {
      if (ch === "\\" && p + 1 < text.length) {
        p += 2;
        continue;
      }
      if (ch === '"') return null;
    } else if (context === "single" && ch === "'") {
      if (text[p + 1] !== "'") return null;
      p += 2;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      if (depth === 0) return { start, end: p + 1, escape: false, name, op, arg: text.slice(argStart, p) };
      depth -= 1;
    }
    p += 1;
  }
  return null;
}

/** Every `$$` and placeholder in a logical string, in order. */
export function scanLogical(text: string): Span[] {
  const spans: Span[] = [];
  let i = text.indexOf("$");
  while (i >= 0 && i < text.length) {
    let next = i + 1;
    if (text[i + 1] === "$") {
      spans.push({ start: i, end: i + 2, escape: true, name: "", op: null, arg: "" });
      next = i + 2;
    } else if (text[i + 1] === "{") {
      const span = placeholderAt(text, i, "logical");
      if (span) {
        spans.push(span);
        next = span.end;
      }
    }
    i = text.indexOf("$", next);
  }
  return spans;
}

/** True when axle would substitute at least one environment variable in the logical string. */
export function hasPlaceholder(text: string): boolean {
  return text.includes("${") && scanLogical(text).some(span => !span.escape);
}

/** Would a `$` placed directly before `rest` be read as `$$` or as the start of a placeholder? */
function dollarIsSpecial(rest: string): boolean {
  if (rest.startsWith("$")) return true;
  return rest.startsWith("{") && placeholderAt(`$${rest}`, 0, "logical") !== null;
}

/**
 * Literal text (no placeholders intended) as a logical string: every `$` that would otherwise be
 * read as `$$` or as a placeholder is doubled. `after` is the logical text that follows it.
 */
export function escapeLiteral(text: string, after = ""): string {
  if (!text.includes("$")) return text;
  let out = after;
  for (let i = text.length - 1; i >= 0; i--) {
    const ch = text[i]!;
    out = (ch === "$" && dollarIsSpecial(out) ? "$$" : ch) + out;
  }
  return out.slice(0, out.length - after.length);
}

// ---------------------------------------------------------------------------------------------
// Escapes of each quoting style
// ---------------------------------------------------------------------------------------------

function decode(raw: string, context: Context): string {
  if (context === "single") return raw.replaceAll("''", "'");
  if (context !== "double" || !raw.includes("\\")) return raw;
  const doc = parseDocument(`"${raw}"`, { schema: "failsafe" });
  // A double-quoted scalar cannot hold an alias, so this does not throw.
  const value: unknown = doc.errors.length === 0 ? doc.toJS() : null;
  return typeof value === "string" ? value : raw;
}

const DOUBLE_ESCAPES: Record<string, string> = { "\\": "\\\\", '"': '\\"', "\n": "\\n", "\r": "\\r", "\t": "\\t" };
/** Control characters, and the separators a YAML reader would fold or strip, must be written as escapes. */
function needsEscape(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code < 0x20 || (code >= 0x7f && code <= 0xa0) || ch === "\\" || ch === '"') return true;
  return code === 0x2028 || code === 0x2029 || code === 0xfeff || code === 0xfffe || code === 0xffff;
}

function encode(logical: string, context: Context): string {
  if (context === "single") return logical.replaceAll("'", "''");
  if (context !== "double") return logical;
  let out = "";
  for (const ch of logical) {
    if (ch.length > 1 || !needsEscape(ch)) out += ch;
    else out += DOUBLE_ESCAPES[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The YAML-aware scanner (port of axle's lexer)
// ---------------------------------------------------------------------------------------------

type State =
  | { kind: "plain" | "double" | "single" | "comment" }
  | { kind: "block"; parentIndent: number; contentIndent: number | null };

const isBlank = (ch: string | undefined) => ch === " " || ch === "\t";
const isBreak = (ch: string | undefined) => ch === "\n" || ch === "\r";

function onlyIndicators(text: string, from: number, to: number): boolean {
  for (let i = from; i < to; i++) if (!" \t-?".includes(text[i]!)) return false;
  return true;
}

/** Whether a quote, bracket or block indicator at `index` starts a value rather than sitting inside text. */
function isScalarStart(text: string, lineStart: number, index: number, flowDepth: number): boolean {
  let p = index;
  while (p > lineStart && isBlank(text[p - 1])) p -= 1;
  if (p === lineStart) return true;
  switch (text[p - 1]) {
    case "[":
    case "{":
    case ",":
      return flowDepth > 0;
    case ":":
      return p < index || (p >= 2 && "\"']}".includes(text[p - 2]!));
    case "-":
      return p < index && onlyIndicators(text, lineStart, p - 1);
    case "?": {
      if (p >= index) return false;
      if (onlyIndicators(text, lineStart, p - 1)) return true;
      if (flowDepth === 0) return false;
      let q = p - 1;
      while (q > lineStart && isBlank(text[q - 1])) q -= 1;
      return q > lineStart && "{,".includes(text[q - 1]!);
    }
    default:
      return false;
  }
}

/** Indentation that ends a block scalar whose `|` or `>` is at `index`. */
function blockParentIndent(text: string, lineStart: number, index: number): number {
  let q = lineStart;
  while (q < index && text[q] === " ") q += 1;
  const base = q - lineStart;
  let after = q;
  while (after + 1 < index && "-?".includes(text[after]!) && isBlank(text[after + 1])) {
    after += 1;
    while (after < index && isBlank(text[after])) after += 1;
  }
  return after > q && after < index ? after - lineStart : base;
}

/** `undefined` when `|` or `>` at `index` is not a block scalar header; otherwise its explicit indent or `null`. */
function blockHeader(text: string, lineStart: number, index: number, flowDepth: number): number | null | undefined {
  if (flowDepth > 0 || !isScalarStart(text, lineStart, index, flowDepth)) return undefined;
  let p = index + 1;
  let explicit: number | null = null;
  let sawChomp = false;
  for (; p < text.length; p++) {
    const ch = text[p]!;
    if ((ch === "+" || ch === "-") && !sawChomp) sawChomp = true;
    else if (ch >= "1" && ch <= "9" && explicit === null) explicit = Number(ch);
    else break;
  }
  let sawSpace = false;
  while (p < text.length && isBlank(text[p])) {
    sawSpace = true;
    p += 1;
  }
  if (text[p] === "#") {
    if (!sawSpace && p === index + 1) return undefined;
    while (p < text.length && !isBreak(text[p])) p += 1;
  }
  return p >= text.length || isBreak(text[p]) ? explicit : undefined;
}

/**
 * Walk YAML source the way axle's lexer does. `onDollar` is offered every `$` outside comments
 * and `onToken` every token; each returns the replacement text and where to continue, or `null`.
 */
function scan(
  text: string,
  onDollar: ((index: number, context: Context, state: State, written: number) => [string, number] | null) | null,
  onToken: ((id: number, context: Context, at: { lineStart: number; index: number }) => string) | null,
): string {
  let out = "";
  let i = 0;
  let lineStart = 0;
  let flowDepth = 0;
  let state: State = { kind: "plain" };

  while (i < text.length) {
    if (i === lineStart && state.kind === "block") {
      let p = i;
      while (text[p] === " ") p += 1;
      const indent = p - i;
      if (p < text.length && !isBreak(text[p])) {
        if (indent <= state.parentIndent || (state.contentIndent !== null && indent < state.contentIndent)) {
          state = { kind: "plain" };
        } else if (state.contentIndent === null) {
          state.contentIndent = indent;
        }
      }
    }

    const ch = text[i]!;
    if (state.kind === "comment") {
      out += ch;
      i += 1;
      if (ch === "\n") {
        lineStart = i;
        state = { kind: "plain" };
      }
      continue;
    }
    if (state.kind === "double") {
      if (ch === "\\" && i + 1 < text.length) {
        out += ch + text[i + 1]!;
        i += 2;
        if (text[i - 1] === "\n") lineStart = i;
        continue;
      }
      if (ch === '"') {
        out += ch;
        i += 1;
        state = { kind: "plain" };
        continue;
      }
    } else if (state.kind === "single") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          out += "''";
          i += 2;
          continue;
        }
        out += ch;
        i += 1;
        state = { kind: "plain" };
        continue;
      }
    } else if (state.kind === "plain") {
      if (ch === "#" && (i === 0 || isBlank(text[i - 1]) || isBreak(text[i - 1]))) {
        out += ch;
        i += 1;
        state = { kind: "comment" };
        continue;
      }
      if ((ch === "[" || ch === "{") && (flowDepth > 0 || isScalarStart(text, lineStart, i, flowDepth))) {
        flowDepth += 1;
        out += ch;
        i += 1;
        continue;
      }
      if ((ch === "]" || ch === "}") && flowDepth > 0) {
        flowDepth -= 1;
        out += ch;
        i += 1;
        continue;
      }
      if ((ch === '"' || ch === "'") && isScalarStart(text, lineStart, i, flowDepth)) {
        out += ch;
        i += 1;
        state = { kind: ch === '"' ? "double" : "single" };
        continue;
      }
      if (ch === "|" || ch === ">") {
        const explicit = blockHeader(text, lineStart, i, flowDepth);
        if (explicit !== undefined) {
          const parentIndent = blockParentIndent(text, lineStart, i);
          while (i < text.length) {
            const copied = text[i]!;
            out += copied;
            i += 1;
            if (copied === "\n") {
              lineStart = i;
              break;
            }
          }
          state = { kind: "block", parentIndent, contentIndent: explicit === null ? null : parentIndent + explicit };
          continue;
        }
      }
    }

    const context: Context = state.kind;
    if (ch === "$" && onDollar) {
      const replaced = onDollar(i, context, state, out.length);
      if (replaced) {
        out += replaced[0];
        i = replaced[1];
        continue;
      }
    }
    if (ch === OPEN && onToken) {
      const close = text.indexOf(CLOSE, i);
      const id = close < 0 ? Number.NaN : parseInt(text.slice(i + 1, close), 36);
      if (Number.isInteger(id)) {
        out += onToken(id, context, { lineStart, index: i });
        i = close + 1;
        continue;
      }
    }
    out += ch;
    i += 1;
    if (ch === "\n") lineStart = i;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Masking and restoring
// ---------------------------------------------------------------------------------------------

/** Replace every `$$` and placeholder axle would act on in YAML source with a token. */
export function maskPlaceholders(source: string): Masked {
  const tokens: Token[] = [];
  const add = (raw: string, context: Context): string => {
    tokens.push({ raw, context, logical: decode(raw, context) });
    return tokenText(tokens.length - 1);
  };
  const text = scan(
    source,
    (index, context) => {
      if (source[index + 1] === "$") return [add("$$", context), index + 2];
      if (source[index + 1] !== "{") return null;
      const span = placeholderAt(source, index, context);
      return span && [add(source.slice(span.start, span.end), context), span.end];
    },
    null,
  );
  return { text, tokens };
}

/** Replace every `$$` and placeholder in a logical string with a token, adding to `tokens`. */
export function maskLogical(logical: string, tokens: Token[]): string {
  let out = "";
  let last = 0;
  for (const span of scanLogical(logical)) {
    const text = logical.slice(span.start, span.end);
    tokens.push({ raw: text, context: "plain", logical: text });
    out += logical.slice(last, span.start) + tokenText(tokens.length - 1);
    last = span.end;
  }
  return out + logical.slice(last);
}

/** A `|` block scalar: header, then each line of `content` indented under its key. */
function blockText(chomp: string, content: string, parentIndent: number): string {
  const indent = parentIndent + 2;
  // The content lines, without the line breaks at the end, which the chomping indicator stands for.
  const body = content.replace(/\n+$/, "");
  const trailing = content.length - body.length;
  const lines = body.split("\n");
  // An indentation indicator is needed when the first non-empty line starts with a space or tab.
  const first = lines.find(line => line !== "") ?? "";
  const header = `|${/^[ \t]/.test(first) ? "2" : ""}${chomp}`;
  const written = lines.map(line => (line === "" ? "" : " ".repeat(indent) + line));
  // `|+` keeps every line break at the end: one ends the last line, each further one is a blank line.
  if (chomp === "+") for (let extra = 1; extra < trailing; extra++) written.push("");
  return [header, ...written].join("\n");
}

/** A token written back as a `|` block scalar holding `content` (a logical string). */
export function blockToken(content: string, chomp: string, tokens: Token[]): string {
  tokens.push({ raw: content, context: "block", logical: content, block: chomp });
  return tokenText(tokens.length - 1);
}

/** A token that is written back as exactly `text`. */
export function verbatimToken(text: string, tokens: Token[]): string {
  tokens.push({ raw: text, context: "plain", logical: text, verbatim: true });
  return tokenText(tokens.length - 1);
}

/**
 * The logical string for a decoded YAML scalar that may contain tokens. Text outside tokens is
 * literal, so anything in it that merely looks like a placeholder is escaped.
 */
export function unmask(decoded: string, tokens: readonly Token[]): string {
  if (!decoded.includes("$") && !hasTokens(decoded)) return decoded;
  const parts: { literal: string; token: string }[] = [];
  let last = 0;
  for (const match of decoded.matchAll(TOKEN)) {
    const token = tokens[parseInt(match[1]!, 36)];
    parts.push({ literal: decoded.slice(last, match.index), token: token ? token.logical : match[0] });
    last = match.index + match[0].length;
  }
  let out = escapeLiteral(decoded.slice(last));
  for (let i = parts.length - 1; i >= 0; i--) {
    out = parts[i]!.token + out;
    out = escapeLiteral(parts[i]!.literal, out) + out;
  }
  return out;
}

/** Put the placeholders back into YAML text, escaped for the quoting style each one sits in. */
export function restore(text: string, tokens: readonly Token[]): string {
  if (!hasTokens(text)) return text;
  return scan(text, null, (id, context, at) => {
    const token = tokens[id];
    if (!token) return tokenText(id);
    if (token.block !== undefined)
      return blockText(token.block, token.logical, blockParentIndent(text, at.lineStart, at.index));
    return token.verbatim ? token.logical : encode(token.logical, context);
  });
}

function parsesAs(masked: string, expected: unknown): boolean {
  const doc = parseDocument(masked, { schema: "failsafe" });
  if (doc.errors.length > 0 || doc.comment || doc.commentBefore) return false;
  try {
    return JSON.stringify(doc.toJS()) === JSON.stringify(expected);
  } catch {
    // `*name` is an alias, to an anchor that is not there.
    return false;
  }
}

/**
 * Whether `text` (a logical string) can be written as an unquoted YAML value and be read back
 * as that same single value, both after `key:` and after `-`.
 */
export function isPlainSafe(text: string): boolean {
  if (text === "" || text !== text.trim() || /[\n\r]/.test(text) || hasReservedCharacters(text)) return false;
  // A value kept with its YAML tag (`!!int 5`) is written as it was.
  if (/^!!(?:int|float|bool|null) [^\s#][^#]*$/.test(text)) return isPlainSafe(text.slice(text.indexOf(" ") + 1));
  const masked = maskPlaceholders(`k: ${text}\n`);
  const value = masked.text.slice(3, -1);
  return parsesAs(masked.text, { k: value }) && parsesAs(`- ${value}\n`, [value]);
}

// ---------------------------------------------------------------------------------------------
// Substitution, as axle does it (used to check that saving a file keeps its meaning)
// ---------------------------------------------------------------------------------------------

export type Interpolated =
  | {
      ok: true;
      text: string;
      /** Where each variable's value was pasted in `text`, in order. */
      pasted: { name: string; start: number }[];
    }
  | { ok: false; error: string };

/** Mirrors `validate_plain_env_value`: values axle refuses to paste into an unquoted scalar. */
function plainValueError(value: string): boolean {
  if ([...value].some(ch => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) return true;
  if (/[,[\]{}]/.test(value) || /[ \t]#/.test(value) || /:[ \t]/.test(value) || value.endsWith(":")) return true;
  return value.startsWith("- ") || "#*&!'\"|>%?@`".includes(value[0] ?? "");
}

function encodeEnvValue(value: string, state: State): string | null {
  switch (state.kind) {
    case "double": {
      let out = "";
      for (const ch of value) {
        const code = ch.charCodeAt(0);
        if (ch in DOUBLE_ESCAPES) out += DOUBLE_ESCAPES[ch];
        else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
        else out += ch;
      }
      return out;
    }
    case "single":
      if ([...value].some(ch => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) return null;
      return value.replaceAll("'", "''");
    case "block": {
      if (value.includes("\0") || value.includes("\r")) return null;
      const pad = " ".repeat(state.contentIndent ?? state.parentIndent + 2);
      return value
        .split("\n")
        .map((segment, index) => (index === 0 || segment === "" ? segment : pad + segment))
        .join("\n");
    }
    default:
      return plainValueError(value) ? null : value;
  }
}

/**
 * The text axle parses after substituting environment variables, or why it refuses. `lookup`
 * returns a variable's value; an empty value counts as unset, as it does in axle.
 */
export function interpolate(source: string, lookup: (name: string) => string | undefined): Interpolated {
  let error: string | null = null;
  const pasted: { name: string; start: number }[] = [];
  const text = scan(
    source,
    (index, context, state, written) => {
      if (source[index + 1] === "$") return ["$", index + 2];
      if (source[index + 1] !== "{") return null;
      const span = placeholderAt(source, index, context);
      if (!span) return null;
      pasted.push({ name: span.name, start: written });
      const value = lookup(span.name);
      if (value === undefined || value === "") {
        if (span.op === ":?") error ??= `environment variable '${span.name}' is not set`;
        return [span.op === ":-" ? span.arg : "", span.end];
      }
      const encoded = encodeEnvValue(value, state);
      if (encoded === null) error ??= `environment variable '${span.name}' cannot be used here`;
      return [encoded ?? "", span.end];
    },
    null,
  );
  return error === null ? { ok: true, text, pasted } : { ok: false, error };
}

export interface Use {
  context: Context;
  op: ":-" | ":?" | null;
}

/** Every place each environment variable is used in a YAML source: quoting style and operator. */
export function variableUses(source: string): Map<string, Use[]> {
  const uses = new Map<string, Use[]>();
  for (const token of maskPlaceholders(source).tokens) {
    const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(:[-?])?/.exec(token.raw);
    if (!match) continue;
    const name = match[1]!;
    uses.set(name, [...(uses.get(name) ?? []), { context: token.context, op: (match[2] as Use["op"]) ?? null }]);
  }
  return uses;
}

/**
 * Whether axle refuses to substitute `value` (undefined: unset) into these uses, without reading
 * the file: an unset `${VAR:?}`, or a value the quoting style cannot hold.
 */
export function substitutionRefused(uses: readonly Use[], value: string | undefined): boolean {
  if (value === undefined || value === "") return uses.some(use => use.op === ":?");
  const control = [...value].some(ch => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);
  return uses.some(use => {
    if (use.context === "plain") return plainValueError(value);
    if (use.context === "single") return control;
    if (use.context === "block") return value.includes("\0") || value.includes("\r");
    return false;
  });
}

/** The names of the environment variables a YAML source refers to. */
export function variableNames(source: string): string[] {
  const names = new Set<string>();
  for (const token of maskPlaceholders(source).tokens) {
    const name = /^\$\{([A-Za-z_][A-Za-z0-9_]*)/.exec(token.raw)?.[1];
    if (name) names.add(name);
  }
  return [...names];
}

/** Whether `text` is a one-line YAML `[ ]` or `{ }` collection that parses cleanly on its own. */
export function isFlowSafe(text: string): boolean {
  if (!/^[[{]/.test(text) || /[\n\r]/.test(text) || hasReservedCharacters(text)) return false;
  try {
    const masked = maskPlaceholders(`k: ${text}\n`);
    const doc = parseDocument(masked.text, { schema: "failsafe" });
    if (doc.errors.length > 0 || doc.comment) return false;
    const value: unknown = doc.toJS();
    return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 1;
  } catch {
    // An alias to an anchor outside the text, for example.
    return false;
  }
}
