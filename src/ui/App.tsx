import type { DragEvent } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import sampleYaml from "../core/fixtures/axle.sample.yaml" with { type: "text" };
import { setIn } from "../core/edit";
import { collectEnvVars } from "../core/env";
import type { Section } from "../core/layout";
import { sections } from "../core/layout";
import { propView, rootView } from "../core/schema";
import type { Json, JsonObject, Path } from "../core/types";
import { formatPath, isObject, pathKey } from "../core/types";
import type { Risk } from "../core/risk";
import { riskIssues } from "../core/risk";
import { validate } from "../core/validate";
import { loadYaml, toYaml } from "../core/yaml";
import type { Editor, Reveal } from "./context";
import { EditorContext, indexIssues } from "./context";
import { Field, showJson, StructFields } from "./fields";
import { useHistory } from "./store";

/** Same cap axle applies to its config file. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;

interface Loaded {
  name: string;
  /** Comments in the opened file (not kept). */
  comments: number;
  /** Anchors, aliases, and merge keys in the opened file (written out in full). */
  expanded: number;
  /** Placeholders the editor cannot write back exactly (see `savingRisks`). */
  risks: Risk[];
  /** Bumped for every file opened, so form state from the previous file is dropped. */
  session: number;
}

type Tab = "yaml" | "problems" | "env";

const NO_RISKS: Risk[] = [];

function sectionOf(path: Path): Section | undefined {
  return sections.find(section => section.fields.includes(String(path[0])));
}

function attempt<T>(run: () => T): { ok: true; value: T } | { ok: false; error: string } {
  try {
    return { ok: true, value: run() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function App() {
  const history = useHistory();
  const { doc } = history;
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadErrors, setLoadErrors] = useState<{ name: string; errors: string[] } | null>(null);
  const [savedYaml, setSavedYaml] = useState("");
  const [sectionId, setSectionId] = useState(sections[0]!.id);
  const [tab, setTab] = useState<Tab>("yaml");
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const [dragging, setDragging] = useState(false);
  const [copied, setCopied] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const mainRef = useRef<HTMLElement>(null);

  const risks = loaded?.risks ?? NO_RISKS;
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(() => new Set());
  // Re-checked on every edit: a field stops being flagged once its value is changed.
  const riskWarnings = useMemo(() => riskIssues(doc, risks, accepted), [doc, risks, accepted]);
  // A bug in checking or writing must not take the page (and the unsaved edits) down: it is shown
  // as a problem, the download is held back, and the last edit can be undone.
  const written = useMemo(() => attempt(() => toYaml(doc)), [doc]);
  const checked = useMemo(() => attempt(() => validate(doc)), [doc]);
  const failure = written.ok ? (checked.ok ? null : checked.error) : written.error;
  const issues = useMemo(
    () =>
      indexIssues([
        ...riskWarnings,
        ...(checked.ok ? checked.value : []),
        ...(failure === null
          ? []
          : [
              {
                path: [],
                severity: "error" as const,
                message: `The editor failed on the last edit (${failure}). Undo it`,
              },
            ]),
      ]),
    [riskWarnings, checked, failure],
  );
  const yaml = written.ok ? written.value : "";
  const envVars = useMemo(() => collectEnvVars(doc), [doc]);
  const dirty = loaded !== null && (failure !== null || yaml !== savedYaml);
  const errorCount = issues.under.get("")?.errors ?? 0;
  const warningCount = issues.under.get("")?.warnings ?? 0;

  const editor = useMemo<Editor>(
    () => ({
      doc,
      epoch: history.epoch,
      issues,
      reveal,
      set: (path: Path, value: Json | undefined) => history.edit(current => setIn(current, path, value), pathKey(path)),
      replace: (path: Path, value: Json | undefined) => history.edit(current => setIn(current, path, value)),
      accept: (value: string) => setAccepted(previous => new Set([...previous, value])),
      apply: edit => history.edit(edit),
    }),
    // `history.edit` only dispatches; it does not change between renders in any way that matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [doc, history.epoch, issues, reveal],
  );

  const start = (name: string, next: JsonObject, comments = 0, expanded = 0, risks: Risk[] = []) => {
    history.reset(next);
    setAccepted(new Set());
    setSavedYaml(toYaml(next));
    setLoaded(previous => ({ name, comments, expanded, risks, session: (previous?.session ?? 0) + 1 }));
    setLoadErrors(null);
    setSectionId(sections[0]!.id);
    setReveal(null);
  };

  const confirmDiscard = () => !dirty || window.confirm("Discard the changes you have not downloaded yet?");

  const openText = (name: string, text: string) => {
    const result = loadYaml(text);
    if (result.ok) start(name, result.doc, result.comments, result.expanded, result.risks);
    else setLoadErrors({ name, errors: result.errors });
  };

  const openFile = async (file: File) => {
    if (!confirmDiscard()) return;
    if (file.size > MAX_FILE_BYTES) {
      setLoadErrors({ name: file.name, errors: ["The file is larger than 32 MiB, which is more than axle accepts."] });
      return;
    }
    try {
      openText(file.name, await file.text());
    } catch (error) {
      setLoadErrors({
        name: file.name,
        errors: [`The file could not be read: ${error instanceof Error ? error.message : String(error)}`],
      });
    }
  };

  const download = () => {
    if (failure !== null) return;
    const url = URL.createObjectURL(new Blob([yaml], { type: "application/yaml" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = loaded?.name ?? "axle.yaml";
    document.body.append(link);
    link.click();
    link.remove();
    // Revoked later: some browsers start reading the blob only after this function returns.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    setSavedYaml(yaml);
  };

  const jumpTo = (path: Path) => {
    const section = sectionOf(path);
    if (section) setSectionId(section.id);
    setReveal(previous => ({ path, nonce: (previous?.nonce ?? 0) + 1 }));
  };

  // Scroll to and focus the field a "jump" points at, once its section and groups are open.
  useEffect(() => {
    if (!reveal) return;
    const frame = requestAnimationFrame(() => {
      for (let length = reveal.path.length; length > 0; length--) {
        const key = CSS.escape(pathKey(reveal.path.slice(0, length)));
        const element = mainRef.current?.querySelector<HTMLElement>(`[data-path="${key}"]`);
        if (!element) continue;
        element.scrollIntoView({ block: "center", behavior: "smooth" });
        element.querySelector<HTMLElement>("input, select, textarea")?.focus({ preventScroll: true });
        element.classList.add("flash");
        setTimeout(() => element.classList.remove("flash"), 1200);
        return;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [reveal]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const shortcuts = useRef({ undo: history.undo, redo: history.redo, download, ready: loaded !== null });
  shortcuts.current = { undo: history.undo, redo: history.redo, download, ready: loaded !== null };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !shortcuts.current.ready) return;
      const key = event.key.toLowerCase();
      if (key === "s") {
        event.preventDefault();
        shortcuts.current.download();
      } else if (event.target instanceof HTMLElement && event.target.closest("[data-local-edit]")) {
        // A box that holds text not yet in the config: leave undo to the browser there.
      } else if (key === "z") {
        event.preventDefault();
        if (event.shiftKey) shortcuts.current.redo();
        else shortcuts.current.undo();
      } else if (key === "y") {
        event.preventDefault();
        shortcuts.current.redo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (file) void openFile(file);
  };

  const picker = (
    <input
      ref={fileInput}
      type="file"
      accept=".yaml,.yml,text/yaml,application/yaml"
      hidden
      onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (file) void openFile(file);
      }}
    />
  );

  const dropProps = {
    onDragOver: (event: DragEvent) => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      setDragging(true);
    },
    onDragLeave: (event: DragEvent) => {
      if (event.currentTarget === event.target) setDragging(false);
    },
    onDrop,
  };

  const loadErrorBox = loadErrors && (
    <div className="notice error" role="alert">
      <strong>Could not open {loadErrors.name}</strong>
      <ul>
        {loadErrors.errors.map((message, index) => (
          <li key={index}>{message}</li>
        ))}
      </ul>
      <button type="button" className="mini" onClick={() => setLoadErrors(null)}>
        Dismiss
      </button>
    </div>
  );

  if (!loaded) {
    return (
      <div className={dragging ? "welcome dragging" : "welcome"} {...dropProps}>
        {picker}
        <div className="welcome-card">
          <h1>Axle config editor</h1>
          <p>
            Open an <code>axle.yaml</code>, edit it with forms, and download the result.
          </p>
          <button type="button" className="primary big" onClick={() => fileInput.current?.click()}>
            Open axle.yaml
          </button>
          <p className="muted">or drop the file anywhere on this page</p>
          <div className="welcome-alt">
            <button type="button" onClick={() => start("axle.yaml", {})}>
              Start from an empty config
            </button>
            <button type="button" onClick={() => openText("axle.yaml", sampleYaml)}>
              Load the axle sample
            </button>
          </div>
          {loadErrorBox}
          <p className="fine">
            The file is read in your browser and never uploaded. Comments in the file are not kept, and fields left at
            their default are not written.
          </p>
        </div>
      </div>
    );
  }

  const section = sections.find(candidate => candidate.id === sectionId) ?? sections[0]!;
  const onlyField = section.fields.length === 1 ? propView(rootView, section.fields[0]!) : undefined;
  const flat = onlyField?.kind === "struct" && !onlyField.nullable;

  return (
    <EditorContext value={editor}>
      <div className={dragging ? "app dragging" : "app"} {...dropProps}>
        {picker}
        <header className="topbar">
          <span className="brand">Axle config editor</span>
          <span
            className="file"
            title={dirty ? "Has changes that are not downloaded yet" : "No changes since the last download"}
          >
            {loaded.name}
            {dirty && <span className="dot" aria-label="unsaved changes" />}
          </span>
          <span className="spacer" />
          <button type="button" onClick={history.undo} disabled={!history.canUndo} title="Undo (Ctrl+Z)">
            Undo
          </button>
          <button type="button" onClick={history.redo} disabled={!history.canRedo} title="Redo (Ctrl+Shift+Z)">
            Redo
          </button>
          <button type="button" onClick={() => fileInput.current?.click()}>
            Open…
          </button>
          <button
            type="button"
            onClick={() => {
              if (confirmDiscard()) start("axle.yaml", {});
            }}
          >
            New
          </button>
          <button
            type="button"
            className="primary"
            onClick={download}
            disabled={failure !== null}
            title={failure !== null ? "Undo the last edit first: the editor failed on it" : "Download (Ctrl+S)"}
          >
            Download YAML
          </button>
        </header>

        <nav className="sidebar" aria-label="Config sections">
          {sections.map(candidate => {
            let errors = 0;
            let warnings = 0;
            let used = false;
            for (const field of candidate.fields) {
              const count = issues.under.get(field);
              errors += count?.errors ?? 0;
              warnings += count?.warnings ?? 0;
              used ||= Object.hasOwn(doc, field);
            }
            return (
              <button
                key={candidate.id}
                type="button"
                className={candidate.id === section.id ? "nav active" : "nav"}
                aria-current={candidate.id === section.id ? "page" : undefined}
                onClick={() => setSectionId(candidate.id)}
              >
                <span className={used ? "nav-title used" : "nav-title"}>{candidate.title}</span>
                {candidate.id === "endpoints" && Array.isArray(doc.endpoints) && doc.endpoints.length > 0 && (
                  <span className="count">{doc.endpoints.length}</span>
                )}
                {errors > 0 ? (
                  <span className="badge error">{errors}</span>
                ) : (
                  warnings > 0 && <span className="badge warning">{warnings}</span>
                )}
              </button>
            );
          })}
        </nav>

        <main className="main" ref={mainRef}>
          {loadErrorBox}
          {riskWarnings.length > 0 && (
            <div className="notice error" role="alert">
              <strong>Saving may change what axle loads.</strong>
              <p>
                {riskWarnings.length === 1 ? "One value" : `${riskWarnings.length} values`} from {loaded.name} use a
                placeholder in a way this editor cannot write back exactly (for example inside multi-line quoted text,
                or next to a YAML anchor), so for some values of the variable axle would read the saved file
                differently. Each one is marked in the form: edit it, or keep it as shown.
              </p>
              <button type="button" className="mini" onClick={() => jumpTo(riskWarnings[0]!.path)}>
                Show {riskWarnings.length === 1 ? "it" : "the first"}
              </button>
            </div>
          )}
          {(loaded.comments > 0 || loaded.expanded > 0) && (
            <div className="notice">
              <span>
                {loaded.comments > 0 &&
                  `${loaded.name} has ${loaded.comments} comment${loaded.comments === 1 ? "" : "s"}. They are not kept in the downloaded file. `}
                {loaded.expanded > 0 &&
                  "The file uses YAML anchors or merge keys (&, *, <<). They are written out in full, so the shared parts become separate copies."}
              </span>
              <button type="button" className="mini" onClick={() => setLoaded({ ...loaded, comments: 0, expanded: 0 })}>
                OK
              </button>
            </div>
          )}
          <h1>{section.title}</h1>
          <p className="desc">{section.blurb}</p>
          {flat && onlyField ? (
            <StructFields
              key={`${loaded.session}/${section.id}`}
              target={onlyField}
              path={[section.fields[0]!]}
              value={isObject(doc[section.fields[0]!]) ? (doc[section.fields[0]!] as JsonObject) : {}}
            />
          ) : (
            <div className="grid" key={`${loaded.session}/${section.id}`}>
              {section.fields.map(field => {
                const target = propView(rootView, field);
                if (!target) return null;
                return (
                  <Field
                    key={field}
                    name={field}
                    target={target}
                    path={[field]}
                    value={Object.hasOwn(doc, field) ? doc[field] : undefined}
                    required={false}
                  />
                );
              })}
            </div>
          )}
          <UnknownTopLevel />
        </main>

        <aside className="side">
          <div
            className="tabs"
            role="tablist"
            aria-label="Output"
            onKeyDown={event => {
              if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
              const order: Tab[] = ["yaml", "problems", "env"];
              const step = event.key === "ArrowRight" ? 1 : order.length - 1;
              const next = order[(order.indexOf(tab) + step) % order.length]!;
              setTab(next);
              document.getElementById(`tab-${next}`)?.focus();
            }}
          >
            <button
              type="button"
              role="tab"
              id="tab-yaml"
              tabIndex={tab === "yaml" ? 0 : -1}
              aria-controls="side-panel"
              aria-selected={tab === "yaml"}
              onClick={() => setTab("yaml")}
            >
              YAML
            </button>
            <button
              type="button"
              role="tab"
              id="tab-problems"
              tabIndex={tab === "problems" ? 0 : -1}
              aria-controls="side-panel"
              aria-selected={tab === "problems"}
              onClick={() => setTab("problems")}
            >
              Problems
              {errorCount > 0 ? (
                <span className="badge error">{errorCount}</span>
              ) : (
                warningCount > 0 && <span className="badge warning">{warningCount}</span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              id="tab-env"
              tabIndex={tab === "env" ? 0 : -1}
              aria-controls="side-panel"
              aria-selected={tab === "env"}
              onClick={() => setTab("env")}
            >
              Env vars
              {envVars.length > 0 && <span className="count">{envVars.length}</span>}
            </button>
          </div>

          {tab === "yaml" && (
            <div className="panel" id="side-panel" role="tabpanel" aria-labelledby="tab-yaml">
              <div className="panel-bar">
                <span className="muted">
                  {yaml === "" ? "Empty file: every field is at its default." : `${yaml.split("\n").length - 1} lines`}
                </span>
                <button
                  type="button"
                  className="mini"
                  onClick={() => {
                    void navigator.clipboard.writeText(yaml).then(() => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    });
                  }}
                >
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
              <pre className="yaml" aria-label="YAML preview">
                {yaml}
              </pre>
            </div>
          )}

          {tab === "problems" && (
            <div className="panel" id="side-panel" role="tabpanel" aria-labelledby="tab-problems">
              {issues.all.length === 0 ? (
                <p className="muted pad">No problems found in field types and ranges.</p>
              ) : (
                <ul className="issue-list">
                  {issues.all.map((issue, index) => (
                    <li key={index}>
                      <button type="button" className={`issue ${issue.severity}`} onClick={() => jumpTo(issue.path)}>
                        <span className="issue-path">{formatPath(issue.path)}</span>
                        <span>{issue.message}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <p className="fine pad">
                This checks each field on its own. Rules that span fields (for example <code>http_listen</code> needing{" "}
                <code>tls</code>, or duplicate routes), file paths, and the syntax of addresses and URLs are only
                checked by <code>axle check -c {loaded.name}</code>.
              </p>
            </div>
          )}

          {tab === "env" && (
            <div className="panel" id="side-panel" role="tabpanel" aria-labelledby="tab-env">
              {envVars.length === 0 ? (
                <p className="muted pad">
                  No environment variables. Any field can use one: type <code>{"${NAME}"}</code> or{" "}
                  <code>{"${NAME:-default}"}</code>.
                </p>
              ) : (
                <table className="env">
                  <thead>
                    <tr>
                      <th>Variable</th>
                      <th>If unset</th>
                      <th>Uses</th>
                    </tr>
                  </thead>
                  <tbody>
                    {envVars.map(variable => (
                      <tr key={variable.name}>
                        <td>
                          <code>{variable.name}</code>
                        </td>
                        <td>
                          {variable.required
                            ? "axle refuses to start"
                            : variable.defaults.length > 0
                              ? variable.defaults.map(value => <code key={value}>{value === "" ? '""' : value}</code>)
                              : "empty"}
                        </td>
                        <td>{variable.uses}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <p className="fine pad">
                These must be set in the environment axle runs in. Their values are never written to the file.
              </p>
            </div>
          )}
        </aside>
      </div>
    </EditorContext>
  );
}

/** Top-level keys axle does not know. Shown everywhere so they cannot hide in an unvisited section. */
function UnknownTopLevel() {
  const known = rootView.properties ?? {};
  return (
    <EditorContext.Consumer>
      {editor => {
        const unknown = editor ? Object.keys(editor.doc).filter(key => !Object.hasOwn(known, key)) : [];
        if (!editor || unknown.length === 0) return null;
        return (
          <section className="block invalid">
            <header className="block-head">
              <span className="block-title">Fields axle does not recognize</span>
            </header>
            <p className="desc">axle rejects a config that contains unknown fields.</p>
            {unknown.map(key => (
              <div key={key} className="field wide invalid" data-path={pathKey([key])}>
                <div className="field-head">
                  <span className="field-name">{key}</span>
                  <button type="button" className="mini" onClick={() => editor.set([key], undefined)}>
                    Remove
                  </button>
                </div>
                <pre className="raw">{showJson(editor.doc[key]!, 2)}</pre>
              </div>
            ))}
          </section>
        );
      }}
    </EditorContext.Consumer>
  );
}
