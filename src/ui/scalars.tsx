import { useEffect, useId, useRef, useState } from "react";
import { formatBytes, isByteField, parseByteInput } from "../core/bytes";
import { blockInput, booleanInput, numberInput, textInput } from "../core/input";
import { hasPlaceholder } from "../core/placeholder";
import { blockChomp, isBlock, isRaw, isRawFlow, isTypedBlock, stripReserved, textOf } from "../core/raw";
import type { View } from "../core/schema";
import type { Json } from "../core/types";
import { useEditor } from "./context";

export interface ScalarProps {
  target: View;
  /** Field name, used to recognize byte-sized numbers. */
  name: string;
  value: Json | undefined;
  /** The value cannot be removed (a required field or a list item). */
  required: boolean;
  onChange(value: Json | undefined): void;
  ariaLabel?: string;
}

function hasValue(value: Json | undefined): value is Exclude<Json, null> {
  return value !== undefined && value !== null;
}

/** What to show for a stored value: the text without the editor's "unquoted" marker. */
function shownText(value: Json | undefined): string {
  if (typeof value === "string") return textOf(value);
  return hasValue(value) ? String(value) : "";
}

function placeholderFor(target: View, value: Json | undefined): string {
  if (value === null) return "(null)";
  if (value === "") return "(empty)";
  if (target.hasDefault && hasValue(target.default) && target.default !== "") return String(target.default);
  const example = target.examples[0];
  return typeof example === "string" || typeof example === "number" ? `e.g. ${example}` : "";
}

function EnvButton({ active, onClick }: { active: boolean; onClick(): void }) {
  return (
    <button
      type="button"
      className={active ? "mini active" : "mini"}
      aria-pressed={active}
      aria-label="Use an environment variable"
      title={active ? "Back to the list of choices" : "Use an environment variable, e.g. ${NAME}"}
      onClick={onClick}
    >
      {"${}"}
    </button>
  );
}

function StringControl({ target, value, required, onChange, ariaLabel }: ScalarProps) {
  const listId = useId();
  const text = shownText(value);
  const unquoted = isRaw(value);
  // Clearing a field normally removes it. Where the default is some non-empty text, an empty
  // value means something else (for example "no index file"), so it is kept; Reset restores the default.
  const emptyIsDistinct =
    typeof target.default === "string" && target.default !== "" && target.format !== "axle-duration";
  const block = typeof value === "string" && isBlock(value) ? blockChomp(value) : null;
  // The block as the file had it, so that typing its text back keeps it exactly as it was (after
  // undo, redo, or clearing the field too). The control is created afresh for each opened file.
  const fromFile = useRef<string | null>(null);
  if (typeof value === "string" && isBlock(value) && !isTypedBlock(value)) fromFile.current = value;
  const commit = (typed: string, asUnquoted = unquoted) => {
    let next = block !== null ? blockInput(typed) : textInput(typed, asUnquoted);
    const original = fromFile.current;
    if (original !== null && stripReserved(typed).replace(/\r\n?/g, "\n") === textOf(original)) next = original;
    onChange(textOf(next) === "" && !required && !emptyIsDistinct ? undefined : next);
  };
  const suggestions = target.examples.filter(example => typeof example === "string");
  // Only offered where it matters: with a placeholder, quoting changes what an unset variable means.
  const quoteToggle = block === null && !isRawFlow(value) && (unquoted || hasPlaceholder(text)) && (
    <button
      type="button"
      className={unquoted ? "mini active" : "mini"}
      aria-pressed={unquoted}
      title={
        unquoted
          ? "Written without quotes: if the variable is unset, axle sees no value at all. Click to write it as quoted text."
          : "Written as quoted text: if the variable is unset, axle sees empty text. Click to write it without quotes."
      }
      onClick={() => commit(text, !unquoted)}
    >
      unquoted
    </button>
  );

  if (target.format === "multiline" || text.includes("\n") || block !== null) {
    return (
      <div className="row top">
        <textarea
          aria-label={ariaLabel}
          value={text}
          rows={Math.min(12, Math.max(3, text.split("\n").length + 1))}
          placeholder={placeholderFor(target, value)}
          spellCheck={false}
          onChange={event => commit(event.target.value)}
        />
        {quoteToggle}
      </div>
    );
  }
  return (
    <div className="row">
      <input
        type="text"
        aria-label={ariaLabel}
        value={text}
        placeholder={placeholderFor(target, value)}
        list={suggestions.length > 1 ? listId : undefined}
        spellCheck={false}
        autoComplete="off"
        onChange={event => commit(event.target.value)}
      />
      {suggestions.length > 1 && (
        <datalist id={listId}>
          {suggestions.map(option => (
            <option key={String(option)} value={String(option)} />
          ))}
        </datalist>
      )}
      {quoteToggle}
    </div>
  );
}

function NumberControl({ target, name, value, onChange, ariaLabel }: ScalarProps) {
  const { epoch } = useEditor();
  // What is being typed. Kept apart from the stored number so "0.10" is not rewritten to "0.1" mid-word.
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => setDraft(null), [epoch]);

  const whole = target.kind === "integer";
  const bytes = isByteField(name);
  const effective = typeof value === "number" ? value : typeof target.default === "number" ? target.default : null;

  return (
    <div className="with-hint">
      <input
        type="text"
        inputMode="decimal"
        aria-label={ariaLabel}
        value={draft ?? shownText(value)}
        placeholder={placeholderFor(target, value)}
        spellCheck={false}
        autoComplete="off"
        onChange={event => {
          setDraft(event.target.value);
          onChange(numberInput(event.target.value, whole));
        }}
        onBlur={() => {
          const shorthand = bytes && draft !== null ? parseByteInput(draft) : null;
          if (shorthand !== null) onChange(shorthand);
          setDraft(null);
        }}
      />
      {bytes && effective !== null && effective >= 1024 && <span className="hint">{formatBytes(effective)}</span>}
    </div>
  );
}

function EnumControl(props: ScalarProps) {
  const { target, value, required, onChange, ariaLabel } = props;
  const options = target.enum ?? [];
  const fallback = target.hasDefault && hasValue(target.default) ? target.default : undefined;
  const offList = hasValue(value) && !options.includes(value);
  const [manual, setManual] = useState(false);

  if (offList || manual) {
    const free = { ...props, target: { ...target, enum: undefined, examples: [] } };
    return (
      <div className="row">
        {target.kind === "string" ? <StringControl {...free} /> : <NumberControl {...free} />}
        <EnvButton
          active
          onClick={() => {
            setManual(false);
            if (offList) onChange(undefined);
          }}
        />
      </div>
    );
  }
  const current = hasValue(value) ? value : fallback;
  return (
    <div className="row">
      <select
        aria-label={ariaLabel}
        value={current === undefined ? "" : String(current)}
        onChange={event => {
          const picked = options.find(option => String(option) === event.target.value);
          onChange(picked === undefined || (picked === fallback && !required) ? undefined : picked);
        }}
      >
        {fallback === undefined && <option value="">{required ? "Choose…" : "Not set"}</option>}
        {options.map(option => (
          <option key={String(option)} value={String(option)}>
            {String(option)}
            {option === fallback ? " (default)" : ""}
          </option>
        ))}
      </select>
      <EnvButton active={false} onClick={() => setManual(true)} />
    </div>
  );
}

function BooleanControl(props: ScalarProps) {
  const { target, value, required, onChange, ariaLabel } = props;
  const [manual, setManual] = useState(false);
  const fallback = typeof target.default === "boolean" ? target.default : undefined;

  if (typeof value === "string" || manual) {
    return (
      <div className="row">
        <input
          type="text"
          aria-label={ariaLabel}
          value={shownText(value)}
          placeholder="${NAME:-true}"
          spellCheck={false}
          autoComplete="off"
          onChange={event => onChange(booleanInput(event.target.value))}
        />
        <EnvButton
          active
          onClick={() => {
            setManual(false);
            if (typeof value === "string") onChange(undefined);
          }}
        />
      </div>
    );
  }
  if (fallback === undefined) {
    // No default of its own: unset means "inherit".
    return (
      <div className="row">
        <select
          aria-label={ariaLabel}
          value={typeof value === "boolean" ? String(value) : ""}
          onChange={event => onChange(event.target.value === "" ? undefined : event.target.value === "true")}
        >
          {!required && <option value="">Not set (inherit)</option>}
          <option value="true">On</option>
          <option value="false">Off</option>
        </select>
        <EnvButton active={false} onClick={() => setManual(true)} />
      </div>
    );
  }
  const checked = typeof value === "boolean" ? value : fallback;
  return (
    <div className="row">
      <label className="switch">
        <input
          type="checkbox"
          aria-label={ariaLabel}
          checked={checked}
          onChange={event =>
            onChange(event.target.checked === fallback && !required ? undefined : event.target.checked)
          }
        />
        <span>{checked ? "On" : "Off"}</span>
      </label>
      <EnvButton active={false} onClick={() => setManual(true)} />
    </div>
  );
}

/** The input for a single text, number, boolean, or choice value. */
export function ScalarControl(props: ScalarProps) {
  if (props.target.kind === "boolean") return <BooleanControl {...props} />;
  if (props.target.enum) return <EnumControl {...props} />;
  if (props.target.kind === "integer" || props.target.kind === "number") return <NumberControl {...props} />;
  return <StringControl {...props} />;
}
