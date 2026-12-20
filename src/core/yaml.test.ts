import { expect, test } from "bun:test";
import { asBlock, raw, rawFlow } from "./raw";
import { fromJsonText, hasRawPlaceholder, loadYaml, prune, savingRisks, toJsonText, toYaml } from "./yaml";
import type { JsonObject } from "./types";
import { validate } from "./validate";

const sample = await Bun.file(new URL("./fixtures/axle.sample.yaml", import.meta.url)).text();

function load(text: string): JsonObject {
  const result = loadYaml(text);
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result.doc;
}

test("loads a mapping and reports dropped comments", () => {
  const result = loadYaml('# gateway\nname: edge # inline\nserver:\n  listen: "0.0.0.0:80"\n');
  expect(result).toEqual({
    ok: true,
    doc: { name: "edge", server: { listen: "0.0.0.0:80" } },
    comments: 2,
    expanded: 0,
    risks: [],
  });
});

test("an empty file is an empty config", () => {
  expect(loadYaml("")).toEqual({ ok: true, doc: {}, comments: 0, expanded: 0, risks: [] });
  expect(loadYaml("# only a comment\n")).toEqual({ ok: true, doc: {}, comments: 1, expanded: 0, risks: [] });
});

test("rejects files that are not a single YAML mapping", () => {
  const errors = (text: string) => {
    const result = loadYaml(text);
    return result.ok ? [] : result.errors;
  };
  expect(errors("- a\n- b\n")).toEqual(["The top level of axle.yaml must be a mapping (key: value), not a list"]);
  expect(errors("just text")).toEqual(["The top level of axle.yaml must be a mapping (key: value), not text"]);
  expect(errors("a: 1\n---\nb: 2\n")).toEqual(["The file contains more than one YAML document"]);
  expect(errors("a: [1, 2\n")[0]).toMatch(/line 1|line 2/);
  expect(errors("a: 1\na: 2\n")[0]).toContain("Map keys must be unique");
});

test("a quoted placeholder is text; an unquoted one is kept exactly as written", () => {
  const doc = load(
    'auth:\n  jwt:\n    secret: "${JWT_SECRET}"\n    issuer: ${JWT_ISSUER}\nrate_limit:\n  per_second: ${RATE:-100}\nname: $${literal}\n',
  );
  expect(doc).toEqual({
    auth: { jwt: { secret: "${JWT_SECRET}", issuer: raw("${JWT_ISSUER}") } },
    rate_limit: { per_second: raw("${RATE:-100}") },
    name: "$${literal}",
  });
  // Unset, `issuer: ${JWT_ISSUER}` means "no issuer" to axle while `"${JWT_ISSUER}"` means "".
  expect(toYaml(doc)).toBe(
    'name: "$${literal}"\nrate_limit:\n  per_second: ${RATE:-100}\nauth:\n  jwt:\n    secret: "${JWT_SECRET}"\n    issuer: ${JWT_ISSUER}\n',
  );
});

test("YAML punctuation inside an unquoted placeholder is not YAML", () => {
  const source =
    "auth:\n  jwt:\n    secret: ${JWT_SECRET:?JWT_SECRET must be set #see README}\n" +
    "name: ${NAME:?NAME is required: see docs}\n" +
    "server: {listen: ${LISTEN:-0.0.0.0:9000}}\n" +
    "endpoints:\n  - path: /a\n    backends:\n      - hosts: [${H1}, ${H2:-http://b:2}]\n";
  const result = loadYaml(source);
  if (!result.ok) throw new Error(result.errors.join("\n"));
  expect(result.comments).toBe(0);
  expect(result.doc).toEqual({
    auth: { jwt: { secret: raw("${JWT_SECRET:?JWT_SECRET must be set #see README}") } },
    name: raw("${NAME:?NAME is required: see docs}"),
    // In a `[ ]` or `{ }` the variable can add or remove items, so the collection is kept as written.
    server: rawFlow("{listen: ${LISTEN:-0.0.0.0:9000}}"),
    endpoints: [{ path: "/a", backends: [{ hosts: rawFlow("[${H1}, ${H2:-http://b:2}]") }] }],
  });
  expect(result.risks).toEqual([]);
  expect(toYaml(result.doc)).toBe(
    "name: ${NAME:?NAME is required: see docs}\n" +
      "server: {listen: ${LISTEN:-0.0.0.0:9000}}\n" +
      "auth:\n  jwt:\n    secret: ${JWT_SECRET:?JWT_SECRET must be set #see README}\n" +
      'endpoints:\n  - path: "/a"\n    backends:\n      - hosts: [${H1}, ${H2:-http://b:2}]\n',
  );
});

test("placeholders keep their escapes when the quoting style changes", () => {
  const doc = load(
    'name: \'${N:-it\'\'s}\'\nrequest_headers:\n  X-A: "${A:-say \\"hi\\" \\\\ there}"\n  X-B: |-\n    ${B:-in a block}\n  X-C: "${C:-line1\\nline2}"\n',
  );
  expect(doc).toEqual({
    name: "${N:-it's}",
    request_headers: {
      "X-A": '${A:-say "hi" \\ there}',
      // A block stays a block: axle pastes the variable's lines into it.
      "X-B": asBlock("${B:-in a block}", "-"),
      "X-C": "${C:-line1\nline2}",
    },
  });
  // Text is double-quoted, and a placeholder is never split across lines.
  expect(toYaml(doc)).toBe(
    'name: "${N:-it\'s}"\nrequest_headers:\n  X-A: "${A:-say \\"hi\\" \\\\ there}"\n  X-B: |-\n    ${B:-in a block}\n  X-C: "${C:-line1\\nline2}"\n',
  );
  expect(load(toYaml(doc))).toEqual(doc);
});

test("text that only looks like a placeholder stays literal", () => {
  // `\u0024` is a `$` written so that axle does not treat it as the start of a placeholder.
  const doc = load('name: "a\\u0024{S} b"\n');
  expect(doc).toEqual({ name: "a$${S} b" });
  expect(toYaml(doc)).toBe('name: "a$${S} b"\n');
});

test("placeholders in keys", () => {
  const doc = load('response_headers:\n  "${LEAD}": v\n  ${PLAIN}: w\n  "<<": x\n');
  // An unquoted key stays unquoted: axle trims spaces from it, but not from a quoted one. The
  // field a placeholder key stands for is unknown, so an unquoted value under it, quoted key or
  // not, is kept exactly as written.
  expect(doc).toEqual({ response_headers: { "${LEAD}": raw("v"), [raw("${PLAIN}")]: raw("w"), "<<": "x" } });
  expect(toYaml(doc)).toBe('response_headers:\n  "${LEAD}": v\n  ${PLAIN}: w\n  "<<": "x"\n');
  const typed = load("server:\n  ${K}: 0x1F\n${K2:-name}: TRUE\n");
  // Unknown keys (and placeholder keys) come after the known fields, in their original order.
  expect(toYaml(typed)).toBe("server:\n  ${K}: 0x1F\n${K2:-name}: TRUE\n");
});

test("only true and false are booleans; anything else is kept and reported", () => {
  expect(load("server:\n  access_log: yes\n  tcp_nodelay: true\n  http3: TRUE\n")).toEqual({
    server: { access_log: raw("yes"), tcp_nodelay: true, http3: true },
  });
});

test("unquoted numbers and booleans in text fields are read as text, like axle does", () => {
  expect(
    load("name: 123\nresponse_headers:\n  X-Version: 2.0\n  X-On: true\nserver:\n  max_connections: 500\n"),
  ).toEqual({
    name: "123",
    response_headers: { "X-Version": "2.0", "X-On": "true" },
    server: { max_connections: 500 },
  });
  expect(
    load("endpoints:\n  - path: /\n    backends:\n      - hosts: [8080]\n        retry_on_status: [503]\n"),
  ).toEqual({
    endpoints: [{ path: "/", backends: [{ hosts: ["8080"], retry_on_status: [503] }] }],
  });
});

test("number spellings axle accepts are read as numbers", () => {
  expect(
    load(
      "server:\n  max_connections: 1_000\n  pool_max_idle_per_host: 0x1F\n  max_body_bytes: 0b101\n  http3_alt_svc_max_age: +5\n" +
        "rate_limit:\n  per_second: 1e3\n  burst: 0o17\ntracing:\n  sample_ratio: .5\n",
    ),
  ).toEqual({
    server: { max_connections: 1000, pool_max_idle_per_host: 31, max_body_bytes: 5, http3_alt_svc_max_age: 5 },
    rate_limit: { per_second: 1000, burst: 15 },
    tracing: { sample_ratio: 0.5 },
  });
});

test("values axle would reject are kept as written, not silently repaired", () => {
  const doc = load(
    "server:\n  max_connections: 1.0\n  pool_max_idle_per_host: 010\n  max_body_bytes: lots\nrate_limit:\n  per_second: 1_0.5\n",
  );
  expect(doc).toEqual({
    server: { max_connections: raw("1.0"), pool_max_idle_per_host: raw("010"), max_body_bytes: raw("lots") },
    rate_limit: { per_second: raw("1_0.5") },
  });
  expect(toYaml(doc)).toBe(
    "server:\n  max_body_bytes: lots\n  pool_max_idle_per_host: 010\n  max_connections: 1.0\nrate_limit:\n  per_second: 1_0.5\n",
  );
});

test("integers too large for a JavaScript number are kept exactly", () => {
  const doc = load("server:\n  cache_total_max_bytes: 9007199254740993\n");
  expect(doc).toEqual({ server: { cache_total_max_bytes: raw("9007199254740993") } });
  expect(toYaml(doc)).toBe("server:\n  cache_total_max_bytes: 9007199254740993\n");
});

test("every spelling of null is null", () => {
  expect(
    load("server:\n  connect_timeout: ~\n  http_listen: Null\n  admin_listen: NULL\n  tls:\ncors: null\n"),
  ).toEqual({
    server: { connect_timeout: null, http_listen: null, admin_listen: null, tls: null },
    cors: null,
  });
  expect(load('server:\n  admin_listen: "null"\n')).toEqual({ server: { admin_listen: "null" } });
});

test("tags decide between text and typed", () => {
  expect(load('name: !!str 123\nserver:\n  max_connections: !!int "100"\n')).toEqual({
    name: "123",
    server: { max_connections: 100 },
  });
  const binary = loadYaml("name: !!binary aGVsbG8=\n");
  expect(binary.ok ? [] : binary.errors).toEqual([
    "name: the YAML tag tag:yaml.org,2002:binary is not supported by this editor",
  ]);
});

test("anchors and aliases are expanded", () => {
  const result = loadYaml('request_headers: &h\n  X-A: "1"\nresponse_headers: *h\n');
  expect(result).toEqual({
    ok: true,
    doc: { request_headers: { "X-A": "1" }, response_headers: { "X-A": "1" } },
    comments: 0,
    expanded: 1,
    risks: [],
  });
});

test("merge keys copy the anchor in without overriding what is written", () => {
  const result = loadYaml(
    'endpoints:\n  - &base\n    path: /a\n    timeout: 9s\n    backends:\n      - hosts: ["http://a:1"]\n' +
      "  - <<: *base\n    path: /b\n  - path: /c\n    timeout: 1s\n    <<: *base\n",
  );
  if (!result.ok) throw new Error(result.errors.join("\n"));
  const backends = [{ hosts: ["http://a:1"] }];
  expect(result.doc.endpoints).toEqual([
    { path: "/a", timeout: "9s", backends },
    { path: "/b", timeout: "9s", backends },
    { path: "/c", timeout: "1s", backends },
  ]);
  expect(result.expanded).toBeGreaterThan(0);
  expect(toYaml(result.doc)).not.toContain("<<");
});

test("a list of merge sources: earlier ones win", () => {
  const doc = load(
    'request_headers: &a\n  X-A: "1"\n  X-S: "a"\nresponse_headers: &b\n  X-B: "2"\n  X-S: "b"\nset_response_headers:\n  <<: [*a, *b]\n  X-C: "3"\n',
  );
  expect(doc.set_response_headers).toEqual({ "X-A": "1", "X-S": "a", "X-B": "2", "X-C": "3" });
});

test("files that would hang or exhaust memory are refused with a message", () => {
  const errors = (text: string) => {
    const result = loadYaml(text);
    return result.ok ? [] : result.errors;
  };
  expect(errors("response_headers: &x\n  a: *x\n")).toEqual([
    "response_headers.a: an alias refers to the block it is inside",
  ]);
  expect(errors("endpoints: &l\n  - *l\n")).toEqual(["endpoints[0]: an alias refers to the list it is inside"]);
  const bomb = `a: &a [x,x,x,x,x,x,x,x,x,x]\n${"bcdefgh"
    .split("")
    .map((name, index) => `${name}: &${name} [${Array(10).fill(`*${"abcdefgh"[index]}`).join(",")}]`)
    .join("\n")}\n`;
  const started = performance.now();
  expect(errors(bomb)).toEqual(["The file expands to more than a million values (check its anchors and aliases)"]);
  expect(performance.now() - started).toBeLessThan(5000);
  expect(errors("name: \uE000x\n")).toEqual([
    "The file contains characters this editor reserves for itself (U+E000 to U+E004)",
  ]);
  expect(errors("response_headers:\n  <<: plain\n")).toEqual([
    "response_headers: a merge key (<<) must refer to a mapping or a list of mappings",
  ]);
});

test("omits fields that are left at their default", () => {
  expect(
    prune({
      version: 1,
      name: "axle",
      server: { listen: "0.0.0.0:8080", timeout: "3000ms", tcp_nodelay: true, trusted_proxies: [] },
      logging: { level: "info", format: "pretty" },
      request_headers: {},
      endpoints: [],
      cluster: null,
    }),
  ).toEqual({});
  expect(prune({ server: { timeout: "5s", tcp_nodelay: false }, logging: { format: "json" } })).toEqual({
    server: { timeout: "5s", tcp_nodelay: false },
    logging: { format: "json" },
  });
});

test("keeps optional blocks that are switched on, even when all their fields are defaults", () => {
  expect(
    prune({
      cors: { allow_origins: ["*"], max_age: "12h" },
      server: { compression: { enabled: true, min_bytes: 1024 } },
    }),
  ).toEqual({
    server: { compression: {} },
    cors: {},
  });
});

test("keeps required fields, list items, explicit overrides, and unknown fields", () => {
  expect(
    prune({
      endpoints: [
        {
          path: "/",
          method: "GET",
          input_headers: [],
          access_log: false,
          timeout: null,
          backends: [{ hosts: ["http://a:1", { url: "http://b:2", weight: 1 }], retries: 0, on_error: "fail" }, {}],
        },
      ],
      server: { upstream_tcp_keepalive: null, mystery: 1 },
    }),
  ).toEqual({
    server: { upstream_tcp_keepalive: null, mystery: 1 },
    endpoints: [
      {
        path: "/",
        access_log: false,
        input_headers: [],
        backends: [{ hosts: ["http://a:1", { url: "http://b:2" }] }, {}],
      },
    ],
  });
});

test("keeps a required block even when it is empty", () => {
  expect(prune({ endpoints: [{ path: "/", mirror: { backend: {}, percentage: 100 } }] })).toEqual({
    endpoints: [{ path: "/", mirror: { backend: {} } }],
  });
});

test("writes keys in schema order with quoted text and compact short lists", () => {
  const yaml = toYaml({
    endpoints: [
      {
        backends: [
          {
            url_pattern: "/users/{id}",
            hosts: ["http://users:8080"],
            mapping: { "address.city": "city" },
            retry_on_status: [502, 503],
          },
        ],
        method: "POST",
        path: "/v1/users/{id}",
        response_headers: { "X-Gateway": "axle" },
      },
    ],
    server: { max_body_bytes: 1048576, listen: "0.0.0.0:9000", access_log: true },
    name: "edge",
    cors: {},
    tracing: { sample_ratio: 0.1, enabled: true },
  });
  expect(yaml).toBe(`name: "edge"
server:
  listen: "0.0.0.0:9000"
  max_body_bytes: 1048576
  access_log: true
tracing:
  enabled: true
  sample_ratio: 0.1
cors: {}
endpoints:
  - path: "/v1/users/{id}"
    method: "POST"
    response_headers:
      X-Gateway: "axle"
    backends:
      - hosts: ["http://users:8080"]
        url_pattern: "/users/{id}"
        mapping:
          address.city: "city"
        retry_on_status: [502, 503]
`);
});

test("text that looks like another type stays text; multi-line text uses a block", () => {
  const doc: JsonObject = {
    name: "true",
    response_headers: { "X-Num": "123", "123": "n", "": "empty" },
    auth: { jwt: { secret: "-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----\n", algorithm: "RS256" } },
  };
  const yaml = toYaml(doc);
  expect(yaml).toContain('name: "true"');
  expect(yaml).toContain('X-Num: "123"');
  expect(yaml).toContain("secret: |\n      -----BEGIN PUBLIC KEY-----\n      MIIB\n");
  expect(load(yaml)).toEqual(doc);
});

test("long lists and lists with placeholders are written one item per line", () => {
  const yaml = toYaml({
    server: { trusted_proxies: Array.from({ length: 12 }, (_, i) => `10.${i}.0.0/16`) },
    endpoints: [{ path: "/", backends: [{ retry_on_status: [raw("${RETRY}")], hosts: ["${HOST}"] }] }],
  });
  expect(yaml).toContain('  trusted_proxies:\n    - "10.0.0.0/16"\n    - "10.1.0.0/16"\n');
  expect(yaml).toContain("retry_on_status:\n          - ${RETRY}\n");
  expect(yaml).toContain('- hosts:\n          - "${HOST}"\n');
});

test("an unquoted value that cannot stay unquoted is quoted rather than corrupting the file", () => {
  // Reported as a problem by validate(); the file must still be valid YAML.
  expect(toYaml({ server: { max_connections: raw("${A} ") }, name: raw("a: b") })).toBe(
    'name: "a: b"\nserver:\n  max_connections: "${A} "\n',
  );
});

test("free-form JSON keeps what a JavaScript number would lose", () => {
  const doc = load(
    "endpoints:\n  - path: /\n    backends:\n      - fallback: {a: 1.0, b: 12345678901234567890, c: 1, d: .5, e: yes, f: ~, h: 0x10}\n",
  );
  const fallback = (doc.endpoints as { backends: { fallback: Record<string, unknown> }[] }[])[0]!.backends[0]!.fallback;
  expect(fallback).toEqual({
    a: raw("1.0"),
    b: raw("12345678901234567890"),
    c: 1,
    d: 0.5,
    e: "yes",
    f: null,
    h: 16,
  });
  expect(toYaml(doc)).toContain(
    'fallback:\n          a: 1.0\n          b: 12345678901234567890\n          c: 1\n          d: 0.5\n          e: "yes"\n          f: null\n          h: 16\n',
  );
});

test("JSON text for the free-form field round-trips verbatim numbers", () => {
  const value = { a: raw("1.0"), b: raw("12345678901234567890"), c: [1, "x", null], d: {} };
  const text = toJsonText(value);
  expect(text).toBe(
    '{\n  "a": 1.0,\n  "b": 12345678901234567890,\n  "c": [\n    1,\n    "x",\n    null\n  ],\n  "d": {}\n}',
  );
  expect(fromJsonText(text)).toEqual(value);
  expect(fromJsonText('{"__proto__": 1, "k": 2}')).toEqual({ k: 2 });
  expect(() => fromJsonText("{nope")).toThrow();
  expect(hasRawPlaceholder(value)).toBe(false);
  expect(hasRawPlaceholder({ a: [raw("${G}")] })).toBe(true);
});

test("a file whose placeholders cannot be kept exactly says so when opened", () => {
  const risky = loadYaml(
    'name: "a\n  ${X}\n  c"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: [http://h:1]\n',
  );
  expect(risky.ok && risky.risks).toEqual([{ name: "X", values: ["a ${X} c"] }]);
  const safe = loadYaml('name: "${X}"\nauth:\n  jwt:\n    secret: |-\n      ${S}\nserver: {listen: ${L:-0.0.0.0:9}}\n');
  expect(safe.ok && safe.risks).toEqual([]);
});

test("characters axle rejects when written literally are written as escapes", () => {
  const yaml = toYaml({ name: "a\u007fb\u0085c\uFFFE", response_headers: { "k\u0080": "v" } });
  expect(yaml).toBe(
    'name: "a\\u007fb\\x85c\\u00fffe"\nresponse_headers:\n  "k\\u0080": "v"\n'
      .replace("\\x85", "\\u0085")
      .replace("\\u00fffe", "\\ufffe"),
  );
  expect(load(yaml)).toEqual({ name: "a\u007fb\u0085c\uFFFE", response_headers: { "k\u0080": "v" } });
});

test("reserved characters cannot sneak in through escapes or JSON", () => {
  const refused = loadYaml('name: "\\uE002null"\n');
  expect(refused.ok ? "opened" : refused.errors[0]).toContain("reserves for itself");
  expect(() => fromJsonText('{"a": "\\uE002null"}')).toThrow();
  expect(() => fromJsonText('{"a": 1e400}')).toThrow();
});

test("a key that appears twice once unescaped is refused", () => {
  const result = loadYaml('response_headers:\n  "X-$$": one\n  "X-$$": two\n');
  expect(result.ok ? "opened" : result.errors[0]).toBe("response_headers: the key X-$$ appears twice");
});

test("a variable that cannot be checked at all is reported, not assumed safe", () => {
  // The two keys are the same for every value of H, so no substituted file can be read.
  const result = loadYaml("response_headers:\n  ${H}: one\n  ${H:-}: two\n");
  expect(result.ok && result.risks).toEqual([{ name: "H", values: [] }]);
});

test("a flow list with an alias inside is not kept verbatim (it would not stand on its own)", () => {
  const doc = load("endpoints:\n  - path: /a\n    backends:\n      - group: &g grp\n        allow: [*g, ${Y}]\n");
  expect(() => toYaml(doc)).not.toThrow();
  expect(toYaml(doc)).toContain('allow:\n          - "grp"\n          - ${Y}\n');
});

test("a one-line JSON-style file with a placeholder opens", () => {
  const result = loadYaml('{"name":${X},"endpoints":[{"path":"/a","backends":[{"hosts":["http://h:1"]}]}]}\n');
  expect(result.ok && result.doc.name).toBe(raw("${X}"));
});

test("a tag that does not fit the field is kept with its placeholder, not with the editor's tokens", () => {
  const yaml = toYaml(load("name: !!int ${X:-5}\nrate_limit:\n  per_second: !!int 5\n"));
  expect(yaml).toBe("name: !!int ${X:-5}\nrate_limit:\n  per_second: !!int 5\n");
  expect(/[\uE000-\uE004]/.test(yaml)).toBe(false);
});

test("characters axle rejects anywhere in a file are reported when opening it", () => {
  const result = loadYaml("# comment \u0080\nname: edge\n");
  expect(result.ok ? "opened" : result.errors[0]).toStartWith(
    "Line 1 contains the character U+0080, which axle rejects",
  );
});

test("everything under a placeholder key keeps its spelling", () => {
  const doc = load('${SECTION}:\n  request_id_header: 0x1F\n  list:\n    - TRUE\n    - 1_000\n"X-${K}": 1.50\n');
  expect(toYaml(doc)).toBe(
    '${SECTION}:\n  request_id_header: 0x1F\n  list:\n    - TRUE\n    - 1_000\n"X-${K}": 1.50\n',
  );
});

test("a key with a type tag is refused", () => {
  const result = loadYaml("endpoints:\n  - path: /a\n    backends:\n      - fallback:\n          !!int 5: 1\n");
  expect(result.ok ? "opened" : result.errors[0]).toContain("a key with the YAML tag tag:yaml.org,2002:int");
});

test("a typed block with a character axle rejects literally is written quoted, with an escape", () => {
  expect(toYaml({ name: asBlock("a\u007f ${X:-d}", "-") })).toBe('name: "a\\u007f ${X:-d}"\n');
});

test("variables the time budget did not reach are reported, never assumed safe", () => {
  const text = 'name: "${A}"\nlogging:\n  level: "${B}"\n';
  expect(savingRisks(text, load(text))).toEqual([]);
  expect(savingRisks(text, load(text), [], { ms: 0 })).toEqual([
    { name: "A", values: [] },
    { name: "B", values: [] },
  ]);
});

test("whitespace-only multi-line text is written quoted, not as a block", () => {
  for (const text of ["  \n", "a\n \nb", " \n\t\n"]) {
    const written = toYaml({ name: text });
    expect(written.startsWith('name: "')).toBe(true);
    expect(load(written).name).toBe(text);
  }
  expect(toYaml({ name: "a\n\nb" })).toBe("name: |-\n  a\n\n  b\n");
});

test("a typed block whose default would change its indentation or leave it blank is written quoted", () => {
  expect(toYaml({ name: asBlock("${X:-  d}", "-", true) })).toBe('name: "${X:-  d}"\n');
  expect(toYaml({ name: asBlock("${X:-}\n", "", true) })).toBe('name: "${X:-}\\n"\n');
  expect(toYaml({ name: asBlock("${X}\n b", "-", true) })).toBe('name: "${X}\\n b"\n');
  expect(toYaml({ name: asBlock("${X:-a\nb}", "-", true) })).toBe('name: "${X:-a\\nb}"\n');
  expect(toYaml({ name: asBlock("${X:-d}\n", "", true) })).toBe("name: |\n  ${X:-d}\n");
});

test("a block read from the file is written back as a block, whatever its defaults", () => {
  const text = "name: |\n  ${X:-  a}\n    b\n";
  expect(toYaml(load(text))).toBe(text);
});

test("a merge key under a placeholder key keeps the merged values as written", () => {
  const text = "request_headers: &d\n  X-A: a\n${SECTION}:\n  <<: *d\n  X-Build: 0x1F\n";
  expect(toYaml(load(text))).toBe('request_headers:\n  X-A: "a"\n${SECTION}:\n  X-A: a\n  X-Build: 0x1F\n');
});

test("a tag whose content is not a value of that type is kept as written", () => {
  const text = "endpoints:\n  - path: /a\n    backends:\n      - fallback:\n          k: !!int 5.0\n";
  expect(toYaml(load(text))).toContain("          k: !!int 5.0\n");
});

test("a merge of a one-line flow map under a placeholder key is written as a mapping", () => {
  const text = "request_headers: &d {X-A: ${V:-a}}\n${S}:\n  <<: *d\n  X-B: b\n";
  expect(toYaml(load(text))).toBe("request_headers: {X-A: ${V:-a}}\n${S}:\n  X-A: ${V:-a}\n  X-B: b\n");
});

test("a list that contains itself under a placeholder key is refused at once", () => {
  const result = loadYaml("endpoints:\n  - path: /a\n    backends:\n      - ${K}: &l [a, *l]\n");
  expect(result.ok ? "opened" : result.errors[0]).toContain("an alias refers to the list it is inside");
});

test("aliases under a placeholder key count towards the million-value limit", () => {
  let anchors = "a0: &a0 [x, x, x, x, x, x, x, x, x, x]\n";
  for (let i = 1; i <= 6; i++)
    anchors += `a${i}: &a${i} [${Array.from({ length: 10 }, () => `*a${i - 1}`).join(", ")}]\n`;
  const result = loadYaml(`\${K}:\n  x-anchors:\n${anchors.replace(/^/gm, "    ").trimEnd()}\n`);
  expect(result.ok ? "opened" : result.errors[0]).toContain("more than a million values");
});

test("a placeholder in an anchor or alias name is refused with a readable message", () => {
  const result = loadYaml("name: &n1 a\nlogging:\n  level: *${WHICH}\n");
  expect(result.ok ? "opened" : result.errors[0]).toBe(
    "The anchor or alias *${WHICH} is built from a placeholder, which this editor does not support",
  );
});

test("a typed block whose last line can become empty is written quoted", () => {
  expect(toYaml({ name: asBlock(" a\n${X}", "-", true) })).toBe('name: " a\\n${X}"\n');
  expect(toYaml({ name: asBlock("$${X}\n${Y}", "-", true) })).toBe('name: "$${X}\\n${Y}"\n');
  expect(toYaml({ name: asBlock("x\n${X}\ny", "-", true) })).toBe("name: |-\n  x\n  ${X}\n  y\n");
});

test("a block value is shown in JSON as its text, and cannot be edited as JSON", () => {
  expect(toJsonText({ msg: asBlock("down ${R}\n", "") })).toBe('{\n  "msg": "down ${R}\\n"\n}');
  expect(hasRawPlaceholder({ msg: asBlock("down ${R}\n", "") })).toBe(true);
});

test("an unquoted value that looks like an alias is quoted, not a crash", () => {
  for (const value of [raw("*2"), raw("*on"), raw("*.${ORIGIN}")]) {
    const doc = { server: { max_connections: value }, cors: { allow_origins: [value] } };
    expect(() => toYaml(doc)).not.toThrow();
    expect(() => validate(doc)).not.toThrow();
  }
  expect(toYaml({ cors: { allow_origins: [raw("*.${ORIGIN}")] } })).toBe(
    'cors:\n  allow_origins:\n    - "*.${ORIGIN}"\n',
  );
});

test("empty lists and maps are written inline", () => {
  expect(
    toYaml({ endpoints: [{ path: "/", input_headers: [], backends: [{ fallback: { collection: [], meta: {} } }] }] }),
  ).toBe(
    'endpoints:\n  - path: "/"\n    input_headers: []\n    backends:\n      - fallback:\n          collection: []\n          meta: {}\n',
  );
});

test("an empty config is written as an empty file", () => {
  expect(toYaml({})).toBe("");
  expect(toYaml({ version: 1 })).toBe("");
});

test("saving the axle sample and loading it again changes nothing", () => {
  const doc = load(sample);
  const yaml = toYaml(doc);
  expect(yaml).not.toContain("#");
  expect(yaml).toContain('secret: "${JWT_SECRET}"');
  expect(yaml).toContain('- "${USERS_HOST:-https://jsonplaceholder.typicode.com}"');
  expect(yaml).not.toContain("version:");
  expect(yaml).not.toContain("tcp_nodelay");
  expect(prune(load(yaml))).toEqual(prune(doc));
  expect(toYaml(load(yaml))).toBe(yaml);
});
