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

test("an unquoted placeholder on the line after its key in free-form JSON is marked", () => {
  const { risks } = open(`name: "\${NAME:-edge}"\n${BASE}        fallback:\n          k:\n            \${X}\n`);
  expect(risks).toEqual([{ name: "X", values: [raw("${X}")] }]);
});

test("the same placeholder on the key's line is not marked", () => {
  const { risks } = open(`${BASE}        fallback:\n          k: \${X}\n`);
  expect(risks).toEqual([]);
});

test("a key variable that empties its key when unset does not hide a pair unset together", () => {
  const { risks } = open(
    `response_headers:\n  \${HDR}: v\n${BASE}        extra_headers:\n          X-\${A:-a}: v\n        fallback:\n          k0: [\n            a,\n            \${D}\${A}\n          ]\n`,
  );
  expect(risks.map(risk => risk.name).sort()).toEqual(["A", "D"]);
});

test("a merge beside a placeholder key under another placeholder key is a whole-file risk", () => {
  const { risks } = open(`request_headers: &d\n  X-A: a\n\${S}:\n  <<: *d\n  \${K}: v\n${BASE}`);
  expect(risks.every(risk => risk.values.length === 0)).toBe(true);
  expect(risks.map(risk => risk.name).sort()).toEqual(["K", "S"]);
});

test("many anchored placeholders are each marked, not turned into one whole-file warning", () => {
  const hosts = Array.from({ length: 40 }, (_, i) => `          - &h${i} "\${H${i}:-http://h${i}:1}"\n`).join("");
  const quiet = Array.from({ length: 200 }, (_, i) => `    - "\${Q${i}:-10.0.0.${i % 250}/32}"\n`).join("");
  const { risks } = open(
    `server:\n  trusted_proxies:\n${quiet}endpoints:\n  - path: /a\n    backends:\n      - hosts:\n${hosts}`,
  );
  expect(risks).toHaveLength(40);
  expect(risks.every(risk => risk.values.length === 1 && !risk.wholeFile)).toBe(true);
});

test("a variable that only breaks the file when unset is set aside, whatever the reason", () => {
  const pair = "          k0: [\n            a,\n            ${D}${A}\n          ]\n";
  for (const extra of [
    `          "\${A}": v\n`,
    "          env${E}: 1\n          env: 2\n        extra_headers:\n          X-${A:-a}: v\n",
    "          bin: ${E:-!!binary} YWJj\n",
  ]) {
    const { risks } = open(`response_headers:\n  \${HDR}: v\n${BASE}        fallback:\n${pair}${extra}`);
    expect(risks.map(risk => risk.name)).toEqual(expect.arrayContaining(["A", "D"]));
  }
});

test("a placeholder value on the next line under a header name is not marked", () => {
  const { risks } = open(`response_headers:\n  X-\${K:-a}:\n    \${X:-v}\n${BASE}`);
  expect(risks).toEqual([]);
});

test("a pair naming two keys of one block is unset together when another key breaks the file", () => {
  const { risks } = open(
    "response_headers:\n  ${HDR}: v\n  X-${NET:-n}: a\n  Y-${MASK:-m}: b\nserver:\n  trusted_proxies: [\n    127.0.0.1/32,\n    ${NET}${MASK}\n  ]\n" +
      BASE,
  );
  expect(risks.map(risk => risk.name).sort()).toEqual(["MASK", "NET"]);
  // The same with a key that only collides with another when unset.
  const collides = open(
    "response_headers:\n  ${HDR:-}x: v\n  X-${NET:-n}: a\n  Y-${MASK:-m}: b\n  x: c\nserver:\n  trusted_proxies: [\n    127.0.0.1/32,\n    ${NET}${MASK}\n  ]\n" +
      BASE,
  );
  expect(collides.risks.map(risk => risk.name).sort()).toEqual(["MASK", "NET"]);
});

test("many header names that are bare placeholders open quickly and clean", () => {
  // One per endpoint: unset, each makes axle refuse the file, so groups of them would never read.
  const endpoints = Array.from(
    { length: 200 },
    (_, i) =>
      `  - path: /e${i}\n    response_headers:\n      \${H${i}}: v\n    backends:\n      - hosts: [http://h:1]\n`,
  ).join("");
  const { risks } = open(`endpoints:\n${endpoints}`);
  expect(risks).toEqual([]);
});

test("stopped early, places already found stay marked beside the whole-file warning", () => {
  const text = `name: &n "p \${ENV}"\n${BASE}        group: &g "q \${ENV}"\n        url_pattern: "\${OTHER}"\n`;
  const loaded = loadYaml(text);
  if (!loaded.ok) throw new Error("not opened");
  const partial = Array.from({ length: 40 }, (_, checks) => savingRisks(text, loaded.doc, [], { checks }));
  const kept = partial.find(risks => risks.some(risk => risk.wholeFile && risk.values.length > 0));
  expect(kept?.find(risk => risk.name === "ENV")?.values.sort()).toEqual(["p ${ENV}", "q ${ENV}"]);
  // Never charged to a variable that does not change them.
  for (const risks of partial) expect(risks.find(risk => risk.name === "OTHER")?.values ?? []).toEqual([]);
});

test("an unreadable group is split at the variable that broke it", () => {
  // Without that, every anchored host would be found by halving a group of 240 variables.
  const hosts = Array.from({ length: 40 }, (_, i) => `          - &h${i} "\${H${i}:-http://h${i}:1}"\n`).join("");
  const quiet = Array.from({ length: 200 }, (_, i) => `    - "\${Q${i}:-10.0.0.${i % 250}/32}"\n`).join("");
  const text = `server:\n  trusted_proxies:\n${quiet}endpoints:\n  - path: /a\n    backends:\n      - hosts:\n${hosts}`;
  const loaded = loadYaml(text);
  if (!loaded.ok) throw new Error("not opened");
  const risks = savingRisks(text, loaded.doc, [], { ms: 1e9, checks: 400 });
  expect(risks.filter(risk => risk.values.length === 1 && !risk.wholeFile)).toHaveLength(40);
});

test("stopped early, a variable already found risky also gets the whole-file warning", () => {
  // `ENV` changes two places; stopped after any number of checks, either both are found or the
  // warning also covers the whole file, keeping the places found so far.
  const text = `name: "a\n  \${ENV}\n  c"\n${BASE}        group: &g "p \${ENV}"\n`;
  const loaded = loadYaml(text);
  if (!loaded.ok) throw new Error("not opened");
  const full = savingRisks(text, loaded.doc);
  expect(full[0]!.values).toHaveLength(2);
  for (let checks = 0; checks < 60; checks++) {
    const partial = savingRisks(text, loaded.doc, [], { checks });
    if (JSON.stringify(partial) === JSON.stringify(full)) continue;
    expect(partial).toHaveLength(1);
    expect(partial[0]!.values.length === 0 || partial[0]!.wholeFile === true).toBe(true);
    for (const value of partial[0]!.values) expect(full[0]!.values).toContain(value);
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
