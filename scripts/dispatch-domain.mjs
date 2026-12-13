import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createRequire } from "node:module";

export function dispatchDir(home = homedir()) {
  return process.env.CORTEX_MD_DISPATCH_DIR ?? [
    process.env.ORCA_USER_DATA_PATH, join(home, ".config/orca"),
  ].find(path => path && isAbsolute(path) && existsSync(join(path, "orchestration.db"))
    && existsSync(join(path, "agent-session-domain.db")));
}

// null permits the ordinary non-dispatch router. A bad delegation must never inherit bot home.
export function dispatchScope(aliasesPath, nativeId, sessionId = process.env.ORCA_AGENT_SESSION_ID) {
  if (!sessionId && !nativeId) return null;
  const dir = dispatchDir();
  if (!dir) return null;
  if (!isAbsolute(dir)) return {domain: "global"};
  const orchestration = join(dir, "orchestration.db");
  if (!existsSync(orchestration)) return null;
  const handles = [];
  try {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
    function open(path) {
      const db = new DatabaseSync(path, { readOnly: true, timeout: 50 });
      handles.push(db);
      db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=50");
      return db;
    }
    const sessions = open(join(dir, "agent-session-domain.db"));
    const matches = sessions.prepare(`SELECT session_id, adopted_native_id,
      json_extract(record_json, '$.location.workspaceId') AS workspace
      FROM agent_session_records WHERE session_id = ? OR adopted_native_id = ? LIMIT 2`)
      .all(sessionId || null, nativeId || null);
    if (matches.length > 1 || (sessionId && matches.length && matches[0].session_id !== sessionId))
      return {domain: "global"};
    if (nativeId && matches.length && matches[0].adopted_native_id !== nativeId) return {domain: "global"};
    const id = sessionId || matches[0]?.session_id;
    if (!id) return null;

    const active = open(orchestration).prepare(`SELECT d.task_id, w.worktree_id, w.state, t.status,
      json_extract(w.start_options, '$.repo') AS repo
      FROM dispatch_contexts d
      LEFT JOIN worker_dispatches w ON w.dispatch_id = d.id
      LEFT JOIN tasks t ON t.id = d.task_id AND t.run_id = d.run_id
      WHERE d.assignee_orca_session_id = ? AND d.status = 'dispatched' LIMIT 2`).all(id);
    if (!active.length) return null;
    const row = active[0];
    if (matches.length !== 1 || active.length !== 1 || row.state !== "ready" || row.status !== "dispatched") return {domain: "global"};

    const config = JSON.parse(readFileSync(aliasesPath, "utf8"));
    const aliases = Object.entries(config.aliases ?? config);
    const repos = [];
    if (row.repo != null) repos.push(row.repo);
    for (const workspace of [row.worktree_id, matches[0]?.workspace]) {
      if (workspace == null) continue;
      const match = typeof workspace === "string" &&
        workspace.match(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}::(\/[^:]+)$/i);
      const base = join(homedir(), "orca/workspaces") + "/";
      if (!match || !match[1].startsWith(base)) return {domain: "global"};
      const parts = match[1].slice(base.length).split("/");
      if (parts.length < 2 || parts.some(p => !/^[\w.-]+$/.test(p) || p === "." || p === ".."))
        return {domain: "global"};
      repos.push(parts[0]);
    }
    const domains = new Set();
    for (const repo of repos) {
      if (typeof repo !== "string" || !/^[\w-]+$/.test(repo)) return {domain: "global"};
      const found = aliases.filter(([, spec]) => Array.isArray(spec?.repos) && spec.repos.includes(repo));
      if (found.length !== 1 || !/^[a-z0-9_-]+$/.test(found[0][0])) return {domain: "global"};
      domains.add(found[0][0]);
    }
    if (domains.size !== 1 || domains.has("global") || typeof row.task_id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(row.task_id))
      return {domain: "global"};
    return {domain: [...domains][0], taskId: row.task_id};
  } catch {
    return {domain: "global"};
  } finally {
    for (const db of handles) db.close();
  }
}

export function dispatchDomain(...args) {
  return dispatchScope(...args)?.domain ?? null;
}
