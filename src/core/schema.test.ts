import { expect, test } from "bun:test";
import { layouts, sections } from "./layout";
import { raw as rawValue } from "./raw";
import { blank, definition, propView, rootSchema, rootView, summarize, view } from "./schema";
import type { SchemaNode } from "./types";

const SUPPORTED = new Set([
  "$schema",
  "$id",
  "$defs",
  "$ref",
  "title",
  "description",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "anyOf",
  "enum",
  "default",
  "examples",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "minItems",
  "maxItems",
  "format",
  "writeOnly",
]);

function walk(node: SchemaNode, path: string, visit: (node: SchemaNode, path: string) => void) {
  visit(node, path);
  for (const [name, child] of Object.entries(node.properties ?? {})) walk(child, `${path}/properties/${name}`, visit);
  for (const [name, child] of Object.entries(node.$defs ?? {})) walk(child, `${path}/$defs/${name}`, visit);
  if (node.items) walk(node.items, `${path}/items`, visit);
  if (typeof node.additionalProperties === "object")
    walk(node.additionalProperties, `${path}/additionalProperties`, visit);
  node.anyOf?.forEach((child, index) => walk(child, `${path}/anyOf/${index}`, visit));
}

test("the vendored schema only uses keywords this editor understands", () => {
  const unsupported: string[] = [];
  walk(rootSchema, "#", (node, path) => {
    for (const key of Object.keys(node)) if (!SUPPORTED.has(key)) unsupported.push(`${path}: ${key}`);
  });
  expect(unsupported).toEqual([]);
});

test("every schema node resolves to a renderable view", () => {
  const formats = new Set<string>();
  walk(rootSchema, "#", node => {
    const v = view(node);
    expect(["struct", "map", "list", "string", "integer", "number", "boolean", "union", "any"]).toContain(v.kind);
    if (v.format) formats.add(v.format);
    if (v.kind === "list") expect(v.items).toBeDefined();
    if (v.kind === "map") expect(v.additional).toBeDefined();
  });
  expect([...formats].sort()).toEqual(["axle-duration", "multiline"]);
});

test("resolves the shapes the schema uses", () => {
  const server = propView(rootView, "server")!;
  expect(server).toMatchObject({ kind: "struct", nullable: false, defName: "ServerConfig", title: "Server" });
  expect(server.description).toStartWith("Listeners, timeouts");

  expect(propView(server, "tls")).toMatchObject({
    kind: "struct",
    nullable: true,
    defName: "TlsConfig",
    default: null,
  });
  expect(propView(server, "timeout")).toMatchObject({
    kind: "string",
    format: "axle-duration",
    default: "3s",
    nullable: false,
  });
  expect(propView(server, "connect_timeout")).toMatchObject({ kind: "string", nullable: true, default: null });
  expect(propView(server, "max_body_bytes")).toMatchObject({ kind: "integer", minimum: 1, default: 4194304 });
  expect(propView(server, "trusted_proxies")).toMatchObject({ kind: "list", default: [] });
  expect(propView(rootView, "request_headers")).toMatchObject({ kind: "map", default: {} });

  const tracing = propView(rootView, "tracing")!;
  expect(propView(tracing, "protocol")).toMatchObject({ kind: "string", nullable: true, enum: ["grpc", "http"] });
  expect(propView(tracing, "sample_ratio")).toMatchObject({ kind: "number", minimum: 0, maximum: 1 });

  const backend = view(definition("BackendConfig"));
  expect(propView(backend, "fallback")).toMatchObject({ kind: "any", hasDefault: true });
  const host = view(propView(backend, "hosts")!.items!);
  expect(host).toMatchObject({ kind: "union", defName: "HostEntry" });
  expect(host.branches!.map(branch => view(branch).kind)).toEqual(["string", "struct"]);
  expect(host.branches!.map(branch => view(branch).title)).toEqual(["URL", "Weighted host"]);

  const jwt = view(definition("JwtAuthConfig"));
  expect(propView(jwt, "secret")).toMatchObject({ writeOnly: true, format: "multiline" });
  expect(view(definition("EndpointConfig")).required).toEqual(["path"]);
  expect(propView(rootView, "nope")).toBeUndefined();
});

test("blank values carry the required text, lists, and blocks", () => {
  expect(blank(view(definition("EndpointConfig")))).toEqual({ path: "" });
  expect(blank(view(definition("L4TcpProxyConfig")))).toEqual({ listen: "", backends: [] });
  expect(blank(view(definition("MirrorConfig")))).toEqual({ backend: {} });
  expect(blank(view(definition("DiscoveryConfig")))).toEqual({ dns: "" });
  expect(blank(view(definition("CorsConfig")))).toEqual({});
  expect(blank(view(definition("HostEntry")))).toBe("");
  expect(blank(propView(view(definition("BackendConfig")), "retry_on_status")!)).toEqual([]);
});

test("summarizes list items for their card titles", () => {
  expect(summarize("EndpointConfig", { path: "/v1/users/{id}", method: "post" })).toBe("POST /v1/users/{id}");
  expect(summarize("EndpointConfig", { path: "/x", hosts: ["api.example.com"] })).toBe("GET api.example.com/x");
  expect(summarize("EndpointConfig", {})).toBe("");
  expect(summarize("BackendConfig", { hosts: [rawValue("${USERS_HOST}")] })).toBe("${USERS_HOST}");
  expect(
    summarize("BackendConfig", { hosts: ["http://a:1", { url: "http://b:2", weight: 3 }], url_pattern: "/u" }),
  ).toBe("http://a:1 +1 /u");
  expect(summarize("BackendConfig", { discovery: { dns: "users.internal", port: 80 } })).toBe("dns users.internal:80");
  expect(summarize("L4TcpProxyConfig", { listen: "0.0.0.0:5432", backends: ["10.0.0.1:5432"] })).toBe(
    "0.0.0.0:5432 → 10.0.0.1:5432",
  );
  expect(summarize("HeaderMatch", { name: "X-Canary", value: "true" })).toBe("X-Canary = true");
  expect(summarize("TlsCertConfig", { hosts: ["a.example.com"], default: true })).toBe("a.example.com (default)");
});

test("layouts and sections only name fields that exist, each at most once", () => {
  for (const [defName, groups] of Object.entries(layouts)) {
    const properties = Object.keys(definition(defName).properties ?? {});
    const named = groups.flatMap(group => group.fields);
    expect(named.filter(field => !properties.includes(field))).toEqual([]);
    expect(new Set(named).size).toBe(named.length);
  }
  const rootFields = Object.keys(rootSchema.properties ?? {});
  const inSections = sections.flatMap(section => section.fields);
  expect(inSections.filter(field => !rootFields.includes(field))).toEqual([]);
  expect(new Set(inSections).size).toBe(inSections.length);
});

test("every top-level field is reachable from a section", () => {
  const inSections = new Set(sections.flatMap(section => section.fields));
  expect(Object.keys(rootSchema.properties ?? {}).filter(field => !inSections.has(field))).toEqual([]);
});
