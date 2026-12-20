// Does opening a file and saving it change what axle loads?
//
// For every input below, axle's own loader reads the file as written and again after the editor
// has rewritten it (`toYaml(loadYaml(input))`). The two loaded configs must be identical.
//
//   bun run test:axle                       # uses ../axle
//   AXLE_REPO=/path/to/axle bun run test:axle
//
// Needs a Rust toolchain and a checkout of the axle repo. The first run compiles a small helper
// (about a minute); later runs take a few seconds.

import { beforeAll, expect, test } from "bun:test";
import { rootView } from "../src/core/schema";
import type { View } from "../src/core/schema";
import { branchFor, propView, view } from "../src/core/schema";
import type { Json, JsonObject } from "../src/core/types";
import { isObject } from "../src/core/types";
import { validate } from "../src/core/validate";
import { loadYaml, toYaml } from "../src/core/yaml";
import { axleLoad, axleRepo, buildDump } from "./axle";
import { cases } from "./cases";

let dump = "";
beforeAll(() => {
  const built = buildDump();
  if (!built)
    throw new Error(`Could not build the axle helper against ${axleRepo}. Set AXLE_REPO to an axle checkout.`);
  dump = built;
}, 600_000);

const SAMPLE_ENV = { JWT_SECRET: "0123456789abcdef0123456789abcdef", INTERNAL_API_KEY: "sample-key" };

/** Inputs axle accepts that the editor refuses to open, on purpose. */
const REFUSED: Record<string, string> = {
  "tagged !!binary": "binary values are not supported",
};

/**
 * Inputs axle rejects whose rewritten form it accepts, where the editor cannot know: the file is
 * only invalid for one particular value of an environment variable.
 */
const DEPENDS_ON_ENV = new Set(["sq placeholder, env has newline"]);

type Verdict =
  | { kind: "same" }
  | { kind: "both-reject" }
  | { kind: "refused"; reason: string }
  | { kind: "meaning-changed"; detail: string }
  | { kind: "output-rejected"; detail: string }
  | { kind: "false-error"; detail: string }
  | { kind: "repaired-silently"; detail: string };

function firstDifference(a: unknown, b: unknown, path = ""): string | null {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
      const found = firstDifference(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
        `${path}.${key}`,
      );
      if (found) return found;
    }
  }
  return `${path || "(root)"}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`;
}

function roundTrip(input: string, env: Record<string, string>): Verdict {
  const before = axleLoad(dump, input, env);
  const loaded = loadYaml(input);
  if (!loaded.ok) return before.ok ? { kind: "refused", reason: loaded.errors[0] ?? "" } : { kind: "both-reject" };

  const output = toYaml(loaded.doc);
  const after = axleLoad(dump, output, env);
  const errors = validate(loaded.doc).filter(issue => issue.severity === "error");
  if (!before.ok) {
    // The editor may tidy a broken file into a valid one, but never without reporting a problem:
    // the user would otherwise not learn that the file they opened did not work.
    if (!after.ok || errors.length > 0) return { kind: "both-reject" };
    return {
      kind: "repaired-silently",
      detail: `axle rejects the input: ${before.error}\n--- editor wrote:\n${output}`,
    };
  }
  if (!after.ok) return { kind: "output-rejected", detail: `${after.error}\n--- editor wrote:\n${output}` };
  const difference = firstDifference(before.config, after.config);
  if (difference) return { kind: "meaning-changed", detail: `${difference}\n--- editor wrote:\n${output}` };

  // A file axle accepts must not be reported as broken.
  if (errors.length > 0)
    return { kind: "false-error", detail: errors.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ") };

  // Saving must be stable: opening the saved file and saving again gives the same text.
  const again = loadYaml(output);
  if (!again.ok || toYaml(again.doc) !== output)
    return { kind: "meaning-changed", detail: `not stable when saved twice:\n${output}` };
  return { kind: "same" };
}

test("the helper really runs axle", () => {
  const good = axleLoad(dump, 'name: ${N}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: ["http://h:1"]\n', {
    N: "edge",
  });
  expect(good.ok && (good.config as { name: string }).name).toBe("edge");
  expect(axleLoad(dump, "server:\n  listen_addr: x\n").ok).toBe(false);
});

test("the axle sample config loads the same after a round trip", async () => {
  const sample = await Bun.file(new URL("../src/core/fixtures/axle.sample.yaml", import.meta.url)).text();
  expect(roundTrip(sample, SAMPLE_ENV)).toEqual({ kind: "same" });
});

test(`${cases.length} inputs load the same in axle after the editor rewrites them`, () => {
  const failures: string[] = [];
  const tally: Record<string, number> = {};
  for (const { label, input, env } of cases) {
    const verdict = roundTrip(input, env);
    tally[verdict.kind] = (tally[verdict.kind] ?? 0) + 1;
    if (verdict.kind === "same" || verdict.kind === "both-reject") continue;
    if (verdict.kind === "refused" && REFUSED[label]) continue;
    if (verdict.kind === "repaired-silently" && DEPENDS_ON_ENV.has(label)) continue;
    failures.push(
      `${label}: ${verdict.kind}\n${"detail" in verdict ? verdict.detail : verdict.reason}\n--- input:\n${input}`,
    );
  }
  console.log("round-trip verdicts:", JSON.stringify(tally));
  expect(failures).toEqual([]);
  // Guard against the list silently shrinking or every case being rejected.
  expect(tally.same ?? 0).toBeGreaterThan(200);
});

// --- Leaving out defaults ---------------------------------------------------------------------

function backend(): JsonObject {
  return {
    hosts: ["http://h:1", { url: "http://h:2" }],
    retry_budget: {},
    circuit_breaker: {},
    tls: {},
    health_check: { path: "/healthz" },
    outlier_detection: {},
  };
}

/** A valid config that switches on every optional block, so every field with a default is reachable. */
const everything: JsonObject = {
  server: {
    listen: "0.0.0.0:8443",
    http_listen: "0.0.0.0:8081",
    tls: {
      cert_path: "/x",
      key_path: "/y",
      certificates: [{ cert_path: "/x", key_path: "/y", hosts: ["a.example.com"] }],
      client_auth: { mode: "optional", ca_file: "/ca" },
    },
    https_redirect: {},
    compression: {},
  },
  logging: {},
  metrics: {},
  tracing: {},
  cluster: { redis: {}, rate_limit: {}, cache: {}, introspection: {}, circuit_breaker: {}, health: {} },
  cors: {},
  rate_limit: { per_second: 5 },
  auth: { api_key: { keys: ["k"] }, jwt: { secret: "0123456789abcdef0123456789abcdef" }, mtls: { required: true } },
  default_backend: backend(),
  endpoints: [
    {
      path: "/a",
      match_headers: [{ name: "X-A", value: "1" }],
      match_query_params: [{ name: "v", value: "2" }],
      compression: {},
      cors: {},
      rate_limit: { per_second: 5 },
      authorization: { scopes_any: ["read"] },
      mirror: { backend: backend() },
      backends: [backend(), { discovery: { dns: "users.internal", port: 8080 } }],
    },
    {
      path: "/b",
      auth: {
        introspection: {
          url: "https://idp.example/introspect",
          client_id: "a",
          client_secret: "s",
          circuit_breaker: {},
        },
      },
      backends: [backend()],
    },
    { path: "/r", redirect: { hostname: "x.example" } },
    { path: "/s", static_files: { root: "/tmp" } },
  ],
  l4: {
    tcp: [{ listen: "127.0.0.1:5432", backends: ["10.0.0.1:5432"] }],
    udp: [{ listen: "127.0.0.1:5353", backends: ["10.0.0.1:53"] }],
  },
};

function setAt(doc: JsonObject, path: (string | number)[], value: Json): JsonObject {
  const copy = structuredClone(doc);
  let cursor: Json = copy;
  for (const segment of path.slice(0, -1)) cursor = (cursor as Record<string | number, Json>)[segment]!;
  (cursor as Record<string | number, Json>)[path.at(-1)!] = value;
  return copy;
}

test("writing a field's default explicitly is the same to axle as leaving it out", () => {
  const base = axleLoad(dump, JSON.stringify(everything));
  if (!base.ok) throw new Error(`the test document is not a valid config: ${base.error}`);
  expect(axleLoad(dump, toYaml(everything))).toEqual(base);

  const baseline = JSON.stringify(base.config);
  const different: string[] = [];
  let checked = 0;
  const walk = (value: Json, target: View | undefined, path: (string | number)[]) => {
    if (!target || value === null) return;
    if (target.kind === "union") return walk(value, branchFor(target, value), path);
    if (Array.isArray(value)) {
      if (target.kind === "list" && target.items)
        value.forEach((item, index) => walk(item, view(target.items!), [...path, index]));
      return;
    }
    if (!isObject(value) || target.kind !== "struct") return;
    for (const key of Object.keys(target.properties ?? {})) {
      const child = propView(target, key)!;
      if (Object.hasOwn(value, key)) {
        walk(value[key]!, child, [...path, key]);
        continue;
      }
      if (!child.hasDefault) continue;
      // The editor drops a field that equals its default. That is only right if axle agrees.
      checked += 1;
      const explicit = axleLoad(dump, JSON.stringify(setAt(everything, [...path, key], child.default ?? null)));
      if (!explicit.ok || JSON.stringify(explicit.config) !== baseline) {
        different.push(
          `${[...path, key].join(".")} = ${JSON.stringify(child.default)}: ${explicit.ok ? "loads differently" : explicit.error}`,
        );
      }
    }
  };
  walk(everything, rootView, []);
  expect(different).toEqual([]);
  expect(checked).toBeGreaterThan(400);
}, 300_000);
