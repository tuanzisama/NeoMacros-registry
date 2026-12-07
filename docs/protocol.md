# Registry Protocol v1 — NeoMacros Registry

| 项 | 内容 |
| --- | --- |
| 状态 | **随实现固化**（R-P3，2026-12-07）。本文以实现为准；与 `docs/registry-design.md` §7/§8 的差异逐条列在 §8 |
| 权威文档 | 人读版 = 本文件；机器版 = `GET /api-docs`（OpenAPI，由实现生成，两者天然一致） |
| 适用客户端 | neomacros mod 0.10（严格解析：`RegistrySearch.java` / `RegistryPackument.java`）· NeoMacros-editor（`src/types/registry.ts`）· CLI（二期） |
| 基础约定 | 全部响应 JSON；错误统一 `{ "error": { "code", "message", "detail"? } }`，契约英文（B-R9）；数据面鉴权 = `Authorization: Bearer neom_<40 位字母数字>` |

## 1. 端点总表

| 方法 | 路径 | 鉴权 | 限额 | 用途 |
| --- | --- | --- | --- | --- |
| GET | `/-/v1/registry-info` | 无 | — | 能力探测（§7） |
| POST | `/-/v1/login` | 无 | 10/10min/IP | 凭证换 token（`{identifier, password}` → `{token, expiresAt, user}`；identifier 支持邮箱或 username） |
| GET | `/-/whoami` | Bearer | — | token 自省 `{user:{username,displayName,role}}` |
| GET | `/-/v1/username-available` | 无 | — | `{available, reason?}`（非法/占用/缺参一律 `available:false`） |
| POST | `/-/v1/me/username` | Bearer | — | 一次性改名窗口（0 包限制） |
| GET | `/packages/:id` | 公开匿名；私包 owner | — | **packument**（§3） |
| GET | `/packages/:id/versions/:version` | 同上 | — | 单版本 manifest（§3.2） |
| GET | `/packages/:id/-/:file` | 同上 | — | tarball 代理流（ETag=sha256、immutable、下载计数；304 不计数） |
| PUT | `/packages/:id` | Bearer | 20/天/用户 | 发布（§7.3 十步管线）→ 201 `{id, version, dist}` |
| DELETE | `/packages/:id/versions/:version` | Bearer（owner 72h 内 / admin） | — | unpublish（§5） |
| POST | `/-/package/:id/deprecate` | Bearer（owner） | — | 弃用（§4） |
| GET | `/-/package/:id/dist-tags` | 无（私包 owner-only，防枚举 404） | — | tag → version |
| PUT | `/-/package/:id/dist-tags` | Bearer（owner） | — | upsert 语义；`latest` 保留（随发布自动=最高 semver） |
| GET | `/-/v1/search` | 无 | **60/分/IP** | 搜索（§2） |
| GET | `/users/:username/packages` | 无 | — | 作者页（该 ns 公开包，搜索卡片同形，updated 倒序） |
| GET | `/-/v1/me/packages` | Bearer | — | 自己的包（含私包与 tombstone）（§6） |
| GET | `/-/v1/downloads/point/last-week/:id` | 无 | — | 近 7 UTC 日下载合计 `{downloads, start, end, package}` |
| POST | `/-/v1/report` | 无 | **5/天/IP** | 匿名举报 `{packageId, reason, detail?}` → 201 `{id, packageId, status:"open"}` |
| * | `/api/auth/*` | better-auth | sign-up 5/h/IP | 注册/登录/OAuth/api-key 管理 |
| GET | `/admin/*` | Bearer + admin | — | 治理面（§7.2） |
| GET | `/health` | 无 | — | 存活探针（DB ping） |
| GET | `/api-docs` | 无 | — | Swagger UI（OpenAPI JSON 在 `/api-docs-json`） |

限额实现注记：内存限流（单实例口径），key = 路由 + throttler 名 + IP；多副本共享存储留 R-P6。反代后 `req.ip` 取代理地址——部署时需配 trust proxy（R-P6 运维项）。

## 2. 搜索 `GET /-/v1/search`

请求 query（全部可选）：

| 参数 | 形状 | 说明 |
| --- | --- | --- |
| `q` | string ≤256 | 文本查询；命中 title/description/id/keywords（pg_trgm 相似度 ∪ ILIKE 子串——后者保证短词与中文可命中） |
| `keywords` | 逗号分隔，≤20 个 | 全部包含（jsonb containment；关键词存储与匹配均为小写） |
| `author` | slug | 命名空间过滤（=package_id author 段） |
| `sort` | `relevance` \| `downloads` \| `updated` \| `newest` | 缺省：有 q → `relevance`，无 q → `downloads` |
| `size` | int 1..100（默认 20） | 页大小；mod 固定取 size=100 首页 |
| `from` | int ≥0（默认 0） | 偏移 |

非法参数 → 400 `invalid_request`（message 逐项英文）。

响应（§7.5：`Cache-Control: public, max-age=30`，无 ETag）：

```jsonc
{
  "objects": [ { "package": { /* 卡片，见下 */ } } ],
  "total": 42          // registry 侧命中总数（非页大小）
}
```

卡片形状（**与 mod `RegistrySearch.java` 逐字段对齐**）：

| 字段 | 类型 | mod 解析 |
| --- | --- | --- |
| `id` | string | **必需**，`<author>.<name>` |
| `title` | string | 可选（缺省= name 段） |
| `author` | string | 可选（缺省= author 段） |
| `description` | string | 可选（缺省 ""） |
| `keywords` | string[] | 可选（解析端小写化） |
| `downloads` | number ≥0 | 可选（缺省 0） |
| `updatedAt` | string ISO | 可选 |
| `latestVersion` | string | **必需**——缺失按源错误拒绝整页 |
| `deprecated` | string \| null | 可空（latest 版本的弃用消息） |
| `version` | string | 附加字段（= latestVersion，editor 兼容别名） |
| `license` / `visibility` | string | 附加字段（editor 兼容） |

范围语义：只返回 **public 且存在 `latest` dist-tag** 的包——私包永不出现；tombstone 包（latest 已清）被排除，因此 `latestVersion` 恒存在。

relevance 评分（pg_trgm）：`2·GREATEST(sim(title,q), sim(id,q), 0.6·sim(description,q)) + 0.5·关键词精确命中 + ln(1+downloads)/20`，平序 `downloads` desc → `id` asc。索引：title/description/id GIN trgm + keywords GIN jsonb + author btree（迁移 0002）。

## 3. packument `GET /packages/:id`

形状 = 设计 §7.2（mod `RegistryPackument.java` 严格解析）：`schema:1`、`id`、`title`（= latest manifest `name`，slug——Schema 无显示名字段）、`author`、`description`、`license`、`homepage`、`supportURL`、`keywords`、`visibility`、`downloads`（= downloads_total 缓存）、`updatedAt`、`dist-tags`（**必需且 `latest` 必需**）、`versions{v: 版本对象}`（新→旧排序）、`readme`（latest 版 README）。

版本对象：`version`、`engines`、`minModVersion`（=semver.minVersion(engines.neomacros)，`*`→0.0.0）、`mcVersions`、`permissions`、`dependencies`/`services`（npm 短形 range）、`changelog`、`releasedAt`、`deprecated`（string|null）、`dist{tarball,sha256,size,fileCount}`（**全必需**）。

- 缓存：`ETag: "packument-<id>-<updatedAtMs>"` + `Cache-Control: public, max-age=60`（私包 `private, no-store`）；`If-None-Match` → 304。
- 版本对象附加字段 `unpublishedAt`（ISO）：**仅当该版本已 unpublish** 时出现（§5 tombstone 标记；dist 结构保持完整，mod 严格解析不受影响）。
- **tombstone packument**（整包下架后）：`dist-tags: {}`、versions 保留且带 `unpublishedAt`。注意 mod 解析器要求 dist-tags.latest 必需——tombstone 文档按源错误拒绝（语义即「包已不存在」，符合预期；editor/human 读取不受影响）。

### 3.2 单版本 / tarball

- `GET /packages/:id/versions/:version`：版本对象同上；ETag=sha256、immutable。**已 unpublish 的版本 → 404 `not_found`**（对所有人，包括 owner）。
- `GET /packages/:id/-/:file.tar.gz`：文件名文法 `<id>-<version>.tar.gz`；200 时代理流 + 下载计数（`downloads_daily` UTC 日 upsert + `downloads_total`+1，异步）；304 不计数。已 unpublish 版本 → 404。
- 私包：匿名/非 owner 一律 404 `not_found`（与不存在同形，防枚举）；带无效 Bearer → 401（撤销可感知）。

## 4. deprecate `POST /-/package/:id/deprecate`

请求（owner Bearer；200 返回）：

```jsonc
{ "versions": ["1.0.0"], "message": "vulnerable — use 1.1.0" }  // 指定版本
{ "versions": "all",     "message": "entire package retired"    }  // 整包：全部版本 + packages.deprecated_message
{ "versions": "all",     "message": null }                          // 取消弃用（§8.3）
```

- `message`: string（≤1000 字符）| null。
- 失败：401 `unauthorized` · 403 `banned` / 403 `namespace_mismatch` · 404 `not_found`（不存在或私包非 owner）· 400 `invalid_request`（body 形状/超长）· 422 `invalid_versions` + `detail.issues[]`（未知版本号）。
- 成功后 packument 版本对象 `deprecated` 即变；搜索卡片 `deprecated` 反映 **latest 版本** 的弃用消息。
- 治理动作全部进 `audit_log`（action=`deprecate`，detail 含 versions 与 message）。

## 5. unpublish `DELETE /packages/:id/versions/:version`

规则（§8.2，逐条实现）：

| 规则 | 行为 |
| --- | --- |
| 72h 窗口 | owner 可撤发布后 72h 内的版本；超窗 409 `unpublished_window`（detail: `publishedAt`, `windowHours:72`）；**admin 例外**（role=admin，两条路由均可） |
| 依赖保护 | 其他 **live** 版本的 dependencies/services range 命中（semver.satisfies 判定）→ 409 `depended_on` + `detail.dependents[{packageId, version, range, via}]`；已 unpublish 的依赖方不阻塞 |
| 标记 | 版本行保留，`unpublished_at` 置时间（版本不可变，同 (id,version) 重发布恒 409）；tarball 对象删除，版本 manifest/tarball GET 404；packument 版本对象保留 `unpublishedAt` 标记 |
| latest 重算 | 若撤的是 latest → 重算为剩余 live 版本最高 semver |
| **整包 tombstone** | 最后一个 live 版本撤回 → dist_tags 全清、`packages.unpublished_at` 置时间、包名永不释放 |
| 抢注 | 名字不释放（owner 行保留 + namespace 归属不可改）；同 (id,version) 恒 409 `version_conflict` |
| 复活 | **namespace owner 以新版本重发布即复活**（tombstone 解除、latest 重算、搜索重新可见）；被撤版本本身不可恢复。这是设计 §8.2 未言明的实现决策，与「防抢注」目的一致——非 owner 结构上无法发布到他人命名空间 |
| 审计 | action=`unpublish`，subject=`<id>@<ver>`，detail `{admin, tombstone, dependentsChecked}` |

失败码：401 `unauthorized` · 403 `banned` / `namespace_mismatch`（非 owner 非 admin）· 404 `not_found`（包/版本不存在、私包非 owner、**版本已 unpublish**）· 409 `unpublished_window` / `depended_on`。成功 200 `{id, version, unpublishedAt, packageTombstoned}`。

## 6. 我的包 `GET /-/v1/me/packages`

Bearer 必需（401 `unauthorized`）。返回**数组**（editor `MePackage[]` 形状）：

```jsonc
[{
  "id": "tuanzi.demo",
  "title": "demo", "description": "…",
  "visibility": "public" | "private",
  "downloads": 123,                       // downloads_total
  "deprecatedMessage": null | "…",        // packages.deprecated_message（"all" 弃用）
  "createdAt": "…", "updatedAt": "…",
  "unpublishedAt": null | "…",            // 整包 tombstone 时出现
  "dist-tags": { "latest": "1.2.0" },     // tombstone 后为 {}
  "versions": [ {                          // published_at 新→旧
    "version": "1.2.0", "releasedAt": "…",
    "deprecated": null | "…",
    "canUnpublish": true,                  // 未撤回 且 发布后 72h 内
    "unpublishedAt": null | "…",           // 已撤回时出现
    "sha256": "…", "size": 2048
  } ]
}]
```

（per-version 下载量未分版本统计——`downloads_daily` 按 (package, day) 记账，故不提供。）

## 7. 能力位、限额与 admin

### 7.1 `GET /-/v1/registry-info`

```jsonc
{ "schema": 1, "name": "NeoMacros Registry",
  "capabilities": { "search": true, "distTags": true, "deprecate": true, "privatePackages": false },
  "authModes": ["bearer", "anonymous"],
  "limits": { "maxTarballMb": 10, "maxFiles": 200, "maxDependencies": 32 } }
```

`privatePackages` 随 `ALLOW_PRIVATE_PACKAGES`；其余能力位随端点上线翻 true（R-P3 起 search/deprecate 均为 true）。限额全集见 §8.1 设计表：tarball 10MiB · 文件 200 · 扩展名白名单 16 种（TEXT+ASSET，与 mod 解包器同表，常量在 `src/common/tarball-contract.ts`）· manifest 64KiB · readme 256KiB · changelog 64KiB · 依赖 ≤32 · publish 20/天/用户 · login 10/10min/IP · sign-up 5/h/IP · **search 60/分/IP · report 5/天/IP** · unpublish 72h 窗口（owner）。

### 7.2 admin 面 `/admin/*`（全部 RequireAdminGuard：401 unauthorized / 403 banned / 403 forbidden）

| 方法 | 路径 | 用途（均 audit_log） |
| --- | --- | --- |
| GET | `/admin` | 受保护 HTML 控制台（no-store；粘贴 Bearer key 后全 JSON 端点驱动） |
| GET | `/admin/users?limit&offset` | 用户列表（id/username/displayName/email/role/banned/createdAt + total） |
| POST | `/admin/users/:id/ban` | `{banned: boolean}` 封禁/解封（action=`ban`；被封禁 login/whoami/bearer 全 401/403 `banned`，R-P1 语义；禁止自封） |
| GET | `/admin/reports?status&limit&offset` | 举报列表（open/resolved/dismissed 过滤） |
| POST | `/admin/reports/:id/disposition` | `{status}` 处置（action=`report_disposition`） |
| GET | `/admin/audit?limit` | audit 尾部（新→旧） |
| DELETE | `/admin/packages/:id/versions/:version` | 强删版本：无 72h 窗口，**depended_on 保护同 owner 路径**（action=`unpublish`，detail.admin=true） |

## 8. 与 docs/registry-design.md §7/§8 的差异清单（以本文为准）

1. **packument.title = manifest `name`（slug）**：设计 §7.2 示例的显示名（"Coord HUD"）无 Schema 来源，editor 自行渲染。
2. **搜索候选匹配增加 ILIKE 子串路径**：纯 trgm 相似度对短词/中文不稳；GIN trgm 索引同时加速两者。
3. **错误码新增**（§7.3 枚举之外的契约码，全部沿用 `{error:{code,message,detail?}}` 形状）：`invalid_visibility`、`invalid_tags`、`not_found`、`storage_unavailable`、`invalid_request`（R-P2）· `unpublished_window`、`depended_on`、`invalid_versions`（R-P3）。
4. **unpublish 语义细化**：设计只规定「整包下架」标记与同版本 409；实现明确——owner 可用**新版本**复活 tombstone 包（同版本仍 409、名字不释放）；已 unpublish 版本对所有人 404（含 owner）；已 unpublish 的依赖方不再触发 `depended_on`。
5. **`/users/:username/packages` 与 `/-/v1/me/packages` 的响应形状**：设计未给形状；实现为搜索卡片 `{objects,total}` 信封 / `MePackage[]` 数组（与 editor types 对齐），排序分别取 updated desc / published_at desc。
6. **downloads point 形状**：npm 风格 `{downloads, start, end, package}`，窗口 = 含今日的 7 个 UTC 日。
7. **举报 reporter 现恒为 null**（设计「可空 FK」）：v1 匿名通道不带鉴权；带 Bearer 的举报留二期。
8. **限流为进程内存实现**（throttler per-module 命名桶），多副本共享存储与 trust proxy 是 R-P6 部署项。
9. **tombstone packument 对 mod 严格解析器不可读**（dist-tags.latest 缺失即源错误）——这是「包已下架」的预期表达，editor/human 消费不受影响。
10. Swagger `/api-docs`（+`/api-docs-json`）由实现生成；本文件与 OpenAPI 的任何漂移以 OpenAPI 为准（CI 链路 R-P6 可加一致性快照）。
