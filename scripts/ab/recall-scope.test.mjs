import test from "node:test";
import assert from "node:assert/strict";
import { formatCortexContext } from "./ab-recall.mjs";

const global = { id: "global/style", text: "style rule" };
const local = { id: "domains/a/local", text: "project rule" };
const raw = "- [note|l0] (domains/b/f.md) [id=domains/b/f] foreign rule";

test("AB keeps only consistent project and global metadata", () => {
  const items = [global, local, { ...local, domain: "b", text: "wrong domain" },
    { ...global, path: "domains/b/f", text: "wrong path" }, { id: "unknown", text: "unknown" }];
  const rendered = formatCortexContext(raw, { domain: "a", items });
  assert.match(rendered, /2 items/);
  assert.match(rendered, /project rule/);
  assert.match(rendered, /style rule/);
  assert.doesNotMatch(rendered, /wrong|unknown|foreign/);
  for (const domain of [undefined, "global", "b"]) {
    const text = formatCortexContext(raw, { domain, items });
    assert.match(text, /1 items/);
    assert.match(text, /style rule/);
  }
});

test("AB never reintroduces out-of-scope entries through raw text", () => {
  assert.equal(formatCortexContext(raw, { domain: "a" }), "");
  assert.equal(formatCortexContext(raw, { domain: "b", items: [] }), "");
  assert.match(formatCortexContext(raw, { domain: "b" }), /foreign rule/);
});
