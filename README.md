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

- **No comments.** Comments in the opened file are dropped; the editor tells you how many.
- **Only what you set.** A field left at its default is not written. Optional blocks you switch on (`cors`,
  `server.tls`, ...) are written even when everything inside is a default, as `cors: {}`.
- **Canonical order.** Fields follow the order of the schema, so the output is the same for every developer.
- **`${VAR}` is kept as written.** Nothing is substituted, so secrets never end up in the file. Any field accepts
  `${VAR}`, `${VAR:-default}`, or `${VAR:?message}`. In a number or on/off field, use the `${}` button to type one.
- **Text is quoted.** Number and boolean placeholders are written unquoted (`per_second: ${RATE}`) so axle reads
  the substituted value as a number.

### What is checked, and what is not

The editor checks each field on its own: types, allowed values, ranges, durations, required fields, unknown fields.
It warns about secrets written in plain text.

It does **not** check rules that span several fields (`http_listen` needs `tls`, `jwt` and `introspection` are
mutually exclusive, duplicate routes, ...), file paths, or URL syntax. Only axle does that:

```sh
axle check -c axle.yaml
```

## Keeping up with axle

The form is generated from axle's JSON Schema, vendored at `src/schema/axle.schema.json`. When axle's config
changes, copy the new schema in:

```sh
bun run sync-schema                # from ../axle
bun run sync-schema /path/to/axle  # or from another checkout
bun test
```

A new field shows up in the form without code changes. `src/core/layout.ts` only decides where fields appear;
fields it does not mention are shown in an "Other" group.

## Development

```sh
bun test           # unit tests
bun check          # type check
bun lint
bun fmt
bun run e2e        # builds, then drives the app in headless Chrome (needs Chrome, Chromium, Edge, or Brave)
AXLE_BIN=../axle/target/debug/axle bun run e2e   # also runs `axle check` on the file the editor produced
```

Layout:

- `src/core/`: schema handling, validation, YAML reading and writing. No UI; covered by unit tests.
- `src/ui/`: React components. `fields.tsx` renders any schema node; `App.tsx` is the shell.
- `e2e/smoke.ts`: the end-to-end test.
