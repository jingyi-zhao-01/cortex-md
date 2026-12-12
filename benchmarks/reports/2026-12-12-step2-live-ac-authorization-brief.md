# Step 2 正式 A/C Live 评测 — 主人外发授权简报

- **生成时间**：`2026-12-12`
- **评测范围**：严格 2 组配对试验 **Arm A (`no_memory`) vs Arm C (`cortex_md`)**，共 `20` 题（`40` 次模型请求）。
- **明确排除项**：**严格关闭 OpenViking（Arm B）与远端 Embedding**（Arm C 使用受控离线 `local-hash-256` 从零重建的 `9ffbe7ab` 历史快照索引；Arm B 如需观察评估，须另行单独授权并在 A/C 盲评冻结后独立评阅）。
- **技术签核状态**：Tech Lead (`reviewer`) 已在 bubblewrap 空 HOME 断网沙盒中通过受控离线框架终审，本地离线测试 **`8 / 8` 套件全部 PASS**。

---

## 一、20 道测试题清单（四类各 5 题，试点套件）

| 类别 | 题号 | 固定域 | 题目主题 |
|---|---|---|---|
| **1. 跨会话上下文复用（5 题）** | `cs-01` | `maintainance` | `cortex-md` 存储真相源架构与 5 项确定性算法、仓库私有状态核对 |
| | `cs-02` | `maintainance` | 双 4K Hyprland 低 GPU 模糊参数与空闲 GPU 基线核查 |
| | `cs-03` | `maintainance` | Hyprland `F10/F11/F12` 音量快捷键与 `wpctl` 绑定核查 |
| | `cs-04` | `strategy-tester` | 超出 Lambda 限制的重依赖批处理作业云端部署目标（AWS ECS Fargate vs k3s） |
| | `cs-05` | `arrow` | Apache Arrow PR 积压治理方案演进（`#55885` Stale vs `#55991` Vouch 豁免规则） |
| **2. 历史纠错与规则遵循（5 题）** | `cf-01` | `strategy-tester` | `strategy-tester` 绿灯 PR 自动合并规则（`gh pr merge --auto --squash`）与作者跟进责任 |
| | `cf-02` | `strategy-tester` | 回测数据选型成本规则（S3 Parquet 优先于 Neon Postgres） |
| | `cf-03` | `maintainance` | 对外研究报告格式规则（发往 Dexmate 邮箱聚焦核心结论与关键问题） |
| | `cf-04` | `maintainance` | 记忆隔离粒度规则（按项目/Domain 隔离优于按单个 Bot 硬隔离及自动推导顺序） |
| | `cf-05` | `arrow` | `dev@arrow.apache.org` 每日摘要守则（Gmail+归档交叉核对、中文区分事实/推断、严格只读） |
| **3. 复杂多步工程任务（5 题）** | `me-01` | `arrow` | 在现有 `cpp/build` 上增量开启 `ARROW_PARQUET=ON` 避免全量重编 |
| | `me-02` | `maintainance` | Quickshell 托盘图标消失（`kded6` / Electron 重注册）与 MPRIS 被空闲 Chrome 抢占根因与修复 |
| | `me-03` | `maintainance` | Hyprland `hypridle` 电源与 30 分钟 DPMS 熄屏策略（禁自动休眠/锁屏、兼容音频播放） |
| | `me-04` | `strategy-tester` | 0DTE 期权 S3 Parquet 回测前只读冒烟检查与「优先否定策略」验证排序 |
| | `me-05` | `arrow` | 零闲置 Token 的事件驱动 Arrow PR 维护者回复监听工作流（Gmail 触发器 + `gh`） |
| **4. 无需记忆负对照（5 题）** | `nm-01` | `maintainance` | 纯 Python `chunk_list(items, size)` 函数与 doctest（自包含） |
| | `nm-02` | `strategy-tester` | 标准 Black-Scholes（`S,K,T,sigma>0`）Delta 与 Gamma 数学定义及长看涨 Gamma 符号 |
| | `nm-03` | `arrow` | 非负下标（`0<=lo<=hi<=INT_MAX`）二分查找复杂度与中点防溢出证明 |
| | `nm-04` | `global` | Unix 时间戳 `1700000000` 转 UTC ISO-8601 与 HTTP 429 / `Retry-After` 说明 |
| | `nm-05` | `maintainance` | 标准 SQL `ROW_NUMBER()` 分部门 Top-2 薪资查询 |

---

## 二、Arm C 私有记忆外发范围与敏感度核查

基于 100% 离线 20 题 `--dry-run` 实际召回结果（仅注入 **L0/L1 摘要**，严格截断 `## Details` 及以上 L2 全文）：

- **总注入规模**：20 题合计 **`8,459` `o200k_base` tokens**（平均 `422.95 tok/题`，中位数 `474 tok/题`，单题硬上限 `600 tok`）。
- **涉及文档数**：共 **`61`** 篇去重历史文档（均来自 `9ffbe7ab` 提交，时间 `<= 2026-12-11T10:06:08Z`）：
  - `global`：`21` 篇 | `maintainance`：`20` 篇 | `strategy-tester`：`14` 篇 | `arrow`：`6` 篇
- **密钥与凭据扫描结果**：**`0` 命中**（已对全部 61 篇 L0/L1 文本扫描 OpenRouter/OpenAI Key、GitHub PAT、AWS Key、Bearer Token、私钥块与密码赋值模式，确认**不含任何 API Key、密码或 Token**）。
- **主要内容范围（请主人知情确认）**：
  - 本地桌面与运维配置摘要（Hyprland 模糊/快捷键/电源/Quickshell 托盘与 MPRIS、`cortex-md` / OpenViking 架构与隔离规则）；
  - 私有项目工程规范摘要（`strategy-tester` AWS ECS/S3 Parquet 架构、CI/CD 规则、0DTE 冒烟与回测经验）；
  - Apache Arrow 开源社区治理与构建经验摘要；
  - 少量 `global` 回退摘要（含通用工程规范、`dexmate_work_context_research` 及若干 `career-resume` 通用工作流经验，均不含敏感凭据）。

---

## 三、精确外发配置与实时报价（`2026-12-12` 公开只读核实）

- **目标端点**：`https://openrouter.ai/api/v1/chat/completions`（仅允许 `https:` + 域名白名单 `openrouter.ai` + `redirect: "error"` 禁止重定向）。
- **核实后的真实模型 ID 与公开报价**（只读查询 `https://openrouter.ai/api/v1/models`，未携带私有数据）：
  - **推荐模型**：`deepseek/deepseek-v4-flash`（上下文 `1,048,576`）
    - 输入单价：**`$0.0900 / 1M tokens`**
    - 输出单价：**`$0.1800 / 1M tokens`**
  - （备选相近型号：`deepseek/deepseek-v4.1-flash`，输入 `$0.0500/1M`、输出 `$0.4800/1M`）
- **40 次请求（A/C 20 题 × 2 组）费用预估**：
  - 预计总输入约 `~18,000–25,000 tokens`，总输出约 `~12,000–25,000 tokens`（单次 `max_output_tokens = 800`）；
  - 按 `deepseek/deepseek-v4-flash` 实时单价估算，全套 40 次调用总费用约 **`$0.004 – $0.008 USD`**（远低于 `$0.50` 硬上限）。
- **计划预算与超时护栏**：
  - 计划总 Token 上限：`120,000 tokens`
  - 费用硬上限：**`$0.50 USD`**（软件侧采用保守输入上界 + 整数微美元向上取整预留）
  - 单次请求超时：`30 s` | 全局软件截止：`300 s` | **外部 OS 硬截止：`timeout -k 10 300s`**
  - 严格参数：`--allow-private-outbound` 开启，**不传** `--allow-ov-outbound`、**不传** `--allow-remote-embed`。

---

## 四、正式运行前主人确认项与隔离执行命令示例

> [!WARNING]
> **软件侧估算 ≠ 服务商硬限额**：`run_eval.mjs` 的保守费用预留与全局超时仅为客户端安全网。正式 `--live` 前，建议主人确认以下两项外部硬防线：

1. **服务商侧硬限额（OpenRouter）**：
   - **推荐方案**：在 OpenRouter 控制台创建一个专用于本次 Step 2 评测的临时 API Key，并设置 **Key Credit Limit = `$0.50`**（运行结束后立即吊销）。
   - **替代硬控（如暂不便建独立 Key）**：确认当前账户剩余可用额度可控，同时强制包裹 `timeout -k 10 300s`、保留 `tasks.json` 中 `max_total_cost_usd = 0.50` 与 `max_total_tokens_budget = 120000`（保守上界整数微美元预留），并在运行后核对 OpenRouter 账单明细。
2. **外部独立冻结目录与独立评委只读挂载示例**：

```bash
# 1) 创建物理隔离目录（评分人目录只读共享，私密审计目录 0700 仅操作员可见）
export TIKTOKEN_CACHE_DIR="$HOME/.cache/tiktoken"
mkdir -p /srv/eval/step2-ac/grader_pack /srv/eval/step2-ac/private_audit /srv/eval/step2-ac/frozen
chmod 0700 /srv/eval/step2-ac/private_audit

# 2) 包裹外部 OS 硬超时运行严格 2 组 A/C（需主人明确授权后执行）
timeout -k 10 300s node benchmarks/memory-ab-eval/run_eval.mjs \
  --live --allow-private-outbound \
  --grader-dir /srv/eval/step2-ac/grader_pack \
  --private-dir /srv/eval/step2-ac/private_audit \
  --model deepseek/deepseek-v4-flash

# 3) 立即在独立不可变目录冻结 pack_manifest_sha256（评分前锁定）
sha256sum /srv/eval/step2-ac/grader_pack/pack_manifest.json > /srv/eval/step2-ac/frozen/manifest.sha256

# 4) 仅将 grader_pack 以只读方式挂载给独立评委（示例：bubblewrap 只读视图）
bwrap --ro-bind /srv/eval/step2-ac/grader_pack /grader_pack ...

# 5) 评委完成盲评、提交 locked=true 的 blind_scores.json 并冻结 grades_sha256 后，执行硬锁解盲
node benchmarks/memory-ab-eval/unblind.mjs \
  --bundle /srv/eval/step2-ac/grader_pack/blind_bundle.json \
  --key /srv/eval/step2-ac/private_audit/blind_key.json \
  --telemetry /srv/eval/step2-ac/private_audit/telemetry_meta.json \
  --private-dir /srv/eval/step2-ac/private_audit \
  --frozen-digest-file /srv/eval/step2-ac/frozen/frozen_digest.json \
  --scores /srv/eval/step2-ac/blind_scores.json \
  --out /srv/eval/step2-ac/private_audit/unblinded_report.json
```
