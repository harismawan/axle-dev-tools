import { expect, test } from "bun:test";
import { collectEnvVars, hasEnvExpr } from "./env";

test("detects ${VAR} expressions", () => {
  expect(hasEnvExpr("${JWT_SECRET}")).toBe(true);
  expect(hasEnvExpr("http://${HOST:-localhost}:80")).toBe(true);
  expect(hasEnvExpr("${KEY:?must be set}")).toBe(true);
  expect(hasEnvExpr("plain")).toBe(false);
  expect(hasEnvExpr("costs $5")).toBe(false);
  expect(hasEnvExpr("${}")).toBe(false);
  expect(hasEnvExpr("${1BAD}")).toBe(false);
});

test("treats $$ as an escaped dollar sign", () => {
  expect(hasEnvExpr("$${NOT_A_VAR}")).toBe(false);
  expect(hasEnvExpr("$$${REAL}")).toBe(true);
});

test("collects variables with their default and required message", () => {
  const vars = collectEnvVars({
    auth: { jwt: { secret: "${JWT_SECRET}" } },
    endpoints: [
      { backends: [{ hosts: ["${USERS_HOST:-https://users.internal}", "${USERS_HOST:-https://users.internal}"] }] },
      { auth: { api_key: { keys: ["${API_KEY:?set an API key}"] } } },
    ],
    name: "$${ESCAPED}",
  });
  expect(vars).toEqual([
    { name: "API_KEY", defaults: [], required: true, uses: 1 },
    { name: "JWT_SECRET", defaults: [], required: false, uses: 1 },
    { name: "USERS_HOST", defaults: ["https://users.internal"], required: false, uses: 2 },
  ]);
});
