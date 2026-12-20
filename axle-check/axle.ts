// Runs axle's own config loader, so tests can compare what axle loads from a file before and
// after the editor rewrites it.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const here = import.meta.dir;

/** The axle checkout to test against: `AXLE_REPO`, or `../axle` next to this repo. */
export const axleRepo = resolve(process.env.AXLE_REPO ?? join(here, "..", "..", "axle"));

/**
 * Build the helper in `dump/` against the axle checkout and return the path of the binary, or
 * `null` when there is no checkout or the build fails.
 *
 * The crate is copied into axle's (git-ignored) `target/` directory with the axle path filled in,
 * together with axle's `Cargo.lock`, so it is built with exactly the dependency versions axle
 * pins and reuses what axle has already compiled.
 */
export function buildDump(): string | null {
  if (!existsSync(join(axleRepo, "Cargo.toml"))) return null;
  const target = join(axleRepo, "target");
  const crate = join(target, "axle-config-dump");
  mkdirSync(join(crate, "src"), { recursive: true });
  copyFileSync(join(here, "dump", "src", "main.rs"), join(crate, "src", "main.rs"));
  copyFileSync(join(axleRepo, "Cargo.lock"), join(crate, "Cargo.lock"));
  const manifest = readFileSync(join(here, "dump", "Cargo.toml"), "utf8");
  writeFileSync(join(crate, "Cargo.toml"), manifest.replace(/path = "[^"]*"/, `path = ${JSON.stringify(axleRepo)}`));

  const build = Bun.spawnSync(
    ["cargo", "build", "--quiet", "--manifest-path", join(crate, "Cargo.toml"), "--target-dir", target],
    { stdout: "inherit", stderr: "inherit" },
  );
  const binary = join(target, "debug", "axle-config-dump");
  return build.exitCode === 0 && existsSync(binary) ? binary : null;
}

/** Axle keeps maps in hash maps, whose order changes from run to run. Sort so configs compare. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries.map(([key, child]) => [key, sortKeys(child)]));
}

export type Loaded = { ok: true; config: unknown } | { ok: false; error: string };

/** What axle loads from `yaml`, with exactly the environment variables in `env`. */
export function axleLoad(dump: string, yaml: string, env: Record<string, string> = {}): Loaded {
  const run = Bun.spawnSync([dump], { stdin: Buffer.from(yaml), env });
  const out = run.stdout.toString().trim();
  if (out.startsWith("ERR ")) return { ok: false, error: out.slice(4) };
  if (run.exitCode !== 0 || out === "") {
    return { ok: false, error: `axle-config-dump failed: ${run.stderr.toString().slice(0, 300)}` };
  }
  return { ok: true, config: sortKeys(JSON.parse(out)) };
}
