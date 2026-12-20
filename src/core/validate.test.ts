import { expect, test } from "bun:test";
import { loadYaml } from "./yaml";
import { validate } from "./validate";
import type { JsonObject } from "./types";
import { formatPath } from "./types";

const sample = await Bun.file(new URL("./fixtures/axle.sample.yaml", import.meta.url)).text();

function problems(doc: JsonObject, severity: "error" | "warning" = "error") {
  return validate(doc)
    .filter(issue => issue.severity === severity)
    .map(issue => `${formatPath(issue.path)}: ${issue.message}`);
}

test("the axle sample config has no problems", () => {
  const loaded = loadYaml(sample);
  if (!loaded.ok) throw new Error(loaded.errors.join("\n"));
  expect(validate(loaded.doc)).toEqual([]);
});

test("an empty document is valid as far as the schema goes", () => {
  expect(validate({})).toEqual([]);
});

test("reports unknown fields, wrong types, and bad enum values", () => {
  expect(
    problems({
      server: { listen_addr: "0.0.0.0:80", tcp_nodelay: "yes", max_connections: 1.5, timeout: 3 },
      logging: { format: "xml" },
      endpoints: { path: "/" },
    }),
  ).toEqual([
    "server.timeout: Expected text, got a number",
    "server.tcp_nodelay: Expected true or false, got text",
    "server.max_connections: Expected a whole number",
    "server.listen_addr: Unknown field",
    "logging.format: Must be one of: pretty, json",
    "endpoints: Expected a list, got an object",
  ]);
});

test("reports range, duration, and required problems at the right path", () => {
  expect(
    problems({
      server: { timeout: "3 parsecs", http3_max_field_section_size: 100 },
      tracing: { sample_ratio: 1.5 },
      metrics: { latency_buckets: [0.001, 0] },
      endpoints: [
        {
          method: "GET",
          static_status: 200,
          backends: [{ retry_budget: { ratio: 0 }, health_check: {}, discovery: { dns: "x", port: 70000 } }],
          auth: { api_key: { keys: [] } },
        },
      ],
      l4: { tcp: [{ listen: "0.0.0.0:1" }] },
    }),
  ).toEqual([
    "server.timeout: Not a valid duration (examples: 50ms, 3s, 1m 30s, 12h)",
    "server.http3_max_field_section_size: Must be at least 1024",
    "metrics.latency_buckets[1]: Must be at least 0.000001",
    "tracing.sample_ratio: Must be at most 1",
    "endpoints[0].path: Required",
    "endpoints[0].auth.api_key.keys: Needs at least 1 item",
    "endpoints[0].static_status: Must be at least 400",
    "endpoints[0].backends[0].discovery.port: Must be at most 65535",
    "endpoints[0].backends[0].retry_budget.ratio: Must be greater than 0",
    "endpoints[0].backends[0].health_check.path: Required",
    "l4.tcp[0].backends: Required",
  ]);
});

test("null is only accepted where the field is optional", () => {
  expect(problems({ server: { timeout: null, connect_timeout: null, tls: null }, cors: null, logging: null })).toEqual([
    "server.timeout: Cannot be empty (null)",
    "logging: Cannot be empty (null)",
  ]);
});

test("${VAR} expressions are accepted in any scalar field", () => {
  expect(
    validate({
      server: { max_connections: "${MAX_CONN}", tcp_nodelay: "${NODELAY:-true}", timeout: "${TIMEOUT:-3s}" },
      logging: { format: "${LOG_FORMAT}" },
      rate_limit: { per_second: "${RATE}" },
      endpoints: [{ path: "/", backends: [{ retry_on_status: ["${RETRY_STATUS}"], hosts: ["${HOST}"] }] }],
    }),
  ).toEqual([]);
  expect(problems({ server: { max_connections: "lots" } })).toEqual([
    "server.max_connections: Expected a number, got text",
  ]);
  expect(problems({ server: { tls: "${TLS}" } })).toEqual(["server.tls: Expected an object, got text"]);
});

test("upstream hosts are a URL or a weighted object", () => {
  const doc = (hosts: JsonObject["x"]) => ({ endpoints: [{ path: "/", backends: [{ hosts }] }] });
  expect(validate(doc(["http://a:1", { url: "http://b:2" }, { url: "http://c:3", weight: 5 }]))).toEqual([]);
  expect(problems(doc([{ weight: 2 }, { url: "http://x", weight: 0 }, 5, { url: "http://y", wieght: 2 }]))).toEqual([
    "endpoints[0].backends[0].hosts[0].url: Required",
    "endpoints[0].backends[0].hosts[1].weight: Must be at least 1",
    "endpoints[0].backends[0].hosts[2]: Expected text or an object, got a number",
    "endpoints[0].backends[0].hosts[3].wieght: Unknown field",
  ]);
});

test("free-form JSON and string maps", () => {
  expect(
    validate({
      response_headers: { "X-Gateway": "axle" },
      endpoints: [{ path: "/", backends: [{ fallback: { collection: [], degraded: true, n: [1, null] } }] }],
    }),
  ).toEqual([]);
  expect(problems({ response_headers: { "X-Count": 2, "X-Ok": "yes" } })).toEqual([
    "response_headers.X-Count: Expected text, got a number",
  ]);
});

test("warns about literal secrets and empty required text", () => {
  expect(
    problems(
      {
        auth: {
          jwt: { secret: "hunter2-hunter2-hunter2-hunter2-12" },
          api_key: { keys: ["literal-key", "${API_KEY}"] },
        },
        cluster: { redis: { password: "${REDIS_PASSWORD:-}" } },
        endpoints: [{ path: "" }],
      },
      "warning",
    ),
  ).toEqual([
    "auth.api_key.keys[0]: Secret written in plain text. Prefer a ${VAR} placeholder",
    "auth.jwt.secret: Secret written in plain text. Prefer a ${VAR} placeholder",
    "endpoints[0].path: Required, but empty",
  ]);
});

test("rejects integers too large to edit safely", () => {
  expect(problems({ server: { max_body_bytes: 2 ** 60 } })).toEqual([
    "server.max_body_bytes: Too large for this editor to represent exactly",
  ]);
});
