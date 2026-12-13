// Foreground observation only. No routing decisions or CLI calls here.
import {
  closeSync, constants as F, fstatSync, lstatSync, openSync, readFileSync,
  readdirSync, unlinkSync, writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const privateMode = (s, mode) => s.uid === process.getuid() && (s.mode & 0o7777) === mode;
const safeFile = s => s.isFile() && s.nlink === 1 && privateMode(s, 0o600);

function withFile(path, flags, fn) {
  const fd = openSync(path, flags | F.O_NOFOLLOW | F.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!safeFile(stat)) return;
    return fn(fd, stat);
  } finally {
    closeSync(fd);
  }
}

function privateJson(path) {
  try {
    return withFile(path, F.O_RDONLY, (fd, stat) => {
      if (stat.size <= 4096) return JSON.parse(readFileSync(fd, "utf8"));
    });
  } catch {
    return null;
  }
}

function verified(DatabaseSync, session, conversation, enrollment) {
  const cfg = join(homedir(), ".config", "orca");
  function query(name, fn) {
    const path = join(cfg, name);
    if (!lstatSync(path).isFile()) return false;
    const db = new DatabaseSync(path, { readOnly: true, timeout: 25 });
    try {
      db.exec("PRAGMA query_only=ON; BEGIN");
      return fn(db);
    } finally {
      db.close();
    }
  }
  return query("agent-session-domain.db", native => {
    const rows = native.prepare(`SELECT session_id, provider, adopted_native_id
      FROM agent_session_records WHERE adopted_native_id = ? OR session_id = ? LIMIT 2`).all(conversation, session);
    if (rows.length !== 1 || rows[0].provider !== "antigravity" ||
        rows[0].adopted_native_id !== conversation || rows[0].session_id !== session) return false;
    return query("orchestration.db", db => {
      // Reject reused sessions, including historical dispatches without worker rows.
      const dispatches = db.prepare(`SELECT d.id, d.task_id, d.status, d.creator_orca_session_id, w.worktree_id
        FROM dispatch_contexts d LEFT JOIN worker_dispatches w ON w.dispatch_id = d.id
        WHERE d.assignee_orca_session_id = ? LIMIT 2`).all(session);
      const d = dispatches[0];
      if (dispatches.length !== 1 || d.status !== "dispatched" || d.id !== enrollment.dispatch_id ||
          d.task_id !== enrollment.task_id || !d.worktree_id?.trim() ||
          !d.creator_orca_session_id?.startsWith("bot-group-member-")) return false;
      const members = db.prepare("SELECT record FROM bot_groups").all()
        .flatMap(row => JSON.parse(row.record).members)
        .filter(m => m.sessionId === d.creator_orca_session_id);
      return members.length === 1 && members[0].botId === enrollment.bot_id;
    });
  });
}

function append(dir, event) {
  const day = event.ts.slice(0, 10);
  const cutoff = new Date(Date.parse(day) - 6 * 86400000).toISOString().slice(0, 10);
  for (const name of readdirSync(dir)) {
    const date = /^read-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name)?.[1];
    if (date && date < cutoff && safeFile(lstatSync(join(dir, name)))) unlinkSync(join(dir, name));
  }
  withFile(join(dir, `read-${day}.jsonl`), F.O_WRONLY | F.O_APPEND | F.O_CREAT,
    fd => writeSync(fd, JSON.stringify(event) + "\n"));
}

export function observe(read, DatabaseSync, cortexHome) {
  const session = process.env.ORCA_AGENT_SESSION_ID;
  const conversation = read.conversation;
  if (!uuid.test(session) || typeof conversation !== "string" || !conversation.trim() ||
      conversation !== process.env.ANTIGRAVITY_CONVERSATION_ID) return;

  const fd = openSync(join(homedir(), ".cortex-routing-shadow"), F.O_DIRECTORY | F.O_NOFOLLOW);
  try {
    if (!privateMode(fstatSync(fd), 0o700)) return;
    // Anchor all opens to the verified directory even if it is renamed.
    const dir = `/proc/self/fd/${fd}`;
    const enrollment = privateJson(join(dir, session + ".json"));
    if (enrollment?.bot !== "context-manager" || typeof enrollment.bot_id !== "string" ||
        !enrollment.bot_id.trim() || typeof enrollment.task_id !== "string" ||
        !/^task_[a-f0-9]{12}$/.test(enrollment.task_id) ||
        typeof enrollment.dispatch_id !== "string" || !/^ctx_[a-f0-9]{12}$/.test(enrollment.dispatch_id) ||
        !verified(DatabaseSync, session, conversation, enrollment)) return;

    const domains = new Set();
    try {
      const aliasesPath = join(cortexHome, "aliases.json");
      if (!lstatSync(aliasesPath).isFile()) throw new Error();
      const data = JSON.parse(readFileSync(aliasesPath, "utf8"));
      const aliases = data.aliases ?? data;
      for (const [key, value] of Object.entries(aliases)) {
        if (/^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/.test(key) && value && typeof value === "object" &&
            !Array.isArray(value)) domains.add(key);
      }
    } catch { /* No canonical expectations available. */ }
    const label = privateJson(join(dir, enrollment.task_id + ".json"))?.expected_domain;
    const expected = domains.has(label) ? label : null;
    const redact = value => value === "global" || domains.has(value) ? value : null;
    const raw = read.raw;
    const confirmed = typeof raw === "string" && raw.trim().length > 0;
    let state = read.yielded ? "bucket_yield" : "unobserved";
    if (read.success && expected) {
      if (read.request !== expected || (confirmed && raw !== expected)) state = "domain_mismatch";
      else if (confirmed) state = "observed_match";
    }
    append(dir, {
      ts: new Date().toISOString(), state, expected_domain: expected,
      requested_domain: redact(read.request), resolved_domain: redact(raw),
    });
  } finally {
    closeSync(fd);
  }
}
