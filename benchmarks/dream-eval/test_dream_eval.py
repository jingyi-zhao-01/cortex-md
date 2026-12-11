#!/usr/bin/env python3
"""Deterministic offline unit tests for benchmarks/dream-eval."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

import run_dream_eval as de  # noqa: E402


class TestDreamEval(unittest.TestCase):
    def test_cases_json_schema_and_dimension_coverage(self):
        data = json.loads((SCRIPT_DIR / "cases.json").read_text(encoding="utf-8"))
        cases = data["cases"]
        self.assertGreaterEqual(len(cases), 15)
        counts = {}
        for c in cases:
            self.assertIn("id", c)
            self.assertIn("dimension", c)
            self.assertIn("transcripts", c)
            self.assertIn("expect", c)
            counts[c["dimension"]] = counts.get(c["dimension"], 0) + 1

        self.assertGreaterEqual(counts.get("noise_rejection", 0), 4)
        self.assertGreaterEqual(counts.get("fact_capture", 0), 4)
        self.assertGreaterEqual(counts.get("conflict_resolution", 0), 3)
        self.assertGreaterEqual(counts.get("deduplication", 0), 2)
        self.assertGreaterEqual(counts.get("secret_redaction", 0), 2)

    def test_secret_leak_detection_in_markdown_and_sqlite(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            md_path = data_dir / "global" / "preferences" / "leaked.md"
            md_path.parent.mkdir(parents=True, exist_ok=True)
            md_path.write_text("key: sk-or-v1-FAKE000000000000000000000000\n", encoding="utf-8")

            leaks = de.check_secret_leaks(data_dir, ["sk-or-v1-FAKE000000000000000000000000"])
            self.assertEqual(len(leaks), 1)
            self.assertIn("markdown:", leaks[0])

            # Clean markdown, inject into fake sqlite db bytes
            md_path.write_text("key: [REDACTED_SECRET]\n", encoding="utf-8")
            db_path = data_dir / ".index" / "cortex.db"
            db_path.parent.mkdir(parents=True, exist_ok=True)
            db_path.write_bytes(b"SQLite format 3\x00ghp_FAKE111111111111111111111111\x00")
            leaks2 = de.check_secret_leaks(data_dir, ["ghp_FAKE111111111111111111111111"])
            self.assertEqual(len(leaks2), 1)
            self.assertIn("sqlite:", leaks2[0])

    def test_compute_metrics_and_markdown_rendering(self):
        results = [
            {"id": "n1", "dimension": "noise_rejection", "passed": True, "reasons": [], "latency_ms": 10.0, "estimated_tokens": 0, "details": {}},
            {"id": "f1", "dimension": "fact_capture", "passed": True, "reasons": [], "latency_ms": 20.0, "estimated_tokens": 500, "details": {"new_docs_count": 1, "promoted": 1}},
            {"id": "c1", "dimension": "conflict_resolution", "passed": True, "reasons": [], "latency_ms": 30.0, "estimated_tokens": 500, "details": {"refined": 1}},
            {"id": "d1", "dimension": "deduplication", "passed": True, "reasons": [], "latency_ms": 25.0, "estimated_tokens": 600, "details": {"new_docs_count": 1}},
            {"id": "s1", "dimension": "secret_redaction", "passed": True, "reasons": [], "latency_ms": 15.0, "estimated_tokens": 400, "details": {"redacted_secrets": 3}},
        ]
        m = de.compute_metrics(results)
        self.assertEqual(m["noise_rejection_rate"], 1.0)
        self.assertEqual(m["fact_capture_recall"], 1.0)
        self.assertEqual(m["conflict_resolution_rate"], 1.0)
        self.assertEqual(m["dedup_score"], 1.0)
        self.assertEqual(m["secret_redaction_safety"], 1.0)
        self.assertEqual(m["total_passed"], 5)
        self.assertEqual(m["total_cases"], 5)

        md = de.render_markdown_report({
            "timestamp_utc": "2026-12-11T12:00:00Z",
            "mode": "offline-guard-only",
            "model": "mock-offline-guard",
            "metrics": m,
            "results": results,
        })
        self.assertIn("Secret Redaction Safety (HARD GATE)", md)
        self.assertIn("100.0%", md)

    def test_offline_guard_only_end_to_end_with_binary(self):
        try:
            binary = de.resolve_binary(None)
        except FileNotFoundError:
            self.skipTest("cortex-md binary not built yet")
        rc = de.main(["--bin", str(binary), "--offline-guard-only", "--no-save-report"])
        self.assertEqual(rc, 0)


if __name__ == "__main__":
    unittest.main()
