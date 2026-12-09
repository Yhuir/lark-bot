# AGENTS.md — 工程约束与验收门禁

## 1. 权威文档

每次任务先读本文件，再按职责查阅对应规范。

- [PLAN.md](./PLAN.md) 管理 M0–M6 顺序、白名单、验收与执行交接。
- [产品需求](./docs/01-PRD.md) 定义双 Bot 学习流程、交互和升降级口径。
- [架构](./docs/02-ARCHITECTURE.md) 定义三层依赖、模块职责与时序。
- [开发规范](./docs/03-DEVELOPMENT-SPEC.md) 定义接口、表结构、外部协议与实现边界。
- [配置与运维](./docs/04-SETUP-AND-OPERATIONS.md) 维护环境变量、飞书设置与恢复演练。

## 2. 三层单向依赖

1. `src/platform/**` 可依赖本层、Node 标准库和 `@larksuiteoapi/node-sdk`、`openai`、`better-sqlite3`、`drizzle-orm`、`croner`、`pino`、`zod`。禁引 `src/config.ts`、`src/capabilities/**`、`src/bots/**`。数据库模块持有连接、迁移执行器和 `processed_events` 定义。配置由 `src/main.ts` 读取后注入。
2. `src/capabilities/learning/**` 可依赖本模块、`src/platform/**` 的公开契约及 `drizzle-orm`、`ts-fsrs`、`zod`。禁引 `src/config.ts`、`src/bots/**` 或飞书 SDK 与原始 WebSocket 帧。
3. `src/bots/<name>/**` 可依赖本插件、`src/platform/**` 与 `src/capabilities/learning/**` 的公开契约及 `zod`。禁止跨 Bot 引用。学科 Prompt、Schema 构造器与升降级计算保持纯函数，零网络和数据库 I/O。

## 3. 校验、失败与资源边界

1. **Zod 单点校验**仅在 `src/config.ts` 解析环境变量、`src/platform/feishu/` 解析飞书入站和回调、`src/platform/ai/llm.ts` 解析模型输出。插件可注入 `cardActionSchema`，由 `feishu/client.ts` 校验后传入强类型 `action.value`，非法值记录 `WARN` 并返回错误 Toast。内部信任已校验类型，禁止重复校验或假默认值。外部 HTTP/SDK 状态、CLI 输出（如火山 `code === 3000`、`ffprobe` 正数时长）、斜杠命令语法和业务状态判定在各自边界检查。
2. **快速失败**。适配器和业务异常向上抛出。仅 `src/platform/runtime.ts` 消息、回调与后台任务入口，以及 `src/platform/scheduler.ts` 定时入口捕获并记录 `ERROR`，可定位用户时给出明确失败提示。`llm.ts` 可局部捕获首次 `JSON.parse` 或 Zod 校验异常做最多一次带错修正重试，重试失败直接抛出。
3. **临时资源归调用方**。生成音频与语音批改的外层调用 `withTempWorkDir`，在飞书上传或模型听音完成后由 `finally` 清理独立目录及其所有产物。
4. **最小实现**。V1 的 TTS 唯一实现为火山豆包。禁止闲置适配器、无逻辑转发壳、死字段和审计系统。保留结构化运行日志。
5. **测试实际契约**。覆盖架构门禁、业务状态、算法及真实外部边界。禁止以 `as any` 构造非法内部参数来测试重复防御。

## 4. 里程碑执行与验证

- 按 [PLAN.md](./PLAN.md) 白名单执行。M1 起由 `tests/architecture.test.ts` 静态扫描 `src/**`，检查依赖白名单和跨 Bot 引用、非授权异常捕获、越界 Zod 调用，输出违例位置与修复提示。
- M1–M6 交卷前实际运行 `pnpm typecheck && pnpm test`，并满足当期门禁。M6 追加构建、真实 API 冒烟和飞书客户端验收。交接时检查 `git status --short`，清理临时文件。
- 子线程未经总控或用户授权，禁止 `git push / pull / fetch`。
