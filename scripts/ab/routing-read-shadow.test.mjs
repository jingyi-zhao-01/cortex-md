// Run with Node 24. All hooks get an isolated HOME and an explicit environment.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const hook = fileURLToPath(new URL("./ab-recall.mjs", import.meta.url));
const home = fs.mkdtempSync(join(tmpdir(), "cortex-offline-"));
const cortex = join(home, "fixture");
const cfg = join(home, ".config/orca");
const dir = join(home, ".cortex-routing-shadow");
const session = "12345678-1234-4123-8123-123456789abc";
const creator = "bot-group-member-" + session;
const conversation = "native-fixture";
const task = "task_0123456789ab";
const dispatch = "ctx_0123456789ab";
const enrollment = join(dir, session + ".json");
const label = join(dir, task + ".json");
const cli = join(home, "mock-cli");
const preload = join(home, "guard.cjs");
const write = (path, value) => fs.writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
const lines = path => fs.existsSync(path) ? fs.readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
const day = offset => new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);
const log = offset => join(dir, "read-" + day(offset) + ".jsonl");
const mode = path => fs.lstatSync(path).mode & 0o7777;

function setup() {
  fs.mkdirSync(cfg, { recursive: true });
  fs.mkdirSync(join(cortex, ".index"), { recursive: true });
  write(join(cortex, "aliases.json"), { aliases: { arrow: { repos: ["alternate"] }, beta: {}, global: {} } });
  fs.writeFileSync(cli, `#!${process.execPath}
const args = process.argv.slice(2);
require("node:fs").appendFileSync("calls", JSON.stringify(args)+"\\n");
if (process.env.FAIL || (process.env.RETRY && args.includes("--max-tier"))) {
  console.error("credential-secret"); process.exit(1);
}
console.log(process.env.RESULT);`, { mode: 0o700 });
  fs.writeFileSync(preload, `
const sqlite = require("node:sqlite"), fs = require("node:fs");
const allowed = ["agent-session-domain.db", "orchestration.db"].map(n=>process.env.HOME+"/.config/orca/"+n);
sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
  constructor(path, opts) {
    fs.appendFileSync("opens",JSON.stringify(path)+"\\n");
    if (!allowed.includes(path) || opts?.readOnly !== true) process.exit(71);
    super(path,opts);
  }
};
// Record the detached spawn deterministically. The --shadow entry runs separately.
require("node:child_process").spawn = (exe,args,opts) => {
  if (!opts.detached || !args.includes("--shadow")) process.exit(73);
  return {stdin:{end(payload){fs.writeFileSync("spawned",payload)}}, unref(){}};
};
require("node:module").syncBuiltinESMExports();
global.fetch = require("node:net").Socket.prototype.connect = () => process.exit(72);
`);
}

function databases(c) {
  const native = new DatabaseSync(join(cfg, "agent-session-domain.db"));
  const db = new DatabaseSync(join(cfg, "orchestration.db"));
  try {
    native.exec("DROP TABLE IF EXISTS agent_session_records; CREATE TABLE agent_session_records(session_id, provider, adopted_native_id)");
    for (let i = 0; i < (c.rows ?? 1); i++) {
      native.prepare("INSERT INTO agent_session_records VALUES(?,?,?)")
        .run(c.session ?? session, c.provider ?? "antigravity", conversation);
    }
    if (c.extraMapping) {
      native.prepare("INSERT INTO agent_session_records VALUES(?,?,?)")
        .run(c.extraMapping.session, "antigravity", c.extraMapping.conversation);
    }
    db.exec(`DROP TABLE IF EXISTS bot_groups; DROP TABLE IF EXISTS dispatch_contexts; DROP TABLE IF EXISTS worker_dispatches;
      CREATE TABLE bot_groups(record);
      CREATE TABLE dispatch_contexts(id, task_id, status, assignee_orca_session_id, creator_orca_session_id);
      CREATE TABLE worker_dispatches(dispatch_id, worktree_id);`);
    const member = { sessionId: creator, botId: c.sponsor ?? "verified-bot" };
    db.prepare("INSERT INTO bot_groups VALUES(?)").run(JSON.stringify({ members: c.duplicate ? [member, member] : [member] }));
    db.prepare("INSERT INTO dispatch_contexts VALUES(?,?,?,?,?)").run(dispatch, task, c.status ?? "dispatched", session, creator);
    if (c.second) db.prepare("INSERT INTO dispatch_contexts VALUES(?,?,?,?,?)").run("other", task, c.second, session, creator);
    db.prepare("INSERT INTO worker_dispatches VALUES(?,?)").run(dispatch, c.worktree ?? "fixture-tree");
  } finally {
    native.close();
    db.close();
  }
}

function run(c, variant) {
  for (const name of ["calls", "opens", "spawned", ".cortex-routing-shadow", "backup", "linked", "target"]) {
    fs.rmSync(join(home, name), { recursive: true, force: true });
  }
  fs.mkdirSync(dir, { mode: 0o700 });
  if (variant !== "unenrolled") write(enrollment, {
    bot: "context-manager", bot_id: "verified-bot", task_id: task, dispatch_id: dispatch,
    task_domain: "beta", expected_domain: "arrow", ...c.enroll,
  });
  if (!c.missing) write(label, { expected_domain: c.expected ?? "arrow" });
  if (variant === "on") c.prepare?.();
  write(join(cortex, "ab-test.json"), { enabled: true, mode: c.mode ?? "cortex" });
  const env = {
    HOME: home, CORTEX_MD_DISPATCH_DIR: "", CORTEX_MD_HOME: cortex, CORTEX_MD_BIN: cli, ORCA_AGENT_SESSION_ID: session,
    RESULT: JSON.stringify({ items: c.zero ? [] : [{ domain: "arrow", text: "sensitive-cli-text" }],
      resolved_domain: c.absent ? undefined : c.raw ?? "arrow" }),
  };
  if (!c.noEnv) env.ANTIGRAVITY_CONVERSATION_ID = c.env ?? conversation;
  if (variant !== "off") env.CORTEX_MD_ENABLE_ROUTING_READ_SHADOW = "1";
  if (c.fail) env.FAIL = "1";
  if (c.retry) env.RETRY = "1";
  const input = {
    session_id: conversation, conversationId: c.noHook ? undefined : conversation, invocationNum: c.invocation ?? 0,
    cwd: c.global ? undefined : join(home, "orca/workspaces", c.project ?? "arrow", "tree"),
    prompt: c.prompt ?? "sensitive-query please recall this history",
    query: "detached comparison only", domain: "arrow", config: {},
  };
  const child = spawnSync(process.execPath, ["--require", preload, hook, ...(c.detached ? ["--shadow"] : [])],
    { env, cwd: home, input: JSON.stringify(input), timeout: 5000 });
  assert.equal(child.status, 0, child.stderr?.toString());
  const calls = lines(join(home, "calls"));
  assert.equal(calls.length, c.calls ?? 1);
  const opens = lines(join(home, "opens"));
  if (variant !== "on" || c.noDb) assert.equal(opens.length, 0);
  const files = fs.readdirSync(dir).filter(n => n.endsWith(".jsonl") && !fs.lstatSync(join(dir,n)).isSymbolicLink());
  if (variant !== "on" || c.skip) {
    if (variant === "on" && c === cases.badLog) assert.equal(fs.readFileSync(log(0), "utf8"), "{}");
    else assert.deepEqual(files, []);
  } else {
    assert.equal(opens.length, 2);
    assert.equal(mode(dir), 0o700);
    assert.equal(mode(log(0)), 0o600);
    assert.equal(files.length, c.rotate ? 2 : 1);
    const events = lines(log(0));
    assert.equal(events.length, 1);
    const { ts } = events[0];
    assert.equal(new Date(ts).toISOString(), ts);
    assert.equal(ts.slice(0, 10), day(0));
    assert.deepEqual(events[0], {
      ts, state: c.state ?? "observed_match", expected_domain: c.nullLabel ? null : c.expected ?? "arrow",
      requested_domain: !calls.length || c.unknownRequest ? null : c.global ? "global" : "arrow",
      resolved_domain: !calls.length || c.fail || c.retry || c.absent || c.unknownRaw ? null : c.raw ?? "arrow",
    });
    if (c.rotate) {
      assert.ok(fs.existsSync(log(6)));
      assert.ok(!fs.existsSync(log(7)));
      assert.ok(fs.existsSync(join(dir, "unrelated.json")));
    }
  }
  const spawned = lines(join(home, "spawned"));
  assert.equal(spawned.length, c.mode === "shadow" ? 1 : 0);
  return { stdout: child.stdout, stderr: child.stderr, calls, spawned };
}

function symlink(path) {
  fs.renameSync(path, join(home, "target"));
  fs.symlinkSync(join(home, "target"), path);
}
const unobserved = { state: "unobserved" };
const guard = { ...unobserved, calls: 0 };
const mismatch = { state: "domain_mismatch" };
const skip = { skip: true };
const early = { ...skip, noDb: true };
const absentLabel = { ...unobserved, nullLabel: true };
const cases = {
  injection: {}, zeroHits: { zero: true }, tierFailure: { ...unobserved, retry: true },
  yield: { mode: "openviking", state: "bucket_yield", calls: 0 },
  shadow: { mode: "shadow", state: "bucket_yield", calls: 0 },
  detached: { ...early, detached: true },
  short: { ...guard, prompt: "ok" }, empty: { ...guard, prompt: "" },
  mail: { ...guard, prompt: "─── From: synthetic worker" }, slash: { ...guard, prompt: "/help" },
  invocation: { ...guard, invocation: 1 }, failure: { ...unobserved, fail: true },
  noRaw: { ...unobserved, absent: true }, missingLabel: { ...absentLabel, missing: true },
  aliasValue: { ...absentLabel, expected: "alternate" },
  unsafeLabel: { ...absentLabel, prepare: () => symlink(label) },
  labelMode: { ...absentLabel, prepare: () => fs.chmodSync(label, 0o644) },
  requestMismatch: { ...mismatch, expected: "beta", raw: "beta" },
  requestOnly: { ...mismatch, expected: "beta", absent: true },
  rawMismatch: { ...mismatch, raw: "beta" },
  privateRaw: { ...mismatch, raw: "/credential-secret", unknownRaw: true },
  privateRequest: { ...mismatch, project: "secret-project", unknownRequest: true },
  global: { global: true, expected: "global", raw: "global" },
  missingHook: { ...early, noHook: true }, missingEnv: { ...early, noEnv: true },
  unequal: { ...early, env: "other" }, missingMapping: { ...skip, rows: 0 },
  twoSessionsOneConversation: { ...skip, extraMapping: { session: "98765432-1234-4123-8123-123456789abc", conversation } },
  oneSessionTwoConversations: { ...skip, extraMapping: { session, conversation: "second-native-fixture" } },
  duplicateMapping: { ...skip, rows: 2 }, provider: { ...skip, provider: "other" },
  session: { ...skip, session: "other" }, sponsor: { ...skip, sponsor: "other" },
  duplicateSponsor: { ...skip, duplicate: true }, second: { ...skip, second: "dispatched" },
  reused: { ...skip, second: "completed" }, completed: { ...skip, status: "completed" },
  noWorktree: { ...skip, worktree: "" }, wrongTask: { ...skip, enroll: { task_id: "task_123456789abc" } },
  wrongDispatch: { ...skip, enroll: { dispatch_id: "ctx_123456789abc" } },
  dirMode: { ...early, prepare: () => fs.chmodSync(dir, 0o755) },
  dirLink: { ...early, prepare: () => symlink(dir) },
  invalidJson: { ...early, prepare: () => fs.writeFileSync(enrollment, "{") },
  link: { ...early, prepare: () => symlink(enrollment) },
  hardlink: { ...early, prepare: () => fs.linkSync(enrollment, join(home, "linked")) },
  mode: { ...early, prepare: () => fs.chmodSync(enrollment, 0o640) },
  logLink: { ...skip, prepare: () => fs.symlinkSync(join(home, "linked"), log(0)) },
  badLog: { ...skip, prepare: () => { write(log(0), {}); fs.chmodSync(log(0), 0o644); } },
  rotation: { rotate: true, prepare() {
    write(log(6), {}); write(log(7), {}); write(join(dir, "unrelated.json"), {});
  } },
};

try {
  setup();
  for (const [name, c] of Object.entries(cases)) {
    databases(c);
    const baseline = run(c, "off");
    if (name === "injection") assert.match(baseline.stdout.toString(), /sensitive-cli-text/);
    assert.deepEqual(run(c, "unenrolled"), baseline, name);
    assert.deepEqual(run(c, "on"), baseline, name);
    if (name === "logLink") assert.ok(!fs.existsSync(join(home, "linked")));
    console.log("ok", name);
  }
  console.log(Object.keys(cases).length, "three-way comparisons passed");
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
