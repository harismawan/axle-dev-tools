# Axle dev tools

Local developer tools for the [Axle](https://github.com/harismawan/axle) gateway. Each developer runs them on
their own machine.

So far there is one tool, the **config editor**: open a standalone `axle.yaml`, edit every field through forms,
and download the result as YAML. Monitoring and a log viewer are planned.

It is a static single-page app: the file is read in your browser and never uploaded. It does not run, reload, or
deploy axle. Deploying the YAML is a separate step.

## Run it

Requires [Bun](https://bun.sh) 1.5 or newer.

```sh
bun install
bun run dev        # http://localhost:3000, with hot reload
```

For a static build (any static file server can host `dist/`):

```sh
bun run build
bun run preview    # serves dist/ locally
```

## Using the config editor

- **Open**: pick or drop an `axle.yaml`, start from an empty config, or load the axle sample.
- **Edit**: the sidebar has one section per part of the config. Every field shows its description and default.
- **Save**: "Download YAML" (Ctrl+S) downloads the file. A browser page cannot overwrite the original on disk.
- **Undo / redo**: Ctrl+Z, Ctrl+Shift+Z.
- **Problems** tab: lists every problem found; click one to jump to the field.
- **Env vars** tab: lists the `${VAR}` placeholders the config depends on.

### What the downloaded file looks like

The file is rewritten in one canonical form. What axle loads from it is the same as what it loaded from the file
you opened; `bun run test:axle` checks that against axle itself.

- **No comments.** Comments in the opened file are dropped; the editor tells you how many.
- **Only what you set.** A field left at its default is not written. Optional blocks you switch on (`cors`,
  `server.tls`, ...) are written even when everything inside is a default, as `cors: {}`.
- **Canonical order.** Fields follow the order of the schema, so the output is the same for every developer.
- **Text is double-quoted.** Numbers, `true`/`false`, and `null` are not.
- **Anchors, aliases, and merge keys (`&`, `*`, `<<`) are written out in full.** The shared parts become separate
  copies; the editor tells you when a file uses them.

### Environment variables (`${VAR}`)

Nothing is ever substituted, so secrets do not end up in the file. Any field accepts `${VAR}`, `${VAR:-default}`,
or `${VAR:?message}`. In a number or on/off field, use the `${}` button to type one.

Quoting matters, because axle substitutes before it reads the YAML:

| Written as                 | If `VAR` is unset, axle sees                                            | If `VAR=5`                                      |
| -------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------- |
| `field: "${VAR}"` (quoted) | empty text                                                              | the text `5`                                    |
| `field: ${VAR}` (unquoted) | no value: an optional field is left unset, a required one fails to load | the number `5`, or the text `5` in a text field |

Use `${VAR:-default}` or `${VAR:?message}` when the variable must not be left unset.

The editor keeps each placeholder quoted or unquoted the way the opened file had it. A placeholder you type is:

- unquoted in a number or on/off field (it has to be, or axle would read text);
- quoted in a text field, with an **unquoted** switch next to the field to change that.

An unquoted placeholder cannot have spaces at its ends or YAML punctuation outside the `${...}`; the editor
reports that as a problem instead of quoting it behind your back.

A few ways of writing a placeholder cannot be reproduced exactly, for example inside quoted text that runs over
several lines, or next to a YAML anchor. The editor finds these when it opens the file (it substitutes test
values the way axle would and compares the result) and marks each field whose value would read differently. The
mark stays until you edit the value, or click **Keep as shown** after checking it. When a difference cannot be
pinned to one field, or a very large file could not be checked completely in time (a second and a half, up to six
seconds for big files), a warning also covers the whole file; fields already found stay marked.

### What is checked, and what is not

The editor checks each field on its own: types, allowed values, number ranges, durations (valid, not zero where
axle forbids it, at most 365 days), required fields, and unknown fields. It warns about secrets written in plain
text.

It does **not** check:

- rules that span several fields (`http_listen` needs `tls`, `jwt` and `introspection` are mutually exclusive,
  duplicate routes, ...);
- the syntax of addresses, URLs, hosts, paths, or names such as the JWT algorithm and log level;
- whether files exist;
- anything that depends on the value an environment variable has when axle starts.

Only axle checks those:

```sh
axle check -c axle.yaml
```

### Limits

- Whole numbers beyond 9007199254740991 (2^53 - 1) are kept exactly as written but cannot be range-checked.
- YAML tags other than `!!str`, `!!int`, `!!float`, `!!bool`, and `!!null` are not supported; a file that uses
  `!!binary`, for example, is refused when opened.
- The characters U+E000 to U+E002 are reserved by the editor; a file that contains them is refused.

## Keeping up with axle

The form is generated from axle's JSON Schema, vendored at `src/schema/axle.schema.json`. When axle's config
changes, copy the new schema in:

```sh
bun run sync-schema                # from ../axle
bun run sync-schema /path/to/axle  # or from another checkout
bun run test
bun run test:axle
```

A new field shows up in the form without code changes. `src/core/layout.ts` only decides where fields appear;
fields it does not mention are shown in an "Other" group.

## Development

```sh
bun run test       # unit tests
bun check          # type check
bun lint
bun fmt
bun run e2e        # builds, then drives the app in headless Chrome (needs Chrome, Chromium, Edge, or Brave)
AXLE_BIN=../axle/target/debug/axle bun run e2e   # also runs `axle check` on the file the editor produced
bun run test:axle  # compares what axle loads before and after the editor rewrites ~300 files
```

`bun run test:axle` needs a Rust toolchain and a checkout of the axle repo (`../axle`, or set `AXLE_REPO`). The
first run compiles a small helper into axle's `target/` directory, which takes about a minute. Run it after any
change to `src/core/yaml.ts`, `placeholder.ts`, or `scalar.ts`, and after `bun run sync-schema`.

Layout:

- `src/core/`: schema handling, validation, YAML reading and writing. No UI; covered by unit tests.
  `placeholder.ts` is a port of axle's `${VAR}` lexer and must stay in step with it.
- `src/ui/`: React components. `fields.tsx` renders any schema node; `App.tsx` is the shell.
- `e2e/smoke.ts`: the end-to-end test.
- `axle-check/`: the round-trip test against axle's own config loader.
