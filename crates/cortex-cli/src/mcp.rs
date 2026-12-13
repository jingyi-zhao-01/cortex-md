use std::io::{self, BufRead, ErrorKind, Write};

use serde_json::{json, Value};

use crate::backend::{ContextBackend, HitsParams, RecallParams, WriteParams};
use crate::VERSION;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpFraming {
    Ndjson,
    ContentLength,
}

fn tool_definitions() -> Value {
    json!([
        {
            "name": "context_recall",
            "description": "Search and recall ranked context entries within a token budget using progressive L0/L1/L2 disclosure.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Search query describing the task or topic."
                    },
                    "domain": {
                        "type": "string",
                        "description": "Optional explicit domain scope (falls back to global)."
                    },
                    "task_id": {
                        "type": "string",
                        "description": "Optional consistency check against active stdio dispatch. Shared daemon rejects task IDs."
                    },
                    "cwd": {
                        "type": "string",
                        "description": "Optional current working directory for domain resolution."
                    },
                    "repo": {
                        "type": "string",
                        "description": "Optional repository identifier for domain resolution."
                    },
                    "bot": {
                        "type": "string",
                        "description": "Optional bot/agent identifier for domain resolution."
                    },
                    "group": {
                        "type": "string",
                        "description": "Optional group identifier for domain resolution."
                    },
                    "max_tokens": {
                        "type": "integer",
                        "description": "Maximum token budget for returned context (default: 2000).",
                        "minimum": 1
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum number of items to return (default: 8).",
                        "minimum": 1
                    },
                    "lambda": {
                        "type": "number",
                        "description": "MMR relevance vs. diversity weight in [0.0, 1.0] (default: 0.7).",
                        "minimum": 0.0,
                        "maximum": 1.0
                    },
                    "min_score": {
                        "type": "number",
                        "description": "Optional minimum raw relevance threshold in [0.0, 1.0] (0.0 disables filtering; overrides config.json recall.min_score).",
                        "minimum": 0.0,
                        "maximum": 1.0
                    },
                    "max_tier": {
                        "type": "string",
                        "enum": ["uri", "l0", "l1", "l2"],
                        "description": "Optional maximum disclosure tier cap ('l0', 'l1', or 'l2'; default: 'l2' or config.json recall.max_tier)."
                    },
                    "record_exposure": {
                        "type": "boolean",
                        "description": "Whether to record exposure for utility tracking (default: true)."
                    }
                },
                "required": ["query"]
            }
        },
        {
            "name": "context_read",
            "description": "Read the full L2 markdown details of a specific context entry by ID or URI.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "The entry ID or cortex:// URI returned by context_recall or context_index."
                    }
                },
                "required": ["id"]
            }
        },
        {
            "name": "context_index",
            "description": "List a compact L0 index of stored context entries (with subdirectories and hit counts), optionally filtered by domain or nested subpath (e.g. 'global/preferences' or 'domains/maintainance/entities').",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "domain": {
                        "type": "string",
                        "description": "Optional domain name or nested subpath scope (e.g. 'global', 'global/preferences', 'domains/maintainance/entities')."
                    }
                }
            }
        },
        {
            "name": "context_write",
            "description": "Persist a new structured context entry (L0 summary, L1 overview, L2 details).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "scope": {"type": "string", "enum": ["task", "project", "global"],
                        "description": "Task scope requires the dispatch project domain and per-session stdio."},
                    "task_id": {"type": "string", "description": "Optional consistency check only. Requests task scope."},
                    "title": {
                        "type": "string",
                        "description": "Short descriptive title for the entry."
                    },
                    "l0": {
                        "type": "string",
                        "description": "One-sentence L0 abstract."
                    },
                    "domain": {
                        "type": "string",
                        "description": "Target domain (default: global)."
                    },
                    "category": {
                        "type": "string",
                        "description": "Entry category such as memory, pattern, decision, or experience (default: memory)."
                    },
                    "overview": {
                        "type": "string",
                        "description": "Concise L1 overview paragraph."
                    },
                    "details": {
                        "type": "string",
                        "description": "Full L2 markdown details."
                    },
                    "tags": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Optional tags for categorization and search."
                    },
                    "direct": {
                        "type": "boolean",
                        "description": "Write directly to active domain store instead of staging (default: false)."
                    },
                    "author": {
                        "type": "string",
                        "description": "Author identifier (default: agent)."
                    }
                },
                "required": ["title", "l0"]
            }
        },
        {
            "name": "context_stats",
            "description": "Return storage, domain, exposure, recent audit summary, and process memory (RSS) statistics.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "context_audit",
            "description": "Return local observability audit report: recall latency P50/P95/P99, vector degradation count/rate, token budget stats, Memory SNR/CTR (top valuable & noisy memories), and RSS/VmHWM.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "since_hours": {
                        "type": "number",
                        "description": "Optional lookback window in hours (omit for all-time)."
                    }
                }
            }
        },
        {
            "name": "context_hits",
            "description": "List document hit/read statistics (exposes, reads, CTR, last hit) ordered by top hits, or 0-hit unused documents ordered oldest first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "category": {
                        "type": "string",
                        "description": "Optional category filter (e.g. 'experience', 'entity', 'preference', 'case')."
                    },
                    "domain": {
                        "type": "string",
                        "description": "Optional domain filter (e.g. 'global', 'maintainance')."
                    },
                    "unused": {
                        "type": "boolean",
                        "description": "If true, list only 0-hit documents ordered by oldest updated_at first (default: false)."
                    },
                    "top": {
                        "type": "integer",
                        "description": "Maximum number of documents to return (default: 30).",
                        "minimum": 1
                    }
                }
            }
        }
    ])
}

fn tool_ok(text: String) -> Value {
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": false
    })
}

fn tool_err(message: String) -> Value {
    json!({
        "content": [{ "type": "text", "text": message }],
        "isError": true
    })
}

fn dispatch_tool_call(backend: &dyn ContextBackend, params: &Value) -> Value {
    let name = match params.get("name").and_then(|v| v.as_str()) {
        Some(n) => n,
        None => return tool_err("Missing tool 'name' in tools/call params".to_string()),
    };
    let args = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));

    if args
        .get("task_id")
        .is_some_and(|id| !id.is_string() || !matches!(name, "context_recall" | "context_write"))
    {
        return tool_err("Invalid or unsupported task_id".into());
    }
    match name {
        "context_recall" => {
            let parsed: RecallParams = match serde_json::from_value(args) {
                Ok(p) => p,
                Err(e) => return tool_err(format!("Invalid context_recall arguments: {e}")),
            };
            match backend.recall(parsed) {
                Ok(resp) => match serde_json::to_string_pretty(&resp) {
                    Ok(s) => tool_ok(s),
                    Err(e) => tool_err(format!("Serialization error: {e}")),
                },
                Err(e) => tool_err(e),
            }
        }
        "context_read" => {
            let id = match args.get("id").and_then(|v| v.as_str()) {
                Some(s) if !s.trim().is_empty() => s,
                _ => return tool_err("Missing required string argument 'id'".to_string()),
            };
            match backend.read(id) {
                Ok(resp) => match serde_json::to_string_pretty(&resp) {
                    Ok(s) => tool_ok(s),
                    Err(e) => tool_err(format!("Serialization error: {e}")),
                },
                Err(e) => tool_err(e),
            }
        }
        "context_index" => {
            let domain = args.get("domain").and_then(|v| v.as_str());
            match backend.index(domain) {
                Ok(text) => tool_ok(text),
                Err(e) => tool_err(e),
            }
        }
        "context_write" => {
            if ["task_id", "scope"]
                .iter()
                .any(|key| args.get(key).is_some_and(Value::is_null))
            {
                return tool_err("scope and task_id must be strings when present".into());
            }
            let parsed: WriteParams = match serde_json::from_value(args) {
                Ok(p) => p,
                Err(e) => return tool_err(format!("Invalid context_write arguments: {e}")),
            };
            match backend.write(parsed) {
                Ok(resp) => match serde_json::to_string_pretty(&resp) {
                    Ok(s) => tool_ok(s),
                    Err(e) => tool_err(format!("Serialization error: {e}")),
                },
                Err(e) => tool_err(e),
            }
        }
        "context_stats" => match backend.stats() {
            Ok(val) => match serde_json::to_string_pretty(&val) {
                Ok(s) => tool_ok(s),
                Err(e) => tool_err(format!("Serialization error: {e}")),
            },
            Err(e) => tool_err(e),
        },
        "context_audit" => {
            let since_hours = args.get("since_hours").and_then(|v| v.as_f64());
            match backend.audit(since_hours) {
                Ok(val) => match serde_json::to_string_pretty(&val) {
                    Ok(s) => tool_ok(s),
                    Err(e) => tool_err(format!("Serialization error: {e}")),
                },
                Err(e) => tool_err(e),
            }
        }
        "context_hits" => {
            let parsed: HitsParams = match serde_json::from_value(args) {
                Ok(p) => p,
                Err(e) => return tool_err(format!("Invalid context_hits arguments: {e}")),
            };
            match backend.hits(parsed) {
                Ok(val) => match serde_json::to_string_pretty(&val) {
                    Ok(s) => tool_ok(s),
                    Err(e) => tool_err(format!("Serialization error: {e}")),
                },
                Err(e) => tool_err(e),
            }
        }
        other => tool_err(format!("Unknown tool: {other}")),
    }
}

/// Handles a single JSON-RPC 2.0 MCP request value.
/// Returns `None` for notifications (such as `notifications/initialized`) that must not receive a response.
pub fn handle_jsonrpc_value(backend: &dyn ContextBackend, req: &Value) -> Option<Value> {
    let method = match req.get("method").and_then(|v| v.as_str()) {
        Some(m) => m,
        None => {
            let id = req.get("id").cloned().unwrap_or(Value::Null);
            return Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {
                    "code": -32600,
                    "message": "Invalid Request: missing method"
                }
            }));
        }
    };

    if method == "notifications/initialized"
        || (method.starts_with("notifications/") && req.get("id").is_none())
    {
        return None;
    }

    let id = req.get("id").cloned().unwrap_or(Value::Null);
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

    match method {
        "initialize" => {
            let protocol_version = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2024-11-05");
            Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": protocol_version,
                    "capabilities": {
                        "tools": {}
                    },
                    "serverInfo": {
                        "name": "cortex-md",
                        "version": VERSION
                    }
                }
            }))
        }
        "ping" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        })),
        "tools/list" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": tool_definitions()
            }
        })),
        "tools/call" => {
            let result = dispatch_tool_call(backend, &params);
            Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": result
            }))
        }
        other => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": -32601,
                "message": format!("Method not found: {other}")
            }
        })),
    }
}

/// Reads a single MCP JSON-RPC frame, automatically detecting either newline-delimited JSON
/// (NDJSON) or LSP-style `Content-Length: N\r\n\r\n...` framing.
pub fn read_mcp_frame<R: BufRead>(reader: &mut R) -> io::Result<Option<(Value, McpFraming)>> {
    let mut first_line = String::new();
    loop {
        first_line.clear();
        let n = reader.read_line(&mut first_line)?;
        if n == 0 {
            return Ok(None);
        }
        if !first_line.trim().is_empty() {
            break;
        }
    }

    let trimmed = first_line.trim();
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        let val: Value = serde_json::from_str(trimmed)
            .map_err(|e| io::Error::new(ErrorKind::InvalidData, format!("Invalid JSON: {e}")))?;
        return Ok(Some((val, McpFraming::Ndjson)));
    }

    // Parse Content-Length header block
    let mut content_length: Option<usize> = parse_content_length_header(trimmed)?;
    let mut header_line = String::new();
    loop {
        header_line.clear();
        let n = reader.read_line(&mut header_line)?;
        if n == 0 {
            return Err(io::Error::new(
                ErrorKind::UnexpectedEof,
                "Unexpected EOF while reading MCP headers",
            ));
        }
        let h = header_line.trim();
        if h.is_empty() {
            break;
        }
        if let Some(len) = parse_content_length_header(h)? {
            content_length = Some(len);
        }
    }

    let len = content_length.ok_or_else(|| {
        io::Error::new(
            ErrorKind::InvalidData,
            "Missing Content-Length header in MCP frame",
        )
    })?;

    let mut body = vec![0u8; len];
    reader.read_exact(&mut body)?;
    let val: Value = serde_json::from_slice(&body)
        .map_err(|e| io::Error::new(ErrorKind::InvalidData, format!("Invalid JSON body: {e}")))?;
    Ok(Some((val, McpFraming::ContentLength)))
}

fn parse_content_length_header(line: &str) -> io::Result<Option<usize>> {
    if let Some((key, val)) = line.split_once(':') {
        if key.trim().eq_ignore_ascii_case("content-length") {
            let parsed = val.trim().parse::<usize>().map_err(|e| {
                io::Error::new(
                    ErrorKind::InvalidData,
                    format!("Invalid Content-Length value: {e}"),
                )
            })?;
            return Ok(Some(parsed));
        }
    }
    Ok(None)
}

/// Writes a JSON-RPC message using the matching MCP framing style.
pub fn write_mcp_frame<W: Write>(
    writer: &mut W,
    msg: &Value,
    framing: McpFraming,
) -> io::Result<()> {
    let body = serde_json::to_string(msg)
        .map_err(|e| io::Error::new(ErrorKind::InvalidData, format!("Serialize error: {e}")))?;
    match framing {
        McpFraming::Ndjson => {
            writer.write_all(body.as_bytes())?;
            writer.write_all(b"\n")?;
        }
        McpFraming::ContentLength => {
            let header = format!("Content-Length: {}\r\n\r\n", body.len());
            writer.write_all(header.as_bytes())?;
            writer.write_all(body.as_bytes())?;
        }
    }
    writer.flush()
}

/// Runs the synchronous, zero-tokio JSON-RPC 2.0 MCP loop over any `BufRead` / `Write` pair.
pub fn run_stdio_loop<R: BufRead, W: Write>(
    backend: &dyn ContextBackend,
    mut reader: R,
    mut writer: W,
) -> io::Result<()> {
    loop {
        match read_mcp_frame(&mut reader) {
            Ok(None) => break,
            Ok(Some((req, framing))) => {
                if let Some(resp) = handle_jsonrpc_value(backend, &req) {
                    write_mcp_frame(&mut writer, &resp, framing)?;
                }
            }
            Err(e) if e.kind() == ErrorKind::InvalidData => {
                let err_resp = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": {
                        "code": -32700,
                        "message": format!("Parse error: {e}")
                    }
                });
                write_mcp_frame(&mut writer, &err_resp, McpFraming::Ndjson)?;
            }
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;
    use crate::backend::MockBackend;

    #[test]
    fn test_initialize_notification_ping_and_tools_list() {
        let backend = MockBackend::new();

        // initialize with explicit protocolVersion
        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2025-03-26" }
        });
        let init_resp = handle_jsonrpc_value(&backend, &init_req).unwrap();
        assert_eq!(init_resp["id"], 1);
        assert_eq!(init_resp["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(init_resp["result"]["serverInfo"]["name"], "cortex-md");
        assert_eq!(init_resp["result"]["serverInfo"]["version"], VERSION);
        assert!(init_resp["result"]["capabilities"]["tools"].is_object());

        // initialize with default protocolVersion
        let init_default = handle_jsonrpc_value(
            &backend,
            &json!({ "jsonrpc": "2.0", "id": 2, "method": "initialize" }),
        )
        .unwrap();
        assert_eq!(init_default["result"]["protocolVersion"], "2024-11-05");

        // notifications/initialized must return None
        let notif = handle_jsonrpc_value(
            &backend,
            &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        );
        assert!(notif.is_none());

        // ping -> {}
        let ping = handle_jsonrpc_value(
            &backend,
            &json!({ "jsonrpc": "2.0", "id": 3, "method": "ping" }),
        )
        .unwrap();
        assert_eq!(ping["result"], json!({}));

        // tools/list -> 7 tools
        let list = handle_jsonrpc_value(
            &backend,
            &json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/list" }),
        )
        .unwrap();
        let tools = list["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 7);
        let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(
            names,
            vec![
                "context_recall",
                "context_read",
                "context_index",
                "context_write",
                "context_stats",
                "context_audit",
                "context_hits"
            ]
        );
    }

    #[test]
    fn test_tools_call_all_five_tools_and_unknown_tool() {
        let backend = MockBackend::new();

        // 1. context_write
        let w_resp = handle_jsonrpc_value(
            &backend,
            &json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "context_write",
                    "arguments": {
                        "title": "MCP Framing",
                        "l0": "Supports NDJSON and Content-Length framing.",
                        "domain": "infra",
                        "category": "design",
                        "overview": "Auto-detects frame style per request.",
                        "details": "Responds in matching framing style.",
                        "tags": ["mcp", "stdio"],
                        "direct": true
                    }
                }
            }),
        )
        .unwrap();
        assert_eq!(w_resp["result"]["isError"], false);
        let written: Value =
            serde_json::from_str(w_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        let id = written["id"].as_str().unwrap().to_string();

        // 2. context_recall
        let r_resp = handle_jsonrpc_value(
            &backend,
            &json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {
                    "name": "context_recall",
                    "arguments": {
                        "query": "NDJSON framing",
                        "domain": "infra"
                    }
                }
            }),
        )
        .unwrap();
        assert_eq!(r_resp["result"]["isError"], false);
        let recalled: Value =
            serde_json::from_str(r_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(recalled["items"].as_array().unwrap().len(), 1);

        // 3. context_read
        let read_resp = handle_jsonrpc_value(
            &backend,
            &json!({
                "jsonrpc": "2.0",
                "id": 12,
                "method": "tools/call",
                "params": {
                    "name": "context_read",
                    "arguments": { "id": id }
                }
            }),
        )
        .unwrap();
        assert_eq!(read_resp["result"]["isError"], false);
        let read_val: Value =
            serde_json::from_str(read_resp["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        assert_eq!(read_val["title"], "MCP Framing");

        // 4. context_index
        let idx_resp = handle_jsonrpc_value(
            &backend,
            &json!({
                "jsonrpc": "2.0",
                "id": 13,
                "method": "tools/call",
                "params": {
                    "name": "context_index",
                    "arguments": { "domain": "infra" }
                }
            }),
        )
        .unwrap();
        assert_eq!(idx_resp["result"]["isError"], false);
        assert!(idx_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("MCP Framing"));

        // 5. context_stats
        let stats_resp = handle_jsonrpc_value(
            &backend,
            &json!({
                "jsonrpc": "2.0",
                "id": 14,
                "method": "tools/call",
                "params": {
                    "name": "context_stats",
                    "arguments": {}
                }
            }),
        )
        .unwrap();
        assert_eq!(stats_resp["result"]["isError"], false);
        let stats_val: Value =
            serde_json::from_str(stats_resp["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        assert_eq!(stats_val["total_entries"], 1);

        // 6. context_hits
        let hits_resp = handle_jsonrpc_value(
            &backend,
            &json!({
                "jsonrpc": "2.0",
                "id": 141,
                "method": "tools/call",
                "params": {
                    "name": "context_hits",
                    "arguments": { "domain": "infra", "top": 10 }
                }
            }),
        )
        .unwrap();
        assert_eq!(hits_resp["result"]["isError"], false);
        let hits_val: Value =
            serde_json::from_str(hits_resp["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        assert_eq!(hits_val["count"], 1);

        // Unknown tool error
        let unknown_resp = handle_jsonrpc_value(
            &backend,
            &json!({
                "jsonrpc": "2.0",
                "id": 15,
                "method": "tools/call",
                "params": {
                    "name": "nonexistent_tool",
                    "arguments": {}
                }
            }),
        )
        .unwrap();
        assert_eq!(unknown_resp["result"]["isError"], true);
        assert!(unknown_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Unknown tool"));
    }

    #[test]
    fn test_ndjson_and_content_length_framing() {
        let backend = MockBackend::new();

        // NDJSON input (includes a notification that should emit no response)
        let ndjson_input = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n"
        );
        let mut out_ndjson = Vec::new();
        run_stdio_loop(
            &backend,
            Cursor::new(ndjson_input.as_bytes()),
            &mut out_ndjson,
        )
        .unwrap();
        let out_str = String::from_utf8(out_ndjson).unwrap();
        let lines: Vec<&str> = out_str.lines().collect();
        assert_eq!(lines.len(), 1);
        let parsed: Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(parsed["id"], 1);
        assert_eq!(parsed["result"], json!({}));

        // Content-Length input
        let body = "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}";
        let cl_input = format!("Content-Length: {}\r\n\r\n{}", body.len(), body);
        let mut out_cl = Vec::new();
        run_stdio_loop(&backend, Cursor::new(cl_input.as_bytes()), &mut out_cl).unwrap();
        let cl_str = String::from_utf8(out_cl).unwrap();
        assert!(cl_str.starts_with("Content-Length: "));
        let mut cursor = Cursor::new(cl_str.as_bytes());
        let (resp, framing) = read_mcp_frame(&mut cursor).unwrap().unwrap();
        assert_eq!(framing, McpFraming::ContentLength);
        assert_eq!(resp["id"], 2);
        assert_eq!(resp["result"], json!({}));
    }

    #[test]
    fn test_unknown_method_and_parse_error() {
        let backend = MockBackend::new();

        let resp = handle_jsonrpc_value(
            &backend,
            &json!({ "jsonrpc": "2.0", "id": 99, "method": "does/not/exist" }),
        )
        .unwrap();
        assert_eq!(resp["error"]["code"], -32601);

        let mut out = Vec::new();
        run_stdio_loop(
            &backend,
            Cursor::new(b"{not valid json\n".as_slice()),
            &mut out,
        )
        .unwrap();
        let err_val: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(err_val["error"]["code"], -32700);
    }
}
