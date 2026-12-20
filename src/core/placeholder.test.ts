import { expect, test } from "bun:test";
import { escapeLiteral, maskPlaceholders, restore, unmask } from "./placeholder";

/** The masked text with tokens shown as «n», plus what each token stands for. */
function mask(text: string) {
  const masked = maskPlaceholders(text);
  const shown = masked.text.replace(/\uE000([0-9a-z]+)\uE001/g, (_, id: string) => `«${parseInt(id, 36)}»`);
  return { shown, raws: masked.tokens.map(token => token.raw), contexts: masked.tokens.map(token => token.context) };
}

test("masks placeholders in every quoting context", () => {
  expect(mask("a: ${A}\nb: \"x ${B:-d}\"\nc: '${C:?msg}'\nd: |\n  ${D}\n")).toEqual({
    shown: "a: «0»\nb: \"x «1»\"\nc: '«2»'\nd: |\n  «3»\n",
    raws: ["${A}", "${B:-d}", "${C:?msg}", "${D}"],
    contexts: ["plain", "double", "single", "block"],
  });
});

test("a placeholder hides YAML syntax that sits inside it", () => {
  // Axle substitutes before YAML is parsed, so ` #`, `: `, `{}` and `,` inside a placeholder are not YAML.
  expect(mask("s: ${S:?must be set #see README}\n").raws).toEqual(["${S:?must be set #see README}"]);
  expect(mask("s: ${S:?S is required: see docs}\n").raws).toEqual(["${S:?S is required: see docs}"]);
  expect(mask("hosts: [${H1}, ${H2:-http://b:2}]\n").shown).toBe("hosts: [«0», «1»]\n");
  expect(mask("server: {listen: ${L:-0.0.0.0:9000}}\n").shown).toBe("server: {listen: «0»}\n");
  expect(mask("n: ${N:-a{b}c}\n").raws).toEqual(["${N:-a{b}c}"]);
});

test("comments are left alone", () => {
  const masked = mask("a: 1 # ${NOT:?in a comment}\n# ${ALSO_NOT}\nb: x#${B}\n");
  expect(masked.raws).toEqual(["${B}"]);
  expect(masked.shown).toBe("a: 1 # ${NOT:?in a comment}\n# ${ALSO_NOT}\nb: x#«0»\n");
});

test("$$ is an escaped dollar and is masked as a unit", () => {
  expect(mask("a: $${NOT}\nb: $$${YES}\nc: cost $$5\n")).toEqual({
    shown: "a: «0»{NOT}\nb: «1»«2»\nc: cost «3»5\n",
    raws: ["$$", "$$", "${YES}", "$$"],
    contexts: ["plain", "plain", "plain", "plain"],
  });
});

test("text that only looks like a placeholder is not masked", () => {
  for (const text of ["${}", "${1A}", "${ A }", "${A-b}", "${A:+b}", "${A:=b}", "${A:}", "${A", "$A", "$"]) {
    expect(mask(`a: "${text}"\n`).raws).toEqual([]);
  }
});

test("a placeholder ends at its quote or line", () => {
  expect(mask('a: "${A:-x"\nb: ${B:-y\n').raws).toEqual([]);
  expect(mask("a: '${A:-x'\n").raws).toEqual([]);
  expect(mask('a: "${A:-say \\"hi\\"}"\n').raws).toEqual(['${A:-say \\"hi\\"}']);
  expect(mask("a: '${A:-it''s}'\n").raws).toEqual(["${A:-it''s}"]);
});

test("quotes only start a string at the start of a value", () => {
  // `rock 'n roll` is plain text; the apostrophe must not swallow what follows.
  expect(mask("a: rock 'n ${A}\nb: ${B}\n").contexts).toEqual(["plain", "plain"]);
  expect(mask('a: "q" # c ${X}\nb: [\'${B}\', "${C}"]\n').contexts).toEqual(["single", "double"]);
});

test("block scalars end when the indentation does", () => {
  const masked = mask("a: |-\n  ${IN}\n  # not a comment ${ALSO}\nb: ${OUT} # ${NO}\n- x: >\n    ${F}\n");
  expect(masked.raws).toEqual(["${IN}", "${ALSO}", "${OUT}", "${F}"]);
  expect(masked.contexts).toEqual(["block", "block", "plain", "block"]);
});

test("unmask turns tokens back into source text", () => {
  const { text, tokens } = maskPlaceholders("a: \"${A:-say \\\"hi\\\"}\"\nb: '${B:-it''s}'\nc: $$5 ${C}\n");
  const values = text.split("\n").map(line => line.slice(3));
  // Decoded the way a YAML parser would decode each quoted value.
  expect(unmask(values[0]!.slice(1, -1), tokens)).toBe('${A:-say "hi"}');
  expect(unmask(values[1]!.slice(1, -1), tokens)).toBe("${B:-it's}");
  expect(unmask(values[2]!, tokens)).toBe("$$5 ${C}");
});

test("restore writes each placeholder for the context it lands in", () => {
  const dq = maskPlaceholders('${A:-say "hi" \\ there}');
  expect(restore(`k: "${dq.text}"\n`, dq.tokens)).toBe('k: "${A:-say \\"hi\\" \\\\ there}"\n');
  const sq = maskPlaceholders("${A:-it's}");
  expect(restore(`k: '${sq.text}'\n`, sq.tokens)).toBe("k: '${A:-it''s}'\n");
  const plain = maskPlaceholders("${A:?need: it #now}");
  expect(restore(`k: ${plain.text}\nl: |-\n  ${plain.text}\n`, plain.tokens)).toBe(
    "k: ${A:?need: it #now}\nl: |-\n  ${A:?need: it #now}\n",
  );
});

test("escapeLiteral makes text immune to substitution", () => {
  expect(escapeLiteral("${A}")).toBe("$${A}");
  // Only a `$` that axle would otherwise act on is doubled: `$$$` reads back as `$$`.
  expect(escapeLiteral("cost $5 and $$")).toBe("cost $5 and $$$");
  expect(escapeLiteral("$", "{A}")).toBe("$$");
  expect(escapeLiteral("$", "{ A }")).toBe("$");
  expect(escapeLiteral("a$${B}")).toBe("a$$$${B}");
  expect(escapeLiteral("plain")).toBe("plain");
});
