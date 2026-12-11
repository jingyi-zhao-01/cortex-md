#!/usr/bin/env python3
"""Unit and end-to-end adapter tests for the cortex-md recall-eval harness."""

from __future__ import annotations

import importlib.util
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HARNESS_DIR = Path(__file__).resolve().parent
if str(HARNESS_DIR) not in sys.path:
    sys.path.insert(0, str(HARNESS_DIR))

import run_recall_eval as harness  # noqa: E402


MOCK_MCP_SERVER_SCRIPT = r"""#!/usr/bin/env python3
import json
import os
import sys
from pathlib import Path

args = sys.argv[1:]
if not args:
    sys.exit(1)

cmd = args[0]
work_dir = Path(".")
if "--dir" in args:
    work_dir = Path(args[args.index("--dir") + 1])

if cmd in ("init", "sync"):
    print(json.dumps({"ok": True, "cmd": cmd}))
    sys.exit(0)

if cmd == "recall":
    query = args[1]
    manifest = json.loads((work_dir / "manifest.json").read_text(encoding="utf-8"))
    doc_ids = sorted(manifest.keys())
    items = [
        {
            "id": did,
            "uri": f"cortex://test/{did}",
            "domain": "test",
            "category": "transcript",
            "title": did,
            "tier": "L1",
            "text": f"Matched {did} for {query}",
            "tokens": 25,
            "utility": 0.8,
            "final_score": 0.9 - i * 0.05,
        }
        for i, did in enumerate(doc_ids[:8])
    ]
    ctx = "<relevant-context>\n" + "\n".join(it["text"] for it in items) + "\n</relevant-context>"
    print(json.dumps({"context_text": ctx, "items": items, "resolved_domain": "test", "stats": {}, "latency_ms": 0.5}))
    sys.exit(0)

if cmd == "mcp":
    manifest = json.loads((work_dir / "manifest.json").read_text(encoding="utf-8"))
    # Load markdown texts so mock server can do simple keyword matching
    doc_texts = {}
    for md_path in (work_dir / "domains").rglob("*.md"):
        doc_texts[md_path.stem] = md_path.read_text(encoding="utf-8").lower()

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req = json.loads(line)
        method = req.get("method")
        if method == "notifications/initialized":
            continue
        req_id = req.get("id")
        if method == "initialize":
            resp = {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "mock-cortex-md", "version": "0.1.0"},
                },
            }
            sys.stdout.write(json.dumps(resp) + "\n")
            sys.stdout.flush()
        elif method == "tools/call":
            tool_args = (req.get("params") or {}).get("arguments") or {}
            query = str(tool_args.get("query") or "").lower()
            limit = int(tool_args.get("limit") or 8)
            q_terms = [t for t in query.split() if len(t) >= 2]
            scored = []
            for did, text in doc_texts.items():
                score = sum(1 for t in q_terms if t in text)
                if score > 0:
                    scored.append((score, did))
            scored.sort(key=lambda x: (-x[0], x[1]))
            items = []
            for score, did in scored[:limit]:
                items.append({
                    "id": did,
                    "uri": f"cortex://mock/{did}",
                    "domain": tool_args.get("domain") or "global",
                    "category": "transcript",
                    "title": did,
                    "tier": "L1",
                    "text": doc_texts[did][:180],
                    "tokens": 45,
                    "utility": 0.5,
                    "final_score": float(score),
                })
            ctx = "<relevant-context>\n" + "\n".join(it["text"] for it in items) + "\n</relevant-context>"
            payload = {
                "context_text": ctx,
                "items": items,
                "resolved_domain": tool_args.get("domain"),
                "stats": {},
                "latency_ms": 0.4,
            }
            resp = {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": json.dumps(payload)}],
                    "isError": False,
                },
            }
            sys.stdout.write(json.dumps(resp) + "\n")
            sys.stdout.flush()
    sys.exit(0)
"""


class TestRecallEvalAdapter(unittest.TestCase):
    def test_resolve_sets_all_and_languages(self) -> None:
        self.assertEqual(len(harness.resolve_sets(None)), 6)
        self.assertEqual(len(harness.resolve_sets("all")), 6)
        self.assertEqual(
            harness.resolve_sets("en"),
            ["funes-memory", "sharegpt-en", "thomasmustier-pi-sessions"],
        )
        self.assertEqual(harness.resolve_sets("zh"), ["sharegpt-zh", "swe-chat-zh"])
        self.assertEqual(harness.resolve_sets("pt"), ["swe-chat-pt"])
        self.assertEqual(
            harness.resolve_sets("zh,funes-memory"),
            ["sharegpt-zh", "swe-chat-zh", "funes-memory"],
        )
        with self.assertRaises(ValueError):
            harness.resolve_sets("nonexistent-set")

    def test_chunk_session_messages_exchange_and_message_modes(self) -> None:
        messages = [
            {"role": "system", "content": "System boot prompt."},
            {"role": "user", "content": "How do we fix the denormal slowdown in BLAS?"},
            {
                "role": "assistant",
                "reasoning_content": "Check FTZ/DAZ flags on x86_64.",
                "content": "Let's inspect the BLAS microkernel.",
                "tool_calls": [
                    {
                        "function": {
                            "name": "bash",
                            "arguments": '{"cmd": "cargo bench --bench blas"}',
                        }
                    }
                ],
            },
            {"role": "tool", "name": "bash", "content": "BLAS speedup: 2.4x faster after PR #148"},
            {"role": "user", "content": "中文测试：如何显示 Anthropic 模型的 thinking 内容？"},
            {"role": "assistant", "content": "默认折叠显示，仅在 verbose 模式下展开完整 thinking。"},
        ]

        exchange_docs = harness.chunk_session_messages(
            session_id="sess-001",
            harness="codex",
            messages=messages,
            domain="funes-memory",
            strategy="exchange",
            max_chunk_messages=6,
            max_chunk_chars=6000,
        )
        # system -> user#1+assistant#2+tool#3 -> user#4+assistant#5 = 3 chunks
        self.assertEqual(len(exchange_docs), 3)
        covered = [idx for d in exchange_docs for idx in d.message_indices]
        self.assertEqual(covered, [0, 1, 2, 3, 4, 5])

        # Verify cortex-md frontmatter & L1/L2 sections
        doc1 = exchange_docs[1]
        self.assertIn("---\nid:", doc1.markdown)
        self.assertIn('domain: "funes-memory"', doc1.markdown)
        self.assertIn("## Overview", doc1.markdown)
        self.assertIn("## Details", doc1.markdown)
        self.assertIn("cargo bench --bench blas", doc1.markdown)
        self.assertIn("2.4x faster", doc1.markdown)

        # Message strategy creates 1 doc per non-empty message
        msg_docs = harness.chunk_session_messages(
            session_id="sess-001",
            harness="codex",
            messages=messages,
            domain="funes-memory",
            strategy="message",
        )
        self.assertEqual(len(msg_docs), 6)

    def test_score_predictions_official_parity(self) -> None:
        questions = [
            {"id": "q1", "kind": "verdict", "question": "q1", "gold": [{"session_id": "s1", "message": 3}]},
            {"id": "q2", "kind": "decision", "question": "q2", "gold": [{"session_id": "s2", "message": 7}]},
            {"id": "q3", "kind": "decision", "question": "q3", "gold": [{"session_id": "s3", "message": 1}]},
        ]
        hit_lines = [
            # rank 0 -> hit@1, hit@5, found@8, RR=1.0
            {"id": "q1", "hits": [[{"session_id": "s1", "message": 2}, {"session_id": "s1", "message": 3}]], "chars": 1000},
            # rank 5 -> not hit@5, yes found@8, RR=1/6
            {
                "id": "q2",
                "hits": [
                    [{"session_id": "s1", "message": 0}],
                    [{"session_id": "s1", "message": 1}],
                    [{"session_id": "s1", "message": 2}],
                    [{"session_id": "s1", "message": 4}],
                    [{"session_id": "s1", "message": 5}],
                    [{"session_id": "s2", "message": 7}],
                ],
                "chars": 2000,
            },
            # not found -> RR=0.0
            {"id": "q3", "hits": [[{"session_id": "s1", "message": 0}]], "chars": 3000},
        ]

        res = harness.score_predictions(
            questions=questions,
            hit_lines=hit_lines,
            latencies_ms=[1.0, 2.0, 3.0],
            allowed_sessions={"s1", "s2", "s3"},
        )
        self.assertEqual(res["questions"], 3)
        self.assertEqual(res["hit@1"], 1)
        self.assertEqual(res["hit@5"], 1)
        self.assertEqual(res["found@8"], 2)
        expected_mrr = (1.0 + (1.0 / 6.0) + 0.0) / 3.0
        self.assertAlmostEqual(res["mrr"], round(expected_mrr, 4), places=4)
        self.assertEqual(res["reply_chars_p50"], 2000.0)
        self.assertEqual(res["by_kind"]["decision"]["found@8"], 1)
        self.assertEqual(res["by_kind"]["verdict"]["hit@1"], 1)

        # Cross-check against cached official score.py if present
        official_score_py = harness.DEFAULT_CACHE_DIR / "score.py"
        if official_score_py.exists():
            spec = importlib.util.spec_from_file_location("official_score", official_score_py)
            assert spec is not None and spec.loader is not None
            official = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(official)
            for q, h in zip(questions, hit_lines):
                self.assertEqual(
                    harness.compute_rank(h["hits"], q["gold"]),
                    official.rank(h["hits"], q["gold"]),
                )

    def test_score_predictions_rejects_outside_session(self) -> None:
        questions = [{"id": "q1", "kind": "verdict", "question": "q1", "gold": [{"session_id": "s1", "message": 0}]}]
        hit_lines = [{"id": "q1", "hits": [[{"session_id": "rogue-session", "message": 0}]], "chars": 50}]
        with self.assertRaises(ValueError):
            harness.score_predictions(questions, hit_lines, allowed_sessions={"s1"})

    def test_persistent_mcp_client_end_to_end_with_mock_server(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            mock_bin = tmp_path / "mock-cortex-md"
            mock_bin.write_text(MOCK_MCP_SERVER_SCRIPT, encoding="utf-8")
            mock_bin.chmod(mock_bin.stat().st_mode | stat.S_IXUSR)

            sessions = [
                (
                    "sess-en-1",
                    "claude_code",
                    [
                        {"role": "user", "content": "Why did sqlite WAL checkpoint stall under load?"},
                        {"role": "assistant", "content": "Because a long-lived reader transaction pinned the WAL frame."},
                    ],
                ),
                (
                    "sess-en-2",
                    "codex",
                    [
                        {"role": "user", "content": "What flag enabled AVX2 in the matrix kernel?"},
                        {"role": "assistant", "content": "We enabled -C target-feature=+avx2 in Cargo config."},
                    ],
                ),
            ]
            work_dir = tmp_path / "work"
            doc_to_refs, stats = harness.materialize_set_corpus(
                work_dir=work_dir,
                set_name="funes-memory",
                sessions=sessions,
                strategy="exchange",
            )
            self.assertEqual(stats["sessions"], 2)
            self.assertEqual(stats["docs"], 2)

            sync_secs = harness.run_cortex_sync(mock_bin, work_dir)
            self.assertGreaterEqual(sync_secs, 0.0)

            questions = [
                {
                    "id": "q1",
                    "kind": "investigation",
                    "question": "sqlite WAL checkpoint stall",
                    "gold": [{"session_id": "sess-en-1", "message": 1}],
                },
                {
                    "id": "q2",
                    "kind": "decision",
                    "question": "AVX2 matrix kernel flag",
                    "gold": [{"session_id": "sess-en-2", "message": 1}],
                },
            ]

            hits_out = tmp_path / "hits.jsonl"
            with harness.CortexMcpClient(mock_bin, work_dir) as client:
                metrics = harness.evaluate_set(
                    set_name="funes-memory",
                    questions=questions,
                    allowed_sessions={"sess-en-1", "sess-en-2"},
                    doc_to_refs=doc_to_refs,
                    recall_fn=client.recall,
                    max_tokens=1600,
                    sample_rss_fn=client.sample_rss_mib,
                    hits_out_path=hits_out,
                )
                rss = client.peak_rss_mib

            self.assertEqual(metrics["hit@1"], 2)
            self.assertEqual(metrics["found@8"], 2)
            self.assertAlmostEqual(metrics["mrr"], 1.0, places=4)
            self.assertTrue(hits_out.exists())
            self.assertEqual(len(harness.read_jsonl(hits_out)), 2)
            if sys.platform.startswith("linux"):
                self.assertIsNotNone(rss)
                self.assertGreater(rss, 0.0)

    def test_local_bm25_ablation_en_and_zh(self) -> None:
        sessions = [
            (
                "s-zh",
                "pi",
                [
                    {"role": "user", "content": "默认输出时怎么显示 thinking 内容？"},
                    {"role": "assistant", "content": "默认折叠 thinking 内容，需要参数才展开。"},
                ],
            ),
            (
                "s-en",
                "codex",
                [
                    {"role": "user", "content": "Benchmark latency for FTS5 BM25"},
                    {"role": "assistant", "content": "Median latency is 0.8ms per query."},
                ],
            ),
        ]
        bm = harness.LocalBm25Baseline()
        bm.index_sessions(sessions)
        hits_zh, chars_zh = bm.query("默认折叠 thinking 内容", k=8)
        bm.close()
        self.assertTrue(len(hits_zh) >= 1)
        self.assertEqual(hits_zh[0][0]["session_id"], "s-zh")
        self.assertGreater(chars_zh, 0)

    def test_default_reports_output_helper(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            reports_dir = Path(tmp) / "reports"
            json_path, md_path = harness.resolve_default_report_paths(
                reports_dir=reports_dir,
                label="v0.3.0 Local Eval",
                date_str="2026-12-11",
            )
            self.assertEqual(json_path.name, "2026-12-11-v0.3.0-local-eval.json")
            self.assertEqual(md_path.name, "2026-12-11-v0.3.0-local-eval.md")
            self.assertEqual(json_path.parent, reports_dir.resolve())

            sample_report = {
                "benchmark": "huggingface/recall-eval",
                "cortex_bin": "/home/secret/path/to/cortex-md",
                "mode": "mcp",
                "sets": ["sharegpt-en"],
                "runs": {},
            }
            out_json, out_md = harness.write_report_files(
                report=sample_report,
                markdown_sections=["### Sample Summary\n\n| set | found@8 |\n|---|---:|\n| sharegpt-en | 90 |\n"],
                output=None,
                reports_dir=reports_dir,
                label="v0.3.0-smoke",
                date_str="2026-12-11",
            )
            self.assertTrue(out_json.exists())
            self.assertTrue(out_md.exists())
            self.assertEqual(out_json.name, "2026-12-11-v0.3.0-smoke.json")
            self.assertEqual(out_md.name, "2026-12-11-v0.3.0-smoke.md")

            loaded = json.loads(out_json.read_text(encoding="utf-8"))
            self.assertEqual(loaded["cortex_bin"], "cortex-md")
            md_text = out_md.read_text(encoding="utf-8")
            self.assertIn("2026-12-11-v0.3.0-smoke", md_text)
            self.assertIn("sharegpt-en", md_text)


if __name__ == "__main__":
    unittest.main()
