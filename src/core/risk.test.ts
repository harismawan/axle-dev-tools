import { expect, test } from "bun:test";
import { moveItem, removeItem, setIn } from "./edit";
import { raw } from "./raw";
import { riskIssues } from "./risk";
import type { JsonObject } from "./types";
import { formatPath } from "./types";
import { loadYaml, savingRisks } from "./yaml";

const BASE = "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n";

function open(text: string) {
  const result = loadYaml(text);
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result;
}

function warnings(doc: JsonObject, risks: ReturnType<typeof open>["risks"], accepted?: Set<string>) {
  return riskIssues(doc, risks, accepted).map(issue => `${issue.severity} ${formatPath(issue.path)}: ${issue.message}`);
}

test("a placeholder that cannot be written back exactly is pinned to its field", () => {
  const { doc, risks } = open(`name: "a\n  \${X}\n  c"\n${BASE}`);
  expect(risks).toEqual([{ name: "X", values: ["a ${X} c"] }]);
  expect(warnings(doc, risks)).toEqual([
    "warning name: ${X} was written in a way this editor cannot keep exactly, so axle may read the saved value differently for some values of X. It will be saved as shown here. Edit it, or keep it as shown",
  ]);
  expect(riskIssues(doc, risks)[0]!.accept).toBe("a ${X} c");
});

test("the warning goes away once the value is edited, removed, or kept as shown", () => {
  const { doc, risks } = open(`name: "a\n  \${X}\n  c"\n${BASE}`);
  expect(warnings(setIn(doc, ["name"], "a ${X} d"), risks)).toEqual([]);
  expect(warnings(setIn(doc, ["name"], undefined), risks)).toEqual([]);
  expect(warnings(doc, risks, new Set(["a ${X} c"]))).toEqual([]);
  // Undo restores the value from the file, and with it the warning (unless it was kept as shown).
  expect(warnings(setIn(setIn(doc, ["name"], "x"), ["name"], "a ${X} c"), risks)).toHaveLength(1);
});

test("the warning follows the value when items move", () => {
  const { doc, risks } = open(
    `endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n  - path: "/b\n      \${P}"\n    backends:\n      - hosts: [http://h:1]\n`,
  );
  expect(warnings(doc, risks).map(line => line.split(":")[0])).toEqual(["warning endpoints[1].path"]);
  const moved = moveItem(doc, ["endpoints"], 1, 0);
  expect(warnings(moved, risks).map(line => line.split(":")[0])).toEqual(["warning endpoints[0].path"]);
  expect(warnings(removeItem(doc, ["endpoints"], 1), risks)).toEqual([]);
});

test("the warning sits where axle's reading changes, not on other uses of the variable", () => {
  // Only `name` changes (the escaped brace ends the placeholder early once written plainly).
  const { doc, risks } = open(`name: "\${X:-a\\x7Db}"\nserver:\n  request_id_header: "\${X:-X-Request-Id}"\n${BASE}`);
  expect(warnings(doc, risks).map(line => line.split(":")[0])).toEqual(["warning name"]);
});

test("a copy of the value is flagged too", () => {
  const { doc, risks } = open(`name: "a\n  \${X}\n  c"\n${BASE}`);
  const copied = setIn(doc, ["logging", "level"], "a ${X} c");
  expect(warnings(copied, risks).map(line => line.split(":")[0])).toEqual(["warning name", "warning logging.level"]);
});

test("values from the file that are safe, and values typed in the form, are never flagged", () => {
  const { doc, risks } = open(`name: "\${X}"\nserver:\n  max_connections: \${M}\n${BASE}`);
  expect(risks).toEqual([]);
  const typed = setIn(setIn(doc, ["logging", "level"], "${X}"), ["server", "timeout"], raw("${T}"));
  expect(warnings(typed, risks)).toEqual([]);
});

test("a risk that cannot be pinned to a value is reported for the whole file", () => {
  // The variable stands for part of the YAML structure, so no single value holds it.
  const { doc, risks } = open(`name: x\n\${EXTRA}\n${BASE}`.replace("name: x\n${EXTRA}\n", 'name: "x"\n'));
  expect(warnings(doc, risks)).toEqual([]);
  expect(warnings({}, [{ name: "Y", values: [] }])).toEqual([
    "warning (root): Saving may change what axle loads: ${Y} could not be checked, or are written in a way this editor cannot keep exactly. Check where the file uses it",
  ]);
  // Many such variables make one warning, not one each.
  const many = Array.from({ length: 8 }, (_, index) => ({ name: `V${index}`, values: [] }));
  expect(warnings({}, many)).toHaveLength(1);
  expect(warnings({}, many)[0]).toContain("${V0}, ${V1}, ${V2}, ${V3}, ${V4} and 3 more");
});

test("every place a variable changes is marked, not just the first one found", () => {
  const { doc, risks } = open(`name: "a\n  \${ENV}\n  c"\n${BASE}        group: &g "p \${ENV}"\n`);
  expect(warnings(doc, risks).map(line => line.split(":")[0])).toEqual([
    "warning name",
    "warning endpoints[0].backends[0].group",
  ]);
});

test("a difference caused by one variable is not charged to the others", () => {
  const { risks } = open(`name: "\${D:-a\\x7Db}"\nauth:\n  jwt:\n    secret: "\${JWT_SECRET}"\n${BASE}`);
  expect(risks.map(risk => risk.name)).toEqual(["D"]);
});

test("a single-quoted placeholder behind an anchor is caught by the doubled-quote probe", () => {
  const { risks } = open(`name: &n 'p \${X}'\n${BASE}`);
  expect(risks.map(risk => risk.name)).toEqual(["X"]);
});

test("a merge key next to a placeholder key is a whole-file risk", () => {
  const { doc, risks } = open(`request_headers: &d\n  X-A: a\nresponse_headers:\n  <<: *d\n  \${K}: v\n${BASE}`);
  expect(risks).toEqual([{ name: "K", values: [] }]);
  expect(warnings(doc, risks)).toHaveLength(1);
});

test("variables that differ only when unset together are caught when one is also in a key", () => {
  const { risks } = open(
    `${BASE}        fallback:\n          k0: [\n            a,\n            \${D}\${A}\n          ]\n          "x-\${A}": v\n`,
  );
  expect(risks.map(risk => risk.name).sort()).toEqual(["A", "D"]);
});

test("a lone dash is probed exactly even next to other variables", () => {
  const { risks } = open(`name: "\${NAME:-edge}"\n${BASE}        fallback:\n          k:\n            \${X}\n`);
  expect(risks.map(risk => risk.name)).toEqual(["X"]);
});

test("stopped early, a variable already found risky also gets the whole-file warning", () => {
  // `ENV` changes two places; stopped after any number of checks, either both are found or the
  // warning covers the whole file.
  const text = `name: "a\n  \${ENV}\n  c"\n${BASE}        group: &g "p \${ENV}"\n`;
  const loaded = loadYaml(text);
  if (!loaded.ok) throw new Error("not opened");
  const full = savingRisks(text, loaded.doc);
  expect(full[0]!.values).toHaveLength(2);
  for (let checks = 0; checks < 60; checks++) {
    const partial = savingRisks(text, loaded.doc, [], { checks });
    if (JSON.stringify(partial) !== JSON.stringify(full)) expect(partial).toEqual([{ name: "ENV", values: [] }]);
  }
});

test("a lone dash is tried exactly for every free-form value that is a whole placeholder", () => {
  const { risks } = open(
    `${BASE}        fallback:\n          k:\n            \${X}\n          j:\n            \${Y}\n`,
  );
  expect(risks.map(risk => risk.name).sort()).toEqual(["X", "Y"]);
});

test("variables unset together are still unset together when keys force layered probing", () => {
  // Two key variables in one block cannot both be unset (the keys would collide), so the probe
  // falls back to layers; `D` and `A` must still be unset together in one of them.
  const { risks } = open(
    `${BASE}        fallback:\n          k0: [\n            a,\n            \${D}\${A}\n          ]\n          "x-\${A}": v\n          "x-\${B}": v\n`,
  );
  expect(risks.map(risk => risk.name)).toEqual(expect.arrayContaining(["A", "D"]));
});
