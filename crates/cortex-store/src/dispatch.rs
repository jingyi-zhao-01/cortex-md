//! Per-call dispatch proof for dedicated MCP stdio. Keep in sync with scripts/dispatch-domain.mjs.
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::{
    env, fs,
    path::{Path, PathBuf},
    time::Duration,
};

fn open(dir: &Path, file: &str) -> Option<Connection> {
    let db = Connection::open_with_flags(dir.join(file), OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    db.busy_timeout(Duration::from_millis(50)).ok()?;
    db.execute_batch("PRAGMA query_only=ON").ok()?;
    Some(db)
}

fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

fn workspace_repo(workspace: &str) -> Option<String> {
    let (uuid, path) = workspace.split_once("::")?;
    if uuid.len() != 36
        || !uuid.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
    {
        return None;
    }
    let base = format!(
        "{}/orca/workspaces/",
        env::var("HOME").ok()?.trim_end_matches('/')
    );
    let (repo, rest) = path.strip_prefix(&base)?.split_once('/')?;
    if rest.split('/').any(|p| {
        matches!(p, "" | "." | "..")
            || !p
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
    }) {
        return None;
    }
    Some(repo.to_owned())
}

pub enum Dispatch {
    Unlinked,
    Conflict,
    Active { domain: String, task: String },
}

pub fn resolve_dispatch(store: &Path) -> Dispatch {
    lookup(store).unwrap_or(Dispatch::Conflict)
}

fn lookup(store: &Path) -> Option<Dispatch> {
    let dir = match env::var_os("CORTEX_MD_DISPATCH_DIR") {
        Some(path) => PathBuf::from(path),
        None => {
            let Some(path) = [
                env::var_os("ORCA_USER_DATA_PATH").map(PathBuf::from),
                env::var_os("HOME").map(|home| PathBuf::from(home).join(".config/orca")),
            ]
            .into_iter()
            .flatten()
            .find(|dir| {
                dir.is_absolute()
                    && dir.join("orchestration.db").is_file()
                    && dir.join("agent-session-domain.db").is_file()
            }) else {
                return Some(Dispatch::Unlinked);
            };
            path
        }
    };
    let dir = dir.as_path();
    if dir.as_os_str().is_empty() {
        return Some(Dispatch::Unlinked);
    }
    if !dir.is_absolute() {
        return None;
    }
    if !dir.join("orchestration.db").try_exists().ok()? {
        return Some(Dispatch::Unlinked);
    }
    let session = env::var("ORCA_AGENT_SESSION_ID")
        .ok()
        .filter(|s| !s.is_empty());
    let native = env::var("ANTIGRAVITY_CONVERSATION_ID")
        .ok()
        .filter(|s| !s.is_empty());
    if session.is_none() && native.is_none() {
        return Some(Dispatch::Unlinked);
    }
    let sessions = open(dir, "agent-session-domain.db")?;
    let mut stmt = sessions
        .prepare(
            "SELECT session_id, adopted_native_id,
        json_extract(record_json,'$.location.workspaceId') FROM agent_session_records
        WHERE session_id=?1 OR adopted_native_id=?2 LIMIT 2",
        )
        .ok()?;
    let mut matches = stmt.query((&session, &native)).ok()?;
    let row = matches.next().ok()??;
    let id: String = row.get(0).ok()?;
    let adopted: Option<String> = row.get(1).ok()?;
    let workspace: Option<String> = row.get(2).ok()?;
    if matches.next().ok()?.is_some()
        || session.is_some_and(|s| s != id)
        || (native.is_some() && native != adopted)
    {
        return None;
    }

    let db = open(dir, "orchestration.db")?;
    let mut stmt = db
        .prepare(
            "SELECT d.task_id,w.worktree_id,w.state,t.status,json_extract(w.start_options,'$.repo')
        FROM dispatch_contexts d LEFT JOIN worker_dispatches w ON w.dispatch_id=d.id
        LEFT JOIN tasks t ON t.id=d.task_id AND t.run_id=d.run_id
        WHERE d.assignee_orca_session_id=?1 AND d.status='dispatched' LIMIT 2",
        )
        .ok()?;
    let mut rows = stmt.query([id]).ok()?;
    let Some(row) = rows.next().ok()? else {
        return Some(Dispatch::Unlinked);
    };
    let task: String = row.get(0).ok()?;
    let tree: Option<String> = row.get(1).ok()?;
    if row.get::<_, String>(2).ok()? != "ready"
        || row.get::<_, String>(3).ok()? != "dispatched"
        || !identifier(&task)
        || task.len() > 128
    {
        return None;
    }
    let repo: Option<String> = row.get(4).ok()?;
    if rows.next().ok()?.is_some() {
        return None;
    }

    let config: Value = serde_json::from_slice(&fs::read(store.join("aliases.json")).ok()?).ok()?;
    let aliases = config.get("aliases").unwrap_or(&config).as_object()?;
    let mut repos: Vec<_> = repo.into_iter().collect();
    for value in [tree, workspace].into_iter().flatten() {
        repos.push(workspace_repo(&value)?);
    }
    if repos.is_empty() {
        return None;
    }
    let mut domain = None;
    for repo in repos {
        if !identifier(&repo) {
            return None;
        }
        let mut found = aliases.iter().filter(|(_, spec)| {
            spec["repos"]
                .as_array()
                .is_some_and(|names| names.iter().any(|v| v == &repo))
        });
        let name = found.next()?.0;
        if found.next().is_some()
            || domain
                .replace(name)
                .is_some_and(|previous| previous != name)
        {
            return None;
        }
    }
    let domain = domain?;
    if domain == "global" || !identifier(domain) || domain.bytes().any(|b| b.is_ascii_uppercase()) {
        return None;
    }
    Some(Dispatch::Active {
        domain: domain.clone(),
        task,
    })
}
