import { createContext, useContext, useEffect, useState } from "react";
import type { Issue } from "../core/validate";
import type { Json, JsonObject, Path } from "../core/types";
import { pathKey } from "../core/types";

export interface IssueCount {
  errors: number;
  warnings: number;
}

export interface IssueIndex {
  all: Issue[];
  at: Map<string, Issue[]>;
  /** Totals for each path and everything below it. */
  under: Map<string, IssueCount>;
}

const NONE: IssueCount = { errors: 0, warnings: 0 };

export function indexIssues(all: Issue[]): IssueIndex {
  const at = new Map<string, Issue[]>();
  const under = new Map<string, IssueCount>();
  for (const issue of all) {
    const key = pathKey(issue.path);
    at.set(key, [...(at.get(key) ?? []), issue]);
    for (let length = 0; length <= issue.path.length; length++) {
      const prefix = pathKey(issue.path.slice(0, length));
      const count = under.get(prefix) ?? { errors: 0, warnings: 0 };
      if (issue.severity === "error") count.errors += 1;
      else count.warnings += 1;
      under.set(prefix, count);
    }
  }
  return { all, at, under };
}

export interface Reveal {
  path: Path;
  nonce: number;
}

export interface Editor {
  doc: JsonObject;
  epoch: number;
  issues: IssueIndex;
  reveal: Reveal | null;
  /** Set (or with `undefined`, remove) the value at `path`. Quick edits to one field undo together. */
  set(path: Path, value: Json | undefined): void;
  /** Like `set`, but always its own undo step. For adding and removing entries. */
  replace(path: Path, value: Json | undefined): void;
  /** Stop warning about a value from the file that cannot be written back exactly. */
  accept(value: string): void;
  /** Apply a structural edit such as inserting or moving a list item. */
  apply(edit: (doc: JsonObject) => JsonObject): void;
}

export const EditorContext = createContext<Editor | null>(null);

export function useEditor(): Editor {
  const editor = useContext(EditorContext);
  if (!editor) throw new Error("EditorContext is missing");
  return editor;
}

export function issuesAt(editor: Editor, path: Path): Issue[] {
  return editor.issues.at.get(pathKey(path)) ?? [];
}

export function countUnder(editor: Editor, path: Path): IssueCount {
  return editor.issues.under.get(pathKey(path)) ?? NONE;
}

export function startsWith(path: Path, prefix: Path): boolean {
  return prefix.length <= path.length && prefix.every((segment, index) => path[index] === segment);
}

/**
 * Open/closed state for a collapsible that opens itself when a "jump to problem" request
 * points somewhere inside it.
 */
export function useOpen(initial: boolean, contains: (path: Path) => boolean): [boolean, (open: boolean) => void] {
  const { reveal } = useEditor();
  const [open, setOpen] = useState(() => initial || (reveal !== null && contains(reveal.path)));
  useEffect(() => {
    if (reveal && contains(reveal.path)) setOpen(true);
    // Only a new request should reopen a section the user closed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal?.nonce]);
  return [open, setOpen];
}
