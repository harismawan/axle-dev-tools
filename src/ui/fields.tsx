import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { insertItem, moveItem, removeItem } from "../core/edit";
import { numberInput, textInput } from "../core/input";
import { groupsFor } from "../core/layout";
import { hasPlaceholder, isPlainSafe } from "../core/placeholder";
import { isRaw, isRawFlow, raw, rawFlow, stripReserved, textOf } from "../core/raw";
import type { View } from "../core/schema";
import { accepts, blank, jsonKind, propView, summarize, view } from "../core/schema";
import type { Json, JsonObject, Path } from "../core/types";
import { isObject, pathKey } from "../core/types";
import { fromJsonText, hasRawPlaceholder, toJsonText } from "../core/yaml";
import { countUnder, issuesAt, startsWith, useEditor, useOpen } from "./context";
import { ScalarControl } from "./scalars";
import { Rich } from "./text";

const SCALARS = new Set(["string", "integer", "number", "boolean"]);

function isScalar(target: View): boolean {
  return SCALARS.has(target.kind);
}

/** Whether the form control for `target` can show `value` at all. */
function fits(target: View, value: Json): boolean {
  if (isScalar(target) && typeof value === "string") return true;
  return accepts(target, jsonKind(value));
}

/** A value as JSON for display, without the editor's internal "unquoted" marker. */
export function showJson(value: Json, indent?: number): string {
  const shown = (item: Json): Json =>
    typeof item === "string"
      ? textOf(item)
      : Array.isArray(item)
        ? item.map(shown)
        : isObject(item)
          ? Object.fromEntries(Object.entries(item).map(([key, child]) => [textOf(key), shown(child)]))
          : item;
  return JSON.stringify(shown(value), null, indent);
}

function Problems({ path }: { path: Path }) {
  const editor = useEditor();
  const issues = issuesAt(editor, path);
  if (issues.length === 0) return null;
  return (
    <ul className="problems">
      {issues.map((issue, index) => (
        <li key={index} className={issue.severity}>
          {issue.message}
          {issue.accept !== undefined && (
            <>
              {" "}
              <button type="button" className="mini" onClick={() => editor.accept(issue.accept!)}>
                Keep as shown
              </button>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

function Badge({ path }: { path: Path }) {
  const { errors, warnings } = countUnder(useEditor(), path);
  if (errors > 0)
    return (
      <span className="badge error" title={`${errors} problem${errors === 1 ? "" : "s"}`}>
        {errors}
      </span>
    );
  if (warnings > 0)
    return (
      <span className="badge warning" title={`${warnings} warning${warnings === 1 ? "" : "s"}`}>
        {warnings}
      </span>
    );
  return null;
}

function Description({ text }: { text: string | undefined }) {
  return text ? (
    <p className="desc">
      <Rich text={text} />
    </p>
  ) : null;
}

function invalidClass(base: string, path: Path, editor: ReturnType<typeof useEditor>): string {
  const own = issuesAt(editor, path);
  if (own.some(issue => issue.severity === "error")) return `${base} invalid`;
  return own.length > 0 ? `${base} warned` : base;
}

export interface FieldProps {
  name: string;
  target: View;
  path: Path;
  value: Json | undefined;
  /** The value must stay in the file (a required property). */
  required: boolean;
}

/** One config field: picks the control that matches the field's schema. */
export function Field(props: FieldProps) {
  const { name, target, path, value } = props;
  const editor = useEditor();

  // `tls: ${TLS_BLOCK}`: axle substitutes the text and then reads it as YAML, so one unquoted
  // placeholder can stand in for a whole block or list.
  if (typeof value === "string" && isRaw(value) && (!isScalar(target) || isRawFlow(value))) {
    return (
      <div className={invalidClass("field wide", path, editor)} data-path={pathKey(path)}>
        <div className="field-head">
          <span className="field-name">{name}</span>
          <span className="tag">{isRawFlow(value) ? "kept as written" : "from a variable"}</span>
          <button type="button" className="mini" onClick={() => editor.set(path, undefined)}>
            Reset
          </button>
        </div>
        <input
          type="text"
          aria-label={name}
          value={textOf(value)}
          spellCheck={false}
          autoComplete="off"
          onChange={event => {
            const text = stripReserved(event.target.value);
            editor.set(path, text === "" ? undefined : isRawFlow(value) ? rawFlow(text) : raw(text));
          }}
        />
        <p className="desc">
          {isRawFlow(value)
            ? "This list contains a placeholder, so axle decides its items only when it substitutes the variables. It is kept exactly as written. Reset it to edit the items here instead."
            : "The whole value comes from this placeholder, written without quotes. Reset it to edit the fields here instead."}
        </p>
        <Problems path={path} />
      </div>
    );
  }

  if (value !== undefined && value !== null && !fits(target, value)) {
    return (
      <div className="field wide invalid" data-path={pathKey(path)}>
        <div className="field-head">
          <span className="field-name">{name}</span>
          <button type="button" className="mini" onClick={() => editor.set(path, undefined)}>
            Remove
          </button>
        </div>
        <pre className="raw">{showJson(value, 2)}</pre>
        <Problems path={path} />
      </div>
    );
  }

  switch (target.kind) {
    case "struct":
      return <StructField {...props} />;
    case "list":
      return <ListField {...props} />;
    case "map":
      return <MapField {...props} />;
    case "any":
      return <JsonField {...props} />;
    case "union":
      return (
        <div className={invalidClass("field wide", path, editor)} data-path={pathKey(path)}>
          <div className="field-head">
            <span className="field-name">{name}</span>
          </div>
          <UnionControl target={target} path={path} value={value ?? null} />
          <Description text={target.description} />
          <Problems path={path} />
        </div>
      );
    default:
      return <ScalarField {...props} />;
  }
}

/** A field whose default is a real value, so "none" (null) is a distinct choice. */
function hasOwnDefault(target: View): boolean {
  return target.hasDefault && target.default !== null && target.default !== undefined;
}

function ScalarField({ name, target, path, value, required }: FieldProps) {
  const editor = useEditor();
  return (
    <div className={invalidClass("field", path, editor)} data-path={pathKey(path)}>
      <div className="field-head">
        <span className="field-name">{name}</span>
        {required && <span className="tag">required</span>}
        {value !== undefined && !required && (
          <button
            type="button"
            className="mini"
            title="Remove this field from the file so the default applies"
            onClick={() => editor.set(path, undefined)}
          >
            Reset
          </button>
        )}
        {target.nullable && hasOwnDefault(target) && value !== null && (
          <button
            type="button"
            className="mini"
            title={`Write ${name}: null, which is different from the default (${String(target.default)})`}
            onClick={() => editor.set(path, null)}
          >
            Set to none
          </button>
        )}
      </div>
      <ScalarControl
        target={target}
        name={name}
        value={value}
        required={required}
        ariaLabel={name}
        onChange={next => editor.set(path, next)}
      />
      <Description text={target.description} />
      <Problems path={path} />
    </div>
  );
}

/** A switch in a block header: on means the block is written to the file. */
function BlockSwitch({ on, onToggle, label }: { on: boolean; onToggle(on: boolean): void; label: string }) {
  return (
    <label className="switch">
      <input type="checkbox" aria-label={label} checked={on} onChange={event => onToggle(event.target.checked)} />
      <span>{on ? "Set" : "Not set"}</span>
    </label>
  );
}

function StructField({ name, target, path, value, required }: FieldProps) {
  const editor = useEditor();
  const optional = target.nullable && !required;
  const on = isObject(value);
  return (
    <section className={invalidClass("block", path, editor)} data-path={pathKey(path)}>
      <header className="block-head">
        <span className="field-name">{name}</span>
        {target.title && <span className="block-title">{target.title}</span>}
        <Badge path={path} />
        <span className="spacer" />
        {optional && (
          <BlockSwitch
            on={on}
            label={`${name} is set`}
            onToggle={next => editor.set(path, next ? blank(target) : undefined)}
          />
        )}
      </header>
      <Description text={target.description} />
      <Problems path={path} />
      {(on || !optional) && (
        <div className="block-body">
          <StructFields target={target} path={path} value={isObject(value) ? value : {}} />
        </div>
      )}
    </section>
  );
}

function GroupBox({
  title,
  fields,
  collapsed,
  target,
  path,
  value,
}: {
  title: string;
  fields: string[];
  collapsed: boolean;
  target: View;
  path: Path;
  value: JsonObject;
}) {
  const editor = useEditor();
  const setCount = fields.filter(field => Object.hasOwn(value, field)).length;
  const [open, setOpen] = useOpen(
    !collapsed || setCount > 0,
    target => startsWith(target, path) && fields.includes(String(target[path.length])),
  );
  let errors = 0;
  let warnings = 0;
  for (const field of fields) {
    const count = countUnder(editor, [...path, field]);
    errors += count.errors;
    warnings += count.warnings;
  }
  return (
    <section className="group">
      <button type="button" className="group-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="chevron">{open ? "−" : "+"}</span>
        <span className="group-title">{title}</span>
        {setCount > 0 && <span className="count">{setCount} set</span>}
        {errors > 0 ? (
          <span className="badge error">{errors}</span>
        ) : (
          warnings > 0 && <span className="badge warning">{warnings}</span>
        )}
      </button>
      {open && <FieldGrid fields={fields} target={target} path={path} value={value} />}
    </section>
  );
}

function FieldGrid({ fields, target, path, value }: { fields: string[]; target: View; path: Path; value: JsonObject }) {
  return (
    <div className="grid">
      {fields.map(field => {
        const child = propView(target, field);
        if (!child) return null;
        return (
          <Field
            key={field}
            name={field}
            target={child}
            path={[...path, field]}
            value={Object.hasOwn(value, field) ? value[field] : undefined}
            required={target.required.includes(field)}
          />
        );
      })}
    </div>
  );
}

/** Every field of an object, arranged in the groups from `layout.ts`. */
export function StructFields({ target, path, value }: { target: View; path: Path; value: JsonObject }) {
  const editor = useEditor();
  const properties = target.properties ?? {};
  const groups = groupsFor(target.defName, Object.keys(properties));
  const unknown = Object.keys(value).filter(key => !Object.hasOwn(properties, key));
  return (
    <>
      {groups.map(group =>
        group.title ? (
          <GroupBox
            key={group.title}
            title={group.title}
            fields={group.fields}
            collapsed={group.collapsed === true}
            target={target}
            path={path}
            value={value}
          />
        ) : (
          <FieldGrid key="fields" fields={group.fields} target={target} path={path} value={value} />
        ),
      )}
      {unknown.map(key => (
        <div key={key} className="field wide invalid" data-path={pathKey([...path, key])}>
          <div className="field-head">
            <span className="field-name">{key}</span>
            <button type="button" className="mini" onClick={() => editor.set([...path, key], undefined)}>
              Remove
            </button>
          </div>
          <pre className="raw">{showJson(value[key]!, 2)}</pre>
          <Problems path={[...path, key]} />
        </div>
      ))}
    </>
  );
}

/**
 * Stable React keys for list items, so a card's open/closed state stays with its item when
 * items are removed, moved, or brought back by undo. Objects are recognized by identity (edits
 * are immutable, so an untouched item is the same object); an item edited in place keeps the key
 * of its position. Plain values are keyed by position.
 */
function useItemIds(items: readonly Json[]): number[] {
  const ref = useRef({
    items: [] as readonly Json[],
    ids: [] as number[],
    seen: new WeakMap<object, number>(),
    next: 0,
  });
  const state = ref.current;
  if (state.items === items) return state.ids;

  const used = new Set<number>();
  const claimed = new Set<number>();
  for (const item of items) {
    const known = isObject(item) || Array.isArray(item) ? state.seen.get(item) : undefined;
    if (known !== undefined) claimed.add(known);
  }
  const ids = items.map((item, index) => {
    const isReference = isObject(item) || Array.isArray(item);
    let id = isReference ? state.seen.get(item) : undefined;
    if (id === undefined || used.has(id)) {
      const positional = state.ids[index];
      id = positional !== undefined && !used.has(positional) && !claimed.has(positional) ? positional : state.next++;
    }
    used.add(id);
    if (isReference) state.seen.set(item, id);
    return id;
  });
  state.items = items;
  state.ids = ids;
  return ids;
}

function ItemButtons({
  index,
  count,
  onMove,
  onRemove,
  onDuplicate,
}: {
  index: number;
  count: number;
  onMove(to: number): void;
  onRemove(): void;
  onDuplicate?: () => void;
}) {
  return (
    <span className="item-buttons">
      <button
        type="button"
        className="mini"
        title="Move up"
        aria-label="Move up"
        disabled={index === 0}
        onClick={() => onMove(index - 1)}
      >
        ↑
      </button>
      <button
        type="button"
        className="mini"
        title="Move down"
        aria-label="Move down"
        disabled={index === count - 1}
        onClick={() => onMove(index + 1)}
      >
        ↓
      </button>
      {onDuplicate && (
        <button type="button" className="mini" title="Duplicate" onClick={onDuplicate}>
          Copy
        </button>
      )}
      <button type="button" className="mini danger" title="Remove" aria-label="Remove" onClick={onRemove}>
        ×
      </button>
    </span>
  );
}

function ItemCard({
  itemView,
  path,
  value,
  index,
  count,
  noun,
  buttons,
}: {
  itemView: View;
  path: Path;
  value: Json;
  index: number;
  count: number;
  noun: string;
  buttons: ReactNode;
}) {
  const summary = summarize(itemView.defName, value);
  const [open, setOpen] = useOpen(summary === "" || count === 1, target => startsWith(target, path));
  return (
    <section className="item" data-path={pathKey(path)}>
      <header className="item-head">
        <button type="button" className="item-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="chevron">{open ? "−" : "+"}</span>
          <span className="item-index">
            {noun} {index + 1}
          </span>
          {summary && <span className="item-summary">{summary}</span>}
        </button>
        <Badge path={path} />
        {buttons}
      </header>
      {open && (
        <div className="item-body">
          <Problems path={path} />
          {isObject(value) && itemView.kind === "struct" ? (
            <StructFields target={itemView} path={path} value={value} />
          ) : (
            <pre className="raw">{showJson(value, 2)}</pre>
          )}
        </div>
      )}
    </section>
  );
}

/** Switches a "URL or weighted object" style value between its alternatives. */
function UnionControl({ target, path, value }: { target: View; path: Path; value: Json }) {
  const editor = useEditor();
  const branches = (target.branches ?? []).map(view);
  const active = Math.max(
    0,
    branches.findIndex(branch => fits(branch, value)),
  );
  const current = branches[active];
  if (!current) return null;

  const convert = (to: View): Json => {
    const key = to.required[0];
    if (to.kind === "struct" && key && typeof value === "string") return { ...(blank(to) as JsonObject), [key]: value };
    const from = current.required[0];
    if (isScalar(to) && from && isObject(value) && typeof value[from] === "string") return value[from];
    return blank(to);
  };

  return (
    <div className="union">
      <select
        aria-label="Kind"
        value={active}
        onChange={event => {
          const to = branches[Number(event.target.value)];
          if (to) editor.set(path, convert(to));
        }}
      >
        {branches.map((branch, index) => (
          <option key={index} value={index}>
            {branch.title ?? branch.kind}
          </option>
        ))}
      </select>
      {current.kind === "struct" ? (
        <div className="union-body">
          <StructFields target={current} path={path} value={isObject(value) ? value : {}} />
        </div>
      ) : (
        <ScalarControl
          target={current}
          name=""
          value={value}
          required
          ariaLabel={current.title ?? "Value"}
          onChange={next => editor.set(path, next ?? "")}
        />
      )}
    </div>
  );
}

const EMPTY_LIST: readonly Json[] = [];

function singular(name: string): string {
  if (name === "match_query_params") return "Match";
  const word = name.replace(/^match_/, "").replace(/s$/, "");
  return word.charAt(0).toUpperCase() + word.slice(1).replaceAll("_", " ");
}

function ListField({ name, target, path, value, required }: FieldProps) {
  const editor = useEditor();
  const itemView = view(target.items ?? {});
  const optional = target.nullable && !required;
  const items = Array.isArray(value) ? value : EMPTY_LIST;
  const ids = useItemIds(items);
  const preset = Array.isArray(target.default) && target.default.length > 0 ? target.default : null;
  const usingPreset = value === undefined && preset !== null;
  const compact = itemView.kind !== "struct";
  // Lists that are plain text or numbers get an always-present empty row to type the next item into.
  const firstKind = itemView.kind === "union" ? view(itemView.branches?.[0] ?? {}).kind : itemView.kind;
  const typeToAdd = firstKind === "string" || firstKind === "integer" || firstKind === "number";

  /** Whether an emptied list can simply be left out of the file. */
  const omitWhenEmpty = !optional && !required && preset === null;
  const remove = (index: number) => {
    if (items.length === 1) editor.replace(path, omitWhenEmpty ? undefined : []);
    else editor.apply(doc => removeItem(doc, path, index));
  };
  const move = (from: number, to: number) => editor.apply(doc => moveItem(doc, path, from, to));
  const add = (item: Json, at = items.length) => editor.apply(doc => insertItem(doc, path, at, item));

  // Typing into the "add" row turns it into a real row; keep the caret there.
  const rowsRef = useRef<HTMLDivElement>(null);
  const focusRow = useRef<number | null>(null);
  useEffect(() => {
    const index = focusRow.current;
    if (index === null) return;
    focusRow.current = null;
    const row = rowsRef.current?.children[index];
    const input = row?.querySelector<HTMLInputElement | HTMLTextAreaElement>("input[type=text], textarea");
    if (!input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });

  const showItems = Array.isArray(value) || (!optional && !usingPreset);
  return (
    <section className={invalidClass("block list", path, editor)} data-path={pathKey(path)}>
      <header className="block-head">
        <span className="field-name">{name}</span>
        {required && <span className="tag">required</span>}
        {items.length > 0 && <span className="count">{items.length}</span>}
        <Badge path={path} />
        <span className="spacer" />
        {optional && (
          <BlockSwitch
            on={Array.isArray(value)}
            label={`${name} is set`}
            onToggle={on => editor.set(path, on ? [] : undefined)}
          />
        )}
        {!optional && preset !== null && value !== undefined && (
          <button type="button" className="mini" onClick={() => editor.set(path, undefined)}>
            Reset to default
          </button>
        )}
      </header>
      <Description text={target.description} />
      <Problems path={path} />
      {usingPreset && (
        <div className="preset">
          <span className="preset-values">Default: {preset.map(item => showJson(item)).join(", ")}</span>
          <button type="button" className="mini" onClick={() => editor.set(path, [...preset])}>
            Customize
          </button>
        </div>
      )}
      {optional && !Array.isArray(value) && <p className="muted">Not set: the inherited value applies.</p>}
      {showItems && (
        <div className={compact ? "rows" : "items"} ref={rowsRef}>
          {items.map((item, index) => {
            const itemPath = [...path, index];
            const buttons = (
              <ItemButtons
                index={index}
                count={items.length}
                onMove={to => move(index, to)}
                onRemove={() => remove(index)}
                onDuplicate={compact ? undefined : () => add(structuredClone(item), index + 1)}
              />
            );
            if (!compact) {
              return (
                <ItemCard
                  key={ids[index]}
                  itemView={itemView}
                  path={itemPath}
                  value={item}
                  index={index}
                  count={items.length}
                  noun={singular(name)}
                  buttons={buttons}
                />
              );
            }
            return (
              <div
                key={ids[index]}
                className={invalidClass("row-item", itemPath, editor)}
                data-path={pathKey(itemPath)}
                onBlur={event => {
                  // Leaving a row empty removes it.
                  const empty = typeof item === "string" && textOf(item) === "";
                  if (empty && typeToAdd && !event.currentTarget.contains(event.relatedTarget)) remove(index);
                }}
              >
                <div className="row">
                  {itemView.kind === "union" ? (
                    <UnionControl target={itemView} path={itemPath} value={item} />
                  ) : fits(itemView, item) ? (
                    <ScalarControl
                      target={itemView}
                      name={name}
                      value={item}
                      required
                      ariaLabel={`${name} ${index + 1}`}
                      onChange={next => editor.set(itemPath, next ?? "")}
                    />
                  ) : (
                    <pre className="raw">{showJson(item)}</pre>
                  )}
                  {buttons}
                </div>
                <Problems path={itemPath} />
              </div>
            );
          })}
          {compact && typeToAdd && (
            <div key="draft" className="row-item draft">
              <div className="row">
                <input
                  type="text"
                  aria-label={`Add to ${name}`}
                  value=""
                  placeholder={items.length === 0 ? addHint(itemView) : "Add another…"}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={event => {
                    const typed = event.target.value;
                    const item =
                      firstKind === "string" ? textInput(typed, false) : numberInput(typed, firstKind === "integer");
                    if (item === undefined || item === "") return;
                    focusRow.current = items.length;
                    add(item);
                  }}
                />
              </div>
            </div>
          )}
        </div>
      )}
      {showItems && !typeToAdd && (
        <button type="button" className="add" onClick={() => add(blank(itemView))}>
          + Add {singular(name).toLowerCase()}
        </button>
      )}
    </section>
  );
}

function addHint(itemView: View): string {
  const source = itemView.kind === "union" ? view(itemView.branches?.[0] ?? {}) : itemView;
  const example = source.examples[0];
  return typeof example === "string" || typeof example === "number" ? `Type to add, e.g. ${example}` : "Type to add…";
}

function MapField({ name, target, path, value, required }: FieldProps) {
  const editor = useEditor();
  const valueView = view(target.additional ?? {});
  const entries = isObject(value) ? Object.entries(value) : [];
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  const keyInput = useRef<HTMLInputElement>(null);
  const taken = (key: string) => entries.some(([existing]) => textOf(existing) === textOf(key));
  const example = isObject(target.examples[0]) ? Object.entries(target.examples[0])[0] : undefined;
  const candidate = stripReserved(newKey).trim();
  const usable = candidate !== "" && candidate !== "__proto__" && !taken(candidate);

  // Each add, rename, and remove is its own undo step.
  const write = (next: [string, Json][]) =>
    editor.replace(path, next.length === 0 && !required ? undefined : Object.fromEntries(next));

  const addEntry = () => {
    if (!usable) return false;
    write([...entries, [candidate, textInput(newValue, false)]]);
    setNewKey("");
    setNewValue("");
    return true;
  };

  return (
    <section className={invalidClass("block list", path, editor)} data-path={pathKey(path)}>
      <header className="block-head">
        <span className="field-name">{name}</span>
        {entries.length > 0 && <span className="count">{entries.length}</span>}
        <Badge path={path} />
      </header>
      <Description text={target.description} />
      <Problems path={path} />
      <div className="rows">
        {entries.map(([key, entryValue], index) => (
          <div
            key={index}
            className={invalidClass("row-item", [...path, key], editor)}
            data-path={pathKey([...path, key])}
          >
            <div className="row pair">
              <KeyInput
                value={key}
                isTaken={other => other !== key && taken(other)}
                onRename={renamed => write(entries.map(entry => (entry[0] === key ? [renamed, entry[1]] : entry)))}
              />
              {fits(valueView, entryValue) ? (
                <ScalarControl
                  target={valueView}
                  name={key}
                  value={entryValue}
                  required
                  ariaLabel={`Value of ${key}`}
                  onChange={next => editor.set([...path, key], next ?? "")}
                />
              ) : (
                <pre className="raw">{showJson(entryValue)}</pre>
              )}
              <button
                type="button"
                className="mini danger"
                title="Remove"
                aria-label={`Remove ${key}`}
                onClick={() => write(entries.filter(entry => entry[0] !== key))}
              >
                ×
              </button>
            </div>
            <Problems path={[...path, key]} />
          </div>
        ))}
        <div
          className="row-item draft"
          onBlur={event => {
            // Leaving the row adds what was typed, so nothing typed here is silently left out.
            if (!event.currentTarget.contains(event.relatedTarget)) addEntry();
          }}
        >
          <div className="row pair">
            <input
              ref={keyInput}
              type="text"
              data-local-edit
              aria-label={`New ${name} name`}
              value={newKey}
              placeholder={example ? `Name, e.g. ${example[0]}` : "Name"}
              spellCheck={false}
              autoComplete="off"
              onChange={event => setNewKey(event.target.value)}
              onKeyDown={event => event.key === "Enter" && addEntry()}
            />
            <input
              type="text"
              data-local-edit
              aria-label={`New ${name} value`}
              value={newValue}
              placeholder={example ? `Value, e.g. ${String(example[1])}` : "Value"}
              spellCheck={false}
              autoComplete="off"
              onChange={event => setNewValue(event.target.value)}
              onKeyDown={event => {
                if (event.key === "Enter" && addEntry()) keyInput.current?.focus();
              }}
            />
            <button type="button" className="mini" disabled={!usable} onClick={addEntry}>
              Add
            </button>
          </div>
          {candidate !== "" && !usable && (
            <p className="problems-inline">
              {taken(candidate) ? `“${candidate}” is already in the list.` : `“${candidate}” cannot be used as a name.`}{" "}
              It is not added.
            </p>
          )}
          {candidate === "" && newValue !== "" && <p className="problems-inline">Give it a name to add it.</p>}
        </div>
      </div>
    </section>
  );
}

/** A map key: renamed when editing finishes, so a half-typed name never collides with another row. */
function KeyInput({
  value,
  isTaken,
  onRename,
}: {
  value: string;
  isTaken(key: string): boolean;
  onRename(key: string): void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  // An unquoted key from the file (`X-${K}: v`) is shown without its marker and keeps it when
  // renamed, as long as it can still be written unquoted: quoting would keep spaces axle trims.
  const shown = textOf(value);
  const candidate = stripReserved(draft ?? shown).trim();
  const bad = draft !== null && (candidate === "" || candidate === "__proto__" || isTaken(candidate));
  const finish = () => {
    if (draft !== null && !bad && candidate !== shown) {
      onRename(isRaw(value) && hasPlaceholder(candidate) && isPlainSafe(candidate) ? raw(candidate) : candidate);
    }
    setDraft(null);
  };
  return (
    <input
      type="text"
      data-local-edit
      aria-label={`Name (${shown})`}
      className={bad ? "bad" : undefined}
      title={bad ? "This name is empty or already used; it will be kept as it was." : undefined}
      value={draft ?? shown}
      spellCheck={false}
      autoComplete="off"
      onChange={event => setDraft(event.target.value)}
      onBlur={finish}
      onKeyDown={event => event.key === "Enter" && event.currentTarget.blur()}
    />
  );
}

/** Free-form JSON, used for values the schema leaves open (a backend's static `fallback`). */
function JsonField({ name, target, path, value }: FieldProps) {
  const editor = useEditor();
  const [draft, setDraft] = useState<string | null>(null);
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    setDraft(null);
    setBroken(false);
  }, [editor.epoch]);
  const example = target.examples[0];
  const reset = (
    <button
      type="button"
      className="mini"
      onClick={() => {
        setDraft(null);
        setBroken(false);
        editor.set(path, undefined);
      }}
    >
      Reset
    </button>
  );

  // JSON has no way to write an unquoted ${VAR}; show such a value without offering to edit it.
  if (value !== undefined && value !== null && hasRawPlaceholder(value)) {
    return (
      <div className="field wide" data-path={pathKey(path)}>
        <div className="field-head">
          <span className="field-name">{name}</span>
          <span className="tag">JSON</span>
          {reset}
        </div>
        <pre className="raw">{showJson(value, 2)}</pre>
        <p className="desc">
          This value contains an unquoted placeholder, which cannot be edited as JSON. It is kept as it is. Reset it to
          enter a new value.
        </p>
        <Problems path={path} />
      </div>
    );
  }

  const shown = draft ?? (value === undefined || value === null ? "" : toJsonText(value));
  return (
    <div className={broken ? "field wide invalid" : "field wide"} data-path={pathKey(path)}>
      <div className="field-head">
        <span className="field-name">{name}</span>
        <span className="tag">JSON</span>
        {value !== undefined && reset}
      </div>
      <textarea
        aria-label={name}
        value={shown}
        rows={Math.min(12, Math.max(3, shown.split("\n").length))}
        placeholder={example === undefined ? "" : `e.g. ${JSON.stringify(example)}`}
        spellCheck={false}
        onChange={event => {
          const text = stripReserved(event.target.value);
          setDraft(text);
          if (text.trim() === "") {
            setBroken(false);
            editor.set(path, undefined);
            return;
          }
          try {
            editor.set(path, fromJsonText(text));
            setBroken(false);
          } catch {
            setBroken(true);
          }
        }}
        onBlur={() => !broken && setDraft(null)}
      />
      <Description text={target.description} />
      {broken && (
        <ul className="problems">
          <li className="error">
            Not valid JSON, so this text is not in the file. The file still has the last valid value.
          </li>
        </ul>
      )}
      <Problems path={path} />
    </div>
  );
}
