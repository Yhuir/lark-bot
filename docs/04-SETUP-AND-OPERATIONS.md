# 环境配置、飞书应用搭建与运维指南

> **文档版本**：v1.2
> **状态** · 飞书 Bot 配置、可选历史 3 分钟、历史离线导入与 Windows 部署。真机验收流程见 [M6](../PLAN.md#m6--装配与真机验收)。

---

## 1. 前置运行环境

| 依赖 | 最低版本 | 检查命令 | macOS 安装 / 启用参考 |
|---|---|---|---|
| **Node.js** | `22.x LTS` 或以上 | `node -v` | `brew install node@22` |
| **pnpm** | `10.x`（按项目锁定版本） | `pnpm -v` | `corepack enable pnpm` |
| **FFmpeg**（含 `ffprobe`） | `6.x` 或以上 | `ffmpeg -version && ffprobe -version` | `brew install ffmpeg` |
| **飞书客户端** | `V7.49` 或以上 | 飞书「关于」页面查看 | 升级至最新版（Card 2.0 音频组件与折叠面板硬要求） |

> 运行 `ffmpeg -encoders 2>/dev/null | grep libopus` 确认 FFmpeg 内置 `libopus` 编码器，预期有匹配输出。

Node.js 22/24 的标准发行版随附 Corepack，Node.js 25 起不再随附。若 `corepack` 缺失或报签名错误，运行 `npm install -g corepack@latest` 后执行 `corepack enable pnpm`。在仓库运行 `pnpm -v`，核对版本与 `package.json.packageManager` 一致。 [Corepack 安装说明](https://github.com/nodejs/corepack#how-to-install) · [pnpm 10 安装说明](https://pnpm.io/10.x/installation)

---

## 2. 飞书开放平台配置清单

在飞书开放平台为启用的 Bot 分别创建企业自建应用。每个应用使用长连接模式。 [飞书开放平台](https://open.feishu.cn/app)

- 应用 1：**历史随身听**（对应 `HISTORY_FEISHU_*`）
- 应用 2：**英语陪练**（对应 `ENGLISH_FEISHU_*`）
- 应用 3（可选）：**历史 3 分钟**（`history-brief`，对应 `HISTORY_BRIEF_FEISHU_*`）

为每个启用的应用执行以下步骤。

### 2.1 开启机器人能力
1. 进入应用后台 → **添加应用能力** → 添加 **机器人**。
2. 记录「凭证与基础信息」中的 **`App ID`** 与 **`App Secret`**。

### 2.2 权限管理（开通以下最小必要权限）
在「权限管理」搜索并批量开通：
- `im:message`（获取与发送单聊、群组消息）
- `im:message.p2p_msg:readonly`（读取用户发给机器人的单聊消息）
- `im:message:send_as_bot`（以应用身份发消息）
- `im:resource`（获取与上传图片或文件资源，**上传 OPUS 与下载用户语音必选**）

### 2.3 事件与回调配置（关键）
> **提示**：选择长连接模式保存时，飞书平台会校验客户端是否已建立过一次连接，因此在本地填好 `.env` 并启动程序后再点击「保存」长连接配置最顺畅。

1. **事件配置 → 订阅方式**：选择 **「使用长连接接收事件」**。
2. **添加事件**：勾选 **`接收消息 v2.0` (`im.message.receive_v1`)**。
3. **回调配置 → 订阅方式**：选择 **「使用长连接接收回调」**。
4. **添加回调**：勾选 **`卡片回传交互` (`card.action.trigger`)**。

### 2.4 飞书机器人自定义菜单配置清单

分别进入自建应用的「应用能力 → 机器人 → 自定义菜单」，启用单聊悬浮菜单。可点击执行的菜单项均选「发送文字消息」。飞书会将菜单名称直接发到单聊，Bot 按下表处理。

| 一级菜单名称 | 子菜单名称 | 对应命令 |
|---|---|---|
| 听今日课程 | 直接点击一级项 | `/now` |
| 课程操作 | 提交批改 | `/submit` |
| 课程操作 | 跳过本集 | `/skip` |
| 课程操作 | 切换专题 | `/topic` |
| 课程操作 | 课程目录（仅历史随身听） | `/catalog` |
| 课程操作 | 学习进度 | `/stats` |
| 设置与帮助 | 学习设置 | `/settings` |
| 设置与帮助 | 使用帮助 | `/help` |

历史随身听的「切换专题」和「课程目录」打开同一张目录卡。「看目录」查看分集与当前卷进度，「返回书目」回到原书目页，「学习本卷」换卷。英语陪练和历史 3 分钟的「切换专题」均提示发送 `/topic <主题>`。各 Bot 的设置卡显示推送时间，英语陪练另显示 L1–L4。保存菜单后按下一节发布新版本，发布生效后在对应机器人的单聊里检查。

### 2.5 版本管理与发布
1. 创建版本（如 `1.0.0`），设置可用范围为自己（或目标测试范围）。
2. 提交发布并审批通过后，在飞书搜索框找到对应机器人发起单聊。发送 `/start` 自动完成 `chat_id` 绑定。历史随身听空库时会回复导入提示。
3. 历史 3 分钟启用后，在独立单聊发送 `/start` 生成默认「安史之乱」大纲，再发送 `/now` 验证音频卡、三问和原文。另可用 `/topic <主题>` 建立自选历史专题。

---

## 3. 国内 AI 与语音服务账号准备

| 服务 | 用途 | 申请与关键配置提示 |
|---|---|---|
| **DeepSeek 开放平台** | 英语陪练与历史 3 分钟的大纲和剧本生成、各 Bot 的文字批改和问答，以及历史离线导入时提取要点、三问和知识卡。 | 获取 `API Key`。Base URL 为 `https://api.deepseek.com`，默认 `deepseek-flash`。 [DeepSeek 模型列表](https://api-docs.deepseek.com/api/list-models/) |
| **阿里云百炼（DashScope）** | `Qwen-Omni` 原生音频直听批改（英语纠音 + 历史语音复盘） | 开通对应地域（如北京）API Key；**Base URL 必须与 API Key 所属地域一致**（如 `https://dashscope.aliyuncs.com/compatible-mode/v1` 或带 WorkspaceId 的地域兼容域名）；使用支持多段音频的 `qwen3.5-omni-flash` 或 `qwen3.8-omni-flash`。 |
| **火山引擎豆包语音合成 2.0** | 中文说书与英文自然音色合成（V3 HTTP Chunked） | 在新版豆包语音控制台开通语音合成 2.0，从 API Key 管理获取密钥，从音色库选择与 `seed-tts-2.0` 资源匹配的中英文音色。 [火山引擎接口参考](https://docs.volcengine.com/docs/doubao-voice/unidirectional-streaming-text-to-speech-http?lang=zh) |

---

## 4. 环境变量契约模板（`.env.example`）

将 `.env.example` 复制为 `.env` 后填写凭证。应用从仓库根目录读取 `.env`，同名进程环境变量优先。启动时由 `src/config.ts` 校验配置。

```env
# === 基础运行配置 ===
NODE_ENV=production
LOG_LEVEL=info
DATABASE_PATH=./data/lark-bot.db

# === 每日推送（M H * * *，固定 Asia/Shanghai）===
CRON_PUSH=0 8 * * *

# === 飞书 Bot #1：历史随身听 ===
HISTORY_LIBRARY_PATH=./data/history-library
HISTORY_FEISHU_APP_ID=cli_xxxxxxxxxxxxxxxx
HISTORY_FEISHU_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

# === 飞书 Bot #2：英语陪练 ===
ENGLISH_FEISHU_APP_ID=cli_yyyyyyyyyyyyyyyy
ENGLISH_FEISHU_APP_SECRET=yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy

# === 可选飞书 Bot #3：历史 3 分钟 ===
# HISTORY_BRIEF_FEISHU_APP_ID=cli_zzzzzzzzzzzzzzzz
# HISTORY_BRIEF_FEISHU_APP_SECRET=zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz

# === 文本大模型（DeepSeek，OpenAI 兼容 json_object 协议）===
LLM_BASE_URL=https://api.deepseek.com
LLM_API_KEY=sk-xxxxxxxxxxxxxxxx
LLM_MODEL=deepseek-flash

# === 原生音频多模态模型（阿里云百炼 Qwen-Omni，强制 stream=true）===
OMNI_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
OMNI_API_KEY=sk-xxxxxxxxxxxxxxxx
OMNI_MODEL=qwen3.5-omni-flash

# === 火山引擎豆包语音合成 2.0（V3 HTTP Chunked）===
VOLC_TTS_API_KEY=xxxxxxxxxxxxxxxx
VOLC_TTS_RESOURCE_ID=seed-tts-2.0
HISTORY_TTS_VOICE=zh_male_m191_uranus_bigtts
ENGLISH_TTS_VOICE=en_female_dacey_uranus_bigtts
# HISTORY_BRIEF_TTS_VOICE=zh_male_m191_uranus_bigtts
```

> CRON_PUSH 提供默认上海时间。进程就绪后及运行期每分钟逐人巡检；每位用户可发 `/time 07:30` 修改时间，发 `/time off` 暂停，或打开 `/settings` 点选。请将含密钥的真实 `.env` 保留在本机，按 `.gitignore` 排除。

`HISTORY_LIBRARY_PATH` 接受绝对路径或相对仓库根目录的路径，默认 `./data/history-library`。启动时读取顶层的小写 `.json` 文件，空库只记录 WARN。已存在的文件若校验失败，修复日志所指的卷目和字段后再启动。

`HISTORY_BRIEF_FEISHU_APP_ID` 和 `HISTORY_BRIEF_FEISHU_APP_SECRET` 同时填写才启用历史 3 分钟。两项都留空时跳过启动，仅填一项时启动校验会指出缺失的变量。可选的 `HISTORY_BRIEF_TTS_VOICE` 留空时继承 `HISTORY_TTS_VOICE`。在 Windows 上将第三个应用的两项凭证填写在远端仓库的 `.env`，以便部署脚本检查连接。启用该 Bot 复用已有数据库和表结构。

---

## 5. 本地开发、真机冒烟与零代码数据管理

### 5.1 标准脚本命令（`package.json` scripts）

```bash
# 安装依赖（package.json 已声明 pnpm.onlyBuiltDependencies 允许编译 better-sqlite3）
pnpm install --frozen-lockfile

# 显式执行已生成的迁移（启动自动执行同一迁移）
pnpm db:migrate

# 类型检查与核心纯函数 / 状态机单元测试（离线零外部 API 依赖）
pnpm typecheck && pnpm test

# 真机外部 API 连通性冒烟校验（需配置真实 .env，实测 DeepSeek + 豆包分段 TTS 转 OPUS + Qwen-Omni 多段 WAV 听音）
pnpm smoke

# 开发模式运行（TypeScript 热启动）
pnpm dev

# 生产构建与启动
pnpm build && pnpm start

# 打开零代码数据库可视化后台（替代自研管理后台页面）
pnpm db:studio
```

### 5.2 使用 Drizzle Studio 查看与微调数据
无需开发任何 Web 管理界面，在本地运行 `pnpm db:studio`（底层调用 `drizzle-kit studio`），即可在浏览器中直接浏览与编辑 `learning_tracks`、`learning_episodes`、`learning_submissions`、`learning_fsrs_cards` 等全部表记录。

### 5.3 历史分集库离线导入与 Windows 同步

1. 在仓库根目录的 `data/history-source/` 放入有权使用的定稿原稿。`--input` 可指定单个 EPUB、TXT 或 Markdown 文件，也可指定由 TXT/Markdown 章节组成的目录。商业书稿、生成的分集 JSON 和临时归档均禁止提交或推送到 Git。默认 `data/` 已被忽略，自定义路径也需留在 Git 跟踪范围外。
2. 先预览章节、分集、字数和预估时长。`--dry-run` 在本机执行，无需模型密钥，也不写文件。默认优先在章节内按段落或句末切分，目标 1600 字，单集上限 2000 字，时长按每分钟 230 字估算。

   ```bash
   pnpm history:import --input data/history-source/volume-01.epub --id volume-01 --title '卷一' --dry-run
   ```

3. 确认分集后移除 `--dry-run` 正式导入。正式导入会将各集原稿提交给配置的 DeepSeek 接口提取学习资料，生成文件保留清洗后的原稿正文。默认产物是 `data/history-library/volume-01.json`，也可通过 `HISTORY_LIBRARY_PATH` 或 `--out` 改变输出位置。运行 `pnpm history:import --help` 查看别名、集数限制和字数参数。

   ```bash
   pnpm history:import --input data/history-source/volume-01.epub --id volume-01 --title '卷一'
   ```

4. 按 §6.3 配好 SSH 和 Windows 服务。若服务器仍使用旧版部署脚本，先用 `pnpm deploy:win` 部署包含 `-HistoryLibraryArchive` 的已提交版本。此时即可验证已配置的 Bot 就绪，未放书时历史随身听以空库模式运行。准备好完整书库后再执行同步。Windows 端同步需要 PATH 上的 `tar`。

   ```bash
   pnpm deploy:win --sync-history-library
   # 自定义本地来源时使用 --history-library-dir
   pnpm deploy:win --sync-history-library --history-library-dir '/本地私有目录/history-library'
   ```

   源目录依次取显式参数、进程环境变量、仓库根目录 `.env`、默认值 `./data/history-library`。代码照常走 Git bundle，书库使用单独的 SCP 归档。Windows 目标以远端仓库 `.env` 中的 `HISTORY_LIBRARY_PATH` 为准，未配置时用 `data\history-library`。有绝对路径时确保部署账户可写、服务账户可读，服务进程环境中避免配置不同的同名路径。

   同步按完整目录替换目标顶层的 `.json` 文件，保留其他文件和子目录。启动前终端应显示 `检测到 N 份历史分集库文件`，随后由 Node 严格校验书库并启动。服务就绪后，在历史随身听单聊发 `/catalog` 核对卷目和分集。已建轨使用原有快照。如需用更新后的分集重建当前卷，发送 `/topic <卷名>`。只部署代码时直接运行 `pnpm deploy:win`。

---

## 6. 生产部署与数据备份

### 6.1 单进程 7×24 托管（轻量云服务器 / 常开 Mac）
由于系统为单进程模块化单体，可使用 `systemd`（Linux）或 `pm2`：

```ini
# /etc/systemd/system/lark-bot.service
[Unit]
Description=Lark Multi-Bot Platform (History & English Learning Agents)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/lark-bot
EnvironmentFile=/opt/lark-bot/.env
ExecStart=/usr/bin/node dist/main.js
Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
```

> `TimeoutStopSec=20` 给应用的 15 秒停机预算留出余量。应用先停入站与调度，再等待在途任务；正常收尾时执行 WAL Checkpoint。超时后由下次启动及用户重试恢复持久化状态。

### 6.2 SQLite WAL 安全备份
因启用了 WAL 模式，直接 `cp lark-bot.db` 可能漏掉 `-wal` 日志文件。推荐使用 SQLite 官方在线备份命令，可由定时任务运行。

```bash
sqlite3 /opt/lark-bot/data/lark-bot.db ".backup '/opt/backups/lark-bot-$(date +%F).db'"
```

### 6.3 Windows 服务器（NSSM）长期托管与 Mac SSH 一键部署

**首次准备。** 在 Windows 上启用 OpenSSH Server，为部署账户配置密钥登录和服务管理权限。在固定目录检出目标分支，按第 4 节准备仓库根目录的 `.env`，使用 `LOG_LEVEL=info`（或 `debug`、`trace`）让就绪消息写入日志。安装 Git、Node.js 22+、项目锁定版本的 pnpm、FFmpeg（含 ffprobe）和 NSSM，并将工具目录加入 PATH。服务默认以 LocalSystem 运行，该账户需要读取程序和配置、执行 Node 和 FFmpeg，并能写入数据与日志目录。部署账户和服务使用的工具目录应仅允许受信任的管理员或部署账户写入。 [NSSM 命令参考](https://nssm.cc/commands)

若 SSH 终端找不到已安装的 Node 或测试报 `spawn ffmpeg ENOENT`，可在当前 PowerShell 会话中重新读取系统和用户 PATH，再运行验证。部署脚本会自动合并这些路径。

```powershell
$env:Path = ([Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User'), $env:Path) -join ';'
Get-Command node, pnpm.cmd, ffmpeg, ffprobe
pnpm.cmd typecheck
if ($LASTEXITCODE -eq 0) { pnpm.cmd test }
```

在 Windows 仓库根目录的管理员 PowerShell 中运行以下命令，即可按当前检出的代码安装服务。已有服务时，`-Install` 会重新应用配置。首次运行前请关闭同目录中手工启动的 Bot 进程，确保数据库只有服务在使用。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ".\scripts\deploy-win.ps1" -Install
```

**从 Mac 或 Linux 触发。** 首次使用前，确认服务器已检出支持 `-BundlePath` 的部署脚本。`pnpm deploy:win` 将本地目标分支已提交的版本打成 Git bundle，通过 SSH 传至远端用户目录，Windows 从该文件快进同步，无需直连 GitHub。先核实服务器主机密钥并保存到 SSH 的 known_hosts。在本地仓库根目录创建 `.deploy.local.env`，按 Bash 赋值格式填写。文件只保存在本机，已导出的同名环境变量优先。下列主机、目录和密钥名均为示例。

```bash
DEPLOY_SSH_HOST='user@host.example'
DEPLOY_REMOTE_DIR='D:\Services\lark-bot'
# 通过 SSH 配置或 agent 选密钥时可省略下一行
# DEPLOY_SSH_KEY='~/.ssh/example_deploy_key'
DEPLOY_SERVICE_NAME='LarkBot'
DEPLOY_BRANCH='main'
```

| 本地命令 | 服务器上的操作 |
|---|---|
| `pnpm deploy:win -- --install` | 从 bundle 快进同步目标分支，再注册或更新服务。 |
| `pnpm deploy:win` | 确认服务存在、工作区干净且处于目标分支，从 bundle 快进同步后部署。 |
| `pnpm deploy:win -- --push` | 先确认本地工作区干净且处于目标分支，推送成功后再触发服务器日常更新。 |
| `pnpm deploy:win --sync-history-library` | 在常规代码部署中通过独立 SCP 传输私有分集库，停服并备份后替换 Windows 库。详见 §5.3。 |

每次只运行一次部署。脚本先安装锁定依赖、构建并检查 `dist\main.js`，成功后才请求停服。NSSM 给 Node 18 秒处理控制台停止信号。服务停止后，脚本将 `data\*.db` 与残留的 WAL、SHM 文件备份到 `backups\yyyyMMdd-HHmmss\`，默认按修改时间保留最近 7 份。在 Windows 本机运行脚本时可用 `-BackupKeep` 指定保留份数。使用自定义数据库目录时另按 6.2 节备份。

启动后，脚本最多等待 25 秒，在本次新增日志中确认 `history` 和 `english` 的 `ws client ready`。远端仓库 `.env` 同时填有两项历史 3 分钟的凭证时，还会检查 `history-brief`。所需连接均就绪后终端显示 `Deploy succeeded`。若停服后的备份或配置步骤失败，服务可能仍处于停止状态；修复报错后用相同模式重跑。启动失败时检查终端的本次日志，以及服务器上的 `logs\stdout.log` 和 `logs\stderr.log`。两份日志均启用 10 MiB 在线轮转。

---

## 7. 常见故障与错误码速查表

| 现象 / 错误码 | 根本原因 | 解决方案 |
|---|---|---|
| 飞书发卡报错 `300220` (`audio elem don't support forward`) | Card JSON 2.0 包含 `audio` 组件但未禁用转发 | 检查卡片根节点 `config.enable_forward` 是否显式设为 `false` |
| 飞书发卡报错 `300230` | 同一张卡的 `audio_id` 重复 | 在整个卡片 JSON 中为每个音频元素分配以字母开头的唯一 ID |
| 飞书发卡报错 `300240` | 发卡应用无法读取音频 `file_key` | 核对该 key 来自同一 Bot 的 `client.im.file.create`，上传类型为 `opus` |
| 卡片音频显示降级占位图无法播放 | 飞书客户端版本低于 `V7.49` | 升级手机/桌面端飞书客户端至最新版本 |
| 音频播放器进度条显示 `00:00` 或错乱 | `im.file.create` 上传 OPUS 时 `duration` 缺失或单位错误 | 将 `ffprobe` 秒数换算为正整数毫秒传入上传参数（注意 Card JSON 2.0 `audio` 元素不传 `duration`） |
| 点击【提交批改】提示卡片交互超时 | 回调处理器在返回响应前同步等待 LLM 批改 | 确保 `onCardAction` 仅校验参数并立即返回 Toast，耗时任务放入 `ctx.runInBackground` |
| DeepSeek 请求返回 `400 Bad Request` | 误用了 OpenAI 专有的 `json_schema` 或 Prompt 未包含 `"json"` 单词 | 确认使用 `response_format: { type: 'json_object' }` 且 System Prompt 显式含 `"json"` 与 `z.toJSONSchema()` |
| 火山豆包 TTS 返回 `40402003` | 单次请求的 `req_params.text` 超长 | 检查三级切分后每段 ≤240 个 Unicode 码点且 ≤900 UTF-8 字节，再用 FFmpeg 拼接转 OPUS |
| 火山豆包 TTS 返回 HTTP `401` | `X-Api-Key` 缺失或无效 | 核对 `VOLC_TTS_API_KEY` 为新版豆包语音控制台签发的有效 API Key |
| 火山豆包 TTS 返回 `45000000` | 音色 ID 有误或未获得该音色的使用权限 | 核对账户已开通 `VOLC_TTS_RESOURCE_ID` 对应资源，且 `HISTORY_TTS_VOICE`、`ENGLISH_TTS_VOICE` 选用了该资源下已授权的音色 |
| 阿里云百炼 `Qwen-Omni` 流式设置错误 | 未开启 `stream: true` | 确认 `platform/ai/llm.ts` 固定传 `stream: true` 并拼接 `delta.content` |
| 阿里云百炼 `Qwen-Omni` 报音频格式无效 | 直接传了 `.opus` 或未加 Data URI 前缀 | 确认在临时目录内用 `convertOpusToWav` 转 WAV，且 `input_audio.data` 以 `data:audio/wav;base64,` 开头 |
| `better-sqlite3` 启动报找不到 `.node` 绑定 | `pnpm` v10 默认拦截原生编译安装脚本 | 确认 `package.json` 含 `"pnpm": { "onlyBuiltDependencies": ["better-sqlite3"] }` 后重跑 `pnpm install` |


飞书错误码以 [发送消息 API](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create?lang=en-US) 为准。

## 8. 恢复演练

在测试 Bot 与测试数据库执行。用日志、SQLite 状态和客户端卡片核对结果。

1. **晚启动或休眠**。让进程跨过该用户当日有效推送时刻后启动或唤醒。核对当天自动推送一次，之后巡检及同日换专题均不会再次自动推送。新专题可用 `/now` 手动验证。
2. **音频卡断点**。在上传成功且剧集已写为 `ready` 后，使一次发卡请求失败。恢复后等待巡检或发 `/now`。核对同一剧集沿用原 `file_key` 进入 `pushed`，期间无额外 LLM/TTS 请求。若网络故障发生在飞书可能已收下消息时，在防重窗口内用相同自动发卡参数补跑。
3. **批改反馈断点**。在复盘与 FSRS 已落库后使反馈卡发送失败，恢复网络后重按原【提交批改】，或在无当前待复盘集时发 `/submit`。核对重发内容来自 `feedback_json`，模型及 FSRS 更新次数保持原值。
4. **停机**。有在途任务时发送 `SIGTERM`，核对停止接收新业务、在预算内完成落库和正常关闭。重启后核对 SQLite 状态及恢复路径。对正常结束和可捕获失败，检查 `os.tmpdir()/lark-bot/` 下对应任务的 UUID 子目录已删除。
