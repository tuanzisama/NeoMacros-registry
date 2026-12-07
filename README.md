# NeoMacros-registry

NeoMacros 的官方包市场（registry）服务：参考 npm/maven 的自建 registry，支持用户注册/登录、发布与下载，包分公开/私有（个人命名空间，`package_id = author.name` 的 author 段即命名空间）。

| 项 | 内容 |
| --- | --- |
| 状态 | **设计定稿，实施未开始**（R-P0 脚手架待启动；进度台账 `plan/registry-tasks.md` 随 R-P0 建立） |
| 技术栈 | Node.js · NestJS + TypeScript · better-auth（邮箱密码 + GitHub OAuth）· PostgreSQL（Drizzle）· S3 兼容对象存储 |
| 协议 | Registry Protocol v1：npm 风格 packument + REST（非 CouchDB 兼容），见设计文档 §7 |
| 设计方案 | [docs/registry-design.md](docs/registry-design.md) —— **本仓这份是权威版本**；neomacros 仓 `plan/registry-design.md` 保留为初始快照，不再更新 |

## 客户端接入（姊妹仓库）

| 仓库 | 接入内容 | 阶段 |
| --- | --- | --- |
| [neomacros](../neomacros)（mod） | MarketService 重写为 registry client；删静态 index.json 源（0.10 硬断裂）；发布打包端点 | R-P4 |
| [NeoMacros-editor](../NeoMacros-editor) | 账号区（注册/登录/OAuth/API keys）、发布向导、我的包、源凭据 | R-P5 |
| [NeoMacros-Docs](../NeoMacros-Docs) | 发布指南、协议人读版、官方源生成链路退役 | R-P6 |

## 仓库惯例

- 本地 `main`，**暂无远程**——远程创建与推送时机由维护者决定。
- `docs/` 入库；实施台账 `plan/` 也入库（新仓无 mod 仓的 gitignore 惯例，方案与台账即文档）。
- 发布治理口径：自动发布 + 基础防线（Schema 校验、限额、rate limit、举报、unpublish 72h 窗口）。

## 版本矩阵（RG-0-2 实测，2026-12-07）

Phase 0 better-auth spike 实际运行/验证过的版本组合；升级时按本表回归。

| 包 | 版本 | 要点 |
| --- | --- | --- |
| better-auth | 1.7.29（ESM-only） | Kysely 用法是 `database: { db, type: "postgres" }`（`db` 字段放 Kysely 实例，见 @better-auth/core init-options）；`toNodeHandler` 来自 `better-auth/node`；核心包自 1.7.4 起**不含** api-key 插件 |
| @better-auth/api-key | 1.7.29（2026-12-07 已安装，与核心同版本） | 数据面唯一凭证插件；`defaultPrefix 'neom_' + defaultKeyLength 40`（键为 `neom_`+40 位字母数字，非 hex，见 RG-P0 报告附录 A）；owner 字段是 `referenceId` 而非文档写的 `userId` |
| @better-auth/cli | latest = 1.4.21（**无 1.7.x 线**） | CLI 打包自己的 better-auth core（1.4.21）；实测其 migrate 产出的表被 1.7.29 的 getMigrations 判定为完整无缺。优先用程序化 `getMigrations`（`better-auth/db/migration`，版本自洽） |
| kysely | 0.29.9 | **纯 ESM**（`"type": "module"`） |
| NestJS | 12.6.3（@nestjs/* 也 ESM-only） | `app.use()` 即时注册；init() 才挂 parser/router —— create() 与 listen() 之间的 use() 先于全局 json parser |
| express | 5.3.0 | `app.use('/api/auth', toNodeHandler(auth))` 前缀挂载即可（better-call 会用 baseUrl+req.url 还原完整路径），不需要 Express 5 的 `*splat` 通配语法 |
| pg | 8.23.1（CJS） | 无原生编译依赖 |
| Node | 24.22.3（mise） | 原生 require(esm) 支持 prod/tsx；**jest 必须** Node ≥ 24.9 且 `NODE_OPTIONS=--experimental-vm-modules` |
| jest / ts-jest | 30.5.2 / 29.4.15 | ESM-only 依赖经原生 require(esm) 加载；本地/CI 跑测试统一 `NODE_OPTIONS=--experimental-vm-modules`（见 plan/reports/RG-P0-auth.md） |
| @nestjs/throttler | 6.8.0（CJS） | RG-1-5：**非全局**——仅 `/-/v1/login`（10/10min/IP，`ContractRateLimitGuard`+`@Throttle`）；`/api/auth/*` 在 express 层走 `mount.ts` 内置固定窗口限流（sign-up 5/h/IP，429 契约体 `{"error":{"code":"rate_limited"}}`；单副本内存态，多副本需换共享存储） |
