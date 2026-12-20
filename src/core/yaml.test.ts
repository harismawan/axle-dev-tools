import { expect, test } from "bun:test";
import { loadYaml, prune, toYaml } from "./yaml";
import type { JsonObject } from "./types";

const sample = await Bun.file(new URL("./fixtures/axle.sample.yaml", import.meta.url)).text();

function load(text: string): JsonObject {
  const result = loadYaml(text);
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result.doc;
}

test("loads a mapping and reports dropped comments", () => {
  const result = loadYaml('# gateway\nname: edge # inline\nserver:\n  listen: "0.0.0.0:80"\n');
  expect(result).toEqual({ ok: true, doc: { name: "edge", server: { listen: "0.0.0.0:80" } }, comments: 2 });
});

test("an empty file is an empty config", () => {
  expect(loadYaml("")).toEqual({ ok: true, doc: {}, comments: 0 });
  expect(loadYaml("# only a comment\n")).toEqual({ ok: true, doc: {}, comments: 1 });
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
  expect(errors("server:\n  max_body_bytes: 99999999999999999999\n")).toEqual([
    "server.max_body_bytes: 99999999999999999999 is too large for this editor to represent exactly",
  ]);
});

test("keeps ${VAR} expressions exactly as written", () => {
  const doc = load(
    'auth:\n  jwt:\n    secret: "${JWT_SECRET}"\nrate_limit:\n  per_second: ${RATE:-100}\nname: $${literal}\n',
  );
  expect(doc).toEqual({
    auth: { jwt: { secret: "${JWT_SECRET}" } },
    rate_limit: { per_second: "${RATE:-100}" },
    name: "$${literal}",
  });
  expect(toYaml(doc)).toBe(
    'name: "$${literal}"\nrate_limit:\n  per_second: ${RATE:-100}\nauth:\n  jwt:\n    secret: "${JWT_SECRET}"\n',
  );
});

test("YAML 1.2 booleans only: yes/no/on/off stay text", () => {
  expect(load("server:\n  access_log: yes\n  tcp_nodelay: true\n")).toEqual({
    server: { access_log: "yes", tcp_nodelay: true },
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

test("anchors and aliases are expanded", () => {
  expect(load('request_headers: &h\n  X-A: "1"\nresponse_headers: *h\n')).toEqual({
    request_headers: { "X-A": "1" },
    response_headers: { "X-A": "1" },
  });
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

test("long or non-scalar lists are written one item per line", () => {
  const yaml = toYaml({
    server: { trusted_proxies: Array.from({ length: 12 }, (_, i) => `10.${i}.0.0/16`) },
    endpoints: [{ path: "/", backends: [{ retry_on_status: ["${RETRY}"] }] }],
  });
  expect(yaml).toContain('  trusted_proxies:\n    - "10.0.0.0/16"\n    - "10.1.0.0/16"\n');
  expect(yaml).toContain("retry_on_status:\n          - ${RETRY}\n");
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
