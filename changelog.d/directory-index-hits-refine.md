### Added
- Hierarchical per-directory `INDEX.md` generation in `cortex-store` listing direct child subdirectories with recursive doc counts and direct documents with `[hits: N | reads: M]` counters, plus automatic cleanup of stale `INDEX.md` files.
- Nested subpath scope support in `cortex-md index --domain <scope>` and MCP `context_index(domain=...)` (e.g. `global/preferences`, `domains/maintainance/entities`).
- `cortex-md hits` CLI command (`--category`, `--domain`, `--unused`, `--top`, `--json`) and `context_hits` MCP tool for inspecting top-hit and 0-hit unused memories.
- In-place experience refinement (`refine` action) in `cortex-md dream`, supplying top-hit existing domain experiences to consolidation prompts to update experiences in place instead of duplicating them.
- Optional `--unused-experience-days <days>` flag for `cortex-md dream` to archive stale 0-hit experiences when explicitly enabled.

### Changed
- Raised `cortex-md dream` default `--min-noise-exposes` from `5` to `10` and restricted automatic noisy-doc archival to `case` and `event` categories, protecting `entity`, `preference`, and `architecture` knowledge from false archival.
- Normalized directory path segments are now indexed into FTS5 tags and prefixed as `[domain/subdir]` on embedding inputs so folder hierarchy boosts retrieval accuracy.

### Performance
- Move-aware `sync()` reuses cached embedding vectors and migrates `access_log` history by `content_hash` when files are moved or renamed without editing content, eliminating redundant embedding API calls.
