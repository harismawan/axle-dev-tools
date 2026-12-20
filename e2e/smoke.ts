// End-to-end smoke test: drives the built app in headless Chrome through the real flow
// (open a file, edit, see problems, undo, add an endpoint) and checks the YAML it produces.
//
//   bun run e2e
//   AXLE_BIN=../axle/target/debug/axle bun run e2e   # also runs `axle check` on the result
//
// Needs Chrome, Chromium, Edge, or Brave installed (Bun.WebView drives it).

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadYaml } from "../src/core/yaml";
import { pathKey } from "../src/core/types";
import type { Path } from "../src/core/types";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
const shots = process.env.SHOTS_DIR;
const work = await mkdtemp(join(tmpdir(), "axle-dev-tools-"));

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const file = Bun.file(join(dist, path === "/" ? "index.html" : path));
    return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
  },
});

const pageErrors: string[] = [];
const view = new Bun.WebView({
  width: 1440,
  height: 900,
  backend: { type: "chrome", url: false },
  console: (type, ...args) => {
    if (type === "error" || type === "warn" || type === "warning")
      pageErrors.push(`${type}: ${args.map(String).join(" ")}`);
  },
});

let step = "start";
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`[${step}] ${message}`);
}

const field = (path: Path, inner = "") => `[data-path="${pathKey(path)}"]${inner ? ` ${inner}` : ""}`;
const js = (value: unknown) => JSON.stringify(value);

async function settle() {
  await view.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
}
async function text(selector: string): Promise<string> {
  return String((await view.evaluate(`document.querySelector(${js(selector)})?.textContent ?? ""`)) ?? "");
}
async function count(selector: string): Promise<number> {
  return Number(await view.evaluate(`document.querySelectorAll(${js(selector)}).length`));
}
/** Click the first button (optionally inside `within`) whose label starts with `label`. */
async function clickButton(label: string, within = "body") {
  const found = await view.evaluate(`(() => {
    const scope = document.querySelector(${js(within)});
    const button = scope && [...scope.querySelectorAll("button")].find(b => b.textContent.trim().startsWith(${js(label)}));
    if (!button) return false;
    button.scrollIntoView({ block: "center" });
    button.click();
    return true;
  })()`);
  check(found, `no button "${label}" in ${within}`);
  await settle();
}
/** Replace the contents of a text input by typing, the way a person would. */
async function fill(selector: string, value: string) {
  await view.scrollTo(selector, { timeout: 5000 });
  await view.click(selector, { timeout: 5000 });
  // Select what is there so typing replaces it.
  await view.evaluate(`document.querySelector(${js(selector)}).select()`);
  await view.type(value);
  await settle();
}
async function uploadFile(name: string, contents: string) {
  const path = join(work, name);
  await Bun.write(path, contents);
  const { root: documentNode } = (await view.cdp("DOM.getDocument")) as { root: { nodeId: number } };
  const { nodeId } = (await view.cdp("DOM.querySelector", {
    nodeId: documentNode.nodeId,
    selector: "input[type=file]",
  })) as {
    nodeId: number;
  };
  check(nodeId, "file input not found");
  await view.cdp("DOM.setFileInputFiles", { nodeId, files: [path] });
  await settle();
  await settle();
}
const yaml = () => text(".yaml");
async function shot(name: string) {
  if (shots) await Bun.write(join(shots, `${name}.png`), await view.screenshot());
}

try {
  await view.navigate(server.url.href);

  step = "welcome";
  check((await text("h1")) === "Axle config editor", "welcome screen is shown");

  step = "reject a file that is not a config";
  await uploadFile("list.yaml", "- a\n- b\n");
  check((await text(".notice.error")).includes("must be a mapping"), "explains why the file was rejected");
  check((await count(".topbar")) === 0, "stays on the welcome screen");

  step = "open axle.yaml";
  const sample = await Bun.file(join(root, "src/core/fixtures/axle.sample.yaml")).text();
  await uploadFile("axle.yaml", sample);
  check((await text(".file")).startsWith("axle.yaml"), "shows the file name");
  check(/has \d+ comments/.test(await text(".notice")), "says that comments are dropped");
  check((await count(".tabs .badge")) === 0, "the sample has no problems");
  const opened = await yaml();
  check(opened.includes('secret: "${JWT_SECRET}"'), "keeps ${VAR} expressions as written");
  check(!opened.includes("#"), "writes no comments");
  check(!opened.includes("tcp_nodelay"), "omits fields that are at their default");
  check((await count(".dot")) === 0, "a freshly opened file has no unsaved changes");
  await shot("1-opened");

  step = "edit a field";
  await clickButton("Server", ".sidebar");
  await fill(field(["server", "timeout"], "input"), "5s");
  check((await yaml()).includes('  timeout: "5s"'), "the YAML preview follows the form");
  check((await count(".dot")) === 1, "marks the file as changed");

  step = "invalid value";
  await fill(field(["server", "max_connections"], "input"), "lots");
  check((await text(".tabs .badge.error")) === "1", "counts the problem");
  check(
    (await text(field(["server", "max_connections"], ".problems"))).includes("Expected a number"),
    "explains it at the field",
  );
  await clickButton("Problems", ".tabs");
  check((await text(".issue-list")).includes("server.max_connections"), "lists it in the Problems tab");

  step = "jump to a problem";
  await clickButton("General", ".sidebar");
  await clickButton("server.max_connections", ".issue-list");
  check((await text("main h1")) === "Server", "jumping to a problem opens its section");

  step = "undo";
  await clickButton("Undo", ".topbar");
  check((await count(".tabs .badge.error")) === 0, "undo removes the invalid value");
  check((await yaml()) === "", "the YAML tab is not showing while Problems is selected");
  await clickButton("YAML", ".tabs");
  check((await yaml()).includes('  timeout: "5s"'), "undo keeps the earlier edit");

  step = "environment variable in a number field";
  await fill(field(["server", "max_connections"], "input"), "${MAX_CONN:-500}");
  check((await count(".tabs .badge.error")) === 0, "accepts ${VAR} where a number is expected");
  check((await yaml()).includes("  max_connections: ${MAX_CONN:-500}\n"), "writes it unquoted so axle reads a number");

  step = "switch a block on";
  await clickButton("CORS", ".sidebar");
  check((await yaml()).includes("cors:\n  expose_headers:"), "sample has a cors block");
  await view.click(field(["cors"], ".block-head .switch input"));
  await settle();
  check(!(await yaml()).includes("cors:"), "switching a block off removes it from the file");
  await clickButton("Undo", ".topbar");
  check((await yaml()).includes("cors:\n  expose_headers:"), "undo brings the block back");

  step = "add an endpoint";
  await clickButton("Endpoints", ".sidebar");
  check((await count(field(["endpoints"], ".items > .item"))) === 4, "lists the four sample endpoints");
  await clickButton("+ Add endpoint", "main");
  check((await count(field(["endpoints"], ".items > .item"))) === 5, "adds a fifth endpoint");
  check((await text(".tabs .badge.warning")) !== "", "a new endpoint with an empty path is flagged");
  await fill(field(["endpoints", 4, "path"], "input"), "/v1/orders/{id}");
  await clickButton("+ Add backend", field(["endpoints", 4, "backends"]));
  // Type the first character on its own: the "add" row becomes a real row and must keep the caret.
  const hosts = ["endpoints", 4, "backends", 0, "hosts"] as const;
  await view.scrollTo(field(hosts, ".draft input"), { timeout: 5000 });
  await view.click(field(hosts, ".draft input"), { timeout: 5000 });
  await view.type("h");
  await settle();
  await view.type("ttp://127.0.0.1:9001");
  await settle();
  await fill(field(["endpoints", 4, "backends", 0, "url_pattern"], "input"), "/orders/{id}");
  const added = await yaml();
  check(
    added.includes(
      '  - path: "/v1/orders/{id}"\n    backends:\n      - hosts: ["http://127.0.0.1:9001"]\n        url_pattern: "/orders/{id}"\n',
    ),
    `the new endpoint is written as expected, got:\n${added.slice(-400)}`,
  );
  check((await count(".tabs .badge")) === 0, "no problems remain");
  await shot("2-endpoint-added");

  step = "weighted host";
  const pickKind = (index: number) =>
    view.evaluate(`(() => {
      const select = document.querySelector(${js(field([...hosts, 0], ".union > select"))});
      select.value = "${index}";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
  await pickKind(1);
  await settle();
  check(
    (await yaml()).includes('- hosts:\n          - url: "http://127.0.0.1:9001"\n'),
    "a URL becomes a weighted host and keeps its URL",
  );
  await fill(field([...hosts, 0, "weight"], "input"), "3");
  check(
    (await yaml()).includes('- url: "http://127.0.0.1:9001"\n            weight: 3\n'),
    "the weight is written as a number",
  );
  await pickKind(0);
  await settle();
  check((await yaml()) === added, "switching back to a plain URL restores the earlier file");

  step = "header map";
  await clickButton("Headers & forwarding", ".sidebar");
  await fill(field(["response_headers"], ".draft input:first-child"), "X-Env");
  await fill(field(["response_headers"], ".draft input:nth-child(2)"), "dev");
  await clickButton("Add", field(["response_headers"], ".draft"));
  check((await yaml()).includes('response_headers:\n  X-Env: "dev"\n'), "adds a header to the map");
  await clickButton("Undo", ".topbar");
  check((await yaml()) === added, "undo removes the header again");

  step = "download";
  check((await count(".dot")) === 1, "there are changes to download");
  await clickButton("Download YAML", ".topbar");
  check((await count(".dot")) === 0, "downloading clears the unsaved marker");

  step = "result";
  const result = loadYaml(added);
  check(result.ok, "the produced YAML loads again");
  const outFile = join(work, "edited.yaml");
  await Bun.write(outFile, added);

  if (process.env.AXLE_BIN) {
    step = "axle check";
    const run = Bun.spawnSync([process.env.AXLE_BIN, "check", "-c", outFile], {
      env: { ...process.env, JWT_SECRET: "0123456789abcdef0123456789abcdef", INTERNAL_API_KEY: "smoke-test-key" },
    });
    const output = `${run.stdout.toString()}${run.stderr.toString()}`.trim();
    check(run.exitCode === 0, `axle rejected the produced file: ${output}`);
    check(output.includes("5 endpoints"), `axle sees all five endpoints: ${output}`);
    console.log(`axle check: ${output.replace(outFile, "edited.yaml")}`);
  } else {
    console.log("axle check: skipped (set AXLE_BIN to run it)");
  }

  step = "page errors";
  check(pageErrors.length === 0, `the page logged errors:\n${pageErrors.join("\n")}`);
  console.log("smoke test passed");
} catch (error) {
  await shot("failure").catch(() => undefined);
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  view.close();
  await server.stop(true);
  await rm(work, { recursive: true, force: true });
}
