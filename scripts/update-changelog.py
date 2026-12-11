#!/usr/bin/env python3
"""Update CHANGELOG.md from changelog.d/*.md fragments (or git Conventional Commits).

Usage:
    python3 scripts/update-changelog.py --version v0.4.0 [--date YYYY-MM-DD] [--release-notes-out FILE]
"""

from __future__ import annotations

import argparse
import collections
import re
import subprocess
import sys
from datetime import date
from pathlib import Path

SECTION_ORDER = [
    "Added",
    "Changed",
    "Deprecated",
    "Removed",
    "Fixed",
    "Security",
    "Performance",
]

COMMIT_TYPE_TO_SECTION = {
    "feat": "Added",
    "fix": "Fixed",
    "perf": "Performance",
    "refactor": "Changed",
    "docs": "Changed",
    "chore": "Changed",
    "build": "Changed",
    "ci": "Changed",
    "revert": "Fixed",
}

HEADING_RE = re.compile(r"^###\s+(.+?)\s*$")
CONVENTIONAL_RE = re.compile(r"^([a-zA-Z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$")


def parse_fragment(text: str) -> dict[str, list[str]]:
    """Parse a changelog.d Markdown fragment into `{section: [bullet_lines]}`."""
    sections: dict[str, list[str]] = collections.defaultdict(list)
    current = "Changed"
    for raw_line in text.splitlines():
        line = raw_line.rstrip()
        m = HEADING_RE.match(line)
        if m:
            heading = m.group(1).strip()
            # Match canonical casing if known
            matched = next((s for s in SECTION_ORDER if s.lower() == heading.lower()), heading)
            current = matched
            continue
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith(("- ", "* ")):
            sections[current].append(f"- {stripped[2:].strip()}")
        elif sections[current]:
            # Continuation line of previous bullet
            sections[current][-1] = f"{sections[current][-1]} {stripped}"
        else:
            sections[current].append(f"- {stripped}")
    return dict(sections)


def collect_fragments(changelog_dir: Path) -> tuple[dict[str, list[str]], list[Path]]:
    """Collect and merge all non-README *.md fragments in changelog.d/."""
    merged: dict[str, list[str]] = collections.defaultdict(list)
    consumed: list[Path] = []
    if not changelog_dir.is_dir():
        return {}, []
    for path in sorted(changelog_dir.glob("*.md")):
        if path.name.lower() == "readme.md":
            continue
        parsed = parse_fragment(path.read_text(encoding="utf-8"))
        for sec, bullets in parsed.items():
            merged[sec].extend(bullets)
        consumed.append(path)
    return dict(merged), consumed


def collect_git_commits(repo_root: Path, current_version: str) -> dict[str, list[str]]:
    """Fallback: derive changelog sections from git log since the previous tag."""
    try:
        tags_raw = subprocess.check_output(
            ["git", "tag", "--sort=-v:refname"],
            cwd=repo_root,
            text=True,
            stderr=subprocess.DEVNULL,
        )
        tags = [t.strip() for t in tags_raw.splitlines() if t.strip()]
    except (subprocess.CalledProcessError, FileNotFoundError):
        tags = []

    prev_tag = next((t for t in tags if t != current_version), None)
    rev_range = f"{prev_tag}..HEAD" if prev_tag else "HEAD"
    try:
        log_raw = subprocess.check_output(
            ["git", "log", rev_range, "--pretty=format:%s"],
            cwd=repo_root,
            text=True,
            stderr=subprocess.DEVNULL,
        )
    except (subprocess.CalledProcessError, FileNotFoundError):
        return {}

    sections: dict[str, list[str]] = collections.defaultdict(list)
    for subject in log_raw.splitlines():
        subj = subject.strip()
        if not subj or subj.startswith("chore(release):") or "[skip ci]" in subj:
            continue
        m = CONVENTIONAL_RE.match(subj)
        if m:
            ctype, scope, breaking, desc = m.group(1).lower(), m.group(2), m.group(3), m.group(4).strip()
            sec = COMMIT_TYPE_TO_SECTION.get(ctype, "Changed")
            prefix = f"**{scope}**: " if scope else ""
            bang = " (BREAKING)" if breaking else ""
            sections[sec].append(f"- {prefix}{desc}{bang}")
        else:
            sections["Changed"].append(f"- {subj}")
    return dict(sections)


def render_release_body(sections: dict[str, list[str]]) -> str:
    """Render merged sections in canonical Keep a Changelog order."""
    ordered_keys = [s for s in SECTION_ORDER if sections.get(s)]
    for k in sorted(sections.keys()):
        if k not in ordered_keys and sections.get(k):
            ordered_keys.append(k)

    if not ordered_keys:
        return "### Changed\n- Maintenance release.\n"

    chunks: list[str] = []
    for key in ordered_keys:
        bullets = sections[key]
        chunks.append(f"### {key}\n" + "\n".join(bullets))
    return "\n\n".join(chunks) + "\n"


def insert_into_changelog(changelog_path: Path, version: str, release_date: str, body: str) -> str:
    """Insert `## [<version>] - <release_date>` right after `## [Unreleased]` in CHANGELOG.md."""
    header = f"## [{version}] - {release_date}"
    new_block = f"{header}\n\n{body.strip()}\n"

    if changelog_path.exists():
        existing = changelog_path.read_text(encoding="utf-8")
    else:
        existing = "# Changelog\n\n## [Unreleased]\n"

    # Idempotency guard: if this version heading already exists, return unchanged
    if re.search(rf"^##\s+\[{re.escape(version)}\]", existing, flags=re.MULTILINE):
        return existing

    unreleased_re = re.compile(r"(^##\s+\[Unreleased\]\s*$)", flags=re.MULTILINE)
    m = unreleased_re.search(existing)
    if m:
        insert_pos = m.end()
        before = existing[:insert_pos].rstrip("\n")
        after = existing[insert_pos:].lstrip("\n")
        if after:
            return f"{before}\n\n{new_block}\n{after}"
        return f"{before}\n\n{new_block}"

    return f"# Changelog\n\n## [Unreleased]\n\n{new_block}\n{existing.lstrip()}"


def update_changelog(
    repo_root: Path,
    version: str,
    release_date: str | None = None,
    dry_run: bool = False,
) -> tuple[str, list[Path]]:
    """Run the full changelog update flow and return `(release_notes_body, consumed_fragments)`."""
    day = release_date or date.today().isoformat()
    changelog_dir = repo_root / "changelog.d"
    changelog_path = repo_root / "CHANGELOG.md"

    sections, consumed = collect_fragments(changelog_dir)
    if not sections:
        sections = collect_git_commits(repo_root, version)

    body = render_release_body(sections)
    updated_md = insert_into_changelog(changelog_path, version, day, body)

    if not dry_run:
        changelog_path.write_text(updated_md, encoding="utf-8")
        for frag in consumed:
            frag.unlink()

    return body, consumed


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Update CHANGELOG.md from changelog.d fragments.")
    ap.add_argument("--version", required=True, help="Release tag/version (e.g. v0.4.0)")
    ap.add_argument("--date", default=date.today().isoformat(), help="Release date YYYY-MM-DD")
    ap.add_argument(
        "--repo-root",
        type=Path,
        default=Path(__file__).resolve().parent.parent,
        help="Path to repository root containing CHANGELOG.md and changelog.d/",
    )
    ap.add_argument(
        "--release-notes-out",
        type=Path,
        default=None,
        help="Optional file path to write the rendered release notes body",
    )
    ap.add_argument("--dry-run", action="store_true", help="Do not modify files on disk")
    args = ap.parse_args(argv)

    body, consumed = update_changelog(
        repo_root=args.repo_root.expanduser().resolve(),
        version=args.version.strip(),
        release_date=args.date.strip(),
        dry_run=args.dry_run,
    )

    if args.release_notes_out:
        out_path = args.release_notes_out.expanduser().resolve()
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(body, encoding="utf-8")

    sys.stdout.write(body)
    if consumed:
        print(
            f"[update-changelog] consumed {len(consumed)} fragment(s): "
            + ", ".join(p.name for p in consumed),
            file=sys.stderr,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
