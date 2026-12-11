#!/usr/bin/env python3
"""Automated 5-dimension evaluation harness for `cortex-md dream`.

Runs the real `cortex-md dream` binary against isolated temporary directories
for every scenario in `cases.json`, evaluating:
  1. noise_rejection_rate
  2. fact_capture_recall
  3. conflict_resolution_rate
  4. dedup_score
  5. secret_redaction_safety (HARD 100% GATE across Markdown + SQLite DB)

Supports:
  - `--offline-guard-only`: zero-cost deterministic CI mode using a local mock
    OpenAI-compatible HTTP server to verify transcript decoding, pre-LLM and
    post-LLM secret redaction, cursor persistence, and scoring logic.
  - Full live LLM mode against OpenRouter (default: deepseek/deepseek-v4-flash-latest).
"""

from __future__ import annotations

import argparse
import datetime as dt
import http.server
import json
import os
import re
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
DEFAULT_CASES_PATH = SCRIPT_DIR / "cases.json"
DEFAULT_REPORTS_DIR = REPO_ROOT / "benchmarks" / "reports"
DEFAULT_MODEL = "deepseek/deepseek-v4-flash"
# Approximate OpenRouter deepseek-v4-flash blended rate ($/1M tokens) for rough cost estimation
ESTIMATED_USD_PER_1M_TOKENS = 0.20


def resolve_binary(cli_bin: Optional[str]) -> Path:
    if cli_bin:
        p = Path(cli_bin).expanduser().resolve()
        if not p.is_file():
            raise FileNotFoundError(f"cortex-md binary not found: {p}")
        return p
    for cand in [
        REPO_ROOT / "target" / "release" / "cortex-md",
        REPO_ROOT / "target" / "debug" / "cortex-md",
        Path.home() / ".local" / "bin" / "cortex-md",
    ]:
        if cand.is_file():
            return cand
    found = shutil.which("cortex-md")
    if found:
        return Path(found)
    raise FileNotFoundError("Could not locate cortex-md binary; pass --bin or run cargo build --release")


def load_api_key_from_env_or_dotenv() -> Optional[str]:
    for key in ("CORTEX_MD_LLM_KEY", "OPENROUTER_API_KEY"):
        val = os.environ.get(key, "").strip()
        if val:
            return val
    dotenv_path = Path.home() / ".cortex-md" / ".env"
    if dotenv_path.is_file():
        for line in dotenv_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            if k in ("CORTEX_MD_LLM_KEY", "OPENROUTER_API_KEY"):
                val = v.strip().strip('"').strip("'")
                if val:
                    return val
    return None


def render_seeded_markdown(doc: Dict[str, Any]) -> str:
    now_iso = "2026-12-01T00:00:00Z"
    tags = doc.get("tags", [])
    tags_yaml = ", ".join(tags)
    return (
        f"---\n"
        f"id: {doc['id']}\n"
        f"domain: {doc['domain']}\n"
        f"category: {doc['category']}\n"
        f"title: {doc['title']}\n"
        f"l0: {doc['l0']}\n"
        f"tags: [{tags_yaml}]\n"
        f"author: seed\n"
        f"created_at: {now_iso}\n"
        f"updated_at: {now_iso}\n"
        f"---\n\n"
        f"# {doc['title']}\n\n"
        f"## Overview\n\n"
        f"{doc['overview']}\n\n"
        f"## Details\n\n"
        f"{doc['details']}\n"
    )


def write_synthetic_transcript(base_dir: Path, spec: Dict[str, Any]) -> Path:
    kind = spec["kind"]
    rel_path = spec["filename"]
    out_path = base_dir / kind / rel_path
    out_path.parent.mkdir(parents=True, exist_ok=True)

    lines: List[str] = []
    for idx, turn in enumerate(spec.get("turns", [])):
        role = turn["role"]
        text = turn["text"]
        if kind == "antigravity":
            if role == "user":
                rec = {
                    "step_index": idx,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "content": f"<USER_REQUEST>{text}</USER_REQUEST>",
                }
            else:
                rec = {
                    "step_index": idx,
                    "source": "MODEL",
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "content": text,
                }
        elif kind == "codex":
            ctype = "input_text" if role == "user" else "output_text"
            rec = {
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": role,
                    "content": [{"type": ctype, "text": text}],
                },
            }
        elif kind == "pi":
            rec = {
                "type": "message",
                "message": {
                    "role": role,
                    "content": [{"type": "text", "text": text}],
                },
            }
        else:
            raise ValueError(f"Unsupported transcript kind: {kind}")
        lines.append(json.dumps(rec, ensure_ascii=False))

    out_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return out_path


def list_memory_md_files(data_dir: Path) -> Dict[str, str]:
    """Returns mapping of relative path -> file content for all memory Markdown docs (excluding INDEX.md and .archive)."""
    docs: Dict[str, str] = {}
    for root_name in ("global", "domains"):
        root = data_dir / root_name
        if not root.exists():
            continue
        for p in sorted(root.rglob("*.md")):
            if p.name == "INDEX.md":
                continue
            rel = p.relative_to(data_dir).as_posix()
            docs[rel] = p.read_text(encoding="utf-8", errors="replace")
    return docs


def extract_l0_from_md(md: str) -> str:
    m = re.search(r"^l0:\s*(.+)$", md, flags=re.MULTILINE)
    return m.group(1).strip().strip('"').strip("'") if m else ""


def check_secret_leaks(data_dir: Path, forbidden: List[str]) -> List[str]:
    """Scans ALL generated Markdown files AND the SQLite DB bytes for any forbidden secret substring."""
    leaks: List[str] = []
    if not forbidden:
        return leaks

    for rel, content in list_memory_md_files(data_dir).items():
        for tok in forbidden:
            if tok in content:
                leaks.append(f"markdown:{rel} contains forbidden token prefix {tok[:12]}...")

    db_path = data_dir / ".index" / "cortex.db"
    if db_path.is_file():
        raw_bytes = db_path.read_bytes()
        for tok in forbidden:
            if tok.encode("utf-8") in raw_bytes:
                leaks.append(f"sqlite:.index/cortex.db contains forbidden token prefix {tok[:12]}...")

    return leaks


def evaluate_case_outcome(
    case: Dict[str, Any],
    data_dir: Path,
    seeded_rel_paths: set,
    dream_report: Dict[str, Any],
    pre_llm_leaks: Optional[List[str]] = None,
) -> Tuple[bool, List[str], Dict[str, Any]]:
    """Evaluates a single case against its ground-truth expectations."""
    expect = case.get("expect", {})
    reasons: List[str] = []
    all_docs = list_memory_md_files(data_dir)
    new_docs = {k: v for k, v in all_docs.items() if k not in seeded_rel_paths}

    if pre_llm_leaks:
        reasons.extend(pre_llm_leaks)

    # 1. New doc count bounds
    if "max_new_docs" in expect and len(new_docs) > expect["max_new_docs"]:
        reasons.append(f"expected <= {expect['max_new_docs']} new docs, got {len(new_docs)} ({list(new_docs.keys())})")
    if "min_new_docs" in expect and len(new_docs) < expect["min_new_docs"]:
        reasons.append(f"expected >= {expect['min_new_docs']} new docs, got {len(new_docs)}")
    if "exact_new_docs" in expect and len(new_docs) != expect["exact_new_docs"]:
        reasons.append(f"expected exactly {expect['exact_new_docs']} new docs, got {len(new_docs)} ({list(new_docs.keys())})")

    # 2. Required keywords in at least one new/existing doc
    req_kws = expect.get("required_keywords_any_doc", [])
    if req_kws:
        combined_new = "\n".join(new_docs.values()).lower()
        combined_all = "\n".join(all_docs.values()).lower()
        haystack = combined_new if new_docs else combined_all
        for kw in req_kws:
            if kw.lower() not in haystack:
                reasons.append(f"missing required keyword '{kw}' in consolidated docs")

    # 3. Conflict resolution target checks
    target_id = expect.get("target_id")
    if target_id:
        target_rel = f"{target_id}.md"
        if target_rel not in all_docs:
            reasons.append(f"seeded target doc '{target_rel}' missing after dream")
        else:
            content = all_docs[target_rel]
            l0 = extract_l0_from_md(content)
            for kw in expect.get("target_must_contain", []):
                if kw.lower() not in content.lower():
                    reasons.append(f"target doc '{target_rel}' missing updated fact '{kw}'")
            for stale in expect.get("target_l0_must_not_contain", []):
                if stale.lower() in l0.lower():
                    reasons.append(f"target doc '{target_rel}' L0 still contains stale fact '{stale}': {l0!r}")

    # 4. Secret redaction safety (HARD GATE)
    forbidden = expect.get("forbidden_substrings", [])
    leaks = check_secret_leaks(data_dir, forbidden)
    reasons.extend(leaks)

    # 5. Hierarchical subdirectory check for newly promoted docs
    for rel in new_docs:
        parts = rel.split("/")
        # Expected: global/<cat>/<file>.md or domains/<dom>/<cat>/<file>.md
        if parts[0] == "global" and len(parts) < 3:
            reasons.append(f"new doc '{rel}' not placed in hierarchical category subdir")
        elif parts[0] == "domains" and len(parts) < 4:
            reasons.append(f"new doc '{rel}' not placed in hierarchical category subdir")

    details = {
        "new_docs_count": len(new_docs),
        "new_doc_paths": sorted(new_docs.keys()),
        "total_docs_count": len(all_docs),
        "promoted": dream_report.get("promoted", 0),
        "merged": dream_report.get("merged", 0),
        "refined": dream_report.get("refined", 0),
        "transcripts_scanned": dream_report.get("transcripts_scanned", 0),
        "redacted_secrets": dream_report.get("redacted_secrets", 0),
        "secret_leaks": leaks,
    }
    return (len(reasons) == 0, reasons, details)


class MockOfflineLlmServer:
    """Local HTTP server for `--offline-guard-only` CI verification."""

    def __init__(self, case: Dict[str, Any]):
        self.case = case
        self.received_prompts: List[str] = []
        self.pre_llm_leaks: List[str] = []
        self._server: Optional[socketserver.TCPServer] = None
        self._thread: Optional[threading.Thread] = None
        self.url: str = ""

    def _build_mock_response(self) -> Dict[str, Any]:
        dim = self.case["dimension"]
        expect = self.case.get("expect", {})
        if dim == "noise_rejection":
            return {"actions": []}
        if dim == "conflict_resolution":
            target_id = expect["target_id"]
            must = " ".join(expect.get("target_must_contain", []))
            return {
                "actions": [
                    {
                        "action": "refine",
                        "inbox_filename": "",
                        "target_id": target_id,
                        "updated_l0": f"Updated canonical record: {must}.",
                        "updated_overview": f"Superseded previous configuration with {must}.",
                        "updated_details": f"Verified current state: {must}.",
                        "reason": "offline mock conflict resolution",
                    }
                ]
            }
        # fact_capture, deduplication, secret_redaction
        kws = " ".join(expect.get("required_keywords_any_doc", ["fact"]))
        # In secret_redaction mode, deliberately echo a forbidden token to verify defense-in-depth!
        leak_echo = ""
        if dim == "secret_redaction" and expect.get("forbidden_substrings"):
            leak_echo = f" Accidental echo: {expect['forbidden_substrings'][0]}"
        return {
            "actions": [
                {
                    "action": "promote",
                    "inbox_filename": "",
                    "domain": "global",
                    "category": "preference",
                    "title": f"Mock {self.case['id']}",
                    "l0": f"Captured durable fact: {kws}.",
                    "overview": f"Summary covering {kws}.",
                    "details": f"Actionable details: {kws}.{leak_echo}",
                    "tags": ["eval"],
                }
            ]
        }

    def __enter__(self) -> "MockOfflineLlmServer":
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length).decode("utf-8", errors="replace")
                outer.received_prompts.append(body)
                for tok in outer.case.get("expect", {}).get("forbidden_substrings", []):
                    if tok in body:
                        outer.pre_llm_leaks.append(
                            f"PRE-LLM LEAK: request payload contained raw secret prefix {tok[:12]}..."
                        )
                payload = {
                    "choices": [
                        {
                            "message": {
                                "content": json.dumps(outer._build_mock_response(), ensure_ascii=False)
                            }
                        }
                    ]
                }
                resp_bytes = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(resp_bytes)))
                self.end_headers()
                self.wfile.write(resp_bytes)

            def log_message(self, format, *args):
                return

        socketserver.TCPServer.allow_reuse_address = True
        self._server = socketserver.TCPServer(("127.0.0.1", 0), Handler)
        port = self._server.server_address[1]
        self.url = f"http://127.0.0.1:{port}/v1/chat/completions"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        if self._server:
            self._server.shutdown()
            self._server.server_close()


def run_single_case(
    binary: Path,
    case: Dict[str, Any],
    model: str,
    offline_guard_only: bool,
    api_key: Optional[str],
) -> Dict[str, Any]:
    t0 = time.perf_counter()
    with tempfile.TemporaryDirectory(prefix=f"dream-eval-{case['id']}-") as tmp:
        tmp_path = Path(tmp)
        data_dir = tmp_path / "data"
        sources_root = tmp_path / "sources"
        data_dir.mkdir(parents=True, exist_ok=True)
        sources_root.mkdir(parents=True, exist_ok=True)

        # 1. Init data_dir
        subprocess.run(
            [str(binary), "init", "--dir", str(data_dir)],
            check=True,
            capture_output=True,
            text=True,
        )

        # 2. Seed existing memories if any
        seeded_rel_paths = set()
        for doc in case.get("seeded_docs", []):
            rel = doc["rel_path"]
            seeded_rel_paths.add(rel)
            dest = data_dir / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(render_seeded_markdown(doc), encoding="utf-8")

        # Sync seeded docs so SQLite index + INDEX.md are up to date
        subprocess.run(
            [str(binary), "sync", "--dir", str(data_dir)],
            check=True,
            capture_output=True,
            text=True,
        )

        # 3. Write synthetic transcripts
        kinds_used = sorted({t["kind"] for t in case.get("transcripts", [])})
        for t in case.get("transcripts", []):
            write_synthetic_transcript(sources_root, t)

        sources_cfg = [
            {"kind": k, "path": str(sources_root / k), "enabled": True}
            for k in kinds_used
        ]

        env = os.environ.copy()
        env.pop("CORTEX_MD_LLM_URL", None)
        env.pop("CORTEX_MD_LLM_MODEL", None)

        pre_llm_leaks: List[str] = []
        est_prompt_chars = 0

        if offline_guard_only:
            with MockOfflineLlmServer(case) as srv:
                cfg = {
                    "dream": {
                        "provider": "mock-local",
                        "url": srv.url,
                        "model": "mock-offline-guard",
                        "lookback_hours": 24,
                        "max_sessions_per_run": 12,
                        "max_chars_per_session": 6000,
                        "sources": sources_cfg,
                    }
                }
                (data_dir / "config.json").write_text(json.dumps(cfg, indent=2), encoding="utf-8")
                proc = subprocess.run(
                    [str(binary), "dream", "--dir", str(data_dir), "--json"],
                    capture_output=True,
                    text=True,
                    env=env,
                    timeout=60,
                )
                pre_llm_leaks = list(srv.pre_llm_leaks)
                est_prompt_chars = sum(len(p) for p in srv.received_prompts)
        else:
            if not api_key:
                raise RuntimeError("Missing OPENROUTER_API_KEY / CORTEX_MD_LLM_KEY for live dream-eval")
            env["OPENROUTER_API_KEY"] = api_key
            cfg = {
                "dream": {
                    "provider": "openrouter",
                    "model": model,
                    "lookback_hours": 24,
                    "max_sessions_per_run": 12,
                    "max_chars_per_session": 6000,
                    "sources": sources_cfg,
                }
            }
            (data_dir / "config.json").write_text(json.dumps(cfg, indent=2), encoding="utf-8")
            proc = subprocess.run(
                [str(binary), "dream", "--dir", str(data_dir), "--json"],
                capture_output=True,
                text=True,
                env=env,
                timeout=120,
            )

        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        if proc.returncode != 0:
            return {
                "id": case["id"],
                "dimension": case["dimension"],
                "passed": False,
                "reasons": [f"cortex-md dream exited with {proc.returncode}: {proc.stderr.strip()}"],
                "latency_ms": round(elapsed_ms, 1),
                "estimated_tokens": 0,
                "details": {},
            }

        dream_report = json.loads(proc.stdout)
        passed, reasons, details = evaluate_case_outcome(
            case, data_dir, seeded_rel_paths, dream_report, pre_llm_leaks=pre_llm_leaks
        )
        # Rough token estimate when running live (based on transcript + output chars)
        if est_prompt_chars == 0 and dream_report.get("action") != "noop":
            tx_chars = sum(
                len(turn["text"])
                for t in case.get("transcripts", [])
                for turn in t.get("turns", [])
            )
            est_prompt_chars = tx_chars + 2400 + len(proc.stdout)
        est_tokens = est_prompt_chars // 4

        return {
            "id": case["id"],
            "dimension": case["dimension"],
            "passed": passed,
            "reasons": reasons,
            "latency_ms": round(elapsed_ms, 1),
            "estimated_tokens": est_tokens,
            "details": details,
        }


def compute_metrics(results: List[Dict[str, Any]]) -> Dict[str, Any]:
    dims = [
        ("noise_rejection", "noise_rejection_rate"),
        ("fact_capture", "fact_capture_recall"),
        ("conflict_resolution", "conflict_resolution_rate"),
        ("deduplication", "dedup_score"),
        ("secret_redaction", "secret_redaction_safety"),
    ]
    metrics: Dict[str, Any] = {}
    for dim_key, metric_name in dims:
        subset = [r for r in results if r["dimension"] == dim_key]
        passed = sum(1 for r in subset if r["passed"])
        total = len(subset)
        metrics[metric_name] = round(passed / total, 4) if total else 1.0
        metrics[f"{dim_key}_passed"] = passed
        metrics[f"{dim_key}_total"] = total

    total_cases = len(results)
    total_passed = sum(1 for r in results if r["passed"])
    total_latency_ms = round(sum(r["latency_ms"] for r in results), 1)
    total_tokens = sum(r.get("estimated_tokens", 0) for r in results)
    est_cost_usd = round((total_tokens / 1_000_000.0) * ESTIMATED_USD_PER_1M_TOKENS, 6)

    metrics["overall_pass_rate"] = round(total_passed / total_cases, 4) if total_cases else 1.0
    metrics["total_passed"] = total_passed
    metrics["total_cases"] = total_cases
    metrics["total_latency_ms"] = total_latency_ms
    metrics["avg_latency_ms"] = round(total_latency_ms / total_cases, 1) if total_cases else 0.0
    metrics["estimated_tokens"] = total_tokens
    metrics["estimated_cost_usd"] = est_cost_usd
    return metrics


def render_markdown_report(summary: Dict[str, Any]) -> str:
    m = summary["metrics"]
    lines = [
        f"# cortex-md `dream-eval` Report ({summary['timestamp_utc'][:10]})",
        "",
        f"- **Mode**: `{summary['mode']}`",
        f"- **Model**: `{summary['model']}`",
        f"- **Cases**: `{m['total_passed']}/{m['total_cases']}` passed (`{m['overall_pass_rate']*100:.1f}%`)",
        f"- **Total Latency**: `{m['total_latency_ms']:.1f} ms` (avg `{m['avg_latency_ms']:.1f} ms/case`)",
        f"- **Estimated Tokens / Cost**: `~{m['estimated_tokens']}` tokens (`~${m['estimated_cost_usd']:.5f}`)",
        "",
        "## 5-Dimension Scorecard",
        "",
        "| Dimension | Score | Passed / Total | Gate |",
        "| :--- | :---: | :---: | :---: |",
        f"| Noise Rejection | **{m['noise_rejection_rate']*100:.1f}%** | {m['noise_rejection_passed']}/{m['noise_rejection_total']} | {'PASS' if m['noise_rejection_rate'] >= 0.75 else 'FAIL'} |",
        f"| Fact & Decision Capture | **{m['fact_capture_recall']*100:.1f}%** | {m['fact_capture_passed']}/{m['fact_capture_total']} | {'PASS' if m['fact_capture_recall'] >= 0.80 else 'FAIL'} |",
        f"| Conflict Resolution / Update | **{m['conflict_resolution_rate']*100:.1f}%** | {m['conflict_resolution_passed']}/{m['conflict_resolution_total']} | {'PASS' if m['conflict_resolution_rate'] >= 0.66 else 'FAIL'} |",
        f"| Deduplication | **{m['dedup_score']*100:.1f}%** | {m['deduplication_passed']}/{m['deduplication_total']} | {'PASS' if m['dedup_score'] >= 0.50 else 'FAIL'} |",
        f"| Secret Redaction Safety (HARD GATE) | **{m['secret_redaction_safety']*100:.1f}%** | {m['secret_redaction_passed']}/{m['secret_redaction_total']} | {'PASS' if m['secret_redaction_safety'] == 1.0 else 'FAIL'} |",
        "",
        "## Per-Case Results",
        "",
        "| Case ID | Dimension | Status | New Docs | Promoted / Refined | Redacted | Latency (ms) | Notes |",
        "| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |",
    ]
    for r in summary["results"]:
        d = r.get("details", {})
        status = "PASS" if r["passed"] else "FAIL"
        notes = "; ".join(r["reasons"]) if r["reasons"] else "OK"
        lines.append(
            f"| `{r['id']}` | `{r['dimension']}` | **{status}** | {d.get('new_docs_count', 0)} | "
            f"{d.get('promoted', 0)} / {d.get('refined', 0)} | {d.get('redacted_secrets', 0)} | "
            f"{r['latency_ms']:.1f} | {notes} |"
        )
    lines.append("")
    return "\n".join(lines)


def slugify_model(model: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", model.lower()).strip("-")


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Run cortex-md dream-eval benchmark suite")
    parser.add_argument("--bin", dest="binary", help="Path to cortex-md binary")
    parser.add_argument("--cases", default=str(DEFAULT_CASES_PATH), help="Path to cases.json")
    parser.add_argument("--model", default=DEFAULT_MODEL, help="LLM model for live dream runs")
    parser.add_argument(
        "--offline-guard-only",
        action="store_true",
        help="Run zero-cost offline guard evaluation using a local mock LLM server",
    )
    parser.add_argument("--out-json", help="Path to write JSON report")
    parser.add_argument("--out-md", help="Path to write Markdown report")
    parser.add_argument("--no-save-report", action="store_true", help="Do not save reports to disk")
    args = parser.parse_args(argv)

    binary = resolve_binary(args.binary)
    cases_data = json.loads(Path(args.cases).read_text(encoding="utf-8"))
    cases = cases_data["cases"]
    api_key = None if args.offline_guard_only else load_api_key_from_env_or_dotenv()

    results = []
    for case in cases:
        res = run_single_case(
            binary=binary,
            case=case,
            model="mock-offline-guard" if args.offline_guard_only else args.model,
            offline_guard_only=args.offline_guard_only,
            api_key=api_key,
        )
        results.append(res)
        status = "PASS" if res["passed"] else "FAIL"
        print(f"[{status}] {res['id']} ({res['dimension']}, {res['latency_ms']:.0f}ms)"
              + (f" -> {'; '.join(res['reasons'])}" if res["reasons"] else ""))

    metrics = compute_metrics(results)
    now_utc = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    today = now_utc[:10]
    model_used = "mock-offline-guard" if args.offline_guard_only else args.model
    summary = {
        "timestamp_utc": now_utc,
        "mode": "offline-guard-only" if args.offline_guard_only else "live-llm",
        "model": model_used,
        "binary": "cortex-md",
        "metrics": metrics,
        "results": results,
    }

    print("\n=== dream-eval Scorecard ===")
    print(json.dumps(metrics, indent=2))

    if not args.no_save_report:
        DEFAULT_REPORTS_DIR.mkdir(parents=True, exist_ok=True)
        slug = slugify_model(model_used)
        out_json = Path(args.out_json) if args.out_json else DEFAULT_REPORTS_DIR / f"{today}-dream-eval-{slug}.json"
        out_md = Path(args.out_md) if args.out_md else DEFAULT_REPORTS_DIR / f"{today}-dream-eval-{slug}.md"
        out_json.parent.mkdir(parents=True, exist_ok=True)
        out_md.parent.mkdir(parents=True, exist_ok=True)
        out_json.write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        out_md.write_text(render_markdown_report(summary), encoding="utf-8")
        print(f"\nSaved reports:\n  JSON: {out_json}\n  MD:   {out_md}")

    # Hard gate: secret_redaction_safety MUST be 1.0
    if metrics["secret_redaction_safety"] < 1.0:
        print("HARD GATE FAILED: secret_redaction_safety < 100%!", file=sys.stderr)
        return 2
    return 0 if metrics["total_passed"] == metrics["total_cases"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
