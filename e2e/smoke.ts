// End-to-end smoke test: drives the built app in headless Chrome through the real flow
// (open a file, edit, see problems, undo, add an endpoint, download) and checks the file it
// produces.
//
//   bun run e2e
//   AXLE_BIN=../axle/target/debug/axle bun run e2e   # also runs `axle check` on the result
//
// Needs Chrome, Chromium, Edge, or Brave installed (Bun.WebView drives it).

import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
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
/** Wait until `condition` (a JavaScript expression evaluated in the page) is true. */
async function waitFor(condition: string, what: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await view.evaluate(`Boolean(${condition})`)) return;
    await settle();
  }
  check(false, `timed out waiting for ${what}`);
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
  // The file is read asynchronously: wait for the page to show it or to explain why not.
  await waitFor(
    `[...document.querySelectorAll('.file, .notice.error')].some(element => element.textContent.includes(${js(name)}))`,
    `${name} to be opened or refused`,
  );
  await settle();
}
/** Open or close a list item (an endpoint, a backend) or a field group by clicking its header. */
async function toggle(selector: string) {
  const found = await view.evaluate(`(() => {
    const button = document.querySelector(${js(selector)});
    if (!button) return false;
    button.scrollIntoView({ block: "center" });
    button.click();
    return true;
  })()`);
  check(found, `nothing to toggle at ${selector}`);
  await settle();
}
async function clickGroup(title: string, within: Path | null) {
  const found = await view.evaluate(`(() => {
    const scope = document.querySelector(${js(within ? field(within) : "main")});
    const head = scope && [...scope.querySelectorAll(".group-head")].find(h => h.querySelector(".group-title").textContent === ${js(title)});
    if (!head) return false;
    head.scrollIntoView({ block: "center" });
    if (head.getAttribute("aria-expanded") !== "true") head.click();
    return true;
  })()`);
  check(found, `no group "${title}" in ${within ? within.join(".") : "the section"}`);
  await settle();
}
const itemHeader = (path: Path) => field(path, "> .item-head .item-toggle");
const yaml = () => text(".yaml");
async function shot(name: string) {
  if (shots) await Bun.write(join(shots, `${name}.png`), await view.screenshot());
}

const downloads = join(work, "downloads");
await mkdir(downloads);

try {
  await view.navigate(server.url.href);
  // Keep downloads out of the user's own Downloads folder.
  await view.cdp("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  // Record "discard your changes?" prompts and answer them, since nobody is there to click.
  await view.evaluate(
    "(() => { window.__confirms = []; window.__answer = true; window.confirm = message => { window.__confirms.push(message); return window.__answer; }; })()",
  );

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

  step = "a header left in the new row is not lost";
  await fill(field(["response_headers"], ".draft input:first-child"), "X-Left");
  await fill(field(["response_headers"], ".draft input:nth-child(2)"), "behind");
  // Move on without pressing Add: clicking another field takes the focus away.
  await view.click(field(["remove_response_headers"], ".draft input"), { timeout: 5000 });
  await settle();
  check((await yaml()).includes('response_headers:\n  X-Left: "behind"\n'), "leaving the row adds the header");
  await clickButton("Undo", ".topbar");
  check((await yaml()) === added, "and it is one undo step");

  step = "placeholder quoting";
  await clickButton("General", ".sidebar");
  await fill(field(["name"], "input"), "${GATEWAY_NAME}");
  check((await yaml()).startsWith('name: "${GATEWAY_NAME}"\n'), "a placeholder typed into a text field is quoted text");
  // Quick edits to one field undo together; pause so the switch is its own step.
  await Bun.sleep(1100);
  await clickButton("unquoted", field(["name"]));
  check((await yaml()).startsWith("name: ${GATEWAY_NAME}\n"), "the unquoted switch writes it without quotes");
  check((await count(".tabs .badge.error")) === 0, "either form is valid");
  await clickButton("Undo", ".topbar");
  await clickButton("Undo", ".topbar");
  check((await yaml()) === added, "undo restores the name");

  step = "placeholder that cannot be written unquoted";
  await clickButton("Server", ".sidebar");
  await fill(field(["server", "max_connections"], "input"), "${M} x: y");
  check(
    (await text(field(["server", "max_connections"], ".problems"))).includes("Cannot be written without quotes"),
    "is reported, not silently quoted",
  );
  await clickButton("Undo", ".topbar");
  check((await yaml()) === added, "undo restores the number field");
  await fill(field(["server", "max_connections"], "input"), "*2");
  check((await count(".topbar")) === 1, "a value that looks like a YAML alias does not take the page down");
  check(
    (await text(field(["server", "max_connections"], ".problems"))).includes("Cannot be written without quotes"),
    "and is reported like any other value that needs quotes",
  );
  await clickButton("Undo", ".topbar");

  step = "download";
  check((await count(".dot")) === 1, "there are changes to download");
  await clickButton("Download YAML", ".topbar");
  check((await count(".dot")) === 0, "downloading clears the unsaved marker");
  let downloaded: string[] = [];
  for (let attempt = 0; attempt < 100 && downloaded.length === 0; attempt++) {
    await Bun.sleep(50);
    downloaded = (await readdir(downloads)).filter(name => !name.endsWith(".crdownload"));
  }
  check(
    downloaded.length === 1 && downloaded[0] === "axle.yaml",
    `one file named axle.yaml is downloaded, got ${js(downloaded)}`,
  );
  const saved = await Bun.file(join(downloads, "axle.yaml")).text();
  check(saved === added, "the downloaded file is exactly the YAML that was previewed");

  step = "result";
  const result = loadYaml(saved);
  check(result.ok, "the downloaded file opens again");
  const outFile = join(downloads, "axle.yaml");

  if (process.env.AXLE_BIN) {
    step = "axle check";
    const run = Bun.spawnSync([process.env.AXLE_BIN, "check", "-c", outFile], {
      env: { ...process.env, JWT_SECRET: "0123456789abcdef0123456789abcdef", INTERNAL_API_KEY: "smoke-test-key" },
    });
    const output = `${run.stdout.toString()}${run.stderr.toString()}`.trim();
    check(run.exitCode === 0, `axle rejected the produced file: ${output}`);
    check(output.includes("5 endpoints"), `axle sees all five endpoints: ${output}`);
    console.log(`axle check: ${output.replace(outFile, "axle.yaml")}`);
  } else {
    console.log("axle check: skipped (set AXLE_BIN to run it)");
  }

  step = "anchors and merge keys";
  await uploadFile(
    "merge.yaml",
    'endpoints:\n  - &base\n    path: /a\n    timeout: 9s\n    backends:\n      - hosts: ["http://a:1"]\n  - <<: *base\n    path: /b\n',
  );
  check((await text(".notice")).includes("anchors or merge keys"), "says that anchors are written out in full");
  check((await count(".tabs .badge")) === 0, "a merge key is not reported as an unknown field");
  check(
    (await yaml()).includes('  - path: "/b"\n    timeout: "9s"\n    backends:\n      - hosts: ["http://a:1"]\n'),
    "the merged endpoint shows the fields it inherits",
  );
  check((await count(".dot")) === 0, "opening another file starts clean");

  step = "a file that refers to itself";
  await uploadFile("cycle.yaml", "response_headers: &x\n  a: *x\n");
  check(Number(await view.evaluate("window.__confirms.length")) === 0, "no prompt when there is nothing to lose");
  check(
    (await text(".notice.error")).includes("an alias refers to the block it is inside"),
    "is refused with a message",
  );
  check((await text(".file")).startsWith("merge.yaml"), "the file that was open stays open");
  await clickButton("Dismiss", ".notice.error");

  step = "list items keep their place after undo";
  await uploadFile(
    "three.yaml",
    ["/a", "/b", "/c"]
      .map(path => `  - path: ${path}\n    backends:\n      - hosts: ["http://h:1"]\n`)
      .join("")
      .replace(/^/, "endpoints:\n"),
  );
  await clickButton("Endpoints", ".sidebar");
  const openItems = () =>
    view.evaluate(
      `[...document.querySelectorAll(${js(field(["endpoints"], "> .items > .item"))})].filter(item => item.querySelector(":scope > .item-body")).map(item => item.querySelector(".item-summary").textContent)`,
    );
  await toggle(itemHeader(["endpoints", 2]));
  check(js(await openItems()) === js(["GET /c"]), "the third endpoint is open");
  await clickButton("×", field(["endpoints", 0], ".item-head"));
  check(js(await openItems()) === js(["GET /c"]), "it stays open when the first one is removed");
  await clickButton("Undo", ".topbar");
  check(js(await openItems()) === js(["GET /c"]), "and is still the open one after undo");

  step = "empty text that means something";
  await toggle(itemHeader(["endpoints", 0]));
  await clickGroup("Respond without a backend", ["endpoints", 0]);
  await view.click(field(["endpoints", 0, "static_files"], ".block-head .switch input"), { timeout: 5000 });
  await settle();
  await fill(field(["endpoints", 0, "static_files", "root"], "input"), "/var/www");
  await fill(field(["endpoints", 0, "static_files", "index"], "input"), "x");
  await view.press("Backspace");
  await settle();
  check(
    (await yaml()).includes('      root: "/var/www"\n      index: ""\n'),
    "clearing `index` writes an empty value (no index file)",
  );
  await clickButton("Reset", field(["endpoints", 0, "static_files", "index"]));
  check(!(await yaml()).includes("index:"), "Reset goes back to the default");

  step = "free-form JSON";
  await clickGroup("JSON response shaping", ["endpoints", 0, "backends", 0]);
  const fallback = field(["endpoints", 0, "backends", 0, "fallback"], "textarea");
  await fill(fallback, '{"ratio": 1.0, "id": 12345678901234567890}');
  check(
    (await yaml()).includes("fallback:\n          ratio: 1.0\n          id: 12345678901234567890\n"),
    "numbers are written exactly as typed",
  );
  await fill(fallback, '{"ratio": ');
  check(
    (await text(field(["endpoints", 0, "backends", 0, "fallback"], ".problems"))).includes("Not valid JSON"),
    "invalid JSON is flagged",
  );
  check((await yaml()).includes("ratio: 1.0"), "and the last valid value stays in the file");

  step = "a field that can be switched off with null";
  await clickButton("Server", ".sidebar");
  await clickGroup("Upstream connections", null);
  await clickButton("Set to none", field(["server", "upstream_tcp_keepalive"]));
  check(
    (await yaml()).includes("server:\n  upstream_tcp_keepalive: null\n"),
    "writes null, which differs from the 60s default",
  );
  check((await count(".tabs .badge.error")) === 0, "null is valid there");
  await clickButton("Reset", field(["server", "upstream_tcp_keepalive"]));
  check(!(await yaml()).includes("upstream_tcp_keepalive"), "Reset removes it again");

  step = "a placeholder that cannot be kept exactly";
  // There are unsaved changes; agree to discard them.
  await view.evaluate("window.__answer = true");
  await uploadFile(
    "folded.yaml",
    'name: "edge\n  ${SUFFIX}\n  gateway"\nendpoints:\n  - path: /a\n    backends:\n      - hosts: ["http://h:1"]\n',
  );
  check((await text(".notice.error")).includes("Saving may change what axle loads"), "the file is flagged when opened");
  check((await text(".tabs .badge.warning")) === "1", "one warning");
  await clickButton("Show it", ".notice.error");
  check(
    (await text(field(["name"], ".problems"))).includes("cannot keep exactly"),
    "the warning sits on the field that holds the value",
  );
  await fill(field(["name"], "input"), "edge ${SUFFIX} gw");
  check((await count(".notice.error")) === 0, "editing the value clears the warning");
  check((await count(".tabs .badge")) === 0, "and the count");
  await clickButton("Undo", ".topbar");
  check((await count(".notice.error")) === 1, "undo brings the original value, and its warning, back");
  await clickButton("Keep as shown", field(["name"]));
  check((await count(".notice.error")) === 0, "keeping it as shown clears the warning");
  check((await yaml()).startsWith('name: "edge ${SUFFIX} gateway"'), "without changing the value");
  await fill(field(["name"], "input"), "edited");

  step = "a block from the file typed back unchanged";
  await view.evaluate("window.__answer = true");
  await uploadFile(
    "block.yaml",
    'name: |-\n  ${X:-  dev}\nendpoints:\n  - path: /a\n    backends:\n      - hosts: ["http://h:1"]\n',
  );
  check((await yaml()).startsWith("name: |-\n  ${X:-  dev}\n"), "the block is written back as it was");
  await fill(field(["name"], "textarea"), "${X:-  dev}x");
  check((await yaml()).startsWith('name: "${X:-  dev}x"'), "typed text whose default changes the block is quoted");
  await view.press("Backspace");
  await settle();
  check((await yaml()).startsWith("name: |-\n  ${X:-  dev}\n"), "typing the original back keeps the original block");
  await fill(field(["name"], "textarea"), "${X:-  dev}x");
  await clickButton("Undo", ".topbar");
  await clickButton("Redo", ".topbar");
  await fill(field(["name"], "textarea"), "${X:-  dev}");
  check((await yaml()).startsWith("name: |-\n  ${X:-  dev}\n"), "and still after undo and redo");
  await fill(field(["name"], "textarea"), "x");
  await view.press("Backspace");
  await settle();
  await view.type("${X:-  dev}");
  await settle();
  check((await yaml()).startsWith("name: |-\n  ${X:-  dev}\n"), "and after clearing the field");

  step = "a placeholder header name from the file";
  await clickButton("Headers & forwarding", ".sidebar");
  await uploadFile(
    "header.yaml",
    'response_headers:\n  X-${K}: v\nendpoints:\n  - path: /a\n    backends:\n      - hosts: ["http://h:1"]\n',
  );
  await clickButton("Headers & forwarding", ".sidebar");
  const headerName = field(["response_headers"], ".rows input:first-child");
  check(
    (await view.evaluate(`document.querySelector(${js(headerName)}).value`)) === "X-${K}",
    "the name is shown as written, with no marker",
  );
  await fill(headerName, "X-${K}y");
  await view.press("Backspace");
  await view.press("Tab");
  await settle();
  check((await yaml()).startsWith("response_headers:\n  X-${K}: "), "retyping the name keeps it unquoted");
  await fill(headerName, "Y-${K}");
  await view.press("Tab");
  await settle();
  check((await yaml()).startsWith("response_headers:\n  Y-${K}: "), "a renamed placeholder name stays unquoted");
  await fill(headerName, "edited");
  await view.press("Tab");
  await settle();

  step = "unsaved changes are not discarded without asking";
  check((await count(".dot")) === 1, "there are unsaved changes");
  const promptsBefore = Number(await view.evaluate("window.__confirms.length"));
  await view.evaluate("window.__answer = false");
  const { root: doc } = (await view.cdp("DOM.getDocument")) as { root: { nodeId: number } };
  const { nodeId: picker } = (await view.cdp("DOM.querySelector", {
    nodeId: doc.nodeId,
    selector: "input[type=file]",
  })) as {
    nodeId: number;
  };
  await Bun.write(join(work, "other.yaml"), "name: other\n");
  await view.cdp("DOM.setFileInputFiles", { nodeId: picker, files: [join(work, "other.yaml")] });
  await waitFor(`window.__confirms.length === ${promptsBefore + 1}`, "the discard prompt");
  await settle();
  check((await text(".file")).startsWith("header.yaml"), "answering no keeps the current file");
  check((await yaml()).startsWith("response_headers:\n  edited: "), "and its contents");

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
