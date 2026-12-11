#!/usr/bin/env python3
"""Unit tests for scripts/update-changelog.py."""

from __future__ import annotations

import importlib.util
import tempfile
import unittest
from pathlib import Path

SCRIPT_PATH = Path(__file__).resolve().parent / "update-changelog.py"
spec = importlib.util.spec_from_file_location("update_changelog", SCRIPT_PATH)
assert spec and spec.loader
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class UpdateChangelogTests(unittest.TestCase):
    def test_consumes_fragments_preserves_readme_and_inserts_section(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cl_dir = root / "changelog.d"
            cl_dir.mkdir()
            (cl_dir / "README.md").write_text("# Docs\n", encoding="utf-8")
            (cl_dir / "a-feature.md").write_text(
                "### Added\n- Added raw-score min_score gate.\n\n### Fixed\n- Fixed RRF top-1 noise.\n",
                encoding="utf-8",
            )
            (cl_dir / "b-perf.md").write_text(
                "### Performance\n- Fast zero-token exit.\n\n### Added\n- Added reports archive.\n",
                encoding="utf-8",
            )
            (root / "CHANGELOG.md").write_text(
                "# Changelog\n\n## [Unreleased]\n\n## [v0.3.0] - 2026-12-11\n\n### Added\n- Dreaming.\n",
                encoding="utf-8",
            )

            body, consumed = mod.update_changelog(root, "v0.4.0", "2026-12-12", dry_run=False)
            self.assertEqual([p.name for p in consumed], ["a-feature.md", "b-perf.md"])
            self.assertTrue((cl_dir / "README.md").exists())
            self.assertFalse((cl_dir / "a-feature.md").exists())
            self.assertFalse((cl_dir / "b-perf.md").exists())

            self.assertIn("### Added", body)
            self.assertIn("- Added raw-score min_score gate.", body)
            self.assertIn("- Added reports archive.", body)
            self.assertIn("### Fixed", body)
            self.assertIn("### Performance", body)

            updated = (root / "CHANGELOG.md").read_text(encoding="utf-8")
            self.assertIn("## [Unreleased]\n\n## [v0.4.0] - 2026-12-12", updated)
            self.assertLess(updated.index("## [v0.4.0]"), updated.index("## [v0.3.0]"))


if __name__ == "__main__":
    unittest.main()
