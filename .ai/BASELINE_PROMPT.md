# BASELINE_PROMPT — oahcom/9router

- Repository: `oahcom/9router`
- Default Branch: `main`（GitHub 默认主分支；`vm-43-ubuntu` 的 `master-oa` 与 `9router-local` 的 `stable/20261130` 仅作待整改的历史运行检出，新 PR 与基线收敛统一以 `main` 为准）
- Stack: Plain JavaScript ESM（无 TypeScript）、Next.js standalone (`custom-server.js`)、`open-sse/` 路由与格式翻译引擎、SQLite (`src/lib/db/`)、`cli/` 独立 npm 包、Vitest (`tests/`)
- Baseline Date: `2026-12-05`
- Authority Sources: `CLAUDE.md`, `docs/ARCHITECTURE.md`, `open-sse/AGENTS.md`, `package.json`

## 1. 定位与边界

本仓库是本地 AI 路由网关与 Next.js 控制台（`9router-app` + `cli/`），暴露 OpenAI 兼容入口（`/v1/*`）并经 `open-sse/` 路由与协议翻译对接 40+ 上游模型服务商。

- 模块边界：`src/` 为 Next.js 应用与 API 胶水层；`open-sse/` 为服务商无关的路由与翻译引擎（可独立复用）；`cli/` 为独立版本化启动器包。
- 持久化事实：状态存储已由旧 `db.json` 迁移为 `src/lib/db/` SQLite 层（`bun:sqlite -> better-sqlite3 -> node:sqlite -> sql.js`）；新代码应从 `@/lib/db/index.js` 导入，而非新增对 `localDb.js` 兼容层的依赖。
- 与 `auto-swicth-ip` 边界：9router（默认端口 20127/20128）经 `outboundProxyUrl=http://127.0.0.1:7890` 走 sing-box 出站，不直接管理 WARP 隧道或代理节点轮换。

## 2. 分支与发布规则

- 统一以 `main` 为默认主分支与基线收敛目标，基于 `main` 拉取 `fix/*` / `feat/*` 分支开发并提交 PR，采用 Conventional Commits（如 `fix(translator): ...`）；`master-oa` 与 `stable/20261130` 仅作历史运行检出，不再作为新开发基线。
- 根目录 `9router-app` 与 `cli/` 独立维护版本号，变更记录写入 `CHANGELOG.md`。
- GitHub Workflows（`docker-publish.yml`、`tray-binaries.yml`、`gitbook-pages.yml`）用于发布镜像/客户端/文档；本地生产发布须执行 `npm run build`（触发 `postbuild`：`scripts/copy-standalone-assets.mjs` 与 `scripts/postdeploy_gate.sh postbuild`）。

## 3. 审查与验收红线

- 安全第一（PR 最高优先级）：审查认证、`JWT_SECRET`/`INITIAL_PASSWORD`/`API_KEY_SECRET`/`MACHINE_ID_SALT` 凭据泄露、`custom-server.js` 客户端 IP 提取与 `X-Forwarded-For` 剥离（仅信任环回反代）、以及 SSRF 风险。
- 翻译器与注册表约束：新增 translator 必须在 `open-sse/translator/index.js` 显式导入以触发自注册；`open-sse/providers/registry/index.js` 由 `scripts/migrate-registry.mjs` / `injectDisplayToRegistry.mjs` 生成，不可手改；`open-sse/rtk/` 必须保持 Fail-Open 且跳过 `is_error` 结果。
- 测试与基线门禁：全量 Vitest 存在上游已知红灯，须用 `npm run test:baseline`（`scripts/check-known-fails.mjs`）或 `tests/__baseline__/verify-no-regression.mjs` 判定零回归；改动 provider/alias 逻辑后必须运行 `tests/__baseline__/verify-*.mjs`；代码风格检查 `npx eslint .`。

## 4. 禁止事项

- 严禁修改或破坏 `custom-server.js` 对不可信 `X-Forwarded-For` 的剥离保护。
- 严禁在 `open-sse/` 中硬编码 role/block/model 字符串或引入未导入的 translator 文件。
- 严禁使用默认弱口令 `INITIAL_PASSWORD=123456` 上线，或将 `.env`、`data.sqlite`、OAuth 凭据提交入库。
- 严禁仅凭原始 `vitest run` 局部输出忽略基线回归检查。
