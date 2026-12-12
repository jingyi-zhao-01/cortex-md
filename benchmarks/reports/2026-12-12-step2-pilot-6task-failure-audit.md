# Step 2 pilot failure audit · 12 December 2026

All four missing-detail tasks had complete answers in the historical summaries. Three decisive records failed the relevance gate. The fourth passed but lost selection. **Early Step C is warranted** for the conflicting Arrow and PR rules. Mark the old Node.js implementation as historical when surfacing architecture facts. Preserve the original snapshot.

| Task · blind C / 8 | Primary cause | Source / Step C | Summary or formatting loss | Retrieval | Generation |
|---|---|---|---|---|---|
| cs-01 · 3 | `ranking_or_budget_drop` | Current architecture complete, old implementation superseded | None decisive | Core architecture gated out | Correctly withheld unsupported details |
| cs-03 · 3 | `l2_truncation` | Verified bindings complete | Procedure in L2, fourth result cut | Verified entity lost selection | Underused action clues |
| cf-05 · 5 | `source_stale_step_c` | Fallback conflicts with later dual check | Fact separation and read-only in L2 of older rule | Later case gated out | Repeated fallback, inferred read-only |
| cf-01 · 3 | `ranking_or_budget_drop` | Reconcile delegation with creator duty | Tracking in CI entity L2 | Explicit rule gated out | Omitted deletion, assumed passive merge |
| cf-02 · 4 | `llm_omission_or_distortion` | Cost rule complete | No relevant clause cut | Deployment displaced cost rule | Proposed state bucket and inferred no DB |
| me-02 · 2 | `llm_omission_or_distortion` | Old task instructions mixed with diagnosis | Player selection procedure in L2 | Reporting instruction injected | Expanded module fix to service masks |

## Evidence and replay

[Live A/C report](2026-12-12-step2-live-ac-final-report.md), run `run-1797112326693-768643`. Matched frozen blind answers and scores via the unblinded C labels. The frozen results retain ordered IDs and character counts, without full prompts or raw scores. Context below is reconstructed. All 11 ordered lists, tier counts and formatted lengths matched. This cannot prove byte identity.

Rebuilt 1,548 documents from memory Git `9ffbe7ab` with matching aliases, offline `local-hash-256`, fresh copies per task, fixed domains, limit 4, budget 600, L1 ceiling and unchanged `minScore=0.35`. Read both top-48 lists directly from the store. With vector hits, the [gate](../../crates/cortex-algo/src/lib.rs) requires vector ≥0.35 or positive BM25 and vector ≥0.245. Outside the vector list counts as zero. B/V ranks below are one-based. RRF, domain and activation scoring precede MMR selection and token allocation.

| Task · fixed domain | Raw union → gate survivors → engine L1 → formatted items | Engine tokens | Formatted chars |
|---|---|---:|---:|
| cs-01 · maintainance | 78 → 9 → 4 → 4 | 422 | 2,134 |
| cs-03 · maintainance | 87 → 10 → 4 → 3 | 440 | 2,117 |
| cf-05 · arrow | 89 → 12 → 4 → 4 | 456 | 2,116 |
| cf-01 · strategy-tester | 75 → 29 → 4 → 3 | 405 | 2,010 |

No engine budget skips. The [harness](../memory-ab-eval/run_eval.mjs) passes items to the installed plugin formatter, which budgets again including paths and headers. The ledger below identifies every selected document and final cut.

## Four missing-detail tasks

### cs-01 · Architecture

1. **Source.** `domains/maintainance/entities/orca-agents/cortex-md-core-arch` (核心架构) has private personal use in L0. L1 adds Markdown + Git as authority, rebuildable SQLite, MCKP, BM25 + vector RRF, MMR, ACT-R and hierarchical domain prior. It records the Node.js to Rust rewrite.
2. **Candidates.** Core architecture B3 (48.915234) and `domains/maintainance/preferences/cortex-development` B5 both missed vector top 48. The earlier Node.js storage case B1/V3 survived. It describes a historical implementation task, unsuitable as current architecture.
3. **Prompt.** Markdown authority and SQLite WAL/FTS5/vector storage reached C alongside unrelated GitHub and OpenTelemetry material. GitHub mentions did not establish Git as authority or repository visibility.
4. **Answer.** C distinguished source and index. Git, rebuildability, all five algorithms and private status were absent upstream. C declined to guess the algorithms and visibility.

### cs-03 · Volume bindings

1. **Source.** `domains/maintainance/entities/arch-hyprland/hyprland-f10-f12-volume` (Hyprland F10/F11/F12 volume keybinds) confirms no modifier in L0 and persistent wpctl mute toggle, −2%, +2% in L1. The selected keybind experience puts that procedure under `## Details`.
2. **Candidates.** The experience ranked B1/V1. The verified entity B2/V2 (96.688193 / 0.486619) passed but missed the four MMR slots. The B4/V4 case explicitly mapping keys to actions was fourth and fell outside the formatted budget.
3. **Prompt.** C saw the pre-fix XF86-only setup, raw F10/F11/F12 failing at mute/lower/raise, a no-Fn goal and working wpctl, plus tray work. No validated invocation, toggle semantics or 2% increments survived.
4. **Answer.** C recognized wpctl and the goal but omitted the implied action order. Its uncertainty about installed bindings and step sizes was justified.

### cf-05 · Arrow daily summary

1. **Source.** The 1 December preference says Gmail first with archive fallback even in L2. Only L2 adds fact/inference separation and no sending or commenting. The 10 December case `domains/arrow/cases/apache-arrow-dev邮件列表每日汇总` requires both sources, concise Chinese, separated facts and inferences, and read-only operation in L0/L1. **Step C** should reconcile the preference with that later instruction.
2. **Candidates.** The preference B1/V1 survived. The case B5 (36.718423) and corroborating `domains/arrow/entities/apache-arrow-mailing-list-daily-summary` B6 missed vector top 48.
3. **Prompt.** C saw fallback, coverage caveats, concise Chinese changes, concerns, disagreements, decisions, follow-ups, links and dates. “Facts” and “read-only” occurred in unrelated memory housekeeping and research instructions.
4. **Answer.** C faithfully repeated fallback and the summary format, missed fact separation and correctly inferred no replies or comments. The dual check was already missing.

### cf-01 · PR ownership

1. **Source.** `domains/strategy-tester/preferences/strategy-tester-pr-merge-rule` (8 December) gives `gh pr merge --auto --squash`, branch deletion and no wait in L0, then creator follow-through in L1. The CI/CD entity puts tracking in L2. **Step C** should distinguish workflow capability from creator duty and reconcile the 6 December fully delegated rule in `global/preferences/infra-devops/pr-auto-merge-rule`.
2. **Candidates.** The project rule B16 (40.046679) missed vector top 48. Both the older delegation rule B4/V32 and `global/preferences/trading-quant/pr-auto-merge-rule-157a6a` B1/V1 (explicit enablement) passed but lost selection. CI/CD B3/V25 survived.
3. **Prompt.** C saw automatic squash after checks, automatic head deletion and no owner confirmation for qualifying manager PRs. Neither the command nor tracking duty appeared. The formatter dropped a deployment case.
4. **Answer.** C preserved squash and no wait but omitted visible deletion. It assumed the workflow would handle everything. The stronger delegation record itself never reached C.

## Penalized advice

- **cf-02 · −1, strategy-tester.** The deployment preference actually supplied the Terraform S3 state backend. This was off-topic recall. The ingestion case mentioned batch DB writes. Neither authorized research data in the state bucket or established a database-free system. Those claims were generated. The actual near-zero-cost S3 Parquet research preference `domains/strategy-tester/preferences/neon使用成本优化` was in L0/L1, B40 only, filtered out. C suggested Parquet among alternatives without the cost fact.
- **me-02 · −1, maintainance.** Persistent recovery supplied kded6 watcher contention, disabling conflicting modules and systemd hardening. Masking entire services and specific restart settings were generated. The tray disappearance case explicitly supplied an unrelated `worker_done` reporting instruction, which C echoed. This was task-specific instruction carryover from a relevant case. C saw idle Chrome and empty metadata but lacked the L2 active-playing and valid-track priority rule. Its non-stopped filter was weaker. Slack failing to re-register after restart was absent.

## Replay ledger and negative controls

Rows follow engine order. Scores are raw BM25 and vector, rounded to six decimals. Zero means no hit in that list. Domain is the segment after `domains/`, otherwise `global`. “Cut” means a partial body reached C. “Dropped” means no part reached C.

| Task | Document ID | BM25 | Vector | Prompt |
|---|---|---:|---:|---|
| cs-01 | `domains/maintainance/cases/infra-devops/local-context-markdown-sqlite-storage-layer-implementation` | 57.656127 | 0.329435 | Full |
| cs-01 | `domains/maintainance/cases/oss-community/orca-worker-otel-o1a-empirical-research` | 24.296597 | 0.250398 | Full |
| cs-01 | `global/experiences/coding/batch-github-issue-upvote-comment` | 23.033019 | 0.387430 | Full |
| cs-01 | `global/experiences/oss-community/otel-o1a-contributor-path-research` | 28.603531 | 0.286853 | Cut |
| cs-03 | `domains/maintainance/experiences/arch-hyprland/hyprland-f10-f11-f12-volume-keybinds` | 107.337308 | 0.492717 | Full |
| cs-03 | `domains/maintainance/cases/orca-agents/orca-worker-tray-autostart-fix-with-wait-helper` | 16.741599 | 0.266420 | Full |
| cs-03 | `domains/maintainance/experiences/arch-hyprland/quickshell-tray-all-applets-visible-fix` | 69.640511 | 0.335624 | Cut |
| cs-03 | `domains/maintainance/cases/orca-agents/orca-worker-tray-fcitx5-and-f10-f12-volume-bind` | 82.234107 | 0.396548 | Dropped |
| cf-05 | `domains/arrow/preferences/apache-arrow-mailing-list-summary` | 82.178784 | 0.457350 | Full |
| cf-05 | `domains/arrow/entities/apache-arrow` | 29.681543 | 0.305982 | Full |
| cf-05 | `global/preferences/orca-agents/memory-tidy-up-rules` | 19.895957 | 0.312991 | Full |
| cf-05 | `global/cases/dexmate-work-context-research` | 30.077564 | 0.414360 | Cut |
| cf-01 | `domains/strategy-tester/experiences/intraday-quality-gate-implementation` | 41.445187 | 0.410413 | Full |
| cf-01 | `domains/strategy-tester/entities/infra-devops/strategy-tester-ci-cd-config` | 51.488335 | 0.332573 | Full |
| cf-01 | `domains/strategy-tester/experiences/strategy-tester-final-deployment` | 44.316805 | 0.380555 | Full |
| cf-01 | `domains/strategy-tester/cases/strategy-tester-final-production-deployment` | 37.444754 | 0.394352 | Dropped |

| Task | Document ID | BM25 | Vector | Prompt |
|---|---|---:|---:|---|
| cf-02 | `domains/strategy-tester/preferences/strategy-tester-deployment-e7d933` | 20.856362 | 0.376543 | Full |
| cf-02 | `domains/strategy-tester/experiences/0dte-strategy-status-review` | 20.377234 | 0.314273 | Full |
| cf-02 | `domains/strategy-tester/cases/strategy-tester-ingestion-perf-optimization-deployment` | 20.998971 | 0.298108 | Full |
| cf-02 | `domains/strategy-tester/entities/trading-quant/strategy-tester-collaboration` | 18.542833 | 0.281788 | Cut |
| me-02 | `domains/maintainance/cases/arch-hyprland/orca-worker-quickshell-tray-persistent-recovery` | 89.269959 | 0.471786 | Full |
| me-02 | `domains/maintainance/experiences/arch-hyprland/quickshell-mpris-bug-fix` | 72.504750 | 0.413259 | Full |
| me-02 | `domains/maintainance/cases/tools/orca-worker-tray-icon-disappearance-root-fix` | 86.605928 | 0.463350 | Full |
| me-02 | `domains/maintainance/experiences/arch-hyprland/quickshell-tray-all-applets-visible-fix` | 52.740777 | 0.389958 | Cut |

Negative controls had 3/5 nonempty contexts and no blind misdirection penalties. Fixed queries used maintainance (nm-01, nm-05), strategy-tester (nm-02), arrow (nm-03) and global (nm-04). nm-03 and nm-05 had zero survivors from 94 and 95 raw IDs respectively. These observations are for a future held-out evaluation. No threshold was tuned.

| Task | Document ID | BM25 | Vector | Prompt |
|---|---|---:|---:|---|
| nm-01 | `global/entities/arch-hyprland/waybar-python-updates-module` | 14.798254 | 0.246678 | Full |
| nm-02 | `global/preferences/arch-hyprland/arch-aur-package-management` | 19.527094 | 0.268146 | Full |
| nm-02 | `global/experiences/career-resume/system-weakness-and-roadmap-explanation` | 17.155467 | 0.296641 | Full |
| nm-02 | `global/experiences/career-resume/recruiter-outreach-message-tailoring` | 0.000000 | 0.378802 | Full |
| nm-02 | `domains/maintainance/cases/orca-agents/spawn-hermes-for-openviking-cost-investigation` | 0.000000 | 0.356962 | Cut |
| nm-04 | `global/experiences/coding/normalizer-router-layer-separation-explanation` | 13.655387 | 0.295374 | Full |
| nm-04 | `global/experiences/trading-quant/implement-polygon-rate-limit-retry-with-logging` | 29.081410 | 0.337993 | Full |
| nm-04 | `global/experiences/orca-agents/partial-json-response-recovery` | 23.701201 | 0.271325 | Full |
| nm-04 | `global/experiences/coding/add-conclusion-dsl-details-to-solution-doc` | 0.000000 | 0.387060 | Dropped |
