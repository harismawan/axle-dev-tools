// How axle's YAML reader types an unquoted scalar. Checked against axle by `bun run test:axle`.

const NULLS = new Set(["", "~", "null", "Null", "NULL"]);
const TRUE = new Set(["true", "True", "TRUE"]);
const FALSE = new Set(["false", "False", "FALSE"]);

const DECIMAL = /^[+-]?(?:0|[1-9][0-9]*(?:_[0-9]+)*)$/;
const BASED =
  /^([+-]?)0(?:([xX])([0-9a-fA-F]+(?:_[0-9a-fA-F]+)*)|([oO])([0-7]+(?:_[0-7]+)*)|([bB])([01]+(?:_[01]+)*))$/;
const FLOAT = /^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

export function isNullText(text: string): boolean {
  return NULLS.has(text);
}

export function parseBoolean(text: string): boolean | undefined {
  if (TRUE.has(text)) return true;
  return FALSE.has(text) ? false : undefined;
}

/** The value of an integer literal: decimal, `0x`, `0o` or `0b`, with `_` between digits. */
export function parseInteger(text: string): bigint | undefined {
  if (DECIMAL.test(text)) return BigInt(text.replaceAll("_", "").replace(/^\+/, ""));
  const based = BASED.exec(text);
  if (!based) return undefined;
  const digits = (based[3] ?? based[5] ?? based[7])!.replaceAll("_", "");
  const prefix = based[2] ? "0x" : based[4] ? "0o" : "0b";
  const magnitude = BigInt(prefix + digits);
  return based[1] === "-" ? -magnitude : magnitude;
}

/** The value of a number literal (any integer form, or a decimal float), if it is finite. */
export function parseNumber(text: string): number | undefined {
  const integer = parseInteger(text);
  const value = integer !== undefined ? Number(integer) : FLOAT.test(text) ? Number(text) : Number.NaN;
  return Number.isFinite(value) ? value : undefined;
}

/** True for a literal axle reads as a float rather than an integer, such as `1.0`, `1e3` or `010`. */
export function isFloatLiteral(text: string): boolean {
  return parseInteger(text) === undefined && FLOAT.test(text);
}

export function isSafeInteger(value: bigint): boolean {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER);
}

/** A YAML spelling of infinity or not-a-number. Axle refuses to load a file that contains one. */
export function isNonFinite(text: string): boolean {
  return (
    /^[+-]?\.(?:inf|Inf|INF)$|^\.(?:nan|NaN|NAN)$/.test(text) || (FLOAT.test(text) && !Number.isFinite(Number(text)))
  );
}
