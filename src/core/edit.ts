// Immutable edits on a document. Untouched branches keep their identity.

import type { Json, JsonObject, Path } from "./types";
import { isObject } from "./types";

export function getIn(doc: Json, path: Path): Json | undefined {
  let current: Json | undefined = doc;
  for (const segment of path) {
    if (Array.isArray(current) && typeof segment === "number") current = current[segment];
    else if (isObject(current) && typeof segment === "string") {
      current = Object.hasOwn(current, segment) ? current[segment] : undefined;
    } else return undefined;
  }
  return current;
}

function update(current: Json | undefined, path: Path, value: Json | undefined): Json | undefined {
  const [segment, ...rest] = path;
  if (segment === undefined) return value;

  if (typeof segment === "number") {
    const list = Array.isArray(current) ? current : [];
    const child = update(list[segment], rest, value);
    if (child === list[segment]) return current;
    const copy = [...list];
    if (child === undefined) copy.splice(segment, 1);
    else copy[segment] = child;
    return copy;
  }

  if (segment === "__proto__") return current;
  const object = isObject(current) ? current : {};
  const existing = Object.hasOwn(object, segment) ? object[segment] : undefined;
  const child = update(existing, rest, value);
  if (child === existing) return current;
  const copy = { ...object };
  if (child === undefined) delete copy[segment];
  else copy[segment] = child;
  return copy;
}

/** Set the value at `path`, creating parents as needed. `undefined` removes it. */
export function setIn(doc: JsonObject, path: Path, value: Json | undefined): JsonObject {
  const next = update(doc, path, value);
  return isObject(next) ? next : doc;
}

function editList(doc: JsonObject, path: Path, edit: (list: Json[]) => Json[] | null): JsonObject {
  const current = getIn(doc, path);
  const next = edit(Array.isArray(current) ? current : []);
  return next ? setIn(doc, path, next) : doc;
}

export function insertItem(doc: JsonObject, path: Path, index: number, item: Json): JsonObject {
  return editList(doc, path, list => [...list.slice(0, index), item, ...list.slice(index)]);
}

export function removeItem(doc: JsonObject, path: Path, index: number): JsonObject {
  return editList(doc, path, list => (index in list ? list.filter((_, i) => i !== index) : null));
}

export function moveItem(doc: JsonObject, path: Path, from: number, to: number): JsonObject {
  return editList(doc, path, list => {
    if (from === to || !(from in list) || to < 0 || to >= list.length) return null;
    const copy = [...list];
    copy.splice(to, 0, ...copy.splice(from, 1));
    return copy;
  });
}
