// Findings from the second review: placeholders in places the editor cannot always represent.
//
// For each input, under each environment, one of two things must hold:
// - axle loads the same config from the editor's output as from the input, or
// - the editor warns about it (`risks` names the variable, and the field holding the value is
//   flagged until it is edited), so the user knows before saving.
// Silently changing the meaning is the only failure.

import { beforeAll, expect, test } from "bun:test";
import { riskIssues } from "../src/core/risk";
import { hasRawPlaceholder, loadYaml, toJsonText, toYaml } from "../src/core/yaml";
import { validate } from "../src/core/validate";
import { axleLoad, axleRepo, buildDump } from "./axle";

let dump = "";
beforeAll(() => {
  const built = buildDump();
  if (!built)
    throw new Error(`Could not build the axle helper against ${axleRepo}. Set AXLE_REPO to an axle checkout.`);
  dump = built;
}, 600_000);

const BASE = "endpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n";
const be = (line: string) => BASE + line;
const SECRET = "0123456789abcdef0123456789abcdef";

const inputs: [string, string][] = [
  ["flow list default with a comma", `auth:\n  api_key:\n    keys: [\${API_KEYS:-key-one, key-two}]\n${BASE}`],
  ["flow list optional item", `auth:\n  api_key:\n    keys: [key-one, \${EXTRA_KEY}]\n${BASE}`],
  ["flow list optional item, free-form", be("        fallback: [1, ${X}]\n")],
  ["flow map default", `response_headers: {X-A: \${X:-b, X-C: d}}\n${BASE}`],
  ["quoted multi-line, own line", `name: "a\n  \${X}\n  c"\n${BASE}`],
  ["quoted multi-line, line start", `name: "a\n  \${X} c"\n${BASE}`],
  ["plain multi-line", `name: a\n  \${X}\n  c\n${BASE}`],
  ["folded block", `name: >\n  a\n  \${X}\n  c\n${BASE}`],
  ["folded block, one line", `name: >-\n  \${X}\n${BASE}`],
  ["block literal secret", `auth:\n  jwt:\n    secret: |-\n      \${JWT_SECRET}\n${BASE}`],
  ["block literal keep", `name: |+\n  \${X}\n\n${BASE}`],
  ["block literal clip, two lines", `name: |\n  a\n  \${X}\n${BASE}`],
  ["quoted newline then placeholder", `name: "a\\n\${X}"\n${BASE}`],
  ["quoted placeholder then newline", `name: "\${X}\\nrest"\n${BASE}`],
  ["quoted mid-line placeholder, newlines", `name: "a\\nb \${X} c\\nd"\n${BASE}`],
  [
    "anchor and quoted default with escapes",
    `cors:\n  allow_origin_regexes:\n    - &r "\${ORIGIN_RE:-^https://.*\\\\.example\\\\.com$}"\n${BASE}`,
  ],
  ["anchor and single-quoted default", `name: &n '\${X:-it''s}'\n${BASE}`],
  ["anchor and quoted placeholder", `name: &n "p \${X}"\n${BASE}`],
  ["!!str and quoted default", `name: !!str "\${X:-a\\nb}"\n${BASE}`],
  ["plain continuation starting with a quote", `name: hello\n  "w \${X:-a\\\\b}"\n${BASE}`],
  ["escaped brace in a default", `name: "\${X:-a\\x7Db}"\n${BASE}`],
  ["!!str plain placeholder", `name: !!str \${X}\n${BASE}`],
  ["plain key placeholder, free-form", be("        fallback:\n          ${X}: 1\n")],
  ["plain key placeholder, header", `response_headers:\n  \${X}: v\n${BASE}`],
  ["placeholder key in a typed block", `server:\n  \${K:-timeout}: 5s\n${BASE}`],
  ["placeholder key at the top", `\${K:-name}: 0x1F\n${BASE}`],
];

const ENVS: Record<string, string | undefined>[] = [
  {},
  { X: "" },
  { X: "x" },
  { X: " a" },
  { X: "a " },
  { X: "x\ny" },
  { X: "b\n" },
  { X: "a\\nb" },
  { X: "5" },
  { API_KEYS: "solo", EXTRA_KEY: "key-two", ORIGIN_RE: "^x$", K: "name" },
  { JWT_SECRET: `${SECRET}\n` },
  { JWT_SECRET: SECRET },
];

test("placeholders the editor cannot represent are flagged, never silently changed", () => {
  const silent: string[] = [];
  const refused: string[] = [];
  let compared = 0;
  let flagged = 0;
  for (const [label, input] of inputs) {
    const loaded = loadYaml(input);
    // Refusing to open a file is safe; it is counted so the test cannot pass by refusing everything.
    if (!loaded.ok) {
      refused.push(`${label}: ${loaded.errors[0]}`);
      continue;
    }
    const output = toYaml(loaded.doc);
    for (const env of ENVS) {
      const clean = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined)) as Record<
        string,
        string
      >;
      const before = axleLoad(dump, input, clean);
      if (!before.ok) continue;
      compared += 1;
      const after = axleLoad(dump, output, clean);
      if (after.ok && JSON.stringify(after.config) === JSON.stringify(before.config)) continue;
      if (loaded.risks.length > 0) {
        flagged += 1;
        continue;
      }
      silent.push(
        `${label} with ${JSON.stringify(clean)}:\n  wrote: ${JSON.stringify(output)}\n  axle: ${after.ok ? "loads differently" : after.error}`,
      );
    }
  }
  console.log(`compared ${compared} loads; ${flagged} differences were flagged when the file was opened`);
  if (refused.length) console.log(`refused to open:\n  ${refused.join("\n  ")}`);
  expect(silent).toEqual([]);
  expect(refused.length).toBeLessThan(4);
  expect(compared).toBeGreaterThan(150);
});

test("characters axle's reader rejects are written as escapes", () => {
  for (const ch of ["\\x7f", "\\x80", "\\x9f", "\\uFFFE", "\\uFFFF"]) {
    // Header names and values reject these characters, so a name and free-form JSON are used.
    const input = `name: "a${ch}b \${X}"\n${BASE}        fallback:\n          "k${ch}": "v ${ch}"\n`;
    const before = axleLoad(dump, input, {});
    expect(before.ok).toBe(true);
    const loaded = loadYaml(input);
    if (!loaded.ok) throw new Error(loaded.errors.join("\n"));
    const after = axleLoad(dump, toYaml(loaded.doc), {});
    expect(after).toEqual(before);
  }
});

test("reserved characters written as escapes are refused, not reinterpreted", () => {
  for (const input of [
    `name: "\\uE002hello"\n${BASE}`,
    `name: "\\uE0000\\uE001"\n${BASE}`,
    `name: "a\\uE000b"\n${BASE}`,
    `response_headers:\n  "\\uE003k": v\n${BASE}`,
    be('        fallback:\n          a: "\\uE0025"\n'),
  ]) {
    const loaded = loadYaml(input);
    expect(loaded.ok ? `opened: ${JSON.stringify(loaded.doc)}` : loaded.errors[0]).toContain("reserves for itself");
  }
});

test("other valid files the editor used to refuse", () => {
  const cases: [string, string][] = [
    [
      "two merge keys",
      `request_headers: &d\n  X-A: a\nset_response_headers: &e\n  X-C: c\nresponse_headers:\n  <<: *d\n  <<: *e\n${BASE}`,
    ],
  ];
  for (const [label, input] of cases) {
    const before = axleLoad(dump, input, {});
    const loaded = loadYaml(input);
    if (!loaded.ok) throw new Error(`${label}: ${loaded.errors[0]}`);
    expect(axleLoad(dump, toYaml(loaded.doc), {})).toEqual(before);
    expect(validate(loaded.doc).filter(issue => issue.severity === "error")).toEqual([]);
  }
});

test("duplicate keys that only collide after unescaping are refused", () => {
  for (const input of [
    `response_headers:\n  "X-$$": one\n  "X-$$": two\n${BASE}`,
    `response_headers:\n  "X-\${A}": one\n  "X-\${A}": two\n${BASE}`,
  ]) {
    expect(axleLoad(dump, input, { A: "a" }).ok).toBe(false);
    const loaded = loadYaml(input);
    expect(loaded.ok ? "opened" : loaded.errors[0]).toContain("appears twice");
  }
});

// --- Third review: a placeholder elsewhere in the file must not blind the detector -------------

const COMPANIONS: [string, string, string, Record<string, string>][] = [
  [
    "required secret",
    `auth:\n  jwt:\n    secret: "\${JWT_SECRET:?JWT_SECRET must be set}"\n`,
    "",
    { JWT_SECRET: SECRET },
  ],
  ["unquoted number", "", "        retries: ${RETRIES:-2}\n", {}],
  ["unquoted text", "server:\n  request_id_header: ${RID:-X-Request-Id}\n", "", {}],
  ["single-quoted text", "logging:\n  level: '${LOG_LEVEL:-info}'\n", "", {}],
  ["placeholder key without default", "", "        extra_headers:\n          ${HDR}: v\n", { HDR: "X-H" }],
  [
    "two placeholder keys",
    "",
    "        extra_headers:\n          X-${H1}: one\n          X-${H2}: two\n",
    { H1: "a", H2: "b" },
  ],
];

const DETECT_ONLY: [string, string][] = [
  ["multi-line flow list, optional item", "input_headers: [\n  a,\n  ${X}\n]\n"],
  ["multi-line flow list, default with comma", "input_headers: [\n  ${X:-a, b}\n]\n"],
  ["quoted multi-line", 'name: "a\n  ${X}\n  c"\n'],
  ["folded, mid-line", "name: >-\n  a ${X} c\n"],
  ["anchor + quoted placeholder", 'name: &n "p ${X}"\n'],
  ["anchor + single-quoted default", "name: &n '${X:-it''s}'\n"],
  ["!!str + quoted default", 'name: !!str "${X:-a\\nb}"\n'],
  ["placeholder key with default", "${X:-name}: 0x1F\n"],
  ["explicit block key", "response_headers:\n  ? |-\n    X-${X:-a}\n  : v\n"],
];

const XS: Record<string, string>[] = [
  {},
  { X: "x" },
  { X: " a" },
  { X: "x\ny" },
  { X: "b\n" },
  { X: "a\\nb" },
  { X: "it's" },
  { X: "5" },
];

test("an ordinary placeholder elsewhere in the file does not hide a risk", () => {
  const silent: string[] = [];
  for (const [label, front] of DETECT_ONLY) {
    for (const [companion, cFront, cBack, cEnv] of COMPANIONS) {
      const input = front + cFront + BASE + cBack;
      const loaded = loadYaml(input);
      if (!loaded.ok) continue;
      const output = toYaml(loaded.doc);
      for (const x of XS) {
        const env = { ...cEnv, ...x };
        const before = axleLoad(dump, input, env);
        if (!before.ok) continue;
        const after = axleLoad(dump, output, env);
        if (after.ok && JSON.stringify(after.config) === JSON.stringify(before.config)) continue;
        // A difference must be flagged on a field, or for the whole file.
        const marked = loaded.risks.length > 0 && riskIssues(loaded.doc, loaded.risks).length > 0;
        if (!marked) silent.push(`${label} + ${companion} with ${JSON.stringify(env)}`);
      }
    }
  }
  expect(silent).toEqual([]);
});

test("ordinary files raise no warning", async () => {
  const sample = await Bun.file(new URL("../src/core/fixtures/axle.sample.yaml", import.meta.url)).text();
  const files = [
    sample,
    sample.replace('level: "info"', "level: '${LOG_LEVEL:-info}'"),
    `name: $\${NOT_A_VAR}\nlogging:\n  level: "\${X:-info}"\n${BASE}`,
    `name: '\${X}'\n${BASE}`,
    `response_headers:\n  X-\${REGION:-eu}-Info: 100\n${BASE}`,
  ];
  for (const file of files) {
    const loaded = loadYaml(file);
    if (!loaded.ok) throw new Error(loaded.errors.join("\n"));
    expect(loaded.risks).toEqual([]);
    expect(validate(loaded.doc).filter(issue => issue.severity === "error")).toEqual([]);
  }
});

// --- Fourth review ------------------------------------------------------------------------------

test("placeholders in rare positions are flagged or kept exactly", () => {
  const cases: [string, string, Record<string, string>][] = [
    ["anchor + single-quoted, doubled quote", `name: &n 'p \${X}'\n${BASE}`, { X: "a''b" }],
    ["tag + single-quoted, doubled quote", `name: !!str 'p \${X}'\n${BASE}`, { X: "it''s" }],
    ["block under a placeholder key", `\${SECTION}:\n  request_id_header: 0x1F\n${BASE}`, { SECTION: "server" }],
    ["list under a placeholder key", `\${LIST}:\n  - 0x1F\n  - TRUE\n${BASE}`, { LIST: "input_headers" }],
    ["map under a placeholder key", be("        ${MAP}:\n          X-Build: 1_000\n"), { MAP: "extra_headers" }],
    ["quoted placeholder key", `"\${K}": 0x1F\n${BASE}`, { K: "name" }],
    [
      "merge next to a placeholder key",
      `request_headers: &d\n  X-A: a\nresponse_headers:\n  <<: *d\n  \${K}: v\n${BASE}`,
      { K: "X-A" },
    ],
    ["placeholder alone on the next line", be("        fallback:\n          k:\n            ${X}\n"), { X: "-" }],
  ];
  const silent: string[] = [];
  for (const [label, input, env] of cases) {
    const loaded = loadYaml(input);
    if (!loaded.ok) continue;
    const before = axleLoad(dump, input, env);
    const after = axleLoad(dump, toYaml(loaded.doc), env);
    const same =
      before.ok === after.ok && JSON.stringify(before.ok && before.config) === JSON.stringify(after.ok && after.config);
    if (!same && riskIssues(loaded.doc, loaded.risks).length === 0) silent.push(label);
  }
  expect(silent).toEqual([]);
});

// --- Fifth review -------------------------------------------------------------------------------

const FB = be("        fallback:\n");

test("fifth-review cases are flagged, refused, shown as errors, or kept exactly", () => {
  const cases: [string, string, Record<string, string>][] = [
    [
      "unset together, one also in a key",
      FB + '          k0: [\n            a,\n            ${D}${A}\n          ]\n          "x-${A}": v\n',
      {},
    ],
    [
      "unset together, a default in a key",
      "server:\n  trusted_proxies: [\n    127.0.0.1/32,\n    ${NET}${MASK}\n  ]\nresponse_headers:\n  X-${NET:-none}: v\n" +
        BASE,
      {},
    ],
    [
      "lone dash next to other variables",
      'name: "${NAME:-edge}"\n' + FB + "          k:\n            ${X}\n",
      { X: "-" },
    ],
    ["whitespace-only multi-line text", 'name: "  \\n"\n' + BASE, {}],
    ["whitespace lines with a tab", 'name: " \\n\\t\\n"\n' + BASE, {}],
    [
      "merge under a placeholder key",
      "request_headers: &d\n  X-A: a\n${SECTION}:\n  <<: *d\n  X-Build: 0x1F\n" + BASE,
      { SECTION: "response_headers" },
    ],
    ["null tag with content", be("        group: !!null x\n"), {}],
    ["int tag on a float in free-form JSON", FB + "          k: !!int 5.0\n", {}],
  ];
  const silent: string[] = [];
  for (const [label, input, env] of cases) {
    const loaded = loadYaml(input);
    if (!loaded.ok) continue;
    const before = axleLoad(dump, input, env);
    const after = axleLoad(dump, toYaml(loaded.doc), env);
    const same =
      before.ok === after.ok && JSON.stringify(before.ok && before.config) === JSON.stringify(after.ok && after.config);
    const shown =
      riskIssues(loaded.doc, loaded.risks).length +
      validate(loaded.doc).filter(issue => issue.severity === "error").length;
    if (!same && shown === 0) silent.push(label);
  }
  expect(silent).toEqual([]);
});

// --- Sixth review -------------------------------------------------------------------------------

test("sixth-review cases are flagged, refused, shown as errors, or kept exactly", () => {
  const cases: [string, string, Record<string, string>][] = [
    [
      "dash: value of fallback itself",
      FB.replace("        fallback:\n", "        fallback:\n          ${X}\n"),
      { X: "-" },
    ],
    ["dash: under a placeholder key", be("        ${K}:\n          k:\n            ${X}\n"), { K: "fallback", X: "-" }],
    ["dash: made by two placeholders", FB + "          k:\n            ${X}${Y}\n", { X: "-" }],
    [
      "dash: two key variables",
      FB +
        '          k:\n            ${X}\n          "x-${X}": v\n          j:\n            ${Z}\n          "z-${Z}": v\n',
      { X: "-", Z: "q" },
    ],
    [
      "unset pair next to a key variable with no default",
      "response_headers:\n  ${HDR}: v\n" +
        be(
          "        extra_headers:\n          X-${A:-a}: v\n        fallback:\n          k0: [\n            a,\n            ${D}${A}\n          ]\n",
        ),
      { HDR: "X-H" },
    ],
    [
      "merge beside a placeholder key under a placeholder key",
      "request_headers: &d\n  X-A: a\n${S}:\n  <<: *d\n  ${K}: v\n" + BASE,
      { S: "response_headers", K: "X-A" },
    ],
    [
      "merge of a flow map under a placeholder key",
      "request_headers: &d {X-A: ${V:-a}}\n${S}:\n  <<: *d\n  X-B: b\n" + BASE,
      { S: "response_headers" },
    ],
    ["block from the file with an indented default", "name: |\n  ${X:-  a}\n    b\n" + BASE, {}],
    ["free-form null tag on quoted text", FB + '          k: !!null "x"\n', {}],
  ];
  const silent: string[] = [];
  for (const [label, input, env] of cases) {
    const loaded = loadYaml(input);
    if (!loaded.ok) continue;
    const before = axleLoad(dump, input, env);
    const after = axleLoad(dump, toYaml(loaded.doc), env);
    const same =
      before.ok === after.ok && JSON.stringify(before.ok && before.config) === JSON.stringify(after.ok && after.config);
    const shown =
      riskIssues(loaded.doc, loaded.risks).length +
      validate(loaded.doc).filter(issue => issue.severity === "error").length;
    if (!same && shown === 0) silent.push(label);
  }
  expect(silent).toEqual([]);
});

// --- Seventh review -----------------------------------------------------------------------------

const PAIR = "          k0: [\n            a,\n            ${D}${A}\n          ]\n";

test("seventh-review cases are flagged, refused, shown as errors, or kept exactly", () => {
  const cases: [string, string, Record<string, string>][] = [
    [
      "unset pair beside an emptied quoted key",
      "response_headers:\n  ${HDR}: v\n" + FB + '          "${A}": v\n' + PAIR,
      { HDR: "X-H" },
    ],
    [
      "unset pair beside a key that collides when unset",
      FB + "          env${E}: 1\n" + PAIR + "          env: 2\n        extra_headers:\n          X-${A:-a}: v\n",
      { E: "x" },
    ],
    [
      "unset pair beside a default that is not valid YAML",
      FB + PAIR + "          bin: ${E:-!!binary} YWJj\n",
      { E: "x" },
    ],
    ["placeholder as an alias name", be("        group: &g1 grp\n        target: *${WHICH}\n"), { WHICH: "g1" }],
  ];
  const silent: string[] = [];
  for (const [label, input, env] of cases) {
    const loaded = loadYaml(input);
    if (!loaded.ok) continue;
    const before = axleLoad(dump, input, env);
    const after = axleLoad(dump, toYaml(loaded.doc), env);
    const same =
      before.ok === after.ok && JSON.stringify(before.ok && before.config) === JSON.stringify(after.ok && after.config);
    const shown =
      riskIssues(loaded.doc, loaded.risks).length +
      validate(loaded.doc).filter(issue => issue.severity === "error").length;
    if (!same && shown === 0) silent.push(label);
  }
  expect(silent).toEqual([]);
});

test("a block inside free-form JSON is not offered for editing as JSON", () => {
  const loaded = loadYaml(FB + "          msg: |\n            down in ${REGION}\n          code: 503\n");
  if (!loaded.ok) throw new Error("not opened");
  const fallback = loaded.doc.endpoints![0].backends[0].fallback;
  expect(hasRawPlaceholder(fallback)).toBe(true);
  expect(toJsonText(fallback)).not.toMatch(/[\uE000-\uE004]|"cdown/);
  expect(toJsonText(fallback)).toContain('"down in ${REGION}\\n"');
});

// --- Eighth review ------------------------------------------------------------------------------

test("eighth-review cases are flagged, refused, shown as errors, or kept exactly", () => {
  const cases: [string, string, Record<string, string>][] = [
    [
      "unset pair naming two keys of one block, beside a breaker",
      "response_headers:\n  ${HDR}: v\n  X-${NET:-n}: a\n  Y-${MASK:-m}: b\nserver:\n  trusted_proxies: [\n    127.0.0.1/32,\n    ${NET}${MASK}\n  ]\n" +
        BASE,
      { HDR: "X-H" },
    ],
    [
      "free-form version",
      "response_headers:\n  ${HDR}: v\n" + FB + "          x-${A}: 1\n          y-${D}: 2\n" + PAIR,
      { HDR: "X-H" },
    ],
  ];
  const silent: string[] = [];
  for (const [label, input, env] of cases) {
    const loaded = loadYaml(input);
    if (!loaded.ok) continue;
    const before = axleLoad(dump, input, env);
    const after = axleLoad(dump, toYaml(loaded.doc), env);
    const same =
      before.ok === after.ok && JSON.stringify(before.ok && before.config) === JSON.stringify(after.ok && after.config);
    const shown =
      riskIssues(loaded.doc, loaded.risks).length +
      validate(loaded.doc).filter(issue => issue.severity === "error").length;
    if (!same && shown === 0) silent.push(label);
  }
  expect(silent).toEqual([]);
});

test("an unquoted placeholder key in free-form JSON is not offered for editing as JSON", () => {
  const loaded = loadYaml(FB + "          ${K}: 1\n          code: 503\n");
  if (!loaded.ok) throw new Error("not opened");
  const fallback = loaded.doc.endpoints![0].backends[0].fallback;
  expect(hasRawPlaceholder(fallback)).toBe(true);
  expect(toJsonText(fallback)).toBe('{\n  "${K}": 1,\n  "code": 503\n}');
});

test("a whole-key placeholder that is unset makes axle refuse the file, so it need not be probed unset", () => {
  for (const input of [
    "response_headers:\n  ${H}: v\n" + BASE,
    "response_headers:\n  ${H:-}: v\n" + BASE,
    FB + "          ${H}  : v\n",
  ]) {
    expect(axleLoad(dump, input, {}).ok).toBe(false);
    expect(axleLoad(dump, input, { H: "" }).ok).toBe(false);
  }
});

// --- Ninth review -------------------------------------------------------------------------------

test("ninth-review cases are flagged, refused, shown as errors, or kept exactly", () => {
  const pairs = (count: number) =>
    "request_headers:\n" + Array.from({ length: count }, (_, i) => `  env${i}\${E${i}}: a\n  env${i}: b\n`).join("");
  const env = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`E${i}`, "x"]));
  const n1 =
    "response_headers:\n  X-${NET:-n}: a\n  Y-${MASK:-m}: b\nserver:\n  trusted_proxies: [\n    127.0.0.1/32,\n    ${NET}${MASK}\n  ]\n" +
    BASE;
  const cases: [string, string, Record<string, string>][] = [
    ["empty whole key after an explicit key", FB + "          ? k\n          ${H}: v\n", {}],
    ["empty-default whole key after an explicit key", FB + "          ? k\n          ${H:-}: v\n", {}],
    ["six breakers beside an unset pair", pairs(6) + n1, env(6)],
    ["twelve breakers beside an unset pair", pairs(12) + n1, env(12)],
  ];
  const silent: string[] = [];
  for (const [label, input, vars] of cases) {
    const loaded = loadYaml(input);
    if (!loaded.ok) continue;
    const before = axleLoad(dump, input, vars);
    const after = axleLoad(dump, toYaml(loaded.doc), vars);
    const same =
      before.ok === after.ok && JSON.stringify(before.ok && before.config) === JSON.stringify(after.ok && after.config);
    const shown =
      riskIssues(loaded.doc, loaded.risks).length +
      validate(loaded.doc).filter(issue => issue.severity === "error").length;
    if (!same && shown === 0) silent.push(label);
  }
  expect(silent).toEqual([]);
});
