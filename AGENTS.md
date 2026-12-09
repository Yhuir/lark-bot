# AGENTS.md — AI Engineering Harness & Hard Guardrails

本文件是所有编码子线程（Codex）与独立审阅子线程（Antigravity Reviewer）的**最高工程宪章**。每次任务开始前必须先读本文件，再按需查阅对应文档章节。

## 1. 权威文档地图（Single Source of Truth）

- [PLAN.md](./PLAN.md)：M1–M6 自治开发里程碑、文件白名单与验收门禁账本
- [docs/01-PRD.md](./docs/01-PRD.md)：历史与英语双 Bot 业务规格、防漏听、升降级与边界规则
- [docs/02-ARCHITECTURE.md](./docs/02-ARCHITECTURE.md)：三层插件化架构、模块职责与核心时序图
- [docs/03-DEVELOPMENT-SPEC.md](./docs/03-DEVELOPMENT-SPEC.md)：目录树、TS 接口、SQLite 5 表 Schema、外部协议硬约束与算法实现
- [docs/04-SETUP-AND-OPERATIONS.md](./docs/04-SETUP-AND-OPERATIONS.md)：`.env` 变量契约、飞书配置、运维与错误码速查

## 2. 三层单向依赖铁律（严禁跨层或反向引用）

1. `src/platform/**`（Layer 1 通用底座）：仅允许依赖外部官方 SDK 与 Node 标准库；**严禁 import `src/capabilities/**` 或 `src/bots/**`**。
2. `src/capabilities/learning/**`（Layer 2 学习闭环引擎）：仅允许依赖 `src/platform/**` 公开契约、`ts-fsrs`、`zod`；**严禁 import `src/bots/**` 或耦合飞书原始 WebSocket 帧**。
3. `src/bots/<name>/**`（Layer 3 独立 Bot 插件）：各 Bot 目录物理隔离，**严禁 `bots/history` 与 `bots/english` 互相引用**；学科策略构造器（Prompt / 升降级计算）保持纯函数、零网络与数据库 I/O。

## 3. 五条反防御性编程与反冗余死规矩（违反即 BLOCKED）

1. **单点入口校验，内部零防御**：
   - 运行时校验**只允许**出现在 3 个外部不可信数据入口：① `src/config.ts` 解析环境变量；② `src/platform/feishu/` 解析飞书入站事件与按钮回调；③ `src/platform/ai/llm.ts` 解析大模型 JSON 输出（均使用 `Zod`）。
   - 数据通过边界进入系统内部后，**一律直接信任 TypeScript 强类型签名**：严禁在内部函数、仓储、引擎或策略层写重复判空（`if (!x) return`）、严禁无依据的可选链 `?.`、严禁 `?? 假默认值`。
2. **快速失败（Fail-Fast），严禁静默吞错与兜底造假**：
   - 业务层与适配器遇到 API 报错、转码失败或非法状态时**直接向上抛出异常**；严禁 `try/catch` 后静默吞错，严禁返回空字符串 `""`、空数组 `[]`、`0` 或伪造降级对象掩盖真实故障。
   - **唯一允许的异常捕获隔离点**：仅在常驻守护最顶层入口（`src/platform/runtime.ts` 的消息/后台任务运行器与 `src/platform/scheduler.ts` 的定时触发入口）做统一 `catch`，记录 `ERROR` 日志并向飞书用户发送明确失败提示，防止单次外部网络超时炸掉整个双 Bot 进程。
3. **确定性资源释放**：
   - 所有临时音频文件（TTS 分段 MP3、拼接列表、OPUS、WAV）必须在 `try ... finally` 中确定性删除，保证磁盘零残留。
4. **零冗余代码（KISS & YAGNI）**：
   - V1 商业 TTS **唯一实现火山引擎豆包 TTS**，严禁编写未启用的备用厂商适配器或切换开关。
   - 严禁编写无实质逻辑的 Wrapper 转发壳、抽象工厂类、未读写的表字段或配置项、注释掉的废弃代码。
   - **严禁编写任何审计系统**（无 `audit_logs` 表、无 OpenTelemetry/Prometheus 埋点）。
5. **禁写防御性单测**：
   - 测试只覆盖真实业务状态机、纯函数算法（FSRS / 英语升降级 / 文本分段）与外部边界解析；**严禁使用 `as any` 传入非法 `null/undefined` 测试内部强类型函数的防御单测**。

## 4. 里程碑执行与验证门禁纪律

- **严格遵守文件白名单**：每次任务仅允许创建或修改当前里程碑声明的白名单文件；发现契约冲突时停止并上报，禁止擅自跨界改其他模块。
- **硬性背压门禁**：每个里程碑交卷前必须在真实命令行跑通 `pnpm typecheck && pnpm test`（M6 起含 `pnpm build`），全部退出码为 `0` 且 `git status --short` 无临时脏文件。
- **Git 卫生**：未经总控或用户明确授权，子线程**严禁执行 `git push / pull / fetch`**。
