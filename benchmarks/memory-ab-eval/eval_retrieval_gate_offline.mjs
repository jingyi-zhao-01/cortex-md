// Run from the repository with Cargo dependencies and o200k_base already cached.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildIsolatedCortexStore,
  countTokensBatchTiktoken,
  evaluateAnchorSupport,
  mean,
  median,
  sha256Hex,
  verifyOfflineTiktokenVocab,
} from "./run_eval.mjs";

const here = import.meta.dirname;
const pinned = "40ee568a99016511f57fe3f0d309bffc778417f6";
const git = (...args) => execFileSync("git", ["-C", here, ...args], { encoding: "utf8" });
const raw = readFileSync(join(here, "heldout_tasks.json"));
assert.equal(sha256Hex(raw), "9b8d87ee435d4c0762307982df7944ed96c156179e260c97b16daaf9e5d88e46");
const cfg = JSON.parse(raw);
const pilot = JSON.parse(git("show", pinned + ":benchmarks/memory-ab-eval/tasks.json")).tasks;
const ledger = git("show", pinned + ":benchmarks/reports/2026-12-12-step2-pilot-6task-failure-audit.md");
const regression = pilot.filter((t) => ["cs-01", "cs-03", "cf-05", "cf-01", "cf-02", "me-02"].includes(t.id));
assert.equal(regression.length, 6);
assert.equal(new Set([...pilot, ...cfg.tasks].map((t) => t.prompt.trim())).size, pilot.length + 18);
const plugin = join(homedir(), ".gemini/config/plugins/cortex-md-memory/scripts/ab-recall.mjs");
const { formatCortexContext } = await import(plugin);
console.error("formatter", sha256Hex(readFileSync(plugin)), "vocab", verifyOfflineTiktokenVocab().sha256);
const work = mkdtempSync(join(tmpdir(), "gate-"));
const bin = join(work, "target/debug/cortex-md");

// Instrument only an archived copy. The store already computes and sorts exact
// cosine for every row. Keep the BM25 tail scores for the gate, never vector RRF.
function build() {
  execFileSync("tar", ["-xC", work], {
    input: execFileSync(
      "git",
      ["-C", join(here, "..", ".."), "archive", pinned, "crates", "Cargo.toml", "Cargo.lock"],
      { maxBuffer: 16 << 20 },
    ),
  });
  function patch(file, before, after) {
    const path = join(work, "crates", file);
    const source = readFileSync(path, "utf8");
    assert.equal(source.split(before).length, 2, before);
    writeFileSync(
      path,
      source.replace(before, () => after),
    );
  }
  const cli = "cortex-cli/src/engine.rs";
  const algo = "cortex-algo/src/lib.rs";
  patch(cli, "if params.record_exposure &&", "if false &&");
  patch(cli, "now_ms: now_epoch_ms(),", "now_ms: 1797112326693,");
  patch(
    cli,
    ".search_vector_with_timeout(&params.query, candidate_pool,",
    '.search_vector_with_timeout(&params.query, if std::env::var_os("GATE_F1").is_some() { usize::MAX } else { candidate_pool },',
  );
  patch(
    cli,
    "let vector_ms = t_vec",
    `let mut vector_raw = vector_raw;
            assert!(vector_raw.len() >= candidate_pool);
            if vector_raw.len() > candidate_pool {
                let tail = vector_raw.split_off(candidate_pool);
                let lexical: HashSet<_> = bm25_raw.iter().map(|h| &h.id).collect();
                vector_raw.extend(tail.into_iter().filter(|h| lexical.contains(&h.id)));
            }
            if let Ok(id) = std::env::var("GATE_CROSS") {
                assert!(!bm25_raw.iter().any(|h| h.id == id));
            }
            let vector_ms = t_vec`,
  );
  patch(algo, "req.vector_hits\n                .iter()", `req.vector_hits.iter().take(${cfg.topK})`);
  patch(
    algo,
    "let bm25_vec_floor =",
    `let pure = if std::env::var_os("GATE_F2").is_some() { ${cfg.f2PureFloor} } else { req.min_score };
        let bm25_vec_floor =`,
  );
  patch(algo, "let passes = raw_vec >= req.min_score", "let passes = raw_vec >= pure");
  execFileSync("cargo", ["build", "--offline", "--locked", "--quiet"], {
    cwd: work,
    env: { ...process.env, CARGO_TARGET_DIR: join(work, "target") },
    stdio: "inherit",
  });
}

function parity(id, items, text) {
  const expected = ledger
    .split("\n")
    .filter((l) => l.startsWith("| " + id + " | `"))
    .map((l) =>
      l
        .split(" | ")
        .slice(1)
        .map((s) => s.replace(/[`|]/g, "").trim()),
    );
  assert.equal(expected.length, 4);
  assert.deepEqual(
    items.map((it) => {
      const line = text.split("\n").find((l) => l.includes("[id=" + it.id + "]"));
      return [
        it.id,
        it.raw_bm25_score.toFixed(6),
        it.raw_vector_score.toFixed(6),
        !line ? "Dropped" : line.endsWith("…") ? "Cut" : "Full",
      ];
    }),
    expected,
    id,
  );
}

const rows = [];
function recall(store, task, variant) {
  const dir = mkdtempSync(join(work, "task-"));
  mkdirSync(join(dir, ".index"));
  const db = ".index/context.sqlite";
  for (const f of [db, "config.json", "aliases.json"]) copyFileSync(join(store.tempDir, f), join(dir, f));
  const env = { ...store.childEnv, CORTEX_MD_HOME: dir };
  for (const k of ["GATE_F1", "GATE_F2", "GATE_CROSS"]) delete env[k];
  if (variant === "F1" || variant === "Combined") env.GATE_F1 = "1";
  if (variant === "F2" || variant === "Combined") env.GATE_F2 = "1";
  if (task.group === "cross") env.GATE_CROSS = task.target;
  const out = JSON.parse(
    execFileSync(
      bin,
      [
        "recall",
        task.prompt,
        "--dir",
        dir,
        "--domain",
        task.fixed_domain,
        "--limit",
        String(cfg.limit),
        "--max-tokens",
        String(cfg.budget),
        "--max-tier",
        cfg.maxTier,
        "--min-score",
        String(cfg.minScore),
        "--embed",
        "local",
        "--json",
      ],
      { env },
    ),
  );
  assert.equal(
    execFileSync("sqlite3", [join(dir, db), "SELECT count(*) FROM access_log"])
      .toString()
      .trim(),
    "0",
  );
  rmSync(dir, { recursive: true });
  const { items, stats, resolved_domain: domain } = out;
  assert.equal(domain, task.fixed_domain);
  assert(!stats.vector_degraded && items.every((it) => ["l0", "l1"].includes(it.tier)));
  const text = formatCortexContext(out.context_text, {
    domain,
    hits: items.length,
    items,
    usedTokens: stats.used_tokens,
    maxTokens: cfg.budget,
    maxTier: cfg.maxTier,
  });
  if (!task.group && variant === "Baseline") parity(task.id, items, text);
  rows.push({
    id: task.id,
    group: task.group || "regression",
    variant,
    text,
    ms: stats.total_ms,
    target: task.target && text.includes("[id=" + task.target + "]"),
    coverage: evaluateAnchorSupport(task, text).overall,
  });
}

let store;
const variants = ["Baseline", "F1", "F2", "Combined"];
try {
  build();
  store = await buildIsolatedCortexStore({
    repoDir: join(homedir(), ".cortex-md"),
    asOfTs: cfg.as_of_ts,
    cortexBin: bin,
  });
  const a = store.audit;
  assert.equal(a.resolved_git_commit, cfg.snapshot);
  assert.equal(a.indexed_doc_count, 1548);
  assert.deepEqual(a.embed_models_in_db, ["local-hash-256"]);
  assert(store.passedStrictIsolation);
  for (const t of cfg.tasks.filter((t) => t.memory_needed)) {
    const source = execFileSync(
      "sqlite3",
      [
        join(store.tempDir, ".index/context.sqlite"),
        "SELECT l0,l1 FROM docs WHERE id='" + t.target.replaceAll("'", "''") + "'",
      ],
      { encoding: "utf8" },
    );
    assert.equal(evaluateAnchorSupport(t, source).overall, "full", t.id);
  }
  for (const t of regression) recall(store, t, "Baseline");
  console.error("Ledger parity 24/24", a.aliases_sha256);
  for (const v of variants) {
    for (const t of v === "Baseline" ? cfg.tasks : [...cfg.tasks, ...regression]) recall(store, t, v);
  }
  const tokens = countTokensBatchTiktoken(rows.map((r) => r.text));
  rows.forEach((r, i) => {
    r.tokens = tokens[i];
    delete r.text;
  });
  for (const group of ["heldout", "standard", "cross", "negative", "regression"]) {
    for (const v of variants) {
      const rs = rows.filter(
        (r) => r.variant === v && (group === "heldout" ? r.group !== "regression" : r.group === group),
      );
      const counts = ["full", "partial", "none"].map((c) => rs.filter((r) => r.coverage === c).length);
      function hits(g) {
        const subset = rs.filter((r) => r.group === g);
        return subset.length
          ? subset.filter((r) => (g === "cross" ? r.target : r.tokens)).length + "/" + subset.length
          : "-";
      }
      const ts = rs.map((r) => r.tokens);
      console.log(
        [
          group,
          v,
          group === "negative" ? "-" : counts.join("/"),
          hits("cross"),
          hits("negative"),
          mean(ts),
          median(ts),
          mean(rs.map((r) => r.ms)),
        ].join(" | "),
      );
    }
  }
  console.log(JSON.stringify(rows));
} finally {
  if (store) rmSync(store.tempDir, { recursive: true });
  rmSync(work, { recursive: true });
}
