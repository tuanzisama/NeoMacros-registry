# Registry 设计方案：参考 npm/maven 的自建包市场（Node.js）

| 项 | 内容 |
| --- | --- |
| 状态 | **草案第一稿，待裁定**（§15 的假设项可逐条否决） |
| 日期 | 2026-12-06 |
| 范围 | **新仓库 `NeoMacros-registry`**（Node/NestJS/TypeScript）· neomacros（mod 市场客户端重写）· NeoMacros-editor（账号 + 发布 UI）· NeoMacros-Docs（文档） |
| 基线 | mod `main@50d0660` · editor `main@c413ae1` · Docs `master@83ec8b8`（台账 2026-12-05 核对三仓一致；mod HEAD 此后 +2 提交：50d0660、a3a1709） |
| 关系 | **取代**现有「静态 index.json 多源」市场协议（Marketplace Protocol v1）。包语义以 0.9 包模型为准（`plan/package-model-design.md`）；semver 范围、安装计划器、安装事务沿用 `plan/package-dependencies-plan.md` §6.3/§6.5/§6.6 的结论，本文引用而不重复 |
| 目标版本 | registry 协议 **v1**（packument `schema: 1`）· mod **0.10.0**（硬断裂：删除静态 index.json 源支持）· editor 随 mod 契约 |
| 部署 | 云原生：容器镜像 + 托管 PostgreSQL + S3 兼容对象存储（R2/OSS 等，云厂商无关） |
| 备注 | `plan/` 在 `.gitignore` 中，需要入库时用 `git add -f`。实施启动时另建台账 `plan/registry-tasks.md`（本稿 §13 是它的输入） |

## 0. 怎么读

- **§1** 是结论与三轮提问裁定的十二项决定。
- **§2** 是三端现状（2026-12-06 两个勘察代理的核实结果，带文件行号）。
- **§3–§8** 是 registry 本体：架构、账号与命名空间、鉴权与 token、数据模型、HTTP 协议、发布治理。
- **§9–§11** 是三个既有仓库各自要改什么。
- **§12** 是部署与运维。**§13** 是分阶段任务表。
- **§14** 汇总已裁定项。**§15** 是假设，可逐条否决。**§16** 测试、**§17** 风险、**§18** 文件速查。

## 1. 结论

**把市场从「静态索引 + 匿名下载」升级为一个有账号体系的 Node registry：npm 风格 packument 协议、NestJS + better-auth、云原生部署、个人命名空间私有包；官方实例全公开，mod 端硬断裂删掉静态 index.json 协议，editor 新增账号与发布 UI。**

三轮交互式提问（2026-12-06）裁定的核心项：

| # | 问题 | 裁定 |
| --- | --- | --- |
| 1 | registry 与现有官方静态源的关系 | **全新协议，客户端大改**。不背 index.json 的包袱 |
| 2 | 计划覆盖范围 | **全链路**：registry + mod + editor + Docs，一份计划覆盖四仓 |
| 3 | 私有包粒度 | **个人命名空间**：author 段即命名空间，publish/download 用 token |
| 4 | 部署与规模 | **云原生**：对象存储 + 托管 DB |
| 5 | 协议形态 | **npm 风格 packument + REST**（不做 CouchDB 兼容） |
| 6 | Node 框架 | **NestJS + TypeScript** |
| 7 | 账号体系 | **better-auth 接入：邮箱密码 + GitHub OAuth** |
| 8 | 发布通道 | **editor 发布 UI 优先**，CLI 二期 |
| 9 | 鉴权架构 | **添加 registry 源时做用户名密码校验**（换 token），**官方 registry 全部为 public** |
| 10 | 静态 index.json 第三方源 | **直接弃用**（mod 0.10 硬断裂） |
| 11 | 官方包种子数据 | **全新开始，不迁移**。现有官方包由你在 registry 上手工重新发布 |
| 12 | 审核政策 | **自动发布 + 基础防线**（schema 校验、限额、rate limit、举报；unpublish 72h 窗口） |

判定 #3（个人命名空间私有包）与 #9（官方全公开）的合成关系：**私有包是 registry 软件的完整能力**（数据模型、协议、鉴权全做），但**官方实例用配置关掉私有发布**（`ALLOW_PRIVATE_PACKAGES=false`）。私有包的实际用例是自建/第三方 registry 实例——这正好是 #9「添加源时用户名密码校验」的受益者。

## 2. 三端现状（2026-12-06 勘察核实）

### 2.1 mod（neomacros，基线 50d0660）

| 事实 | 位置 |
| --- | --- |
| 市场是多源静态索引模型：每源拉一份 index.json（Protocol v1）+ 直接下载 tar.gz；内置官方源 `https://neomacros.tuanzi.ink/marketplace/index.json`，不可删除 | `product/…/marketplace/MarketplaceSourceStore.java:39-41` |
| 市场端点现为 **18 个操作**（a71fdb8 依赖后端之后）：14 个 `/api/v1/marketplace/*` + 3 个 macros 依赖端点 + 1 个 validate；OpenAPI golden 13 个 marketplace 路径模板 | `product/…/web/v1/MarketplaceApiV1.java`（sources 37-91、catalog 91、详情/文件 109-118、installed 129、resolve 135、locate 145、install 155、install-url 181、uninstall 206、macros 依赖 229-250、validate 276） |
| 索引拉取有 TTL（15 分钟）+ ETag/If-None-Match + Last-Modified 条件请求、多源并行 | `MarketplaceService.java:1393-1452`、`:1370-1391` |
| 动态端点回退：index 声明 `capabilities.searchEndpoint`/`scriptEndpoint` 模板则打远端，失败回退静态数组过滤 | `MarketplaceService.java:1460-1509` |
| **鉴权钩子已存在**：per-source 自定义请求头（如 `Authorization: Bearer …`）持久化在 marketplace-sources.json，API 只回显 `headerNames()` 不回显值，且**同源隔离**（只发给与源 index 同 `(scheme,host,port)` 的 URL） | `MarketplaceSourceStore.java:58-60`、`:211-229`；`MarketplaceService.java:1616-1622` |
| 下载流式、字节上限 `maxPackageSizeMb` 默认 10 MiB；SHA-256 对**压缩后归档字节**计算；归档 LRU 6 条 | `MarketplaceService.java:1576-1609`、`:174-179` |
| 解包校验：gzip 炸弹防护、条目数上限 200、tar 校验和、拒绝 symlink、路径穿越检查、**扩展名白名单**（TEXT/ASSET）、单顶层目录、清单强校验；「安装从不改写字节」，fileHashes 按打包原样字节算 | `core/…/marketplace/TarGzPackageExtractor.java:42-56`、`:95-` |
| 依赖计划器（BFS 闭包 + INSTALL/REPLACE + 陌生源同意门）与安装事务（prefetch→拓扑序提交→失败回滚）已落地；planId 缓存 5 分钟/32 条；依赖上限 32 | `product/…/marketplace/dependency/DependencyPlanner.java`（REPLACE 约束 :299-325）；`MarketplaceService.java:760-780`、`:1179-1252`、`:1308-1336` |
| 卸载被依赖时 409 `in_use` + dependents[] | `MarketplaceService.java:856-873` |
| 面板 API 全部走 NM1 签名；registry 下载默认匿名；HTTP 客户端为 `java.net.http.HttpClient` | `web/auth/Nm1Verifier.java`；`MarketplaceService.java:193-196` |
| 包身份：`package_id = author.name`，slug 语法 `[a-z0-9_]{1,64}`；依赖短形式 range / 长形式 `{version,url}`；`engines{neomacros,minecraft}` | `core/…/module/manifest/MacroManifest.java:50/53/83/98-141/290-357` |
| 更新检查（范围外，不动）：updates.json → GitHub releases 回退链 | `product/…/update/UpdateChecker.java:42-44` |
| 测试的市场 stub 是 JDK 内嵌 HttpServer：publicRemote/privateRemote（校验 Bearer）/externalCdn（跨源泄露哨兵）/depRemote 等，归档现场构造 | `product/src/test/…/MarketplaceApiIntegrationTest.java:233/251/340-371/575/631` |

### 2.2 editor（NeoMacros-editor，基线 c413ae1）

| 事实 | 位置 |
| --- | --- |
| editor **从不直连市场服务器**：所有市场请求经 `PanelClient` 发往已连接的 mod 实例，NM1 每请求签名；mod 是聚合器 + 安装执行者 | `src/api/client.ts:92-94`；`src/api/marketplace.ts:26-165` |
| /marketplace 工作区：左 220px 导航（视图/来源/标签）+ 卡片流 + 五页签详情（readme/code/deps/permissions/versions）；安装流走 resolve 计划弹窗；批量更新、URL 直装、源管理齐备 | `src/components/marketplace/`（MarketplaceView 766 行、ScriptDetailView 1301 行、InstallConfirmModal.vue:110-125） |
| **没有任何账号/登录/token 概念**（全库无「账号/登录/bearer/oauth」）；唯一市场凭据是源级自定义 header | `src/types/marketplace.ts:17-32` |
| 设备凭据存 IndexedDB（non-extractable CryptoKey + NM1）；401 自愈 `onUnauthorized` 会把任何 401 当设备凭据失效处理——**registry 401 必须旁路**，否则会误触发重配对 | `src/api/credentials.ts:6-14`；`src/stores/connection.ts:396-427` |
| `supportsRemoteSearch` 字段已预留（桩中恒 false） | `src/types/marketplace.ts:31` |
| 技术栈：Vue 3.5 + Vite 8 + TS ~6.0 + reka-ui + 手写 reactive store（无 Pinia）+ Monaco 0.57 + marked/dompurify；**零测试框架** | `package.json` |
| dev-stub 是 gitignore 的本地开发后端：NM1 全量签名桩，端口 `STUB_PORT` 默认 9454；市场桩 Phase 4 口径、两内置源、resolve/install/locate 齐 | `dev-stub/server.mjs:20/610-613/917-924`；`dev-stub/marketplace.mjs:468-497/1140-1196` |
| 安装后联动刷新靠 mod 的 `marketplace:changed` SSE | `src/api/sse.ts:249-250`；`src/stores/marketplace.ts:292-302` |

### 2.3 Docs（NeoMacros-Docs，基线 83ec8b8）

| 事实 | 说明 |
| --- | --- |
| 官方源数据在仓内：`marketplace/registry.json` + `marketplace/scripts/*`（F-7/F-8 后为 JSON 清单），`scripts/generate-marketplace.mjs` 生成 index.json 随文档站部署 | registry 上线后此链路对 0.10+ 客户端失效，按 #11 不迁移 |
| 官方示例包三个（bindKey/事件/`neo.thread.every`，0.9 写法） | P6 手工重新发布到 registry 作为验收（见 §13 F-3） |
| `neomacro.schema.json` 清单 Schema（B36）已随文档发布 | registry 服务端引用同一份做发布校验（见 §7.4） |

## 3. 总体架构

```mermaid
flowchart LR
  subgraph device["用户设备"]
    ED["editor（Vue SPA）"]
    MOD["neomacros mod（JVM）"]
    ED -->|"PanelClient + NM1 签名<br/>市场浏览 · 安装 · 源管理 · 打包"| MOD
    ED -->|"registry client + Bearer API key<br/>注册 · 登录 · 发布 · 我的包"| REG
  end
  MOD -->|"HTTP：匿名或源 Bearer token<br/>packument · search · tarball"| REG
  subgraph cloud["registry（云原生部署）"]
    REG["NeoMacros-registry<br/>NestJS + better-auth"]
    PG[("PostgreSQL<br/>users · packages · versions · tags")]
    S3[("S3 兼容对象存储<br/>tarballs/&lt;id&gt;/&lt;ver&gt;.tar.gz")]
    REG <--> PG
    REG <--> S3
  end
```

| 组件 | 职责 |
| --- | --- |
| **registry**（新仓） | 账号（better-auth）、命名空间、包元数据与 tarball 存储、搜索、发布/撤回/弃用、下载计数、举报、限额与审计。协议见 §7 |
| **mod** | 唯一的**市场消费端**：聚合多个 registry 源（搜索/详情/下载/安装/依赖计划/事务），仍是安装执行者。新增「打包」端点为发布服务（§9.3）。不持有 registry 账号，只持有**源级下载 token** |
| **editor** | 保持单一市场网络路径（经 mod）；新增独立 registry 通道只服务于**账号与发布**：注册/登录/OAuth、API key 管理、发布向导、我的包 |
| **Docs** | 文档与 Schema 发布（§11） |

三条网络路径的职责切分理由：

- 市场浏览/安装**必须经 mod**——安装落盘、哈希、依赖事务、SSE 联动都在 mod；editor 直连会引入 CORS、双 401 语义混淆（`onUnauthorized` 会把 registry 401 误判为设备失配）与 catalog 逻辑两端重复（§2.2）。
- 账号与发布**必须直连 registry**——凭证属于用户本人，不属于 mod；发布是低频操作，直连简单可靠。
- 下载走 mod（匿名或源 token），复用现有 per-source header + 同源隔离机制（§2.1）——mod 不新增任何「registry token」概念，源凭据只是源的属性。

## 4. 账号与命名空间

### 4.1 注册即占命名空间

| 规则 | 说明 |
| --- | --- |
| 注册字段 | email + password（better-auth emailAndPassword）+ `username`（额外字段）+ `displayName`（可选） |
| `username` 即命名空间 | 唯一、注册后**不可改**（它是 package_id 的 author 段，改了等于改所有包的身份）。语法与 mod 一致：`[a-z0-9_]{1,64}`（`MacroManifest.java:50` 的 SLUG_PATTERN） |
| 发布归属校验 | 发布者必须拥有 package_id 的 author 段：`author !== username` → 403 `namespace_mismatch`。这就是 npm scope 的语义 |
| 首个用户 | 引导脚本把 `ADMIN_BOOTSTRAP_EMAIL` 指定的账号置为 `role=admin`；admin 可封禁用户、强删版本、处理举报（§8.4） |
| GitHub OAuth | better-auth social provider；首次登录若未注册，自动创建账号——username 由 GitHub handle slug 化（小写、非法字符转 `_`、冲突加序号），用户可在「我的账号」里**发布前**改一次 |
| 封禁 | 被封禁用户：登录/token 全部 401，包保留（admin 决定是否下架） |

### 4.2 与 package_id 的对齐

0.9 包模型已经把身份主键定为 `author.name`（`plan/package-model-design.md` §8），registry 的命名空间模型与它零转换：

| 0.9 包模型 | registry |
| --- | --- |
| `package_id = author.name` | 发布权限按 author 段归属 |
| slug `[a-z0-9_]{1,64}` | username 同语法，服务端同一正则 |
| 依赖声明 `"<author>.<name>": "^1.2.0"` | packument 按 package_id 寻址，解析器无需关心源身份 |

## 5. 鉴权与 token

### 5.1 三个客户端三种凭证形态

| 客户端 | 凭证 | 获取方式 | 存储 |
| --- | --- | --- | --- |
| editor（浏览器） | better-auth **session**（注册/登录/OAuth 流程内）+ **API key**（数据面调用） | 登录表单直调 better-auth 端点；GitHub OAuth 走重定向回调回 editor | API key 存 IndexedDB 新 store `registry-tokens`（keyPath `registryBaseUrl`），**与设备凭据分库** |
| mod（JVM，出站） | **源级 API key**（仅当源配置了凭据） | 见 §5.2 的换 token 流程 | 存 marketplace-sources.json 的源记录里，只回显键名不回显值（沿用现有 header 值的约定，§2.1） |
| CLI（二期） | API key | 同 §5.2 | 本地配置文件 |

统一数据面形态：`Authorization: Bearer neom_<40 位字母数字>`（`@better-auth/api-key` 插件签发；实测为 `neom_` + 40 位 a-zA-Z0-9，**非 hex**——2026-12-07 实测修正）。注意：better-auth 1.7.4 起 api-key 插件拆出核心为独立包 `@better-auth/api-key`；`verifyApiKey` 返回的 owner 字段名为 `referenceId`（文档仍写 `userId`）。不用 cookie 做数据面——mod 是非浏览器客户端，editor 跨源 cookie 会带来 CORS/CSRF 复杂度。

### 5.2 换 token：`POST /-/v1/login`

为非浏览器客户端提供的凭证交换端点（editor 的 mod 源凭据、二期 CLI 都用它）：

```json
// 请求
{ "identifier": "tuanzi@example.com 或 tuanzi", "password": "…" }
// 200
{ "token": "neom_…", "expiresAt": null, "user": { "username": "tuanzi", "displayName": "…" } }
// 401 { "error": { "code": "invalid_credentials" } }
```

实现上在 registry 服务端内部调 better-auth 的 `auth.api.verifyCredentials` / api-key 创建函数，不走 HTTP 自省，避免 better-auth 对非浏览器来源的 origin/CSRF 检查（R-P0 的 spike 验证项，见 §13）。**只换 token、不存密码**。

### 5.3 源凭据流（mod）

「添加 registry 源」时可选携带凭据（裁定 #9）：

```text
editor SourcesModal（新增 registry 表单：URL + 可选 identifier/password）
  → POST /api/v1/marketplace/sources  { url, credentials?: {identifier, password} }
  → mod 调 registry：GET /-/v1/registry-info（探测）→ POST /-/v1/login（有凭据时）
  → 成功：源记录保存 { type: registry, url, token: neom_…, tokenIssuedAt }
         （identifier/password 不落盘）
  → 失败：401 invalid_credentials / 404 registry_unreachable，editor 原样展示
```

- token 的使用完全走现有的 per-source header + **同源隔离**机制（§2.1）：只发给与源 URL 同 `(scheme,host,port)` 的请求，值永不回显。
- 内置官方源按裁定 #9 **匿名添加**（全公开，无需凭据）；表单在 registry-info 报告 `capabilities.authModes` 含 bearer 且用户填写了凭据时才换 token。
- token 失效（registry 侧撤销）→ mod 拉源时收到 401 → 源标 err、错误信息提示「凭据失效，请在编辑器重新验证」；不自动重试登录（密码早已丢弃）。

### 5.4 401 语义隔离（editor）

editor 的 registry 通道是**独立 fetch 封装**（不经过 `PanelClient`），自带 401 处理：清 `registry-tokens` 对应条目 → 登录弹窗。绝不进入 `onUnauthorized` 的设备凭据自愈分支（§2.2 的坑）。

## 6. 数据模型

### 6.1 PostgreSQL（Kysely；better-auth 自管它的账号表）

> 2026-12-07 用户裁定：ORM 由 Drizzle 改为 **Kysely**（B-R1 否决）。理由：better-auth 的内置 adapter 就是 Kysely；领域表迁移改用 Kysely migrator 手写 TS/SQL 迁移文件，drizzle-kit 链路整体移除。本节表结构与 S3 布局不变；better-auth 的账号表（user/session/account/verification/apikey）由 `@better-auth/cli` 管理与生成，不进我们的迁移。

| 表 | 关键列 | 说明 |
| --- | --- | --- |
| `user` / `session` / `account` / `verification` | better-auth 生成 | `user` 上加额外字段 `username`（unique、immutable）、`displayName`、`role`（user/admin）、`banned` |
| `apikey` | better-auth api-key 插件生成 | Bearer token 的载体 |
| `packages` | `id`（=package_id，PK）、`owner_user_id` FK、`visibility`（public/private）、`deprecated_message`、`downloads_total`、`created_at`、`updated_at` | 一包一行 |
| `package_versions` | (`package_id`,`version`) 复合 PK、`manifest` jsonb（标准化后的 neomacro.json）、`dependencies`/`services`/`engines` jsonb、`changelog` text、`readme` text（≤256 KiB）、`sha256`、`size`、`file_count`、`published_at`、`published_by` FK、`deprecated_message` | **版本不可变**（除 deprecated_message） |
| `dist_tags` | (`package_id`,`tag`) → `version` | `latest` 随发布自动维护；其余 tag 经 dist-tags API |
| `downloads_daily` | (`package_id`,`day`) → `count` | tarball GET 计数，异步落账 |
| `reports` | `id`、`package_id`、`reporter` 可空 FK、`reason`、`detail`、`status`（open/resolved/dismissed）、`created_at` | 匿名可举报（IP 限流） |
| `audit_log` | `id`、`actor`、`action`（publish/unpublish/deprecate/tag/ban/…）、`subject`、`detail` jsonb、`at` | 治理留痕 |

### 6.2 对象存储布局

```text
<bucket>/tarballs/<package_id>/<version>.tar.gz     # Content-Type application/gzip
```

- 上传走服务端（multipart 收齐 → 校验 → 服务端 S3 PUT），不开预签名直传（发布低频，简单优先）。
- 下载默认**服务端代理流式转发**（R2/OSS 出口流量友好）；`?redirect=1` 时 302 到 600 秒预签名 URL，供 CDN 场景优化（假设 B-R10，可否决为始终代理）。
- 私有包 tarball 只走代理流（预签名 URL 会绕过鉴权）。

## 7. HTTP 协议（Registry Protocol v1）

npm 风格：资源在根路径，辅助端点在 `/-/` 前缀，better-auth 挂 `/api/auth`。所有响应 JSON；错误统一 `{ "error": { "code": "…", "message": "…", "detail": … } }`（契约英文，沿用 stub 契约英文的惯例）。

### 7.1 端点总表

| 方法 | 路径 | 鉴权 | 用途 |
| --- | --- | --- | --- |
| GET | `/-/v1/registry-info` | 无 | 能力探测：`{schema:1, name, capabilities:{search,distTags,deprecate,privatePackages}, authModes:["bearer","anonymous"], limits:{maxTarballMb,maxFiles,…}}`。mod 加源与 UI 适配的依据 |
| POST | `/-/v1/login` | 无 | §5.2 凭证换 token（非浏览器） |
| GET | `/-/whoami` | Bearer | token 自省：`{user:{username,displayName,role}}`。mod 验证源 token 有效性与归属 |
| GET | `/packages/:id` | 公开匿名；私有包需 owner token | **packument**（§7.2） |
| GET | `/packages/:id/versions/:version` | 同上 | 单版本 manifest |
| GET | `/packages/:id/-/:file.tar.gz` | 同上 | tarball（ETag、`Cache-Control: immutable`、下载计数） |
| PUT | `/packages/:id` | Bearer | **发布**新版本（§7.3）。首发布创建包 |
| DELETE | `/packages/:id/versions/:version` | Bearer（owner/admin） | unpublish（72h 规则，§8.2） |
| POST | `/-/package/:id/deprecate` | Bearer（owner） | 弃用：`{versions:["1.0.0"], message}`；`{"versions":"all"}` 整包 |
| GET | `/-/package/:id/dist-tags` | 无 | tag → version |
| PUT | `/-/package/:id/dist-tags` | Bearer（owner） | 维护 latest 之外的 tag |
| GET | `/-/v1/search` | 无 | `q/keywords/author/sort(relevance\|downloads\|updated\|newest)/size≤100/from` → `{objects:[{package:…}], total}` |
| GET | `/users/:username/packages` | 无（含该 namespace 的公开包） | 作者页数据 |
| GET | `/-/v1/me/packages` | Bearer | 自己的包（含私有），发布向导「我的包」用 |
| POST | `/-/v1/report` | 无（IP 限流） | `{packageId, reason, detail?}` |
| * | `/api/auth/*` | better-auth | sign-up/email、sign-in/email、sign-in/social(github)+callback、get-session、api-key create/list/delete（session 鉴权） |
| GET | `/admin/*` | Bearer + admin | users 列表/封禁、reports 处理、强删版本 |
| GET | `/health` | 无 | 存活探针（DB ping） |
| GET | `/api-docs` | 无 | Nest Swagger（OpenAPI JSON + UI），registry 协议的权威文档 |

### 7.2 packument 形状

```jsonc
// GET /packages/tuanzi.coord_hud
{
  "schema": 1,
  "id": "tuanzi.coord_hud",
  "title": "Coord HUD",
  "author": "tuanzi",
  "description": "坐标 HUD，按 J 开关",
  "license": "MIT", "homepage": "…", "supportURL": "…",
  "keywords": ["hud", "coords"],
  "visibility": "public",
  "downloads": 1234,                       // 合计（downloads_daily 汇总缓存）
  "updatedAt": "2026-12-06T00:00:00Z",
  "dist-tags": { "latest": "1.2.0" },
  "versions": {
    "1.2.0": {
      "version": "1.2.0",
      "engines": { "neomacros": ">=0.9.0", "minecraft": "26.*" },
      "minModVersion": "0.9.0",            // 服务端从 engines 派生（兼容今天 index 的展示字段）
      "mcVersions": ["26.*"],
      "permissions": [],
      "dependencies": { "tuanzi.sample_lib": "^1.2.0" },
      "services": {},
      "changelog": "…",
      "releasedAt": "…",
      "deprecated": null,                  // 弃用时为 message 字符串
      "dist": { "tarball": "https://…/packages/tuanzi.coord_hud/-/tuanzi.coord_hud-1.2.0.tar.gz",
                "sha256": "…64hex…", "size": 2048, "fileCount": 3 }
    }
  },
  "readme": "…markdown（≤256KiB，最新 latest 版本的 README）…"
}
```

与今天 index.json 的字段对应关系（mod 重写的映射表，§9.2）：`scripts[].id/title/tags/downloads/…` → packument 顶层；`versions[].downloadUrl/sha256/size/minModVersion/mcVersions/dependencies/services` → `versions[].dist` 与版本体；`capabilities.searchEndpoint` 模板机制废弃（registry 固定路径，能力由 registry-info 声明）。

### 7.3 发布（PUT /packages/:id）

`multipart/form-data`：`manifest`（neomacro.json 文本）+ `tarball`（.tar.gz 二进制）+ `changelog?`（文本）+ `visibility?`（public/private，仅 registry 开启私有能力时接受 private）。

服务端顺序（任一步失败即终止，无副作用）：

| # | 步骤 | 失败返回 |
| --- | --- | --- |
| 1 | Bearer token → 用户 | 401 `unauthorized` |
| 2 | 封禁/限额检查（publish 20 次/天/用户，§8.1） | 403 `banned` / 429 `rate_limited` |
| 3 | `manifest` 过 `neomacro.schema.json` + 语义校验（§7.4） | 422 `invalid_manifest` + `issues[]` |
| 4 | `package_id` 的 author 段 === username | 403 `namespace_mismatch` |
| 5 | `visibility=private` 且实例未开启私有能力 | 422 `private_disabled` |
| 6 | tarball 尺寸/数量/扩展名上限（§8.1，与 mod 解包器口径一致） | 413 `size_exceeded` / 422 `invalid_tarball` |
| 7 | **服务端独立解包复核**：单顶层目录、清单存在且与 `manifest` part 逐字段一致、`main`/`exports` 指向的文件存在、tarball 内清单 hash 与 manifest part 一致 | 422 `invalid_tarball` / `manifest_mismatch` |
| 8 | `(package_id, version)` 不可变检查 | 409 `version_conflict` |
| 9 | S3 PUT → DB 事务（version 行、packument 更新、`latest` tag 重算=最高 semver、audit_log） | — |
| 10 | 201 `{ "id", "version", "dist": {…} }`；失效 packument 缓存 | — |

### 7.4 清单校验的单一事实源

`neomacro.schema.json` 由 Docs 仓发布（B36 已定）。registry 仓**按版本固定引用**（npm 依赖或构建期 vendored + CI 校验与 Docs 仓一致），服务端发布校验、mod 安装校验、editor 表单三处共用同一份 Schema。语义校验（package_id 形状、依赖 range 可解析、exports 路径不越界等）在 registry 侧用独立实现（复用 mod `MacroManifest` 的规则清单，Java→TS 移植）。

### 7.5 缓存与条件请求

- packument：`Cache-Control: public, max-age=60` + `ETag`（由 `updated_at` 派生）；`If-None-Match` → 304。mod 的 fetchSourceIndex 条件请求逻辑（§2.1）平移复用。
- tarball：`ETag: <sha256>` + `Cache-Control: public, max-age=31536000, immutable`（版本不可变）。
- search：`max-age=30`，无 ETag。

## 8. 发布治理（裁定 #12）

### 8.1 基础防线

| 防线 | 值 |
| --- | --- |
| tarball 上限 | 10 MiB（与 mod `maxPackageSizeMb` 默认一致） |
| 文件数上限 | 200（同 mod 解包器） |
| 扩展名白名单 | 与 `TarGzPackageExtractor` 的 TEXT/ASSET 两表一致（实施时从该类导出清单，双端共用常量写入协议文档） |
| manifest 上限 | 64 KiB；readme ≤ 256 KiB |
| rate limit（`@nestjs/throttler`） | publish 20/天/用户 · unpublish 10/天/用户 · login 10/10 分钟/IP · sign-up 5/小时/IP · search 60/分钟/IP · report 5/天/IP |
| 依赖声明上限 | 单包 dependencies+services 合计 ≤ 32（对齐 mod `maxDependencyCount`） |

### 8.2 unpublish（撤回）

| 规则 | 说明 |
| --- | --- |
| 72h 窗口 | owner 可撤回发布后 72 小时内的版本；之后仅 admin。理由字段必填，进 audit_log |
| 依赖保护 | 该版本被**其他版本的 dependencies/services 范围**命中（DB 可查 dependents）→ 409 `depended_on` + `dependents[]`，与 mod 卸载的 in_use 语义对齐 |
| 唯一版本 | 撤回包的最后一个版本 = 整包下架（包标记 unpublished，packument `dist-tags` 清空、versions 留 tombstone 记录 `unpublishedAt`）——npm 同款语义，防依赖悬空后包被抢注语义漂移 |
| 抢注 | 名字不释放回收；重发布同一 `(id, version)` 永远 409 |

### 8.3 deprecate

`POST /-/package/:id/deprecate`：对指定版本（或全部）设置 `deprecated` 消息。mod 详情/安装弹窗展示弃用横幅（编辑器新增字段渲染，§10）。取消弃用 = message 置 null。

### 8.4 举报与 admin

- 举报（匿名、限流）进 `reports`；admin 面板（首版为受保护的管理端点 + 简单页面，假设 B-R12）处理：驳回 / 警告邮件（二期）/ 下架包或版本（admin DELETE 不受 72h 限制）。
- 所有治理动作进 `audit_log`。

## 9. mod 端改造（neomacros → 0.10.0）

### 9.1 源模型

| 项 | 变化 |
| --- | --- |
| 源类型 | 删除静态 index.json 类型；**所有源都是 registry 实例**（多源模型保留：源 = registry base URL） |
| 添加源 | `POST /marketplace/sources` 请求新增 `credentials?: {identifier, password}`（§5.3）；内置 `official` 源 URL 改为 registry base（假设 B-R13 给出域名 `https://registry.neomacros.tuanzi.ink`） |
| registry-info | 加源时探测一次并缓存（能力/限额/实例名），源状态展示用 |
| 迁移 | marketplace-sources.json 里的静态源在 0.10 首次加载时标 `err: unsupported_source_protocol`（不静默删除，用户可见） |

### 9.2 `MarketplaceService` 重写为 registry client

| 模块 | 处置 |
| --- | --- |
| `MarketplaceIndex`（静态 index 解析器，:149-358） | **删除**，替换为 `RegistryPackument`（packument 解析，宽容度收窄：registry 是自家协议，形状不对按源错误处理，不做「告警并忽略字段」） |
| fetchSourceIndex（TTL+ETag，:1393-1452） | 平移为 `fetchPackument(id)`（同样的条件请求机制，逐包而非逐源；每源新增 packument LRU，复用现有归档 LRU 的模式 :174-179） |
| capabilities.searchEndpoint 模板回退（:1460-1509） | **删除**。catalog 搜索 = 逐源并行 `/-/v1/search`（沿用 fetchAllParallel :1370-1391）；搜索失败该源标 err（现有 failedSources 非阻塞黄条已处理） |
| catalog 聚合 / 详情 / installed / locate / resolve / install / install-url / uninstall | **不变**（对 editor 的 API 面保持稳定）。变化仅在数据来源：详情 = packument 投影；依赖信息永远存在（registry 发布时已校验），计划器「下载归档读清单」的回退分支可退化为错误路径 |
| 安装事务/解包校验/信任哈希/本地修改检测 | **零改动**（sha256 对压缩归档字节、fileHashes 原样字节的口径不变——registry 的 sha256 也是同一口径，§7.2） |
| 源 header 机制 + 同源隔离 | **零改动**（token 就走这里，§5.3） |
| 401 语义 | 源请求 401 → 源 err + 「凭据失效」提示（新增错误码 `source_credentials_expired`），不与 NM1 面板鉴权混淆 |

### 9.3 发布打包端点（新增）

发布的服务端在 registry，但**打包在 mod**——只有 mod 能按「打包原样字节」口径产出 fileHashes 与 sha256（§2.1 的类注释约定），安装后 provenance 才能对上：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/v1/marketplace/publish/pack` | body `{id}`。校验本地包（清单合法、无未迁移标记）→ 以安装同款规则打 `.tar.gz` → 响应 `Content-Type: application/octet-stream` + 头 `X-Neo-Package-Id / X-Neo-Version / X-Neo-Sha256 / X-Neo-Size / X-Neo-Manifest`（manifest 为 neomacro.json 文本）。editor 拿到字节后直传 registry（NM1 签名照常） |
| GET | `/api/v1/marketplace/publish/status/{id}` | 发布前置检查：清单合法、engines、依赖在 registry 上是否存在（mod 调 packument 探测）→ `{ok, problems[]}`，供发布向导第一步 |

上传本身不经 mod：editor 用自己的 API key `PUT /packages/:id`（§7.3）。发布成功后 editor 触发 mod 的源刷新（现有 refresh 端点）+ `marketplace:changed` SSE 联动已装角标。

### 9.4 Web 契约变化

| 端点 | 变化 |
| --- | --- |
| `GET /marketplace/scripts/{sourceId}/{scriptId}` | 响应新增 `distTags`、`deprecated`、`visibility`、`registryUrl`（来源字段投影 packument） |
| `GET /marketplace/catalog` | 条目新增 `deprecated`、`author`（=namespace） |
| `GET /marketplace/sources` | 源记录新增 `registryInfo`（能力/实例名）；token 永不回显 |
| `POST /marketplace/sources` | 请求新增 `credentials`；`type` 字段删除（全 registry） |
| OpenAPI golden | 重录（沿用「从失败 XML 的 but-was 侧提取」流程） |

`/neomacros` 游戏内命令与市场相关部分零改动（安装/卸载/更新走同一服务）。

## 10. editor 改造（NeoMacros-editor）

### 10.1 新增 registry 通道与账号区

| 区域 | 设计 |
| --- | --- |
| registry client | 新 `src/api/registry.ts`：独立 fetch 封装（Bearer + IndexedDB `registry-tokens` store），401 清 token 弹登录，**不接 `onUnauthorized`**（§5.4） |
| 账号入口 | marketplace 左栏底部新增「账号」组（未登录：登录按钮；已登录：username + 菜单：我的包 / API keys / 退出）。也出现在 SettingsView |
| 登录弹窗 | 邮箱密码登录 / 注册（email+password+username，实时校验 slug 语法与可用性）/ GitHub OAuth（重定向 `callbackURL` 回 editor；弹出窗口被拦时回退整页跳转） |
| better-auth client | `better-auth/client` 的框架无关 `createAuthClient`（Vue 可用）；baseURL 指向 registry |
| API key 管理 | 「我的 API keys」页：创建/复制（只显示一次）/撤销；editor 自己的数据面（发布、我的包）与「给 mod 源用的 token」都从这里出 |

### 10.2 发布向导（裁定 #8：editor 发布 UI 优先）

```text
marketplace 左栏「发布」（未登录先弹登录）
  ① 选包：本地包列表（排除待迁移/已装市场包未改动校验提示）
  ② 前置检查：mod publish/status → 问题列表（manifest 不合法、依赖缺失于 registry…）
  ③ 填写：changelog（可选）、visibility（registry 开启私有能力才显示，官方实例隐藏）、
          版本号直接读清单（不可改；要改版本去清单表单）
  ④ 打包：mod publish/pack → 展示 sha256 / size / 文件数
  ⑤ 上传：registry PUT /packages/:id（进度 + 409 version_conflict 明确提示「版本已存在，版本不可变，
          请升版本号」）→ 成功页给 packument 链接
  ⑥ 收尾：触发 mod 源刷新；「我的包」里立即可见
```

「我的包」视图：`/-/v1/me/packages` → 每包展示版本列表 / 下载量 / deprecate / unpublish（72h 内可点）/ dist-tags 管理（latest 之外的 tag）。首版够用即可，复用详情页组件。

### 10.3 源管理与市场视图

| 位置 | 变化 |
| --- | --- |
| SourcesModal | 「添加源」改为 registry 表单（URL + 可选凭据 + 「验证」按钮走 mod 探测）；静态源的 headers 编辑保留（通用兜底）；registry 源显示实例名/能力徽标 |
| 详情页 | 新增弃用横幅（`deprecated`）；versions 页签显示 dist-tags；`visibility=private` 徽标 |
| CatalogQuery | sort 选项与 registry 对齐（relevance/downloads/updated/newest） |
| `supportsRemoteSearch` | 激活：registry 源恒 true |
| types | `MarketplaceSource/CatalogItem/ScriptDetail` 按 §9.4 契约扩展；`registry-tokens` 类型新增 |

### 10.4 dev-stub

- `dev-stub/registry.mjs`（新增，gitignore 同现有约定）：registry 的本地假后端——`/-/v1/registry-info`、`/-/v1/login`（假账号表）、`/packages/:id` packument 内存 store、`PUT /packages/:id`、`/-/v1/search`、`/-/v1/me/packages`、api-key 假端点。默认端口独立（假设 B-R14：9456）。
- `dev-stub/marketplace.mjs` 改造：内置源从静态 index 语义改为 registry 语义（或直接指向 registry.mjs），安装/解析流程保持 Phase 4 行为。

## 11. Docs 改造（NeoMacros-Docs）

| 动作 | 页面 |
| --- | --- |
| 新增 | `1.guide/14.publishing.md`（en+zh）：注册、命名空间与 package_id 归属、发布流程（editor 向导逐步）、API key、撤回/弃用政策、自建 registry 指南（Docker 镜像 + 环境变量表） |
| 改写 | `12.marketplace.md`：协议从静态 index 改为 registry；添加源带凭据；官方实例全公开的说明 |
| 改写 | `3.first-script.md` / `13.lifecycle-hooks.md` 里指向「发布到源」的链接改为新指南 |
| 新增 | Registry Protocol v1 规范页（packument 形状、端点表、错误码、限额——可由 `/api-docs` 的 OpenAPI 生成链出，也可手写；倾向手写一份人读版 + 链接 Swagger） |
| 版本矩阵 | `3.api/00.version-matrix.md` 加行：0.10.0 = registry 协议、删除静态源 |
| 官方源 | `marketplace/registry.json` + 生成器链路**退役**：仓库内保留 `marketplace/scripts/*` 作为示例包源码，README 标注「已改为经 registry 发布」；生成器与 CI 部署任务删除 |

## 12. 部署与运维

| 项 | 方案 |
| --- | --- |
| 产物 | Docker 镜像（multi-stage：pnpm build → node:22-alpine 运行），单容器跑 NestJS。运行时下限 **node ≥22.12**（生产 CJS 产物依赖原生 require(esm)，22.23.5 实测全链路通过）；jest 专属要求 node ≥24.9（`vm.SourceTextModule#hasAsyncGraph`），仅 CI 使用 |
| DB | 托管 PostgreSQL（Neon/Supabase/RDS 均可，云厂商无关）；启动时 Kysely migrator（`pnpm db:migrate`） |
| 存储 | S3 兼容桶，开版本化（误删恢复）；密钥走环境变量 |
| 环境变量 | `DATABASE_URL` · `S3_ENDPOINT/S3_REGION/S3_BUCKET/S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY` · `BETTER_AUTH_SECRET` · `BETTER_AUTH_URL`（对外 base URL）· `GITHUB_CLIENT_ID/GITHUB_CLIENT_SECRET` · `REGISTRY_NAME` · `ALLOW_PRIVATE_PACKAGES=false` · `CORS_ORIGINS`（editor 的 dev/prod 地址）· `ADMIN_BOOTSTRAP_EMAIL` · `RATE_LIMIT_*`（可选覆盖） |
| 可观测 | pino 结构化日志；`/health`；后续可加 `/metrics`（二期） |
| 备份 | 托管 PG 自带快照 + 每日 `pg_dump` 到桶；S3 版本化兜底 tarball |
| CI（registry 仓） | lint + typecheck + jest 单测 + supertest e2e（testcontainers 起 PG/MinIO）+ 镜像构建。注意本地 Windows 跑 testcontainers 需 Docker Desktop（与 mod 仓的 ci.yml 等价命令无冲突） |
| 国内可达性 | 域名与接入点选择（含是否套 CDN）是你的运营决定；协议本身对 CDN 友好（packument 短缓存、tarball immutable 长缓存）。列为假设 B-R15 留空 |

## 13. 分阶段实施计划

规模口径同包模型方案（熟悉代码/栈的单人开发，不含真机联调）：S ≤ 0.5 天，M ≈ 1 天，L ≈ 2 天。合计约 **8–9 周**：registry 本体 ~4 周，mod ~2 周，editor ~2 周，Docs/部署 ~1 周。registry 可与 mod/editor 客户端工作部分并行推进（协议 §7 一旦定稿即为客户端的稳定依赖）。

### R-P0 — registry 仓库启动与 spike

| ID | 任务 | 验收 | 规模 |
| --- | --- | --- | --- |
| RG-0-1 | 建仓 `NeoMacros-registry`：NestJS 脚手架（pnpm + TS strict + eslint + jest）、目录分层（modules/auth, packages, search, admin, common）、CI 骨架 | `pnpm lint/typecheck/test/build` 全绿 | M |
| RG-0-2 | **better-auth spike**：Express adapter 挂载 `toNodeHandler`（绕过 Nest body parser 的 raw body 冲突）、api-key 插件与 bearer 用法、Kysely adapter（内置）建表、`/-/v1/login` 走 `auth.api.*` 内部调用 | 四件事各有一个能跑的最小用例；版本矩阵写进仓 README | L |
| RG-0-3 | docker-compose（pg 16 + minio + createbuckets）+ Kysely 迁移全量（§6.1）+ migrate 接线 | compose up 后 migrate 干净跑通 | M |

### R-P1 — 账号与鉴权

| ID | 任务 | 验收 | 规模 |
| --- | --- | --- | --- |
| RG-1-1 | 注册/登录（email+password + username slug 校验与唯一）+ GitHub OAuth（slug 化与冲突序号、一次改名窗口） | supertest 覆盖：注册→登录→session→OAuth 假回调；username 非法/重复各有用例 | L |
| RG-1-2 | API key：create/list/delete（session 鉴权）、Bearer 校验中间件、`/-/whoami` | key 只显示一次；撤销后 401 | M |
| RG-1-3 | `/-/v1/login` 凭证换 token（identifier 支持 email 与 username）；封禁语义 | 三客户端形态各一用例；被封禁全 401 | M |
| RG-1-4 | admin 引导（`ADMIN_BOOTSTRAP_EMAIL`）+ role 中间件；`/-/v1/registry-info` | 首个 admin 生效；info 反映配置 | S |
| RG-1-5 | 登录/注册/发布等全局限额（@nestjs/throttler） | 超限 429 有用例 | S |

### R-P2 — 包核心（发布/读取）

| ID | 任务 | 验收 | 规模 |
| --- | --- | --- | --- |
| RG-2-1 | 发布管线 §7.3 十步：multipart、Schema+语义校验、命名空间归属、tarball 复核（复用 §7.4 规则）、不可变 409、S3+DB 事务、audit_log | 每个失败分支有用例；happy path 后 packument/tarball/DB 三处一致 | L |
| RG-2-2 | packument / 单版本 / tarball GET：ETag、304、immutable 缓存头、下载计数（异步落账） | 条件请求与计数有用例 | M |
| RG-2-3 | dist-tags GET/PUT（latest 自动重算）；`visibility=private` 与 `ALLOW_PRIVATE_PACKAGES` 门 | tag 维护有用例；官方默认配置拒 private | M |
| RG-2-4 | 发布测试基建：tar.gz 现场构造 helper（对齐 mod 测试的 createTarGz 形态）+ 恶意归档反例（路径穿越/symlink/超限/清单不匹配） | 反例逐一 422/413 | M |

### R-P3 — 发现与治理

| ID | 任务 | 验收 | 规模 |
| --- | --- | --- | --- |
| RG-3-1 | search（pg_trgm + downloads 权重、四排序、分页）+ `/users/:u/packages` + `/-/v1/me/packages` | 中文/英文关键词、排序、私有包不泄漏各有用例 | M |
| RG-3-2 | deprecate + unpublish（72h 窗口、`depended_on`、整包下架 tombstone） | 每条规则有用例；tombstone packument 形状有用例 | M |
| RG-3-3 | report + admin 端点（users/reports/强删）+ 简单管理页（受保护静态页即可） | 治理动作全进 audit_log | M |
| RG-3-4 | Swagger `/api-docs` 收口 + 协议文档（§7 内容固化为仓内 `docs/protocol.md`，Docs 仓人读版引用它） | OpenAPI 与实现一致性测试（Nest 自动生成即一致） | S |

### R-P4 — mod 端（neomacros 0.10.0）

| ID | 任务 | 验收 | 规模 |
| --- | --- | --- | --- |
| M-R-1 | `RegistryPackument` 解析 + `fetchPackument`（TTL/ETag/304 平移）+ 每源 packument LRU + registry-info 探测与缓存 | 解析/条件请求/缓存命中各有用例 | M |
| M-R-2 | catalog/detail/installed/locate 改走 packument 与 search；`supportsRemoteSearch` 语义激活；删除 `MarketplaceIndex` 与模板回退（§9.2 删除清单） | main 源码 `MarketplaceIndex` 零引用；聚合行为与今天等价 | L |
| M-R-3 | 源模型：registry 表单契约（credentials）、换 token 流（`/-/v1/login`）、同源隔离复用、`source_credentials_expired`、静态源标 `unsupported_source_protocol` | 集成测试：privateRemote 形态的 registry stub 校验 Bearer；跨源不泄露哨兵沿用 | M |
| M-R-4 | install/install-url/resolve/uninstall 全链路在 packument 数据源上回归；依赖信息恒存在的回退分支收敛 | 既有安装事务用例全绿（数据源换 stub registry） | M |
| M-R-5 | `publish/pack` + `publish/status` 端点（§9.3）；fileHashes/sha256 口径与安装一致 | 打包产物能被 `TarGzPackageExtractor.inspect` 通过；pack→（模拟上传）→安装 provenance 闭环用例 | M |
| M-R-6 | Web 契约 §9.4 + OpenAPI golden 重录 + `MarketplaceApiIntegrationTest` 的 stub 全部改造成 registry 形态（新增 packument/search/login stub 端点） | golden 重录；`ci.yml` 等价命令全绿 | M |
| M-R-7 | 版本 0.10.0 + lang 文案（凭据失效/协议不支持等）+ `/neomacros market` 命令回归 | — | S |

### R-P5 — editor

| ID | 任务 | 验收 | 规模 |
| --- | --- | --- | --- |
| E-R-1 | registry client（Bearer + IndexedDB 新 store + 401 旁路）+ better-auth client 接线 | 与 PanelClient 完全隔离；401 不触发重配对 | M |
| E-R-2 | 账号区：登录/注册弹窗（slug 实时校验）、GitHub OAuth 重定向流、账号菜单、API keys 页 | pnpm build 零错；Playwright 手动走查注册→发 key→撤销 | L |
| E-R-3 | 发布向导六步（§10.2）+ 「我的包」视图（deprecate/unpublish/dist-tags） | 对 dev-stub registry 全流程走通；409 version_conflict 文案 | L |
| E-R-4 | SourcesModal registry 表单（凭据/验证/能力徽标）；详情页弃用横幅与私有徽标；sort 对齐 | 添加带凭据源走通；官方源匿名走通 | M |
| E-R-5 | dev-stub：`registry.mjs` 假后端 + `marketplace.mjs` 改 registry 语义 | `pnpm stub` 下市场与发布全可脱机演示 | M |

### R-P6 — Docs、部署、收尾

| ID | 任务 | 验收 | 规模 |
| --- | --- | --- | --- |
| F-R-1 | 文档 §11 清单（en+zh 同批）；Registry Protocol v1 人读版 | 与实现一致性走查 | M |
| F-R-2 | Dockerfile + 生产环境变量清单 + 部署 runbook（含备份/恢复演练步骤） | 镜像在干净机器 compose 起服务并发布一个包 | M |
| F-R-3 | 官方示例包经 **editor 发布 UI** 手工重新发布（全新开始，裁定 #11）；走查发布→安装→更新闭环 | 三个官方示例在 registry 可见可装 | S |
| F-R-4 | Docs 仓官方源链路退役（§11 末行）；`neomacro.schema.json` 被 registry CI 引用的版本固定与同步检查 | registry CI 对 Schema 漂移报警 | S |

顺序：R-P0 → 1 → 2 → 3 串行（registry 内部）；R-P4 依赖 R-P2 定稿的协议（可在 R-P3 期间开始）；R-P5 依赖 R-P1/R-P2 与 M-R-5；R-P6 收尾。

## 14. 已裁定项（汇总）

| 编号 | 决定 | 落在 |
| --- | --- | --- |
| U-R1 | 全新协议，客户端大改，不背 index.json 包袱 | §7、§9 |
| U-R2 | 全链路覆盖四仓 | 全文 |
| U-R3 | 私有包 = 个人命名空间（author 段），token 控制 | §4、§5、§7.3 |
| U-R4 | 云原生部署（对象存储 + 托管 DB） | §6.2、§12 |
| U-R5 | npm 风格 packument + REST（非 CouchDB 兼容） | §7 |
| U-R6 | NestJS + TypeScript | §12、§13 R-P0 |
| U-R7 | better-auth：邮箱密码 + GitHub OAuth | §4、§5、§10 |
| U-R8 | 发布通道 editor UI 优先，CLI 二期 | §10.2 |
| U-R9 | 添加 registry 源时用户名密码校验（换 token）；官方 registry 全 public | §5.3、§4.1/§7.3（private 门） |
| U-R10 | 静态 index.json 源直接弃用（0.10 硬断裂） | §9.1 |
| U-R11 | 官方包不迁移，registry 从零开始，手工重新发布 | §13 F-R-3、§11 |
| U-R12 | 自动发布 + 基础防线；unpublish 72h | §8 |

## 15. 假设清单（可逐条否决）

| 编号 | 问题 | 采用 | 理由与备选 |
| --- | --- | --- | --- |
| B-R1 | ORM | ~~Drizzle~~ **已否决（2026-12-07）：改用 Kysely**（better-auth 内置 adapter；迁移走 Kysely migrator） | 备选 Prisma（better-auth 也支持） |
| B-R2 | 测试框架 | jest（Nest 脚手架默认） | 备选 vitest |
| B-R3 | 对象存储 SDK | aws-sdk v3 S3 兼容客户端 | R2/OSS/MinIO 全兼容 |
| B-R4 | 下载走服务端代理流（非 302 预签名） | 简单优先，R2 出口免费；`?redirect=1` 预留 | 备选默认 302 + CDN |
| B-R5 | tarball 尺寸/数量/扩展名上限与 mod 解包器完全一致（10MiB/200/TEXT+ASSET） | 双端一份口径，防「registry 收了 mod 拒装」 | — |
| B-R6 | 搜索用 pg_trgm，无外部搜索引擎 | 千包量级够用；ES/Meilisearch 二期 | — |
| B-R7 | README 存 DB（≤256KiB）不进 S3 | 少一次对象往返；超限拒绝发布 | 备选进对象存储 |
| B-R8 | registry 管理端 = 受保护端点 + 简单静态页 | 首版够用；独立管理后台二期 | — |
| B-R9 | registry 错误文案契约英文（含 401/422 detail） | 沿用 stub 契约英文惯例；本地化是客户端的事 | — |
| B-R10 | tarball GET 默认代理流，`redirect=1` 预留预签名 | 同 B-R4 | — |
| B-R11 | `username` 注册后不可改（GitHub 注册者有一次改名窗口） | 命名空间稳定性 > 便利性 | 备选完全可改（会破坏已发布包归属） |
| B-R12 | admin 首版不做独立后台 UI | §13 RG-3-3 的简单页够用 | — |
| B-R13 | 官方 registry 域名 `https://registry.neomacros.tuanzi.ink`（与现有站点同主域） | mod 内置 official 源 URL 的取值；部署时可改 | 由你定 |
| B-R14 | dev-stub registry 端口 9456（9454 mod 桩之外） | 本地并行跑两个桩 | — |
| B-R15 | 部署云厂商与 CDN 接入不锁定 | 云厂商无关（Docker + 托管 PG + S3 兼容）；域名/接入点由你运营决定 | — |
| B-R16 | 更新检查器（updates.json）**不并入** registry，本次范围外 | 范围收敛；UpdateChecker 的源链机制本就支持自建 URL | 备选顺带托管 updates.json 端点 |
| B-R17 | mod 0.10 发布前，官方静态源照常服务 0.9 及更早客户端；0.10 用户在 0.10 上线前看不到旧官方包（直至 F-R-3 手工重发布） | 硬断裂的自然后果，文档要写明 | 备选 mod 0.10 临时内置「旧静态源只读」开关（否决成本：保留整条解析路径） |

## 16. 测试策略

| 层 | 内容 |
| --- | --- |
| registry 单元 | Schema/语义校验每条拒绝规则；命名空间归属；不可变 409；72h 与 `depended_on`；slug 规则与 OAuth 冲突序号；限额各端点 |
| registry e2e | supertest 全端点矩阵；testcontainers 起 PG/MinIO：发布→packument→tarball→安装口径（sha256/fileHashes）→unpublish/deprecate 全生命周期；恶意归档反例（§13 RG-2-4） |
| mod 集成 | JDK HttpServer stub 改造为 registry 形态（packument/search/login/tarball 端点 + Bearer 校验 + 跨源泄露哨兵沿用）；安装事务既有用例数据源平移；`publish/pack` 产物被 `TarGzPackageExtractor.inspect` 通过的闭环 |
| mod golden | OpenAPI golden 重录；`ci.yml` 等价命令全绿 |
| editor | 无测试框架（既有约定不新增）：`pnpm build` 零错 + Playwright 手动走查清单——注册→登录→发 key→加带凭据源→装私有包→发布向导全流程→409 版本冲突文案→unpublish→deprecate 横幅 |
| 双端一致性 | registry 发布校验与 mod 安装校验的规则清单（扩展名/上限/清单规则）在协议文档里同表维护；两边测试引用同一组反例归档（registry 仓导出 fixtures，mod 测试复制对齐，CI 各自跑） |

## 17. 风险

| # | 风险 | 等级 | 对策 |
| --- | --- | --- | --- |
| 1 | better-auth 与 NestJS 的集成是非主流路径（Express adapter 挂载 + raw body 冲突；api-key 插件版本兼容） | 高 | R-P0 spike 前置验证（RG-0-2），四件事各留最小用例；不通过则降级方案：better-auth 挂独立 Express 子应用同进程（`/-/auth` 前缀），Nest 只做数据面 |
| 2 | `/-/v1/login` 内部调 `auth.api.*` 的凭证校验路径不稳定 | 中 | spike 验证；兜底为该端点直接读 better-auth 的 password hash 字段自行校验（Argon2/bcrypt 按其实现） |
| 3 | 硬断裂删静态源：0.10 用户在 F-R-3 完成前看不到官方包 | 中 | B-R17 已写明；F-R-3 排在 mod 发布前完成；发布走 editor UI 顺便全流程验收 |
| 4 | 双端校验口径漂移（registry 收了 mod 拒装，或反向） | 中 | B-R5 同表维护 + 反例归档双端引用（§16） |
| 5 | editor 401 语义混淆误触发设备重配对 | 中 | registry client 完全独立（§5.4）；Playwright 走查含此场景 |
| 6 | packument 缓存一致性（发布后 mod 侧 60s 窗口内看到旧 latest） | 低 | mod 的 refresh 端点强刷已有；发布成功后 editor 主动触发刷新（§9.3） |
| 7 | namespace 抢注/仿冒（官方全公开 + 注册即占名） | 低 | admin 有下架与封禁；举报通道；真实抢注值不值一防由运营观察 |
| 8 | testcontainers 在本地 Windows 的稳定性 | 低 | CI 为准；本地可降级 compose 起依赖 + 环境变量指向 |
| 9 | registry 是全新技术栈（NestJS/better-auth/Drizzle），与三仓既有经验零重叠 | 中 | R-P0 spike + 分阶段验收；栈选型已按你裁定（U-R6/U-R7），工期估算已按不熟悉栈上浮 |

## 18. 文件速查

### neomacros（行号对应 50d0660 附近的勘察基线）

| 文件 | 本文引用 |
| --- | --- |
| `product/…/marketplace/MarketplaceSourceStore.java` | 39-41 official 源 seed；58-60 headerNames；211-229 sameOrigin |
| `product/…/marketplace/MarketplaceService.java` | 174-179 归档 LRU；193-196 HttpClient；760-780 同意门；856-873 in_use；1106-1161 commitOne；1179-1252 事务；1308-1336 回滚；1370-1391 并行；1393-1452 fetchSourceIndex；1460-1509 搜索回退；1538-1609 下载与校验；1616-1622 headersFor |
| `product/…/web/v1/MarketplaceApiV1.java` | 18 端点行号见 §2.1 |
| `core/…/marketplace/TarGzPackageExtractor.java` | 42-56 口径与白名单；95- inspect |
| `product/…/marketplace/dependency/DependencyPlanner.java` | 32-33 plan 缓存；299-325 REPLACE 约束 |
| `core/…/module/manifest/MacroManifest.java` | 50 slug；53 package_id；83 isValidPackageId；290-357 依赖与 engines |
| `core/…/marketplace/MarketplaceIndex.java` | 149-358 静态解析（M-R-2 删除对象）；394-409 模板 |
| `product/src/test/…/MarketplaceApiIntegrationTest.java` | 233/251/340-371/575/631 各 stub；470-475 泄露哨兵 |

### NeoMacros-editor

| 文件 | 本文引用 |
| --- | --- |
| `src/api/client.ts` | 92-94 NM1 头 |
| `src/api/marketplace.ts` | 26-165 端点；168-191 conflict 解析 |
| `src/types/marketplace.ts` | 17-32 源；31 supportsRemoteSearch；70-101 卡片；135-167 详情；186-204 已装；264-276 计划；311-337 权限元数据 |
| `src/stores/connection.ts` | 396-427 onUnauthorized（E-R-1 必须旁路） |
| `src/api/credentials.ts` | 6-14 IndexedDB 设备凭据（新 registry-tokens 分库） |
| `src/stores/marketplace.ts` | 248-302 安装刷新与 SSE 绑定 |
| `src/components/marketplace/` | MarketplaceView / ScriptDetailView / InstallConfirmModal（110-125）/ SourcesModal |
| `dev-stub/server.mjs` · `dev-stub/marketplace.mjs` | 20/610-613/917-924；468-497/1140-1196（E-R-5 改造对象） |

### NeoMacros-Docs

| 文件 | 本文引用 |
| --- | --- |
| `marketplace/registry.json` + `marketplace/scripts/*` | 官方源数据（U-R11 后退役为示例源码） |
| `scripts/generate-marketplace.mjs` | 生成器链路退役（F-R-4） |
| `neomacro.schema.json`（B36） | registry 发布校验引用（§7.4、F-R-4） |

## 附录 — 与包模型方案的关系

| 主题 | 包模型方案（0.9） | 本文 |
| --- | --- | --- |
| 包语义/清单 | neomacro.json 严格 JSON、package_id、engines、依赖/服务 | 原样沿用，registry 按 Schema 校验后存储 |
| 依赖解析/安装事务 | mod 端 planner + transaction | 零改动，数据源从 index 换 packument |
| 兼容性检查 | 清单 engines，安装路径校验 | packument 携带同一 engines，minModVersion/mcVersions 为服务端派生展示字段 |
| 市场协议 | Marketplace Protocol v1（静态 index.json） | **被 Registry Protocol v1 取代**（mod 0.10 硬断裂） |
| 官方源 | Docs 仓生成器 + 文档站静态托管 | registry 服务（官方包手工重发布，U-R11） |
