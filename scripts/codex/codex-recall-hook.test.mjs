import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const home = mkdtempSync("/tmp/codex-recall-");
const hook = fileURLToPath(new URL("./codex-recall-hook.mjs", import.meta.url));
mkdirSync(join(home, ".index"));
mkdirSync(join(home, "repo/.git"), { recursive: true });
writeFileSync(join(home, "aliases.json"), JSON.stringify({ aliases: {
  project: { repos: ["repo", "work"] },
  assistant: { bots: ["helper"] },
  override: { cwdPrefix: "~/repo/sub" },
  nested: { cwdPrefixes: ["~/repo/sub/dir"] },
}}));

let requests = [];
let items;
const server = createServer(socket => {
  socket.on("error", () => {});
  socket.once("data", data => {
    const { params, id } = JSON.parse(data);
    assert.equal(params.name, "context_recall");
    requests.push(params.arguments);
    if (items === "timeout") return;
    if (items === "error") return socket.end("bad response\n");
    const result = { content: [{ text: JSON.stringify({ items }) }] };
    socket.end(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  });
});
server.listen(join(home, ".index/cortex.sock"));
after(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

async function run(prompt, cwd = home, env = {}) {
  const child = promisify(execFile)(process.execPath, [hook], {
    env: { HOME: home, CORTEX_MD_DIR: home, ...env }, timeout: 2000,
  });
  child.child.stdin.end(prompt === null ? "{" : JSON.stringify({ prompt, cwd }));
  const { stdout, stderr } = await child;
  assert.equal(stderr, "");
  return stdout;
}

test("skips trivial prompts and malformed stdin before connecting", async () => {
  requests = [];
  for (const prompt of [null, "", "1", "2", "1234?!", "/review changes", "ok", " YeS ", "Thanks!",
    "abc", "好", "好的", "谢谢", "继续", "可以"]) {
    assert.equal(await run(prompt), "");
  }
  assert.equal(requests.length, 0);
});

test("routes by longest prefix, workspace, project, nearest git root and bot", async () => {
  items = [];
  for (const [path, domain] of [
    ["repo/sub/dir", "nested"], ["repo/sub", "override"], ["repo/submarine", "project"],
    ["orca/workspaces/work/branch", "project"], ["orca/projects/work", "project"],
    [".orca/bots/helper", "assistant"], [".orca/groups/project", "global"], ["unknown", "global"],
  ]) {
    assert.equal(await run("记忆", join(home, path)), "");
    assert.deepEqual(requests.at(-1), { query: "记忆", domain, min_score: 0.65, limit: 6,
      max_tokens: 1200, max_tier: "l1", record_exposure: true });
  }
});

const hit = { id: "abc", uri: "cortex://global/abc", tier: "l1", text: "Recall\nsummary", tokens: 9 };
test("honors score precedence and returns only safe hits in Codex format", async () => {
  items = [{ ...hit, raw_vector_score: 0.66 }];
  writeFileSync(join(home, "ab-test.json"), '{"cortex":{"minScore":0.7}}');
  assert.equal(await run("search memories"), "");
  assert.equal(requests.at(-1).min_score, 0.7);
  writeFileSync(join(home, "config.json"), '{"recall":{"min_score":0.8}}');
  assert.equal(await run("search memories"), "");
  assert.equal(requests.at(-1).min_score, 0.8);
  items.push({ ...hit, text: "password=fixture" });
  const output = await run("search memories", home, {
    CORTEX_MD_MIN_SCORE: "0.6", CORTEX_MD_LIMIT: "2", CORTEX_MD_MAX_TOKENS: "250",
  });
  assert.equal(requests.at(-1).limit, 2);
  assert.equal(requests.at(-1).max_tokens, 250);
  const { hookSpecificOutput } = JSON.parse(output);
  assert.equal(hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.equal(hookSpecificOutput.additionalContext, [
    "<relevant-context>", "[cortex-md | codex | domain=global | 1 items | 9 tok]",
    "- [L1] cortex://global/abc (id=abc) Recall summary",
    "Tip: Call context_read(id) for full L2 details on L0/L1 entries.", "</relevant-context>",
  ].join("\n"));
});

test("daemon failures exit silently", async () => {
  items = "error";
  assert.equal(await run("search memories"), "");
  assert.equal(await run("search memories", home, { CORTEX_MD_DIR: join(home, "missing") }), "");
  items = "timeout";
  assert.equal(await run("search memories", home, { CORTEX_MD_TIMEOUT_MS: "100" }), "");
});

test("drops conflicting metadata before Codex rendering", async () => {
  const valid = { ...hit, domain: "project", uri: "domains/project/a.md", raw_vector_score: 1 };
  items = [valid, { ...valid, domain: "foreign" }, { ...valid, id: "domains/foreign/a" },
    { ...valid, path: "domains/foreign/a" }, { ...valid, uri: "cortex://foreign/a" }];
  assert.equal(await run("search memories"), "");
  const output = await run("search memories", join(home, "repo"));
  assert.match(output, /domain=project \| 1 items/);
  assert.doesNotMatch(output, /foreign/);
});

test("resolver reads the current store after import", async () => {
  const {scopeFor} = await import("./codex-recall-hook.mjs");
  const previous = process.env.CORTEX_MD_DIR;
  try {
    process.env.CORTEX_MD_DIR = home;
    assert.equal(scopeFor(join(home, "repo")).domain, "project");
    process.env.CORTEX_MD_DIR = join(home, "missing");
    assert.equal(scopeFor(join(home, "repo")).domain, "repo");
  } finally {
    if (previous === undefined) delete process.env.CORTEX_MD_DIR;
    else process.env.CORTEX_MD_DIR = previous;
  }
});
