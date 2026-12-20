// Copies the config schema and the sample config from a checkout of the axle repo.
//
//   bun run sync-schema                # uses ../axle
//   bun run sync-schema /path/to/axle  # or AXLE_REPO=/path/to/axle

import { join, resolve } from "node:path";

const here = join(import.meta.dir, "..");
const axle = resolve(process.argv[2] ?? process.env.AXLE_REPO ?? join(here, "..", "axle"));

const copies = [
  ["schema/axle.schema.json", "src/schema/axle.schema.json"],
  ["axle.yaml", "src/core/fixtures/axle.sample.yaml"],
] as const;

for (const [from, to] of copies) {
  const source = Bun.file(join(axle, from));
  if (!(await source.exists())) {
    console.error(`Not found: ${join(axle, from)}\nPass the path to the axle repo: bun run sync-schema /path/to/axle`);
    process.exit(1);
  }
  const text = await source.text();
  const target = Bun.file(join(here, to));
  const changed = !(await target.exists()) || (await target.text()) !== text;
  if (changed) await Bun.write(target, text);
  console.log(`${changed ? "updated  " : "unchanged"} ${to}`);
}
console.log("Run `bun run test` and `bun run test:axle` to check the editor still agrees with axle.");
