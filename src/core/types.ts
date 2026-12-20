import { textOf } from "./raw";

/** A value that can live in an axle.yaml document. */
export type Json = null | boolean | number | string | Json[] | JsonObject;
export interface JsonObject {
  [key: string]: Json;
}

/** One step into a document: an object key or an array index. */
export type PathSegment = string | number;
export type Path = readonly PathSegment[];

/** The subset of JSON Schema used by `schema/axle.schema.json` in the axle repo. */
export interface SchemaNode {
  $schema?: string;
  $id?: string;
  $defs?: Record<string, SchemaNode>;
  $ref?: string;
  title?: string;
  description?: string;
  type?: string | string[];
  properties?: Record<string, SchemaNode>;
  required?: string[];
  additionalProperties?: boolean | SchemaNode;
  items?: SchemaNode;
  anyOf?: SchemaNode[];
  enum?: Json[];
  default?: Json;
  examples?: Json[];
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  minItems?: number;
  maxItems?: number;
  format?: string;
  writeOnly?: boolean;
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every(key => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

/** `server.tls.certificates[0].cert_path` */
export function formatPath(path: Path): string {
  let out = "";
  for (const segment of path) {
    if (typeof segment === "number") out += `[${segment}]`;
    else out += out ? `.${textOf(segment)}` : textOf(segment);
  }
  return out || "(root)";
}

/** Stable map key for a path. */
export function pathKey(path: Path): string {
  return path.map(segment => (typeof segment === "number" ? `#${segment}` : segment)).join("\u001f");
}
