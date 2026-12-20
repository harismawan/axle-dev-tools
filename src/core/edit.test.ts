import { expect, test } from "bun:test";
import { getIn, insertItem, moveItem, removeItem, setIn } from "./edit";
import type { JsonObject } from "./types";

const doc: JsonObject = { server: { listen: "0.0.0.0:80" }, endpoints: [{ path: "/a" }, { path: "/b" }] };

test("getIn reads nested values", () => {
  expect(getIn(doc, ["endpoints", 1, "path"])).toBe("/b");
  expect(getIn(doc, ["server", "tls", "cert_path"])).toBeUndefined();
  expect(getIn(doc, [])).toBe(doc);
});

test("setIn replaces a value without mutating the original", () => {
  const next = setIn(doc, ["endpoints", 0, "path"], "/c");
  expect(getIn(next, ["endpoints", 0, "path"])).toBe("/c");
  expect(getIn(doc, ["endpoints", 0, "path"])).toBe("/a");
  expect(next.server).toBe(doc.server);
});

test("setIn creates missing parents", () => {
  const next = setIn({}, ["server", "tls", "certificates", 0, "cert_path"], "/x.pem");
  expect(next).toEqual({ server: { tls: { certificates: [{ cert_path: "/x.pem" }] } } });
});

test("setIn with undefined removes the key and keeps empty parents", () => {
  const next = setIn(doc, ["server", "listen"], undefined);
  expect(next).toEqual({ server: {}, endpoints: [{ path: "/a" }, { path: "/b" }] });
  expect(setIn(doc, ["missing", "key"], undefined)).toBe(doc);
});

test("array helpers", () => {
  expect(insertItem(doc, ["endpoints"], 1, { path: "/new" }).endpoints).toEqual([
    { path: "/a" },
    { path: "/new" },
    { path: "/b" },
  ]);
  expect(insertItem({}, ["endpoints"], 0, {}).endpoints).toEqual([{}]);
  expect(removeItem(doc, ["endpoints"], 0).endpoints).toEqual([{ path: "/b" }]);
  expect(moveItem(doc, ["endpoints"], 1, 0).endpoints).toEqual([{ path: "/b" }, { path: "/a" }]);
  expect(moveItem(doc, ["endpoints"], 0, 5)).toBe(doc);
});
