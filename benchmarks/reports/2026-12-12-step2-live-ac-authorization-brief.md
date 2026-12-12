# Step 2 正式 A/C Live 评测 — 主人外发授权简报

- **生成时间**：`2026-12-12`
- **评测范围**：严格 2 组配对试验 **Arm A (`no_memory`) vs Arm C (`cortex_md`)**，共 `20` 题。先发 1 次无私有内容的合成探针，再发 40 次任务请求，最多 41 次。
- **明确排除项**：**严格关闭 OpenViking（Arm B）与远端 Embedding**（Arm C 使用受控离线 `local-hash-256` 从零重建的 `9ffbe7ab` 历史快照索引；Arm B 如需观察评估，须另行单独授权并在 A/C 盲评冻结后独立评阅）。
- **已准备好申请主人重新授权，尚未获准外发。** 本次申请仅限一次全新运行，原授权不沿用。本次仅完成 10/10 离线测试和 20 题断网演练，错误、泄漏、外发均为 0。未向真实服务商发送探针。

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

- **总注入规模**：20 题合计 **`8,459` `o200k_base` tokens**（平均 `422.95 tok/题`，中位数 `474 tok/题`，引擎每题召回预算为 `600 tokens`，服务商对完整提示的输入计费另计）。
- **涉及文档数**：共 **`61`** 篇去重历史文档（均来自 `9ffbe7ab` 提交，时间 `<= 2026-12-11T10:06:08Z`）：
  - `global`：`21` 篇 | `maintainance`：`20` 篇 | `strategy-tester`：`14` 篇 | `arrow`：`6` 篇
- **密钥与凭据扫描结果**：**`0` 命中**（已对全部 61 篇 L0/L1 文本扫描 OpenRouter/OpenAI Key、GitHub PAT、AWS Key、Bearer Token、私钥块与密码赋值模式，确认**不含任何 API Key、密码或 Token**）。
- **主要内容范围（请主人知情确认）**：
  - 本地桌面与运维配置摘要（Hyprland 模糊/快捷键/电源/Quickshell 托盘与 MPRIS、`cortex-md` / OpenViking 架构与隔离规则）；
  - 私有项目工程规范摘要（`strategy-tester` AWS ECS/S3 Parquet 架构、CI/CD 规则、0DTE 冒烟与回测经验）；
  - Apache Arrow 开源社区治理与构建经验摘要；
  - 少量 `global` 回退摘要（含通用工程规范、`dexmate_work_context_research` 及若干 `career-resume` 通用工作流经验，均不含敏感凭据）。

---

## 三、固定配置、预算与时间

- 仅访问 `https://openrouter.ai/api/v1/chat/completions`，由 OpenRouter 转发至 Cohere 的 `cohere/zdr/fp8` 节点，禁止重定向。探针与 A/C 使用相同的 `deepseek/deepseek-v4-flash`、`temperature: 0`、`max_tokens: 1600`、`reasoning: { enabled: false }`、`provider: { only: ["cohere/zdr/fp8"], allow_fallbacks: false, zdr: true, require_parameters: true }`。路由可用性尚未实测。单价与输入量均为估算，需由服务商实际报价和用量核实。
- **数据保留边界**。请求中的 `zdr: true` 不能单独保证严格零数据保留。授权运行前还须核验 OpenRouter 账户与 Guardrail 设置确实排除 Safety Retention。无法确认时暂停外发并报告。
- **上次探针** `run-1797111908948-723390` 在约 238 ms 后以 `http_error` 停止，私有请求为 0。这与 OpenRouter 上没有名为 `deepseek` 的可用提供方节点相符。该次未记录 HTTP 状态码，无法证明这就是唯一原因。
- 按 Cohere 节点每百万输入 $0.07、输出 $0.14 估算。41 条完整提示的离线代理计数为 11,781。逐次按字节、字符与代理计数取保守上界并加消息开销，**输入预留 28,809，输出预留 41 × 1,600 = 65,600，共 94,409 tokens**，低于 120,000 上限。每次向上取整至微美元后合计 **$0.011223**。缺失用量时保留该次预留并停止。
- 首轮 40 次平均输入按两组分别为 160.4、607.2 估算，含探针按约 15,500 输入计。假设 40 个回答平均 300–600 输出，探针约 5 输出，预计 **$0.0027657–$0.0044457（未逐次取整）**。首轮 40 次共 207 秒，等速折算 41 次约 **212 秒（3.5 分钟）**。路由和输出长度变化可能导致超时。
- 单次 30 秒，全局 300 秒，外部 `timeout -k 10 300s` 到时终止，10 秒后强杀。软件上限 **$0.50**。执行前须核对固定路由的价格并设置服务商侧独立密钥或账户限额 **≤ $0.50**。价格、预算或时间不符即停止，重新申请授权。

## 四、需主人明确批准的单次执行范围

批准上列 41 次上限及第二节私有摘要范围后，先完成全量离线预检。首次外发仅含通用系统提示与 `Reply with the single word OK.`。探针和每次正式请求均须 HTTP 成功、无 API 错误、正常 stop、可见非空文本、无工具调用、拒答或推理输出。响应中的 `model` 必须与固定模型 ID 完全一致，`provider` 必须是与 `Cohere` 仅 ASCII 大小写可不同的字符串（不接受节点标签或 DeepInfra），`usage.completion_tokens_details.reasoning_tokens` 必须明确为数值 0。通用参数无法保证服务商执行。任一验证字段缺失、为 null、类型错误、路由不符或推理计数非零，立即停止并在私密审计中记录原因。探针失败时仅发出 1 次合成请求，私有请求为 0。

私密审计记录 HTTP 状态码，无响应时为 null。仅失败记录含固定枚举错误信息，不保存原始错误或推理文本。后续任一回答无效即停止，余项标记 `not_requested`，仅保留私密诊断。禁止重试、换参数或混合旧包。只有 40/40 有效回答且 20/20 完整配对才交付。解盲前仅公布总体有效数，事实正确性由独立盲评判断。

每次自动生成全新 `run_id = run-<毫秒时间戳>-<六位随机数>`，以新审计文件中的实际值为准。新目录使用 `step2-ac-rerun-2026-12-12-XXXXXX` 随机后缀，原冻结目录保持不变。以下命令仅限重新授权后执行。

```bash
set -eu
umask 077
export TIKTOKEN_CACHE_DIR="$HOME/.cache/tiktoken"
run_dir=$(mktemp -d "$HOME/.cache/cortex-md-eval/step2-ac-rerun-2026-12-12-XXXXXX")
CORTEX_MD_LLM_URL=https://openrouter.ai/api/v1 timeout -k 10 300s \
  node benchmarks/memory-ab-eval/run_eval.mjs --live --allow-private-outbound \
  --out "$run_dir" --model deepseek/deepseek-v4-flash
sha256sum "$run_dir/grader_pack/pack_manifest.json"
```

独立保管人须在评分前将清单摘要和新 run_id 冻结到外部不可变存储，仅向评委只读共享新 grader_pack。评分锁定后独立冻结 grades_sha256，再按 [README](../memory-ab-eval/README.md) 使用外部摘要解盲。不得向评委提供 private_audit。
