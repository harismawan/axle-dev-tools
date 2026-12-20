// Mirrors the `${VAR}`, `${VAR:-default}`, `${VAR:?message}` and `$$` rules that axle
// applies to the raw YAML text before parsing it.

import type { Json } from "./types";
import { isObject } from "./types";

interface EnvExpr {
  name: string;
  op: ":-" | ":?" | null;
  arg: string;
}

function scan(text: string): EnvExpr[] {
  const found: EnvExpr[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "$") {
      i += 1;
      continue;
    }
    if (text[i + 1] === "$") {
      i += 2;
      continue;
    }
    if (text[i + 1] !== "{") {
      i += 1;
      continue;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i + 2))?.[0];
    if (!name) {
      i += 2;
      continue;
    }
    let p = i + 2 + name.length;
    if (text[p] === "}") {
      found.push({ name, op: null, arg: "" });
      i = p + 1;
      continue;
    }
    const op = text.slice(p, p + 2);
    if (op !== ":-" && op !== ":?") {
      i += 2;
      continue;
    }
    p += 2;
    const start = p;
    let depth = 0;
    let end = -1;
    for (; p < text.length; p++) {
      const ch = text[p];
      if (ch === "\n" || ch === "\r") break;
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        if (depth === 0) {
          end = p;
          break;
        }
        depth -= 1;
      }
    }
    if (end < 0) {
      i += 2;
      continue;
    }
    found.push({ name, op, arg: text.slice(start, end) });
    i = end + 1;
  }
  return found;
}

/** True when axle would substitute at least one environment variable in `text`. */
export function hasEnvExpr(text: string): boolean {
  return scan(text).length > 0;
}

export interface EnvVar {
  name: string;
  /** Distinct `:-` defaults used for this variable. */
  defaults: string[];
  /** Used at least once as `${NAME:?message}`. */
  required: boolean;
  uses: number;
}

/** Every environment variable a document refers to, sorted by name. */
export function collectEnvVars(doc: Json): EnvVar[] {
  const byName = new Map<string, EnvVar>();
  const visit = (value: Json) => {
    if (typeof value === "string") {
      for (const expr of scan(value)) {
        let entry = byName.get(expr.name);
        if (!entry) {
          entry = { name: expr.name, defaults: [], required: false, uses: 0 };
          byName.set(expr.name, entry);
        }
        entry.uses += 1;
        if (expr.op === ":?") entry.required = true;
        if (expr.op === ":-" && !entry.defaults.includes(expr.arg)) entry.defaults.push(expr.arg);
      }
    } else if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (isObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        visit(key);
        visit(child);
      }
    }
  };
  visit(doc);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}
