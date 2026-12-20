// Turning "this variable's placeholder cannot be written back exactly" into warnings on the
// fields that hold it, kept up to date as the document is edited.
//
// `savingRisks` (in yaml.ts) runs once, when a file is opened. For each variable at risk it
// records the values from the file at the places where axle's two readings (of the opened file and
// of the editor's output) came out different. Comparing every string in the current document with
// those values finds the fields that still hold one: an edit removes the warning from a field, and
// a move or copy carries it along. Text typed into the form is written exactly, so it is safe.

import type { Json, JsonObject, Path } from "./types";
import { isObject } from "./types";
import type { Issue } from "./validate";

export interface Risk {
  /** The environment variable. */
  name: string;
  /** Values read from the file at the places that might be read differently once saved. */
  values: string[];
  /**
   * The variable may also change places that are not known (no values at all means the same).
   * Fields in `values` are still marked.
   */
  wholeFile?: boolean;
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
    if (risk.values.length === 0 || risk.wholeFile) whole.push(risk.name);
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

  if (whole.length > 0) {
    const shown = whole
      .slice(0, 5)
      .map(name => `\${${name}}`)
      .join(", ");
    const more = whole.length > 5 ? ` and ${whole.length - 5} more` : "";
    out.push({
      path: [],
      severity: "warning",
      message: `Saving may change what axle loads: ${shown}${more} could not be checked, or are written in a way this editor cannot keep exactly. Check where the file uses ${whole.length === 1 ? "it" : "them"}`,
    });
  }
  return out;
}
