// Turning "this variable's placeholder cannot be written back exactly" into warnings on the
// fields that hold it, kept up to date as the document is edited.
//
// `savingRisks` (in yaml.ts) runs once, when a file is opened, and names the variables at risk
// together with the values from the file that contain them. Those values are the part of the
// document that came from the file unchanged. Comparing every string in the current document
// with them finds the fields that still hold one: an edit removes the warning from a field, and a
// move or copy carries it along. Text typed into the form is written exactly, so it is safe.

import { scanLogical } from "./placeholder";
import type { Json, JsonObject, Path } from "./types";
import { isObject } from "./types";
import type { Issue } from "./validate";

export interface Risk {
  /** The environment variable. */
  name: string;
  /** Values read from the file that contain the variable and might be written back differently. */
  values: string[];
}

function mentions(value: string, name: string): boolean {
  return scanLogical(value).some(span => !span.escape && span.name === name);
}

/** The values in `doc` (strings, keys included) that mention `name`, as stored. */
export function valuesMentioning(doc: Json, name: string): string[] {
  const found = new Set<string>();
  const visit = (value: Json) => {
    if (typeof value === "string") {
      if (mentions(value, name)) found.add(value);
    } else if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (isObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (mentions(key, name)) found.add(key);
        visit(child);
      }
    }
  };
  visit(doc);
  return [...found];
}

/**
 * Warnings for the fields in `doc` that still hold a value at risk. `accepted` holds values the
 * user has looked at and chosen to keep as shown.
 */
export function riskIssues(
  doc: JsonObject,
  risks: readonly Risk[],
  accepted: ReadonlySet<string> = new Set(),
): Issue[] {
  if (risks.length === 0) return [];
  const byValue = new Map<string, string>();
  const whole: string[] = [];
  for (const risk of risks) {
    if (risk.values.length === 0) whole.push(risk.name);
    for (const value of risk.values) if (!byValue.has(value) && !accepted.has(value)) byValue.set(value, risk.name);
  }

  const out: Issue[] = [];
  const flag = (path: Path, name: string, value: string) =>
    out.push({
      path,
      severity: "warning",
      message: `\${${name}} was written in a way this editor cannot keep exactly, so axle may read the saved value differently for some values of ${name}. It will be saved as shown here. Edit it, or keep it as shown`,
      accept: value,
    });
  const visit = (value: Json, path: Path) => {
    if (typeof value === "string") {
      const name = byValue.get(value);
      if (name !== undefined) flag(path, name, value);
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, [...path, index]));
    } else if (isObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        const name = byValue.get(key);
        if (name !== undefined) flag([...path, key], name, key);
        visit(child, [...path, key]);
      }
    }
  };
  visit(doc, []);

  for (const name of whole) {
    out.push({
      path: [],
      severity: "warning",
      message: `Saving may change what axle loads: \${${name}} was written in a way this editor cannot keep exactly. Check where the file uses it`,
    });
  }
  return out;
}
