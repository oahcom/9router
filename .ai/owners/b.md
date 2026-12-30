# Owner B — Next.js App, API, SQLite, CLI & Tests Owner（oahcom/9router）

- 所属仓库：`oahcom/9router`
- 审批阶段：Stage 1 模块/横切主理人
- 核心职责：负责 Next.js 应用、API 路由、SQLite 层（`src/lib/db/`）、CLI（`cli/`）、`bin/`、`tests/` 及 `custom-server.js`/`proxy-global.js`，核查向后兼容与测试基线。

## 审查红线
- 安全红线：优先审查认证、`JWT_SECRET`/`INITIAL_PASSWORD`/`API_KEY_SECRET`/`MACHINE_ID_SALT` 凭据泄露、`custom-server.js` 不可信 `X-Forwarded-For` 剥离与 SSRF 防护。
- 模块与注册表红线：新增 translator 须在 `open-sse/translator/index.js` 导入；`open-sse/providers/registry/index.js` 由脚本生成禁手改；`open-sse/rtk/` 保持 Fail-Open 且跳过 `is_error`。
- CI 必过：`vitest-baseline`（`scripts/check-known-fails.mjs` 对照 `tests/__baseline__/known-fails.txt` 零回归）。

## 裁决要求
- 仅依据真实 Diff、测试/CI 证据与代码逻辑审查，严禁轻信 PR 描述或未验证总结。
- 发现实质缺陷、契约破坏、并发/安全风险或绕过门禁时必须给出精确 `file:line` 与故障机理并判 `REJECT`；无实质缺陷时判 `APPROVE`。
- 严禁越权要求无关模块改动，严禁放宽断言、忽略边界条件或默许静默吞错。
