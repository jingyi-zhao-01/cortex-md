# `changelog.d/` Release Note Fragments

Drop optional human-authored Markdown fragments here to produce rich, curated entries in `CHANGELOG.md` and GitHub Releases.

## How to Add a Fragment

Create a file named `changelog.d/<short-slug>.md` (for example `changelog.d/min-score-gate.md`) using standard [Keep a Changelog](https://keepachangelog.com/) section headings:

```markdown
### Added
- Raw-score `min_score` relevance gate in `cortex-algo`, `cortex-cli`, and MCP `context_recall`.

### Changed
- Default `recall-eval` output now saves timestamped `.json` and `.md` reports in `benchmarks/reports/`.

### Fixed
- Prevented unrelated chitchat queries from normalizing to `1.0` and filling the token budget.

### Performance
- Zero-token fast path when no candidates clear `min_score`.
```

Supported headings (merged in this order): `### Added`, `### Changed`, `### Deprecated`, `### Removed`, `### Fixed`, `### Security`, `### Performance`.

## Automated Release Flow

On push to `main`, `.github/workflows/release.yml`:
1. Computes and pushes the next semantic tag (`vX.Y.Z`) from Conventional Commits.
2. Runs `python3 scripts/update-changelog.py --version "$NEW_TAG"`, which:
   - Merges all `changelog.d/*.md` fragments (ignoring `README.md`), falling back to Conventional Commits since the previous tag when no fragments are present,
   - Prepends the new release section to `CHANGELOG.md`,
   - Removes consumed fragments,
   - Writes the formatted release notes for the GitHub Release body.
3. Commits the updated `CHANGELOG.md` back to `main` with `[skip ci]`.
