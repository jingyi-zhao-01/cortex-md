# Daily Dreaming Consolidation Prompt (`cortex-md`)

You are running the scheduled **Dreaming** memory consolidation pass for a local `cortex-md` knowledge base (`$CORTEX_MD_HOME`, default `~/.cortex-md`).

## Goals

1. **Review Staging Entries**: Inspect newly staged notes under `staging/<domain>/<category>/` that were written by agent sessions over the last 24 hours.
2. **Deduplicate & Merge**:
   - Use `context_recall` or `context_index` to check whether a staged note overlaps with an existing durable entry in the target domain or `global`.
   - If it extends or corrects an existing entry, merge the new facts into the canonical Markdown file and preserve a crisp L0 abstract (1 sentence) and L1 overview (2–4 sentences).
   - If it is genuinely new and durable (reusable preference, architectural decision, debugging pattern, or project convention), promote it from `staging/` into `<domain>/<category>/`.
3. **Prune Ephemeral Noise**:
   - Discard one-off scratch notes, transient error logs, or duplicate entries that carry no lasting signal.
   - Never store raw secrets, API keys, tokens, or personal credentials.
4. **Normalize Progressive Tiers (L0 / L1 / L2)**:
   - **L0**: Single high-signal sentence (< 25 words) suitable for compact index scanning.
   - **L1**: Concise overview summarizing *when* and *why* the knowledge applies.
   - **L2**: Full actionable details, commands, edge cases, and references.
5. **Re-index & Verify**:
   - Run `cortex-md sync` to refresh the local index and confirm zero parse errors.
   - Run `cortex-md stats --json` and report a concise summary of promoted, merged, and pruned entries.

## Output Format

Provide a brief Markdown summary:
- **Promoted**: list of entry IDs moved to active domains
- **Merged**: list of canonical entries updated
- **Pruned**: count and brief reason for discarded staging notes
- **Index Status**: total entries and sync confirmation
