#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "huggingface_hub",
#     "pyarrow",
# ]
# ///
"""Local benchmark harness for huggingface/recall-eval against cortex-md.

Evaluates cortex-md on the 676 coding-agent transcript recall questions across
English, Chinese, and Portuguese (zero LLM API cost, message-level ground truth)
with exact parity to huggingface/recall-eval's official score.py.
"""

from __future__ import annotations

import argparse
import collections
import hashlib
import json
import math
import os
import re
import shutil
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Any, Callable, Iterable

K = 8
HF_DATASET_REPO = "huggingface/recall-eval"
DEFAULT_CACHE_DIR = Path.home() / ".cache" / "cortex-md" / "recall-eval"
DEFAULT_REPORTS_DIR = Path(__file__).resolve().parent.parent / "reports"

# Canonical dataset sets in huggingface/recall-eval
ALL_SETS: dict[str, dict[str, Any]] = {
    "funes-memory": {
        "questions_rel": "funes-memory/questions.jsonl",
        "sessions_rel": "funes-memory/sessions.jsonl",
        "language": "en",
        "label": "funes-memory (en)",
    },
    "sharegpt-en": {
        "questions_rel": "sharegpt/questions-en.jsonl",
        "sessions_rel": "sharegpt/sessions-en.jsonl",
        "language": "en",
        "label": "sharegpt (en)",
    },
    "sharegpt-zh": {
        "questions_rel": "sharegpt/questions-zh.jsonl",
        "sessions_rel": "sharegpt/sessions-zh.jsonl",
        "language": "zh",
        "label": "sharegpt (zh)",
    },
    "swe-chat-zh": {
        "questions_rel": "swe-chat/questions-zh.jsonl",
        "sessions_rel": "swe-chat/sessions-zh.jsonl",
        "language": "zh",
        "label": "swe-chat (zh)",
    },
    "swe-chat-pt": {
        "questions_rel": "swe-chat/questions-pt.jsonl",
        "sessions_rel": "swe-chat/sessions-pt.jsonl",
        "language": "pt",
        "label": "swe-chat (pt)",
    },
    "thomasmustier-pi-sessions": {
        "questions_rel": "thomasmustier-pi-sessions/questions.jsonl",
        "sessions_rel": "thomasmustier-pi-sessions/sessions.jsonl",
        "language": "en",
        "label": "thomasmustier-pi-sessions (en)",
    },
}

# Published baseline metrics from huggingface/recall-eval README.md
PUBLISHED_BM25_BASELINE: dict[str, dict[str, Any]] = {
    "funes-memory": {"questions": 240, "hit@1": 42, "hit@5": 89, "found@8": 112, "mrr": 0.261, "reply_chars_p50": 16300},
    "sharegpt-en": {"questions": 100, "hit@1": 23, "hit@5": 90, "found@8": 94, "mrr": 0.513, "reply_chars_p50": 7900},
    "sharegpt-zh": {"questions": 100, "hit@1": 13, "hit@5": 79, "found@8": 85, "mrr": 0.403, "reply_chars_p50": 3700},
    "swe-chat-zh": {"questions": 100, "hit@1": 11, "hit@5": 52, "found@8": 67, "mrr": 0.299, "reply_chars_p50": 4300},
    "swe-chat-pt": {"questions": 36, "hit@1": 10, "hit@5": 23, "found@8": 28, "mrr": 0.444, "reply_chars_p50": 20900},
    "thomasmustier-pi-sessions": {"questions": 100, "hit@1": 27, "hit@5": 51, "found@8": 58, "mrr": 0.369, "reply_chars_p50": 17300},
}

# CJK bigram tokenizer matching huggingface/recall-eval baseline.py for ablation
_CJK_RANGE = "\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff"
_TOKEN_RE = re.compile(f"[{_CJK_RANGE}]+|[^\\W_{_CJK_RANGE}]+")
_CJK_RUN_RE = re.compile(f"[{_CJK_RANGE}]+")


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


# ---------------------------------------------------------------------------
# Dataset loading & caching
# ---------------------------------------------------------------------------

def read_jsonl(path: Path) -> list[dict[str, Any]]:
    with path.open("r", encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def resolve_sets(sets_arg: str | None) -> list[str]:
    """Resolve --sets comma-separated list supporting exact set names or language codes (en, zh, pt)."""
    if not sets_arg or sets_arg.strip().lower() == "all":
        return list(ALL_SETS.keys())

    selected: list[str] = []
    seen: set[str] = set()
    for raw in sets_arg.split(","):
        token = raw.strip().lower()
        if not token:
            continue
        if token in ALL_SETS:
            if token not in seen:
                selected.append(token)
                seen.add(token)
        elif token in ("en", "zh", "pt"):
            for name, meta in ALL_SETS.items():
                if meta["language"] == token and name not in seen:
                    selected.append(name)
                    seen.add(name)
        else:
            valid = ", ".join(list(ALL_SETS.keys()) + ["en", "zh", "pt", "all"])
            raise ValueError(f"Unknown set or language {raw!r}. Valid options: {valid}")
    if not selected:
        raise ValueError("No valid sets selected.")
    return selected


def ensure_dataset_files(cache_dir: Path, set_names: list[str]) -> None:
    """Download recall-eval metadata, score.py, and local parquet files if missing."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    needed_files: list[str] = ["score.py", "README.md"]
    for name in set_names:
        meta = ALL_SETS[name]
        needed_files.append(meta["questions_rel"])
        needed_files.append(meta["sessions_rel"])

    missing = [rel for rel in needed_files if not (cache_dir / rel).exists()]
    if not missing:
        return

    try:
        from huggingface_hub import hf_hub_download
    except ImportError as exc:
        raise RuntimeError(
            "huggingface_hub is required to download recall-eval dataset files. "
            "Install it or run with `uv run run_recall_eval.py`."
        ) from exc

    for rel in missing:
        log(f"Downloading {HF_DATASET_REPO}/{rel} -> {cache_dir / rel}")
        hf_hub_download(
            repo_id=HF_DATASET_REPO,
            filename=rel,
            repo_type="dataset",
            local_dir=str(cache_dir),
        )


def load_sessions_for_set(
    cache_dir: Path,
    set_name: str,
) -> list[tuple[str, str, list[dict[str, Any]]]]:
    """Load all listed sessions for a set as (session_id, harness, messages)."""
    try:
        import pyarrow.parquet as pq
        from huggingface_hub import hf_hub_download
    except ImportError as exc:
        raise RuntimeError(
            "pyarrow and huggingface_hub are required to read recall-eval parquet traces. "
            "Install them or run with `uv run run_recall_eval.py`."
        ) from exc

    meta = ALL_SETS[set_name]
    sessions_path = cache_dir / meta["sessions_rel"]
    listed = read_jsonl(sessions_path)

    grouped: dict[tuple[str, str | None, str], set[str]] = collections.defaultdict(set)
    for entry in listed:
        grouped[(entry["repo"], entry.get("revision"), entry["path"])].add(entry["session_id"])

    ext_cache = cache_dir / "external"
    results: list[tuple[str, str, list[dict[str, Any]]]] = []
    for (repo, revision, rel_path), session_ids in grouped.items():
        if repo == HF_DATASET_REPO and revision is None:
            local_path = cache_dir / rel_path
            if not local_path.exists():
                log(f"Downloading {repo}/{rel_path} ...")
                hf_hub_download(
                    repo_id=repo,
                    filename=rel_path,
                    repo_type="dataset",
                    local_dir=str(cache_dir),
                )
        else:
            local_path = Path(
                hf_hub_download(
                    repo_id=repo,
                    filename=rel_path,
                    revision=revision,
                    repo_type="dataset",
                    cache_dir=str(ext_cache),
                )
            )

        schema_names = set(pq.read_schema(local_path).names)
        cols = ["session_id", "messages"]
        if "harness" in schema_names:
            cols.append("harness")

        table = pq.read_table(
            local_path,
            columns=cols,
            filters=[("session_id", "in", sorted(session_ids))],
        )
        found_ids = table.column("session_id").to_pylist()
        if sorted(found_ids) != sorted(session_ids):
            raise RuntimeError(
                f"{repo}/{rel_path}: found {len(found_ids)} of {len(session_ids)} listed sessions"
            )
        raw_messages_col = table.column("messages").to_pylist()
        harnesses = (
            table.column("harness").to_pylist()
            if "harness" in schema_names
            else ["unknown"] * len(found_ids)
        )
        for sid, harness, raw_msgs in zip(found_ids, harnesses, raw_messages_col):
            parsed_msgs = [
                json.loads(m) if isinstance(m, str) else m
                for m in raw_msgs
            ]
            results.append((sid, str(harness or "unknown"), parsed_msgs))

    return results


# ---------------------------------------------------------------------------
# Faithful Trace-to-Markdown Conversion (zero leakage)
# ---------------------------------------------------------------------------

def message_text(message: dict[str, Any]) -> str:
    """Extract searchable text of a single trace message (reasoning, content, tool calls)."""
    parts: list[str] = []
    reasoning = message.get("reasoning_content")
    if reasoning:
        parts.append(reasoning if isinstance(reasoning, str) else json.dumps(reasoning, ensure_ascii=False))
    content = message.get("content")
    if content:
        parts.append(content if isinstance(content, str) else json.dumps(content, ensure_ascii=False))
    for call in message.get("tool_calls") or []:
        if not isinstance(call, dict):
            continue
        fn = call.get("function") or {}
        fn_name = fn.get("name")
        fn_args = fn.get("arguments")
        if fn_name:
            parts.append(f"tool_call: {fn_name}")
        if fn_args:
            parts.append(fn_args if isinstance(fn_args, str) else json.dumps(fn_args, ensure_ascii=False))
    return "\n".join(p for p in parts if p).strip()


def _yaml_quote(value: str) -> str:
    cleaned = value.replace("\r\n", "\n").replace("\r", "\n").replace("\n", " ").strip()
    escaped = cleaned.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _compact_one_line(text: str, max_chars: int = 160) -> str:
    for line in text.splitlines():
        s = line.strip()
        if not s or s.startswith("```"):
            continue
        s = re.sub(r"\s+", " ", s)
        if len(s) > max_chars:
            return s[: max_chars - 1].rstrip() + "…"
        return s
    return ""


def _short_session_hash(session_id: str) -> str:
    return hashlib.sha1(session_id.encode("utf-8")).hexdigest()[:10]


@dataclass
class ConvertedDoc:
    doc_id: str
    rel_path: str
    domain: str
    session_id: str
    message_indices: list[int]
    markdown: str


def chunk_session_messages(
    session_id: str,
    harness: str,
    messages: list[dict[str, Any]],
    domain: str,
    strategy: str = "exchange",
    max_chunk_messages: int = 6,
    max_chunk_chars: int = 6000,
) -> list[ConvertedDoc]:
    """Convert a session's messages into structured cortex-md Markdown documents.

    Guarantees:
    - Zero leakage (never uses questions or gold labels).
    - Every non-empty message is covered by at least one chunk.
    - Each chunk's doc_id maps deterministically back to its exact (session_id, message) refs.
    """
    if strategy not in ("exchange", "message"):
        raise ValueError(f"Unsupported chunk strategy: {strategy!r}")

    extracted: list[tuple[int, str, str, list[str]]] = []
    for idx, msg in enumerate(messages):
        if not isinstance(msg, dict):
            continue
        text = message_text(msg)
        if not text:
            continue
        role = str(msg.get("role") or "unknown")
        tool_names: list[str] = []
        if msg.get("name"):
            tool_names.append(str(msg["name"]))
        for call in msg.get("tool_calls") or []:
            if isinstance(call, dict):
                fn = (call.get("function") or {}).get("name")
                if fn:
                    tool_names.append(str(fn))
        extracted.append((idx, role, text, tool_names))

    if not extracted:
        return []

    groups: list[list[tuple[int, str, str, list[str]]]] = []
    if strategy == "message":
        groups = [[item] for item in extracted]
    else:
        current: list[tuple[int, str, str, list[str]]] = []
        current_chars = 0
        for item in extracted:
            idx, role, text, _ = item
            starts_new_turn = role == "user" and bool(current)
            exceeds_limits = (
                bool(current)
                and (
                    len(current) >= max_chunk_messages
                    or current_chars + len(text) > max_chunk_chars
                )
            )
            if starts_new_turn or exceeds_limits:
                groups.append(current)
                current = []
                current_chars = 0
            current.append(item)
            current_chars += len(text)
        if current:
            groups.append(current)

    sid_hash = _short_session_hash(session_id)
    docs: list[ConvertedDoc] = []
    for chunk_idx, grp in enumerate(groups):
        msg_indices = [item[0] for item in grp]
        start_idx = msg_indices[0]
        end_idx = msg_indices[-1]
        doc_id = f"{domain}__{sid_hash}__c{chunk_idx:04d}__m{start_idx}-{end_idx}"
        rel_path = f"domains/{domain}/{doc_id}.md"

        # Build concise L0 (prefer user or assistant text)
        l0_source = ""
        for _, role, text, _ in grp:
            if role in ("user", "assistant"):
                l0_source = _compact_one_line(text, 160)
                if l0_source:
                    break
        if not l0_source:
            l0_source = _compact_one_line(grp[0][2], 160) or f"Session {session_id} messages {start_idx}-{end_idx}"

        title = f"Session {sid_hash} msgs {start_idx}-{end_idx}: {_compact_one_line(l0_source, 72)}"

        # Build compact L1 Overview (user ask + assistant/tool highlights)
        overview_parts: list[str] = []
        seen_tools: list[str] = []
        for idx, role, text, tnames in grp:
            for tn in tnames:
                if tn not in seen_tools:
                    seen_tools.append(tn)
            snippet = _compact_one_line(text, 180)
            if snippet:
                overview_parts.append(f"[{role}#{idx}] {snippet}")
            if len("\n".join(overview_parts)) > 480:
                break
        if seen_tools:
            overview_parts.append("Tools: " + ", ".join(seen_tools[:8]))
        overview = "\n".join(overview_parts)

        # Build full L2 Details preserving code snippets & tool outputs
        detail_blocks: list[str] = []
        for idx, role, text, _ in grp:
            # Avoid accidentally closing YAML frontmatter or corrupting heading hierarchy
            detail_blocks.append(f"### [msg {idx}] {role}\n\n{text}")
        details = "\n\n".join(detail_blocks)

        tags = [
            f"set:{domain}",
            f"session:{session_id}",
            f"msgs:{start_idx}-{end_idx}",
            f"harness:{harness}",
        ]
        tags_yaml = ", ".join(_yaml_quote(t) for t in tags)

        md = (
            "---\n"
            f"id: {_yaml_quote(doc_id)}\n"
            f"domain: {_yaml_quote(domain)}\n"
            "category: transcript\n"
            f"title: {_yaml_quote(title)}\n"
            f"l0: {_yaml_quote(l0_source)}\n"
            f"tags: [{tags_yaml}]\n"
            "---\n\n"
            f"# {title}\n\n"
            "## Overview\n\n"
            f"{overview}\n\n"
            "## Details\n\n"
            f"{details}\n"
        )
        docs.append(
            ConvertedDoc(
                doc_id=doc_id,
                rel_path=rel_path,
                domain=domain,
                session_id=session_id,
                message_indices=msg_indices,
                markdown=md,
            )
        )

    return docs


def materialize_set_corpus(
    work_dir: Path,
    set_name: str,
    sessions: list[tuple[str, str, list[dict[str, Any]]]],
    strategy: str = "exchange",
    max_chunk_messages: int = 6,
    max_chunk_chars: int = 6000,
) -> tuple[dict[str, list[dict[str, Any]]], dict[str, int]]:
    """Write all converted Markdown docs for a set into work_dir/domains/<set_name>/."""
    domain_dir = work_dir / "domains" / set_name
    domain_dir.mkdir(parents=True, exist_ok=True)
    (work_dir / "global").mkdir(parents=True, exist_ok=True)

    doc_to_refs: dict[str, list[dict[str, Any]]] = {}
    total_messages = 0
    total_docs = 0

    for sid, harness, msgs in sessions:
        total_messages += len(msgs)
        docs = chunk_session_messages(
            session_id=sid,
            harness=harness,
            messages=msgs,
            domain=set_name,
            strategy=strategy,
            max_chunk_messages=max_chunk_messages,
            max_chunk_chars=max_chunk_chars,
        )
        for doc in docs:
            out_path = work_dir / doc.rel_path
            out_path.write_text(doc.markdown, encoding="utf-8")
            doc_to_refs[doc.doc_id] = [
                {"session_id": doc.session_id, "message": m_idx}
                for m_idx in doc.message_indices
            ]
            total_docs += 1

    manifest_path = work_dir / "manifest.json"
    manifest_path.write_text(
        json.dumps(doc_to_refs, ensure_ascii=False),
        encoding="utf-8",
    )
    stats = {
        "sessions": len(sessions),
        "messages": total_messages,
        "docs": total_docs,
    }
    return doc_to_refs, stats


# ---------------------------------------------------------------------------
# cortex-md Clients (Persistent MCP stdio & CLI)
# ---------------------------------------------------------------------------

def read_proc_rss_mib(pid: int) -> float | None:
    """Read live VmRSS (MiB) from /proc/<pid>/status on Linux."""
    status_path = Path(f"/proc/{pid}/status")
    try:
        text = status_path.read_text(encoding="utf-8")
    except OSError:
        return None
    for line in text.splitlines():
        if line.startswith("VmRSS:"):
            parts = line.split()
            if len(parts) >= 2 and parts[1].isdigit():
                return round(int(parts[1]) / 1024.0, 2)
    return None


def run_cortex_sync(cortex_bin: Path, work_dir: Path) -> float:
    """Run `cortex-md init` (if needed) and `cortex-md sync --dir <work_dir>`, returning sync time in seconds."""
    subprocess.run(
        [str(cortex_bin), "init", "--dir", str(work_dir)],
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    t0 = time.perf_counter()
    proc = subprocess.run(
        [str(cortex_bin), "sync", "--dir", str(work_dir)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    elapsed = time.perf_counter() - t0
    if proc.returncode != 0:
        raise RuntimeError(
            f"cortex-md sync failed (exit {proc.returncode}): {proc.stderr.strip() or proc.stdout.strip()}"
        )
    return elapsed


class CortexMcpClient:
    """Persistent NDJSON JSON-RPC 2.0 client over `cortex-md mcp --dir <work_dir>`."""

    def __init__(self, cortex_bin: Path, work_dir: Path, extra_args: list[str] | None = None):
        cmd = [str(cortex_bin), "mcp", "--dir", str(work_dir)]
        if extra_args:
            cmd.extend(extra_args)
        self._proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        self._next_id = 1
        self.peak_rss_mib: float | None = None
        self._handshake()

    @property
    def pid(self) -> int:
        return self._proc.pid

    def sample_rss_mib(self) -> float | None:
        rss = read_proc_rss_mib(self._proc.pid)
        if rss is not None:
            if self.peak_rss_mib is None or rss > self.peak_rss_mib:
                self.peak_rss_mib = rss
        return rss

    def _send(self, payload: dict[str, Any]) -> None:
        assert self._proc.stdin is not None
        self._proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
        self._proc.stdin.flush()

    def _recv(self) -> dict[str, Any]:
        assert self._proc.stdout is not None
        while True:
            line = self._proc.stdout.readline()
            if line == "":
                stderr_out = ""
                if self._proc.stderr is not None:
                    stderr_out = self._proc.stderr.read()
                raise RuntimeError(f"cortex-md mcp closed stdout unexpectedly. stderr: {stderr_out}")
            stripped = line.strip()
            if not stripped:
                continue
            return json.loads(stripped)

    def _handshake(self) -> None:
        req_id = self._next_id
        self._next_id += 1
        self._send(
            {
                "jsonrpc": "2.0",
                "id": req_id,
                "method": "initialize",
                "params": {"protocolVersion": "2024-11-05"},
            }
        )
        resp = self._recv()
        if "error" in resp:
            raise RuntimeError(f"MCP initialize failed: {resp['error']}")
        self._send({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def recall(
        self,
        query: str,
        domain: str,
        max_tokens: int = 1600,
        limit: int = K,
    ) -> dict[str, Any]:
        req_id = self._next_id
        self._next_id += 1
        self._send(
            {
                "jsonrpc": "2.0",
                "id": req_id,
                "method": "tools/call",
                "params": {
                    "name": "context_recall",
                    "arguments": {
                        "query": query,
                        "domain": domain,
                        "max_tokens": max_tokens,
                        "limit": limit,
                        "record_exposure": False,
                    },
                },
            }
        )
        resp = self._recv()
        if "error" in resp:
            raise RuntimeError(f"MCP tools/call error: {resp['error']}")
        result = resp.get("result") or {}
        if result.get("isError"):
            content = result.get("content") or []
            msg = content[0].get("text") if content else str(result)
            raise RuntimeError(f"context_recall returned tool error: {msg}")
        content = result.get("content") or []
        if not content or "text" not in content[0]:
            raise RuntimeError(f"Unexpected MCP tools/call response: {resp}")
        return json.loads(content[0]["text"])

    def close(self) -> None:
        self.sample_rss_mib()
        if self._proc.stdin:
            try:
                self._proc.stdin.close()
            except OSError:
                pass
        try:
            self._proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self._proc.kill()
            self._proc.wait(timeout=5)
        for stream in (self._proc.stdout, self._proc.stderr):
            if stream:
                try:
                    stream.close()
                except OSError:
                    pass

    def __enter__(self) -> "CortexMcpClient":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()


class CortexCliClient:
    """Subprocess-per-query CLI client over `cortex-md recall --json`."""

    def __init__(self, cortex_bin: Path, work_dir: Path):
        self._cortex_bin = cortex_bin
        self._work_dir = work_dir
        self.peak_rss_mib: float | None = None

    def sample_rss_mib(self) -> float | None:
        return self.peak_rss_mib

    def recall(
        self,
        query: str,
        domain: str,
        max_tokens: int = 1600,
        limit: int = K,
    ) -> dict[str, Any]:
        proc = subprocess.run(
            [
                str(self._cortex_bin),
                "recall",
                query,
                "--dir",
                str(self._work_dir),
                "--domain",
                domain,
                "--max-tokens",
                str(max_tokens),
                "--limit",
                str(limit),
                "--json",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        if proc.returncode != 0:
            raise RuntimeError(
                f"cortex-md recall failed (exit {proc.returncode}): {proc.stderr.strip() or proc.stdout.strip()}"
            )
        return json.loads(proc.stdout)

    def close(self) -> None:
        pass

    def __enter__(self) -> "CortexCliClient":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()


# ---------------------------------------------------------------------------
# Built-in BM25 Ablation Baseline (parity with recall-eval baseline.py)
# ---------------------------------------------------------------------------

def bm25_tokens(text: str) -> list[str]:
    out: list[str] = []
    for tok in _TOKEN_RE.findall(text.lower()):
        if _CJK_RUN_RE.fullmatch(tok):
            out.extend([tok[i : i + 2] for i in range(len(tok) - 1)] or [tok])
        else:
            out.append(tok)
    return out


class LocalBm25Baseline:
    """In-memory SQLite FTS5 BM25 retriever matching huggingface/recall-eval baseline.py."""

    def __init__(self) -> None:
        self.db = sqlite3.connect(":memory:")
        self.db.execute(
            "CREATE VIRTUAL TABLE messages "
            "USING fts5(tokens, session_id UNINDEXED, message UNINDEXED, text UNINDEXED)"
        )

    def index_sessions(self, sessions: list[tuple[str, str, list[dict[str, Any]]]]) -> float:
        t0 = time.perf_counter()
        rows: list[tuple[str, str, int, str]] = []
        for sid, _harness, msgs in sessions:
            for idx, msg in enumerate(msgs):
                text = message_text(msg)
                if text:
                    rows.append((" ".join(bm25_tokens(text)), sid, idx, text))
        self.db.executemany("INSERT INTO messages VALUES (?, ?, ?, ?)", rows)
        self.db.commit()
        return time.perf_counter() - t0

    def query(self, question: str, k: int = K) -> tuple[list[list[dict[str, Any]]], int]:
        terms = sorted(set(bm25_tokens(question)))
        if not terms:
            return [], 0
        fts_query = " OR ".join(f'"{t}"' for t in terms)
        rows = self.db.execute(
            "SELECT session_id, message, text FROM messages WHERE messages MATCH ? "
            "ORDER BY bm25(messages) LIMIT ?",
            (fts_query, k),
        ).fetchall()
        hits = [[{"session_id": sid, "message": int(msg_idx)}] for sid, msg_idx, _ in rows]
        chars = sum(len(text) for _, _, text in rows)
        return hits, chars

    def close(self) -> None:
        self.db.close()


# ---------------------------------------------------------------------------
# Official score.py Parity Scorer & Metrics
# ---------------------------------------------------------------------------

def map_recall_response_to_hits(
    recall_resp: dict[str, Any],
    doc_to_refs: dict[str, list[dict[str, Any]]],
    k: int = K,
) -> tuple[list[list[dict[str, Any]]], int, int]:
    """Map a cortex-md RecallResponse to official recall-eval hits, reply chars, and tokens."""
    items = recall_resp.get("items") or []
    hits: list[list[dict[str, Any]]] = []
    total_tokens = 0
    for item in items[:k]:
        doc_id = str(item.get("id") or "")
        total_tokens += int(item.get("tokens") or 0)
        refs = doc_to_refs.get(doc_id)
        if not refs:
            # Fallback: try matching by URI basename if id was prefixed/normalized
            uri = str(item.get("uri") or "")
            stem = uri.rsplit("/", 1)[-1].removesuffix(".md")
            refs = doc_to_refs.get(stem)
        if refs:
            hits.append(refs)
        else:
            hits.append([])

    context_text = str(recall_resp.get("context_text") or "")
    chars = len(context_text)
    if total_tokens == 0 and chars > 0:
        total_tokens = max(1, math.ceil(chars / 4))
    return hits, chars, total_tokens


def compute_rank(hits: list[list[dict[str, Any]]], gold: list[dict[str, Any]], k: int = K) -> int | None:
    """Exact parity with huggingface/recall-eval/score.py:rank()."""
    gold_set = {(g["session_id"], g["message"]) for g in gold}
    for i, hit in enumerate(hits[:k]):
        if any((x["session_id"], x["message"]) in gold_set for x in hit):
            return i
    return None


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = (len(ordered) - 1) * (p / 100.0)
    lo = math.floor(idx)
    hi = math.ceil(idx)
    if lo == hi:
        return ordered[lo]
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (idx - lo)


def score_predictions(
    questions: list[dict[str, Any]],
    hit_lines: list[dict[str, Any]],
    latencies_ms: list[float] | None = None,
    tokens_list: list[int] | None = None,
    allowed_sessions: set[str] | None = None,
) -> dict[str, Any]:
    """Compute official recall-eval metrics (hit@1, hit@5, found@8, MRR, median reply size) + latency."""
    by_id = {line["id"]: line for line in hit_lines}
    if len(by_id) != len(questions):
        raise ValueError(f"Expected {len(questions)} hit lines, got {len(by_id)}")

    if allowed_sessions is not None:
        outside = {
            ref["session_id"]
            for line in hit_lines
            for hit in line["hits"]
            for ref in hit
        } - allowed_sessions
        if outside:
            raise ValueError(f"Hits reference sessions outside session list: {sorted(outside)[:3]}")

    ranks: list[int | None] = []
    by_kind: dict[str, list[int | None]] = collections.defaultdict(list)
    chars_list: list[int] = []
    empty_hits = 0

    for q in questions:
        line = by_id[q["id"]]
        r = compute_rank(line["hits"], q["gold"], k=K)
        ranks.append(r)
        by_kind[str(q.get("kind") or "-")].append(r)
        if not line["hits"]:
            empty_hits += 1
        if "chars" in line:
            chars_list.append(int(line["chars"]))

    def _summarize_ranks(rlist: list[int | None]) -> dict[str, Any]:
        n = len(rlist)
        found = [r for r in rlist if r is not None]
        hit1 = sum(1 for r in found if r < 1)
        hit5 = sum(1 for r in found if r < 5)
        found8 = len(found)
        mrr = (sum(1.0 / (r + 1) for r in found) / n) if n else 0.0
        return {
            "questions": n,
            "hit@1": hit1,
            "hit@5": hit5,
            "found@8": found8,
            "found@8_rate": round(found8 / n, 4) if n else 0.0,
            "mrr": round(mrr, 4),
        }

    summary = _summarize_ranks(ranks)
    summary["empty_hits"] = empty_hits
    summary["reply_chars_p50"] = round(float(statistics.median(chars_list)), 1) if chars_list else 0.0
    if tokens_list:
        summary["reply_tokens_p50"] = round(float(statistics.median(tokens_list)), 1)
    if latencies_ms:
        summary["latency_ms"] = {
            "p50": round(percentile(latencies_ms, 50), 2),
            "p95": round(percentile(latencies_ms, 95), 2),
            "p99": round(percentile(latencies_ms, 99), 2),
            "mean": round(statistics.mean(latencies_ms), 2),
        }
    summary["by_kind"] = {
        kind: _summarize_ranks(rlist) for kind, rlist in sorted(by_kind.items())
    }
    return summary


# ---------------------------------------------------------------------------
# Benchmark Orchestration
# ---------------------------------------------------------------------------

def default_cortex_bin() -> Path:
    env_bin = os.environ.get("CORTEX_MD_BIN")
    if env_bin:
        return Path(env_bin).expanduser()
    return (Path(__file__).resolve().parent / ".." / ".." / "target" / "release" / "cortex-md").resolve()


def evaluate_set(
    set_name: str,
    questions: list[dict[str, Any]],
    allowed_sessions: set[str],
    doc_to_refs: dict[str, list[dict[str, Any]]],
    recall_fn: Callable[[str, str, int, int], dict[str, Any]],
    max_tokens: int,
    sample_rss_fn: Callable[[], float | None] | None = None,
    hits_out_path: Path | None = None,
) -> dict[str, Any]:
    """Run all questions for a set through recall_fn and score with official parity."""
    hit_lines: list[dict[str, Any]] = []
    latencies_ms: list[float] = []
    tokens_list: list[int] = []

    for idx, q in enumerate(questions):
        t0 = time.perf_counter()
        resp = recall_fn(q["question"], set_name, max_tokens, K)
        dt_ms = (time.perf_counter() - t0) * 1000.0
        latencies_ms.append(dt_ms)

        hits, chars, tokens = map_recall_response_to_hits(resp, doc_to_refs, k=K)
        tokens_list.append(tokens)
        hit_lines.append({"id": q["id"], "hits": hits, "chars": chars})

        if sample_rss_fn and (idx % 25 == 0 or idx == len(questions) - 1):
            sample_rss_fn()

    if hits_out_path is not None:
        hits_out_path.parent.mkdir(parents=True, exist_ok=True)
        with hits_out_path.open("w", encoding="utf-8") as f:
            for line in hit_lines:
                f.write(json.dumps(line, ensure_ascii=False) + "\n")

    return score_predictions(
        questions=questions,
        hit_lines=hit_lines,
        latencies_ms=latencies_ms,
        tokens_list=tokens_list,
        allowed_sessions=allowed_sessions,
    )


def aggregate_metrics(per_set: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """Compute overall micro/macro metrics and per-language breakdown."""
    if not per_set:
        return {}

    def _agg(entries: list[dict[str, Any]]) -> dict[str, Any]:
        total_q = sum(e["questions"] for e in entries)
        hit1 = sum(e["hit@1"] for e in entries)
        hit5 = sum(e["hit@5"] for e in entries)
        found8 = sum(e["found@8"] for e in entries)
        macro_mrr = sum(e["mrr"] for e in entries) / len(entries)
        micro_mrr = (
            sum(e["mrr"] * e["questions"] for e in entries) / total_q if total_q else 0.0
        )
        return {
            "sets": len(entries),
            "questions": total_q,
            "hit@1": hit1,
            "hit@5": hit5,
            "found@8": found8,
            "found@8_rate": round(found8 / total_q, 4) if total_q else 0.0,
            "macro_mrr": round(macro_mrr, 4),
            "micro_mrr": round(micro_mrr, 4),
        }

    by_lang: dict[str, list[dict[str, Any]]] = collections.defaultdict(list)
    for name, metrics in per_set.items():
        lang = ALL_SETS[name]["language"]
        by_lang[lang].append(metrics)

    return {
        "overall": _agg(list(per_set.values())),
        "by_language": {lang: _agg(entries) for lang, entries in sorted(by_lang.items())},
    }


def render_markdown_report(
    max_tokens: int,
    per_set: dict[str, dict[str, Any]],
    summary: dict[str, Any],
    ablation_bm25: dict[str, dict[str, Any]] | None = None,
) -> str:
    lines: list[str] = []
    lines.append(f"### cortex-md on huggingface/recall-eval (max_tokens={max_tokens})")
    lines.append("")
    lines.append(
        "| set | lang | Q | hit@1 | hit@5 | found@8 | MRR | reply p50 (chars/tok) | "
        "sync (s) | P50/P95/P99 (ms) | VmRSS (MiB) | ref BM25 found@8 / MRR |"
    )
    lines.append("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
    for name, m in per_set.items():
        lang = ALL_SETS[name]["language"]
        lat = m.get("latency_ms") or {}
        lat_str = f"{lat.get('p50', 0):.1f}/{lat.get('p95', 0):.1f}/{lat.get('p99', 0):.1f}"
        sync_s = m.get("sync_seconds", 0.0)
        rss = m.get("peak_rss_mib")
        rss_str = f"{rss:.1f}" if isinstance(rss, (int, float)) else "-"
        tok_p50 = m.get("reply_tokens_p50", 0)
        ref = PUBLISHED_BM25_BASELINE.get(name, {})
        ref_str = f"{ref.get('found@8', '-')}/{ref.get('mrr', '-')}"
        lines.append(
            f"| {name} | {lang} | {m['questions']} | {m['hit@1']} | {m['hit@5']} | "
            f"{m['found@8']} ({m['found@8_rate']*100:.1f}%) | {m['mrr']:.3f} | "
            f"{m['reply_chars_p50']:,.0f} / {tok_p50:,.0f} | {sync_s:.2f} | {lat_str} | "
            f"{rss_str} | {ref_str} |"
        )

    ov = summary.get("overall")
    if ov:
        lines.append("")
        lines.append(
            f"**Overall**: {ov['found@8']}/{ov['questions']} found@8 "
            f"({ov['found@8_rate']*100:.1f}%), hit@1={ov['hit@1']}, hit@5={ov['hit@5']}, "
            f"macro MRR={ov['macro_mrr']:.3f}, micro MRR={ov['micro_mrr']:.3f}"
        )
    by_lang = summary.get("by_language") or {}
    if by_lang:
        lines.append("")
        lines.append("**By language**:")
        for lang, lm in by_lang.items():
            lines.append(
                f"- `{lang}`: {lm['found@8']}/{lm['questions']} found@8 "
                f"({lm['found@8_rate']*100:.1f}%), hit@1={lm['hit@1']}, hit@5={lm['hit@5']}, "
                f"macro MRR={lm['macro_mrr']:.3f}"
            )

    if ablation_bm25:
        lines.append("")
        lines.append("#### Ablation: Local FTS5 BM25-only (recall-eval baseline.py parity)")
        lines.append("")
        lines.append("| set | Q | hit@1 | hit@5 | found@8 | MRR | reply p50 chars | P50/P95 (ms) |")
        lines.append("|---|---:|---:|---:|---:|---:|---:|---:|")
        for name, bm in ablation_bm25.items():
            lat = bm.get("latency_ms") or {}
            lines.append(
                f"| {name} | {bm['questions']} | {bm['hit@1']} | {bm['hit@5']} | "
                f"{bm['found@8']} ({bm['found@8_rate']*100:.1f}%) | {bm['mrr']:.3f} | "
                f"{bm['reply_chars_p50']:,.0f} | {lat.get('p50', 0):.2f}/{lat.get('p95', 0):.2f} |"
            )

    return "\n".join(lines) + "\n"


def print_markdown_report(
    max_tokens: int,
    per_set: dict[str, dict[str, Any]],
    summary: dict[str, Any],
    ablation_bm25: dict[str, dict[str, Any]] | None = None,
) -> str:
    md = render_markdown_report(
        max_tokens=max_tokens,
        per_set=per_set,
        summary=summary,
        ablation_bm25=ablation_bm25,
    )
    print("\n" + md, end="")
    return md


def _slugify_label(raw: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9._-]+", "-", raw.strip().lower()).strip("-.")
    return slug or "recall-eval"


def resolve_default_report_paths(
    reports_dir: Path | None = None,
    label: str | None = None,
    date_str: str | None = None,
) -> tuple[Path, Path]:
    """Return default `(json_path, md_path)` under `benchmarks/reports/<YYYY-MM-DD>-<label>.*`."""
    base_dir = (reports_dir or DEFAULT_REPORTS_DIR).expanduser().resolve()
    day = date_str or date.today().isoformat()
    slug = _slugify_label(label or "recall-eval")
    stem = f"{day}-{slug}"
    return base_dir / f"{stem}.json", base_dir / f"{stem}.md"


def write_report_files(
    report: dict[str, Any],
    markdown_sections: list[str],
    output: Path | None = None,
    reports_dir: Path | None = None,
    label: str | None = None,
    date_str: str | None = None,
) -> tuple[Path, Path]:
    """Save JSON report and companion Markdown summary.

    When `output` is omitted, writes timestamped files into `benchmarks/reports/`
    and scrubs `cortex_bin` to `"cortex-md"` to avoid leaking local filesystem paths.
    """
    if output is not None:
        json_path = output.expanduser().resolve()
        md_path = (
            json_path.with_suffix(".md")
            if json_path.suffix.lower() == ".json"
            else json_path.parent / f"{json_path.name}.md"
        )
    else:
        json_path, md_path = resolve_default_report_paths(
            reports_dir=reports_dir,
            label=label,
            date_str=date_str,
        )

    sanitized = dict(report)
    sanitized["cortex_bin"] = "cortex-md"

    json_path.parent.mkdir(parents=True, exist_ok=True)
    json_path.write_text(
        json.dumps(sanitized, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    md_header = f"# recall-eval Report ({json_path.stem})\n\n"
    md_body = "\n".join(s.strip() for s in markdown_sections if s.strip())
    md_path.write_text(md_header + md_body + "\n", encoding="utf-8")
    return json_path, md_path


def parse_max_tokens_list(raw: str) -> list[int]:
    vals = [int(x.strip()) for x in raw.split(",") if x.strip()]
    if not vals or any(v <= 0 for v in vals):
        raise ValueError(f"Invalid --max-tokens value: {raw!r}")
    return vals


def build_arg_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        description="Run huggingface/recall-eval benchmark against cortex-md."
    )
    ap.add_argument(
        "--cortex-bin",
        type=Path,
        default=default_cortex_bin(),
        help="Path to cortex-md binary (default: $CORTEX_MD_BIN or ../../target/release/cortex-md)",
    )
    ap.add_argument(
        "--cache-dir",
        type=Path,
        default=DEFAULT_CACHE_DIR,
        help="Cache directory for downloaded recall-eval files (default: ~/.cache/cortex-md/recall-eval)",
    )
    ap.add_argument(
        "--work-dir",
        type=Path,
        default=None,
        help="Working directory for converted Markdown + SQLite index (default: temporary directory)",
    )
    ap.add_argument(
        "--keep-work-dir",
        action="store_true",
        help="Do not delete the working directory after completion",
    )
    ap.add_argument(
        "--sets",
        default="all",
        help="Comma-separated set names or languages (e.g. 'en,zh' or 'funes-memory,sharegpt-en'; default: all)",
    )
    ap.add_argument(
        "--limit-questions",
        type=int,
        default=None,
        help="Optional cap on questions per set for quick smoke runs",
    )
    ap.add_argument(
        "--max-tokens",
        default="1600",
        help="Token budget or comma-separated sweep (default: 1600; e.g. 800,1600,3200)",
    )
    ap.add_argument(
        "--mode",
        choices=["mcp", "cli"],
        default="mcp",
        help="Execution mode: persistent 'mcp' stdio server (default) or per-query 'cli'",
    )
    ap.add_argument(
        "--chunk-strategy",
        choices=["exchange", "message"],
        default="exchange",
        help="Trace-to-Markdown chunking strategy (default: exchange)",
    )
    ap.add_argument(
        "--chunk-max-messages",
        type=int,
        default=6,
        help="Max messages per exchange chunk (default: 6)",
    )
    ap.add_argument(
        "--chunk-max-chars",
        type=int,
        default=6000,
        help="Max characters per exchange chunk (default: 6000)",
    )
    ap.add_argument(
        "--ablation",
        action="store_true",
        help="Also run local FTS5 BM25-only baseline (baseline.py parity) for direct comparison",
    )
    ap.add_argument(
        "--hits-dir",
        type=Path,
        default=None,
        help="Optional directory to write official score.py-compatible hits.jsonl files",
    )
    ap.add_argument(
        "--output",
        type=Path,
        default=None,
        help="Optional JSON report output path (default: benchmarks/reports/<YYYY-MM-DD>-<label>.json + .md)",
    )
    ap.add_argument(
        "--label",
        default=None,
        help="Optional label for default report filenames in benchmarks/reports/ (default: recall-eval)",
    )
    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_arg_parser()
    args = ap.parse_args(argv)

    set_names = resolve_sets(args.sets)
    max_tokens_sweep = parse_max_tokens_list(args.max_tokens)
    cortex_bin = args.cortex_bin.expanduser().resolve()
    if not cortex_bin.exists() or not os.access(cortex_bin, os.X_OK):
        log(f"ERROR: cortex-md binary not found or not executable at: {cortex_bin}")
        log("Pass --cortex-bin /path/to/cortex-md or set CORTEX_MD_BIN.")
        return 2

    cache_dir = args.cache_dir.expanduser().resolve()
    ensure_dataset_files(cache_dir, set_names)

    created_temp = args.work_dir is None
    work_root = (
        Path(tempfile.mkdtemp(prefix="cortex-recall-eval-"))
        if created_temp
        else args.work_dir.expanduser().resolve()
    )
    work_root.mkdir(parents=True, exist_ok=True)

    report: dict[str, Any] = {
        "benchmark": HF_DATASET_REPO,
        "cortex_bin": str(cortex_bin),
        "mode": args.mode,
        "chunk_strategy": args.chunk_strategy,
        "chunk_max_messages": args.chunk_max_messages,
        "chunk_max_chars": args.chunk_max_chars,
        "sets": set_names,
        "limit_questions": args.limit_questions,
        "runs": {},
        "ablation_bm25": {},
        "published_bm25_baseline": {k: PUBLISHED_BM25_BASELINE[k] for k in set_names},
    }

    try:
        # Prepare each set once (convert + sync), then run across all max_tokens values in sweep.
        prepared: dict[str, dict[str, Any]] = {}
        for set_name in set_names:
            meta = ALL_SETS[set_name]
            q_path = cache_dir / meta["questions_rel"]
            s_path = cache_dir / meta["sessions_rel"]
            questions = read_jsonl(q_path)
            if args.limit_questions is not None:
                questions = questions[: args.limit_questions]
            allowed_sessions = {e["session_id"] for e in read_jsonl(s_path)}

            log(f"[{set_name}] Loading sessions from parquet ...")
            sessions = load_sessions_for_set(cache_dir, set_name)

            set_work_dir = work_root / set_name
            log(f"[{set_name}] Converting {len(sessions)} sessions to Markdown ({args.chunk_strategy}) ...")
            t_conv = time.perf_counter()
            doc_to_refs, corpus_stats = materialize_set_corpus(
                work_dir=set_work_dir,
                set_name=set_name,
                sessions=sessions,
                strategy=args.chunk_strategy,
                max_chunk_messages=args.chunk_max_messages,
                max_chunk_chars=args.chunk_max_chars,
            )
            conv_secs = time.perf_counter() - t_conv

            log(f"[{set_name}] Running cortex-md sync on {corpus_stats['docs']} docs ...")
            sync_secs = run_cortex_sync(cortex_bin, set_work_dir)
            log(f"[{set_name}] Synced in {sync_secs:.2f}s (convert: {conv_secs:.2f}s)")

            prepared[set_name] = {
                "questions": questions,
                "allowed_sessions": allowed_sessions,
                "doc_to_refs": doc_to_refs,
                "corpus_stats": corpus_stats,
                "work_dir": set_work_dir,
                "convert_seconds": round(conv_secs, 3),
                "sync_seconds": round(sync_secs, 3),
            }

            if args.ablation:
                log(f"[{set_name}] Running local FTS5 BM25 ablation ...")
                bm = LocalBm25Baseline()
                bm_index_s = bm.index_sessions(sessions)
                bm_hits: list[dict[str, Any]] = []
                bm_lats: list[float] = []
                for q in questions:
                    tq = time.perf_counter()
                    h, ch = bm.query(q["question"], k=K)
                    bm_lats.append((time.perf_counter() - tq) * 1000.0)
                    bm_hits.append({"id": q["id"], "hits": h, "chars": ch})
                bm.close()
                bm_metrics = score_predictions(
                    questions=questions,
                    hit_lines=bm_hits,
                    latencies_ms=bm_lats,
                    allowed_sessions=allowed_sessions,
                )
                bm_metrics["index_seconds"] = round(bm_index_s, 3)
                report["ablation_bm25"][set_name] = bm_metrics

        markdown_sections: list[str] = []
        for max_tokens in max_tokens_sweep:
            per_set_results: dict[str, dict[str, Any]] = {}
            for set_name in set_names:
                info = prepared[set_name]
                log(
                    f"[{set_name}] Querying {len(info['questions'])} questions "
                    f"(mode={args.mode}, max_tokens={max_tokens}) ..."
                )
                hits_path = (
                    args.hits_dir / f"budget_{max_tokens}" / f"{set_name}.jsonl"
                    if args.hits_dir
                    else None
                )
                if args.mode == "mcp":
                    with CortexMcpClient(cortex_bin, info["work_dir"]) as client:
                        metrics = evaluate_set(
                            set_name=set_name,
                            questions=info["questions"],
                            allowed_sessions=info["allowed_sessions"],
                            doc_to_refs=info["doc_to_refs"],
                            recall_fn=client.recall,
                            max_tokens=max_tokens,
                            sample_rss_fn=client.sample_rss_mib,
                            hits_out_path=hits_path,
                        )
                        peak_rss = client.peak_rss_mib
                else:
                    with CortexCliClient(cortex_bin, info["work_dir"]) as client:
                        metrics = evaluate_set(
                            set_name=set_name,
                            questions=info["questions"],
                            allowed_sessions=info["allowed_sessions"],
                            doc_to_refs=info["doc_to_refs"],
                            recall_fn=client.recall,
                            max_tokens=max_tokens,
                            sample_rss_fn=None,
                            hits_out_path=hits_path,
                        )
                        peak_rss = None

                metrics["corpus"] = info["corpus_stats"]
                metrics["convert_seconds"] = info["convert_seconds"]
                metrics["sync_seconds"] = info["sync_seconds"]
                metrics["peak_rss_mib"] = peak_rss
                per_set_results[set_name] = metrics

            agg = aggregate_metrics(per_set_results)
            report["runs"][str(max_tokens)] = {
                "max_tokens": max_tokens,
                "per_set": per_set_results,
                "summary": agg,
            }
            md_section = print_markdown_report(
                max_tokens=max_tokens,
                per_set=per_set_results,
                summary=agg,
                ablation_bm25=report["ablation_bm25"] if args.ablation else None,
            )
            markdown_sections.append(md_section)

        json_path, md_path = write_report_files(
            report=report,
            markdown_sections=markdown_sections,
            output=args.output,
            label=args.label or f"recall-eval-{args.mode}",
        )
        log(f"Wrote JSON report to {json_path}")
        log(f"Wrote Markdown summary to {md_path}")
    finally:
        if not args.keep_work_dir and work_root.exists():
            shutil.rmtree(work_root, ignore_errors=True)
        elif args.keep_work_dir:
            log(f"Kept working directory at {work_root}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
