// Values the editor keeps in a particular YAML form.
//
// Most values in a document are plain data: text, numbers, booleans. Some cannot be stored that
// way without changing what axle loads, because axle substitutes `${VAR}` in the raw text first
// and lets YAML decide what the result is afterwards. Those are stored as strings that start
// with a marker character, and written back in their original form:
//
// - raw: an unquoted scalar kept exactly as written. An unquoted placeholder
//   (`issuer: ${ISSUER}`, where an unset variable means "no value", unlike `"${ISSUER}"`), or a
//   number JavaScript cannot hold exactly (an integer beyond 2^53, `1.0` in free-form JSON).
// - flow: a `[ ]` or `{ }` collection with an unquoted placeholder in it, kept as YAML source
//   (`keys: [key-one, ${EXTRA}]`). An unset variable can remove an item there, and a default can
//   add several.
// - block: text that was a `|` block scalar with a placeholder in it. Axle pastes the variable's
//   lines into the block, so chomping (`|-`, `|+`) applies to them; quoted text would differ.
//   A block read from the file is written back as it was; one typed into the form is checked
//   first, since a default can change how the block reads.

const RAW = "\uE002";
const FLOW = "\uE003";
const BLOCK = "\uE004";

/** Characters the editor reserves for itself. */
export const RESERVED = /[\uE000-\uE004]/;

/** Mark `text` as an unquoted scalar to be written verbatim. */
export function raw(text: string): string {
  return RAW + text;
}

/** Mark YAML flow-collection source (`[a, ${B}]`) to be written back verbatim. */
export function rawFlow(source: string): string {
  return FLOW + source;
}

const CHOMP = { "": "c", "-": "-", "+": "+" } as Record<string, string>;
const TYPED_CHOMP = { "": "C", "-": "_", "+": "=" } as Record<string, string>;

/**
 * Text to be written as a `|` block scalar. `chomp` is `""`, `"-"` or `"+"`. `typed` marks text
 * typed into the form rather than read from the file.
 */
export function asBlock(text: string, chomp: string, typed = false): string {
  return BLOCK + (typed ? TYPED_CHOMP : CHOMP)[chomp]! + text;
}

/** Whether a block value was typed into the form (not read from the file). */
export function isTypedBlock(value: string): boolean {
  return "C_=".includes(value[1] ?? "");
}

/** An unquoted value: `raw` or `flow`. */
export function isRaw(value: unknown): boolean {
  return typeof value === "string" && (value.startsWith(RAW) || value.startsWith(FLOW));
}

export function isRawFlow(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(FLOW);
}

export function isBlock(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(BLOCK);
}

/** The chomping indicator of a block value: `""`, `"-"` or `"+"`. */
export function blockChomp(value: string): string {
  const chomp = value[1] ?? "c";
  return chomp === "c" || chomp === "C" ? "" : chomp === "_" ? "-" : chomp === "=" ? "+" : chomp;
}

/** The text of a string value, without its marker. */
export function textOf(value: string): string {
  if (value.startsWith(BLOCK)) return value.slice(2);
  return value.startsWith(RAW) || value.startsWith(FLOW) ? value.slice(1) : value;
}

/** Remove the characters the editor reserves for itself from typed or pasted text. */
export function stripReserved(text: string): string {
  return text.replace(/[\uE000-\uE004]/g, "");
}
