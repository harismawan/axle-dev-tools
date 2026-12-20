// Turns the vendored axle JSON Schema into the shapes the editor renders.

import raw from "../schema/axle.schema.json";
import { textOf } from "./raw";
import type { Json, SchemaNode } from "./types";
import { isObject } from "./types";

export const rootSchema = raw as unknown as SchemaNode;

export type Kind = "struct" | "map" | "list" | "string" | "integer" | "number" | "boolean" | "union" | "any";

/** A schema node with `$ref` and "X or null" already resolved. */
export interface View {
  kind: Kind;
  /** `null` is an accepted value. */
  nullable: boolean;
  /** Name under `$defs`, when the node refers to a shared definition. */
  defName?: string;
  title?: string;
  description?: string;
  hasDefault: boolean;
  default?: Json;
  examples: Json[];
  /** Allowed values, without `null`. */
  enum?: Json[];
  format?: string;
  writeOnly: boolean;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  minItems?: number;
  maxItems?: number;
  /** struct: declared properties, in canonical order. */
  properties?: Record<string, SchemaNode>;
  required: string[];
  /** map: schema of every value. */
  additional?: SchemaNode;
  /** list: schema of every item. */
  items?: SchemaNode;
  /** union: the alternatives. */
  branches?: SchemaNode[];
}

export function definition(name: string): SchemaNode {
  const found = rootSchema.$defs?.[name];
  if (!found) throw new Error(`Unknown schema definition '${name}'`);
  return found;
}

function deref(node: SchemaNode): { node: SchemaNode; defName?: string } {
  if (!node.$ref) return { node };
  const defName = node.$ref.replace("#/$defs/", "");
  const { $ref: _, ...own } = node;
  return { node: { ...definition(defName), ...own }, defName };
}

function isNullType(node: SchemaNode): boolean {
  return node.type === "null";
}

const SCALARS = new Set(["string", "integer", "number", "boolean"]);

function compute(source: SchemaNode): View {
  let { node, defName } = deref(source);
  let nullable = false;
  let branches: SchemaNode[] | undefined;

  if (node.anyOf) {
    const { anyOf, ...outer } = node;
    const alternatives = anyOf.filter(alt => !isNullType(alt));
    nullable = alternatives.length !== anyOf.length;
    if (alternatives.length === 1) {
      const inner = deref(alternatives[0]!);
      defName = inner.defName ?? defName;
      node = { ...inner.node, ...outer };
    } else {
      node = outer;
      branches = alternatives;
    }
  }

  const types = typeof node.type === "string" ? [node.type] : (node.type ?? []);
  if (types.includes("null")) nullable = true;
  const primary = types.find(type => type !== "null");

  let kind: Kind = "any";
  if (branches) kind = "union";
  else if (primary === "object") kind = node.properties ? "struct" : "map";
  else if (primary === "array") kind = "list";
  else if (primary && SCALARS.has(primary)) kind = primary as Kind;

  return {
    kind,
    nullable,
    defName,
    title: node.title,
    description: node.description,
    hasDefault: "default" in node,
    default: node.default,
    examples: node.examples ?? [],
    enum: node.enum?.filter(option => option !== null),
    format: node.format,
    writeOnly: node.writeOnly === true,
    minimum: node.minimum,
    maximum: node.maximum,
    exclusiveMinimum: node.exclusiveMinimum,
    minItems: node.minItems,
    maxItems: node.maxItems,
    properties: node.properties,
    required: node.required ?? [],
    additional: typeof node.additionalProperties === "object" ? node.additionalProperties : undefined,
    items: node.items,
    branches,
  };
}

const cache = new WeakMap<SchemaNode, View>();

export function view(node: SchemaNode): View {
  let cached = cache.get(node);
  if (!cached) {
    cached = compute(node);
    cache.set(node, cached);
  }
  return cached;
}

export const rootView = view(rootSchema);

export function propView(parent: View, key: string): View | undefined {
  const properties = parent.properties;
  return properties && Object.hasOwn(properties, key) ? view(properties[key]!) : undefined;
}

export type JsonKind = "null" | "boolean" | "number" | "string" | "list" | "object";

export function jsonKind(value: Json): JsonKind {
  if (value === null) return "null";
  if (Array.isArray(value)) return "list";
  if (typeof value === "object") return "object";
  return typeof value as JsonKind;
}

/** Whether a value of this JSON kind could ever satisfy the view (ignoring `null`). */
export function accepts(target: View, kind: JsonKind): boolean {
  switch (target.kind) {
    case "struct":
    case "map":
      return kind === "object";
    case "list":
      return kind === "list";
    case "string":
      return kind === "string";
    case "integer":
    case "number":
      return kind === "number";
    case "boolean":
      return kind === "boolean";
    case "union":
      return (target.branches ?? []).some(branch => accepts(view(branch), kind));
    case "any":
      return true;
  }
}

/** The union alternative that matches the shape of `value`. */
export function branchFor(target: View, value: Json): View | undefined {
  const kind = jsonKind(value);
  return target.branches?.map(view).find(branch => accepts(branch, kind));
}

/**
 * The emptiest value that still has every required text, list, and block in place.
 * Used for newly added list items and newly switched-on blocks.
 */
export function blank(target: View): Json {
  switch (target.kind) {
    case "struct": {
      const out: { [key: string]: Json } = {};
      for (const key of target.required) {
        const child = propView(target, key);
        if (child && ["string", "struct", "list", "map"].includes(child.kind)) out[key] = blank(child);
      }
      return out;
    }
    case "list":
      return [];
    case "map":
      return {};
    case "string":
      return "";
    case "union":
      return target.branches?.[0] ? blank(view(target.branches[0])) : null;
    default:
      return null;
  }
}

function text(value: Json | undefined): string {
  if (typeof value === "string") return textOf(value);
  return typeof value === "number" ? String(value) : "";
}

function hostUrl(host: Json | undefined): string {
  return isObject(host) ? text(host.url) : text(host);
}

/** One-line description of a list item, used as its card title. */
export function summarize(defName: string | undefined, value: Json): string {
  if (!isObject(value)) return text(value);
  const list = (key: string) => (Array.isArray(value[key]) ? (value[key] as Json[]) : []);
  switch (defName) {
    case "EndpointConfig": {
      const path = text(value.path);
      if (!path) return "";
      const method = (text(value.method) || "GET").toUpperCase();
      return `${method} ${text(list("hosts")[0])}${path}`;
    }
    case "BackendConfig": {
      const hosts = list("hosts");
      const parts: string[] = [];
      if (hosts.length) parts.push(hostUrl(hosts[0]) + (hosts.length > 1 ? ` +${hosts.length - 1}` : ""));
      else if (isObject(value.discovery)) parts.push(`dns ${text(value.discovery.dns)}:${text(value.discovery.port)}`);
      if (text(value.url_pattern)) parts.push(text(value.url_pattern));
      return parts.join(" ");
    }
    case "L4TcpProxyConfig":
    case "L4UdpProxyConfig": {
      const backends = list("backends").map(text).join(", ");
      return [text(value.listen), backends].filter(Boolean).join(" → ");
    }
    case "HeaderMatch":
    case "QueryParamMatch":
      return [text(value.name), text(value.value)].filter(Boolean).join(" = ");
    case "TlsCertConfig": {
      const hosts = list("hosts").map(text).join(", ") || text(value.cert_path);
      return hosts + (value.default === true ? " (default)" : "");
    }
    default:
      return "";
  }
}
