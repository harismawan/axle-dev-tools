import { scanLogical } from "./placeholder";
import type { Json } from "./types";
import { isObject } from "./types";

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
      for (const span of scanLogical(value)) {
        if (span.escape) continue;
        let entry = byName.get(span.name);
        if (!entry) {
          entry = { name: span.name, defaults: [], required: false, uses: 0 };
          byName.set(span.name, entry);
        }
        entry.uses += 1;
        if (span.op === ":?") entry.required = true;
        if (span.op === ":-" && !entry.defaults.includes(span.arg)) entry.defaults.push(span.arg);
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
