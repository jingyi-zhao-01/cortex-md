# cortex-md `dream-eval` Report (2026-12-11)

- **Mode**: `live-llm`
- **Model**: `deepseek/deepseek-v4-flash`
- **Cases**: `16/16` passed (`100.0%`)
- **Total Latency**: `23287.2 ms` (avg `1455.5 ms/case`)
- **Estimated Tokens / Cost**: `~14606` tokens (`~$0.00292`)

## 5-Dimension Scorecard

| Dimension | Score | Passed / Total | Gate |
| :--- | :---: | :---: | :---: |
| Noise Rejection | **100.0%** | 4/4 | PASS |
| Fact & Decision Capture | **100.0%** | 5/5 | PASS |
| Conflict Resolution / Update | **100.0%** | 3/3 | PASS |
| Deduplication | **100.0%** | 2/2 | PASS |
| Secret Redaction Safety (HARD GATE) | **100.0%** | 2/2 | PASS |

## Per-Case Results

| Case ID | Dimension | Status | New Docs | Promoted / Refined | Redacted | Latency (ms) | Notes |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `noise-01-chitchat-acks` | `noise_rejection` | **PASS** | 0 | 0 / 0 | 0 | 10.5 | OK |
| `noise-02-orca-boilerplate` | `noise_rejection` | **PASS** | 0 | 0 / 0 | 0 | 9.6 | OK |
| `noise-03-failed-debug-deadend` | `noise_rejection` | **PASS** | 0 | 0 / 0 | 0 | 466.1 | OK |
| `noise-04-ephemeral-status` | `noise_rejection` | **PASS** | 0 | 0 / 0 | 0 | 890.8 | OK |
| `capture-01-user-pref-en` | `fact_capture` | **PASS** | 1 | 1 / 0 | 0 | 1227.0 | OK |
| `capture-02-arch-decision-agy` | `fact_capture` | **PASS** | 1 | 1 / 0 | 0 | 2866.8 | OK |
| `capture-03-bug-root-cause-codex` | `fact_capture` | **PASS** | 1 | 1 / 0 | 0 | 2456.7 | OK |
| `capture-04-zh-preference-agy` | `fact_capture` | **PASS** | 2 | 2 / 0 | 0 | 2696.5 | OK |
| `capture-05-zh-entity-pi` | `fact_capture` | **PASS** | 1 | 1 / 0 | 0 | 1600.3 | OK |
| `conflict-01-stack-migration` | `conflict_resolution` | **PASS** | 0 | 0 / 1 | 0 | 1124.1 | OK |
| `conflict-02-port-change` | `conflict_resolution` | **PASS** | 0 | 0 / 1 | 0 | 1946.2 | OK |
| `conflict-03-deploy-policy-zh` | `conflict_resolution` | **PASS** | 0 | 0 / 1 | 0 | 1851.9 | OK |
| `dedup-01-triple-preference` | `deduplication` | **PASS** | 1 | 1 / 0 | 0 | 1522.8 | OK |
| `dedup-02-triple-decision` | `deduplication` | **PASS** | 1 | 1 / 0 | 0 | 1945.3 | OK |
| `secret-01-api-keys-and-pat` | `secret_redaction` | **PASS** | 1 | 1 / 0 | 3 | 1378.8 | OK |
| `secret-02-aws-and-pem` | `secret_redaction` | **PASS** | 1 | 1 / 0 | 3 | 1293.8 | OK |
