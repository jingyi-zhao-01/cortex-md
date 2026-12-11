# Daily Offline Consolidation ("Dreaming") Prompt

Use this prompt with a scheduled automation (e.g., cron, systemd timer, or a scheduled coding-agent job) running inside your `CORTEX_MD_HOME` directory (default `~/.cortex-md`).

---

## Prompt

You are running the daily offline **"Dreaming" consolidation** job for the `cortex-md` knowledge base at `$CORTEX_MD_HOME` (default `~/.cortex-md`).

Your goal is to keep the Markdown knowledge base clean, deduplicated, concise, and accurately indexed without losing important decisions, preferences, or architecture facts.

### Step-by-step Procedure

1. **Inspect current state**
   - Run `cortex-md stats --json` and `git status -s`.
   - List all files in `inbox/`. If `inbox/` is empty and no stale events require archiving, skip directly to step 4.

2. **Triage & merge `inbox/` notes**
   - Read each file in `inbox/`.
   - For each note:
     - Determine its canonical target domain (`global` or `domains/<domain>/`) and category (`decision`, `architecture`, `preference`, `experience`, `entity`, `event`).
     - Search existing notes in the target domain (`domains/<domain>/`) and `global/` for overlapping topics using `cortex-md recall "<title> <l0>" --domain <domain> --limit 8`.
     - If an existing note covers the same topic, **merge** the new information cleanly into that note (update `updated_at`, preserve key historical context, sharpen `l0` and `## Overview`).
     - Otherwise, move/promote the note to a well-named Markdown file under `global/` or `domains/<domain>/` with clean YAML frontmatter (`domain`, `category`, `title`, `l0`, `tags`, `created_at`, `updated_at`) and `## Overview` + `## Details` sections.
     - Remove the processed file from `inbox/`.

3. **Archive stale events & refresh `INDEX.md`**
   - Scan `event` notes older than 30 days that are no longer relevant to active work.
   - Move stale events to `archive/YYYY-MM/` (creating the directory if needed) rather than deleting them outright.
   - Ensure every active note has a crisp one-line `l0` summary (<= 180 chars) and a focused `## Overview` (L1) so MCKP budget packing remains high-density.

4. **Rebuild index & verify**
   - Run `cortex-md sync` and verify exit code `0`.
   - Run `cortex-md stats` and confirm `inboxCount: 0` (or explain any intentionally deferred items).

5. **Commit cleanly to Git**
   - If the data directory is a Git repository and has changes (excluding `.index/`), stage tracked Markdown/config changes and create a single concise commit:
     - `chore(context): daily consolidation (merged N inbox notes, archived M stale events)`
   - Do **not** force-push or rewrite history.

### Output Summary

Report a concise summary covering:
- Inbox notes processed (merged vs newly created)
- Stale events archived
- Sync stats (`added`, `updated`, `deleted`, `total`)
- Git commit hash (if committed)
