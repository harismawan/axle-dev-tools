import { expect, test } from "bun:test";
import { collectEnvVars } from "./env";
import { hasPlaceholder } from "./placeholder";
import { raw } from "./raw";

test("detects ${VAR} expressions", () => {
  expect(hasPlaceholder("${JWT_SECRET}")).toBe(true);
  expect(hasPlaceholder("http://${HOST:-localhost}:80")).toBe(true);
  expect(hasPlaceholder("${KEY:?must be set}")).toBe(true);
  expect(hasPlaceholder("plain")).toBe(false);
  expect(hasPlaceholder("costs $5")).toBe(false);
  expect(hasPlaceholder("${}")).toBe(false);
  expect(hasPlaceholder("${1BAD}")).toBe(false);
});

test("treats $$ as an escaped dollar sign", () => {
  expect(hasPlaceholder("$${NOT_A_VAR}")).toBe(false);
  expect(hasPlaceholder("$$${REAL}")).toBe(true);
});

test("collects variables with their default and required message", () => {
  const vars = collectEnvVars({
    auth: { jwt: { secret: "${JWT_SECRET}" } },
    endpoints: [
      { backends: [{ hosts: ["${USERS_HOST:-https://users.internal}", "${USERS_HOST:-https://users.internal}"] }] },
      { auth: { api_key: { keys: ["${API_KEY:?set an API key}"] } } },
    ],
    name: "$${ESCAPED}",
    server: { max_connections: raw("${USERS_HOST:-9}") },
  });
  expect(vars).toEqual([
    { name: "API_KEY", defaults: [], required: true, uses: 1 },
    { name: "JWT_SECRET", defaults: [], required: false, uses: 1 },
    { name: "USERS_HOST", defaults: ["https://users.internal", "9"], required: false, uses: 3 },
  ]);
});
