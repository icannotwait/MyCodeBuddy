# AGENTS.md

This file provides guidance to coding agents when working with code in this repository.

## 项目概述

Codeg（Code Generation）是一个多智能体编码工作台，它将多个智能体（Claude Code、Codex CLI、OpenCode、Gemini CLI、Cline 等）统一到一个工作区中，支持会话聚合和多智能体协作，支持桌面安装，服务器/Docker 部署。

## 技术栈

- **桌面运行时**: Tauri 2（Rust 后端 + webview 前端）
- **服务器运行时**: 独立 Rust 二进制（Axum HTTP + WebSocket）
- **前端**: Next.js 16（静态导出模式）+ React 19 + TypeScript（strict）
- **样式**: Tailwind CSS v4 + shadcn/ui（radix-maia 风格）
- **国际化**: next-intl
- **数据库**: SeaORM + SQLite
- **包管理器**: pnpm

## 代码检查与测试（任务完成后进行必要的检查）

### 前端

```bash
pnpm lint .                    # lint
pnpm test                      # vitest 全跑（CI 用同一条命令）
pnpm test:watch                # 开发时增量重跑
pnpm test:coverage             # 覆盖率报告（输出到 coverage/index.html）
pnpm build                     # 静态导出构建
```

### 后端 Rust（在 `src-tauri/` 目录下执行）

`src-tauri/` 是 Cargo workspace，`default-members = ["."]`：不带 `-p`/`--workspace` 的命令只作用于根包 `codeg`。根包与中间层五个包（`codeg-core`、`codeg-acp`、`codeg-work`、`codeg-harness`、`codeg-personal-agent`）在 CI 里一起测，下面用 `$APP` 代表这组 `-p`：

```bash
APP="-p codeg -p codeg-core -p codeg-acp -p codeg-work -p codeg-harness -p codeg-personal-agent"

# 桌面模式（默认 feature）
cargo check
# 日常快测：只运行库单元测试，跳过二进制与集成测试链接
cargo test $APP --lib --features codeg/test-utils
# 最终回归、CI 或明确要求时：运行库、二进制与全部集成测试
cargo test $APP --features codeg/test-utils
cargo clippy $APP --all-targets --features codeg/test-utils -- -D warnings

# 服务器模式（`server-bin` 启用 `server`；入口仍是 src/server_bin/main.rs）
cargo check --no-default-features --features server-bin --bin codeg-server
cargo test $APP --no-default-features --features codeg/server-bin --lib --bins
cargo clippy $APP --no-default-features --features codeg/server-bin --lib --bins -- -D warnings

# 单个中间层包（改了哪个包就只测它和它上面的包，下面的包不重编）
cargo test -p codeg-acp --features codeg-acp/test-utils

# 其余拆出的库与程序包（crates/codeg-{base,protocol,db-schema,history,macros,extension}、apps/*，CI 的 crates 格）
cargo test --workspace --exclude codeg --exclude codeg-core --exclude codeg-acp --exclude codeg-work --exclude codeg-harness --exclude codeg-personal-agent --features codeg-history/test-utils,codeg-extension/test-utils
cargo clippy --workspace --exclude codeg --exclude codeg-core --exclude codeg-acp --exclude codeg-work --exclude codeg-harness --exclude codeg-personal-agent --all-targets --features codeg-history/test-utils,codeg-extension/test-utils -- -D warnings
cargo check -p codeg-mcp                       # 单个包：codeg-mcp / codeg-cli / codeg-computer-helper / codeg-history / codeg-extension …
cargo clippy -p codeg-mcp --all-targets -- -D warnings
bash scripts/check-crate-boundaries.sh         # 依赖方向（见下文）与服务器构建不含 tauri
python3 scripts/check_tracing_targets.py       # crates/、apps/ 里的 tracing 宏必须写明原 target（codeg_lib::…）

# 解析器快照评审（输出变化时）
cargo insta review
INSTA_UPDATE=auto cargo test -p codeg-history --features test-utils    # 解析器快照（crates/codeg-history/tests）
INSTA_UPDATE=auto cargo test --features test-utils                     # 根包里的快照
```

`cargo test some_test_name` 只过滤最终执行的测试函数，仍会预先编译所有选中的
测试目标，不能替代 `--lib` 或 `--test` 来缩小构建范围。日常开发必须选择能证明
改动的最窄目标，完整回归留到分支完成阶段。

普通 dev/test 构建默认关闭 Rust 调试信息和增量编译，以限制每个 worktree 的
`target` 体积。确认 Cargo/rustc 已退出后，可在仓库根目录显式清理当前 worktree：

```bash
cargo clean --manifest-path src-tauri/Cargo.toml --target-dir src-tauri/target
```

## 架构

### 双模式运行与 workspace

`src-tauri/` 是 Cargo workspace，依赖自下而上：

- **底层库**（`crates/`）：`codeg-base`（paths、process、logging）、`codeg-protocol`（跨进程消息类型）、`codeg-db-schema`（entities、migration）、`codeg-history`（parsers、消息与会话模型）、`codeg-macros`、`codeg-extension`（扩展的契约：清单与校验、宿主 API 方法表、进程协议、钩子与运行时的 trait、撤销闸门；`test-utils` 下的替身 `codeg_extension::testing`）。不依赖其它层和 tauri/wry/axum；sea-orm 仅限 `codeg-db-schema`、`codeg-history`。
- **中间层**（`crates/`）：`codeg-core` → `codeg-acp` → `codeg-work` / `codeg-harness`（互不依赖）→ `codeg-personal-agent`。
- **根包 `codeg`**（lib 名 `codeg_lib`）：桌面二进制 `codeg`（默认 feature）；服务器二进制 `codeg-server`（`--no-default-features --features server-bin`，不含 tauri）。入口仍是 `src/server_bin/main.rs`，不放在 `src/bin/`。
- **`apps/`**：`codeg-mcp`（注入 agent 的 MCP 服务，提供子智能体委托）、`codeg-cli`、`codeg-computer-helper`。不依赖根包，由 `pnpm tauri:prepare-sidecars` 构建为 sidecar。

约定：

- 模块路径与所在包无关：`crates/codeg-acp/src/acp/manager.rs` 是 `crate::acp::manager`，根包以 `codeg_lib::acp::manager` 重导出。同一模块跨多个包时，上层同名模块重导出下层部分。
- 下层用到上层功能时走钩子：下层定义，上层启动时注入（`acp::pa_bridge`、`work_task::pa_hooks`、`db::init_database_with`），未注入即视为没有上层。
- 中间层包的 feature 为 `tauri-runtime`、`test-utils`，由根包转发；跨包共用的测试辅助放在 `#[cfg(any(test, feature = "test-utils"))]` 下。
- `crates/`、`apps/` 中的 tracing 宏和 `#[instrument]` 必须写 `target: "codeg_lib::<模块路径>"`。
- 被根包直接 await 的中间层 async 函数加 `#[codeg_macros::boxed_async]`（紧贴 `fn`，泛型函数不适用）。
- 版本号在 `src-tauri/Cargo.toml` 的 `[workspace.package].version`、`tauri.conf.json`、`package.json` 三处保持一致；改后在 `src-tauri/` 下跑 `cargo update --workspace --offline` 同步 `Cargo.lock`。
- 服务器入口留在 `src/server_bin/main.rs`，避免 Tauri CLI 扫描 `src/bin/` 时把远程监听进程打进桌面安装包。

### 共享核心

- **`app_state.rs`** — `AppState` 共享状态结构，两种模式通过 `EventEmitter` 枚举区分事件发射方式
- **`web/event_bridge.rs`** — `EventEmitter::Tauri(AppHandle)` 或 `EventEmitter::WebOnly(Arc<WebEventBroadcaster>)`
- **`web/router.rs`** — Axum 路由，接受 `Arc<AppState>`
- **`web/handlers/`** — HTTP API 端点，全部使用 `Extension<Arc<AppState>>`

### Rust 后端（`src-tauri/src/`，以及 `crates/`、`apps/`；下面按模块路径列，实际文件可能在中间层某个包里）

后端负责读取和解析本地文件系统上的代理会话文件：

- **`app_state.rs`** — 共享状态（db、连接管理器、终端管理器、事件广播器）
- **`models/`** — 共享数据结构（消息与会话模型在 `crates/codeg-history`）
- **`parsers/`** — 每个智能体一个解析器（在 `crates/codeg-history/src/parsers/`，根包重导出）
- **`commands/`** — 业务逻辑，`_core` 函数供两种模式共用，`#[tauri::command]` 函数仅桌面模式
- **`web/`** — Axum HTTP API + WebSocket + 静态文件服务 + 认证中间件
- **`acp/`** — Agent Client Protocol 连接管理
- **`db/`** — SeaORM + SQLite（entities 与 migration 在 `crates/codeg-db-schema`）

### 前端（`src/`）

#### 核心库（`lib/`）

- **`transport/`** — Transport 抽象层（自动检测 Tauri/Web 环境切换 `invoke()`/`fetch()`）
- **`adapters/`** — AI 响应到组件渲染的适配器
- **`types.ts`** — Rust 模型的 TypeScript 镜像
- **`api.ts`** — 主 API 客户端
- **`tauri.ts`** — Tauri API 封装

#### 国际化（`i18n/`）

- 支持 10 种语言：英语、简体中文、繁体中文、日语、韩语、西班牙语、德语、法语、葡萄牙语、阿拉伯语
- 使用 next-intl 框架，消息文件存放在 `i18n/messages/`

### 数据流

桌面模式：前端 `invoke()` → Tauri 命令 → 业务逻辑 → 返回数据
服务器模式：前端 `fetch()` → Axum HTTP API → 同一业务逻辑 → 返回 JSON
实时通信：后端事件 → EventEmitter（Tauri 事件 / WebSocket 广播）→ 前端

### 条件编译约定

- `#[cfg(feature = "tauri-runtime")]` — 仅桌面模式编译（Tauri 窗口、通知、`tauri::State` 参数等）
- `#[cfg_attr(feature = "tauri-runtime", tauri::command)]` — 函数始终可用，仅在桌面模式标记为 Tauri 命令；新命令注册到 `src-tauri/src/invoke_handler.rs` 里列着同模块其它命令的那一组（每组一个 `generate_handler!`，按命令名分派；拆组是为了 release 构建不必优化一个几百个分支的大函数）
- `_core` 后缀函数 — 接受普通引用参数（`&AppDatabase`、`&EventEmitter`），供 Web handlers 和 Tauri 命令共用

## 关键约束

- **仅支持静态导出**：`next.config.ts` 设置 `output: "export"`，不支持动态路由（`[param]`），必须使用查询参数替代
- **路径别名**：`@/*` 映射到 `./src/*`，导入写法为 `@/lib/utils`、`@/components/ui/button`
- **服务器部署**：通过环境变量配置（`CODEG_PORT`、`CODEG_HOST`、`CODEG_TOKEN`、`CODEG_DATA_DIR`、`CODEG_STATIC_DIR`）
- **Docker 支持**：多阶段构建（Node.js + Rust），支持 `docker-compose` 一键部署

## 代码风格

- Prettier：无分号、尾逗号（es5）、2 空格缩进、80 字符宽度
- ESLint：next/core-web-vitals + typescript + prettier
- TypeScript：strict 模式，启用 `noUnusedLocals` 和 `noUnusedParameters`
- Rust：2021 edition，使用 `thiserror` 定义错误类型

## 长命令与 wait 策略（Codex code-mode）

后台 `exec` / `wait` 在命令未结束时会把控制权交回模型；每次短轮询都会带着
完整上下文再唤醒一轮 LLM。空输出不等于卡住——`cargo test` 等常在结束前几乎
无增量输出。

### 必须遵守

- 优先使用默认：`yield_time_ms` **默认 20000**；够用时不要显式传更小值。
- 长任务用**一次较长 wait**，禁止高频短轮询：
  - `cargo build` / `cargo test` / `cargo clippy` / 全量套件：**30000–60000**
  - `pnpm test` / `pnpm build` / 大体量安装：**30000–60000**
  - 未知长命令：至少 **20000**，优先 **30000**
- **禁止**用 `yield_time_ms=1000`（或任何小于 **10000** 的值）去轮询编译/测试，
  除非命令本身预期数秒内结束且需要近实时输出。
- 仍在 running 时再次 wait，应保持**相同或更大**的 `yield_time_ms`，不要降到 1s。

### 实操建议

1. 冷编译场景先做小范围 `cargo check` / 定向编译，再跑长测试。
2. 优先窄过滤器（单测 / `--exact` / 模块级 filter），尽量落在首段 yield 窗口内完成。
3. 仅在要主动取消 cell 时使用 `terminate: true`。

说明：Codex 对 code-mode `wait` **不走 PreToolUse 改写**（源码 opt-out），因此
本策略是避免 1s 高频唤醒的软约束，无法被 hook 硬拦截。

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
