#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";

const home = homedir();
const dir = process.env.CORTEX_MD_DIR || join(home, ".cortex-md");

function readConfig(file) {
  try {
    return JSON.parse(readFileSync(join(dir, file), "utf8")) ?? {};
  } catch {
    return {};
  }
}

function positive(value, fallback) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function minScore() {
  const ab = readConfig("ab-test.json");
  for (const value of [process.env.CORTEX_MD_MIN_SCORE, readConfig("config.json").recall?.min_score,
    ab.cortex?.minScore, ab.minScore]) {
    if (typeof value !== "number" && !(typeof value === "string" && value.trim())) continue;
    if (Number.isFinite(Number(value)) && Number(value) >= 0) return Number(value);
  }
  return 0.65;
}

function slug(name) {
  return typeof name === "string" ? name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") : "";
}

function domainFor(cwd) {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return "global";
  const config = readConfig("aliases.json");
  const aliases = Object.entries(config.aliases ?? config);
  let longest = 0;
  let domain;
  for (const [name, spec] of aliases) {
    for (const path of [spec?.cwdPrefix, spec?.cwdPrefixes].flat()) {
      if (typeof path !== "string" || !path.trim()) continue;
      const prefix = resolve(path.trim().replace(/^~(?=\/|$)/, home));
      if (prefix.length > longest && !/^\.\.(\/|$)/.test(relative(prefix, cwd))) {
        longest = prefix.length;
        domain = slug(name);
      }
    }
  }
  if (domain) return domain;

  function match(field, name) {
    const key = slug(name);
    const alias = aliases.find(([, spec]) => Array.isArray(spec?.[field]) &&
      spec[field].some(value => slug(value) === key && key));
    return slug(alias?.[0]) || key || "global";
  }

  const path = relative(home, cwd);
  const project = path.match(/^orca\/(?:workspaces|projects)\/([^/]+)/);
  if (project) return match("repos", project[1]);
  const bot = path.match(/^\.orca\/bots\/([^/]+)/);
  if (bot) return match("bots", bot[1]);
  for (let p = resolve(cwd); p !== home && p !== dirname(p); p = dirname(p)) {
    if (existsSync(join(p, ".git"))) return match("repos", basename(p));
  }
  return "global";
}

function skip(query) {
  const text = query.replace(/[\s\p{P}\p{S}]+$/u, "");
  const cjk = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text);
  return query.startsWith("/") || !/\p{L}/u.test(text) || [...text].length < (cjk ? 2 : 4) ||
    /^(ok|okay|yes|nope|sure|thanks|thank you|done|continue|go ahead|got it|lgtm|好的|谢谢|继续|可以|收到|明白|感谢|同意|没问题)$/i.test(text);
}

async function recall(args) {
  const socket = createConnection(join(dir, ".index", "cortex.sock"));
  const lines = createInterface({ input: socket });
  try {
    socket.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "context_recall", arguments: args } }) + "\n");
    for await (const line of lines) {
      const { id, result } = JSON.parse(line);
      if (id !== 1 || !result || result.isError) return;
      return JSON.parse(result.content[0].text);
    }
  } finally {
    socket.destroy();
  }
}

// Suppress credential-like prompts and entries before sending or displaying them.
const sensitive = /(?:api[_-]?key|token|secret|password|authorization|private[_-]?key)["']?\s*[:=]|-----BEGIN .*PRIVATE KEY|bearer\s+\S+|(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|:\/\/\S+:\S+@|^[A-Z_][A-Z0-9_]*=|[a-z0-9_+-]{48,}/im;

async function main() {
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 1024 * 1024) return;
  }
  const { prompt, cwd } = JSON.parse(input);
  if (typeof prompt !== "string") return;
  const query = prompt.split(/^=== TASK ===\s*$/m).at(-1).trim().slice(0, 1000);
  if (skip(query) || sensitive.test(query)) return;

  const domain = domainFor(cwd);
  const limit = positive(process.env.CORTEX_MD_LIMIT, 6);
  const min_score = minScore();
  const response = await recall({ query, domain, min_score, limit, record_exposure: true,
    max_tokens: positive(process.env.CORTEX_MD_MAX_TOKENS, 1200), max_tier: "l1" });
  if (!Array.isArray(response?.items)) return;

  // The daemon gates raw scores before fusion. final_score is a ranking, not a threshold.
  const lines = [];
  let tokens = 0;
  for (const item of response.items.slice(0, limit)) {
    if (!item.raw_bm25_score && item.raw_vector_score < min_score) continue;
    const { tier, uri, id, text, title } = item;
    if (!id || !tier || !(text || title)) continue;
    const line = `- [${tier.toUpperCase()}] ${uri || item.path || id} (id=${id}) ${text || title}`;
    if (sensitive.test(line)) continue;
    lines.push(line.replace(/\s+/g, " ").replaceAll("<", "&lt;").slice(0, 480));
    tokens += positive(item.tokens, Math.ceil(lines.at(-1).length / 4));
  }
  if (!lines.length) return;
  const additionalContext = [
    "<relevant-context>",
    `[cortex-md | codex | domain=${domain} | ${lines.length} items | ${tokens} tok]`,
    ...lines,
    "Tip: Call context_read(id) for full L2 details on L0/L1 entries.",
    "</relevant-context>",
  ].join("\n");
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext } }) + "\n");
}

setTimeout(() => process.exit(0), Math.min(5000, positive(process.env.CORTEX_MD_TIMEOUT_MS, 4500))).unref();
process.stdout.on("error", () => process.exit(0));
await main().catch(() => {});
