# RG-P3 — 发现与治理（search / 治理 / admin / 收口）报告

| 项 | 内容 |
| --- | --- |
| 任务 | R-P3（RG-3-1…RG-3-4），方案 `docs/registry-design.md` §7.1/§7.2/§8/§13 |
| 日期 | 2026-12-07 |
| 验收 | `pnpm lint / typecheck / build` 全绿；`pnpm test` 两态全过：带 compose pg（DATABASE_URL）**12 suites / 208 tests 全过**，无 env 135 skip / 73 过 0 失败；迁移重放 no-op；`node dist/main.js` 生产冒烟（registry-info 能力位全翻 true、search 返回完整卡片、/api-docs 与 /api-docs-json 200、admin 未鉴权 401 契约体、health 200） |
| 协作环境注记 | 本代理工作期间主线 HEAD 前移（`3b3e694` R-P6 infra 提交）且 R-P5/R-P6 子代理并行在写 `plan/reports/RG-P5/RG-P6` 与台账——本代理零接触这些文件（见 §0 文件清单，全部在所有权内）。compose minio 不可得（镜像源 401，沿 C 的进程内 S3 桩路径）；**未 commit**（按任务规约） |

## 0. 文件清单（全部在本代理所有权内）

```
src/db/migrations/0002_search_index.sql.ts   RG-3-1/2 迁移（§1）
src/common/api-error.ts                      +unpublished_window/depended_on/invalid_versions
src/modules/search/search.service.ts         搜索/作者页/我的包/downloads point（raw SQL + pg_trgm）
src/modules/search/search.controller.ts      四条路由 + Cache-Control
src/modules/search/search.module.ts          装配（AuthModule+PackagesModule+ThrottlerModule[search]）
src/modules/packages/governance.service.ts   deprecate/unpublish(72h/depended_on/tombstone)/report
src/modules/packages/governance.controller.ts 三条路由（POST 200 定向）
src/modules/packages/publish.service.ts      反规范化列回填 + tombstone 复活 + latest 排除已撤版本
src/modules/packages/packument.ts            版本对象 unpublishedAt 标记（仅 tombstone 时出现）
src/modules/packages/packages-read.service.ts 已撤版本的 manifest/tarball GET → 404
src/modules/packages/packages.module.ts      挂 governance + ThrottlerModule[report] + exports
src/modules/packages/{packages,dist-tags}.controller.ts @ApiBearerAuth('bearer')（Swagger 注解）
src/modules/packages/db-views.ts / read-rows.ts  0002 列的 V2 视图类型（db/types.ts 未动）
src/modules/admin/admin.service.ts           users list/ban · reports list/disposition · audit tail
src/modules/admin/admin.controller.ts        /admin/* 全挂 RequireAdminGuard
src/modules/admin/admin-page.ts              单文件 HTML 控制台（Bearer 驱动 JSON 端点）
src/modules/admin/admin.module.ts            装配（AuthModule+PackagesModule）
src/modules/registry/registry-info.controller.ts  search/deprecate 能力位翻 true
src/modules/registry/swagger.setup.ts        Swagger 注册函数（main.ts 与测试共用）
src/main.ts                                  仅追加 [SWAGGER] 段（registerSwagger 调用；[AUTH-MOUNT] 未动）
docs/protocol.md                             新建：Registry Protocol v1 人读规范（含 §7 差异清单）
test/migrations-0002.spec.ts                 迁移对象存在性/重放幂等/直跑 up() 幂等/回填正确性
test/search.e2e-spec.ts                      搜索 22 用例 + 限流 1 用例（§6）
test/governance.e2e-spec.ts                  治理 24 用例 + report 限流 1 用例（§6）
test/admin.e2e-spec.ts                       admin 11 用例（§6）
test/registry-info.spec.ts / registry.e2e-spec.ts / semver-latest.spec.ts  能力位断言翻转、Swagger 一致性用例、tombstone 单测
```

禁改清单核实：`auth/**`（只 import：`AUTH`、`ContractRateLimitGuard`、`RequireAdminGuard`——按其文件头注释由消费模块 import AuthModule + @UseGuards）、`db/index|db.module|migrate.ts`、`config`、`package.json`、`app.module.ts`、CI、compose、README、`plan/**`（仅新增本报告）——零改动。

## 1. RG-3-1 — 迁移 0002 与搜索

### 0002_search_index.sql（raw SQL，逐句 IF [NOT] EXISTS，手动重跑亦幂等）

| # | 语句 | 用途 |
| --- | --- | --- |
| 1 | `CREATE EXTENSION IF NOT EXISTS pg_trgm` | 相似度评分 + ILIKE 加速（trusted extension，库主可建） |
| 2 | `packages` 加列 `title text` / `description text NOT NULL DEFAULT ''` / `keywords jsonb NOT NULL DEFAULT '[]'` / `author varchar` / `unpublished_at timestamptz` | 搜索反规范化（§8.2）+ tombstone 标记 |
| 3 | `package_versions` 加列 `unpublished_at timestamptz` | 版本级撤回标记（versions 留 unpublishedAt，§8.2） |
| 4 | GIN trgm 索引 ×3（title/description/id `gin_trgm_ops`）+ GIN jsonb（keywords）+ btree（author） | q 命中与 relevance、keywords containment、author 过滤 |
| 5 | GIN jsonb ×2（`package_versions.dependencies/services`） | unpublish 反向依赖查询（`?` 键存在 + satisfies 过滤） |
| 6 | 回填：latest 版本 manifest → title/description/keywords(**小写**)/author；无 latest 行退化为 id 拆段 | 存量行自愈（迁移只依赖 DB 自身状态） |

发布路径同步回填：`publish.service persistTransaction` 的 packages upsert 现在带 `title/description/keywords(小写, JSON.stringify 后入 jsonb)/author`，`unpublished_at: null` 顺带实现 tombstone 复活（§2）；latest 重算排除 `unpublished_at IS NOT NULL` 版本。坑：node-postgres 把 JS 数组渲染成 PG 数组字面量（`{a,b}`），jsonb 列拒收——keywords 必须 `JSON.stringify` 后写入（publish 500 的根因，e2e 抓出）。

### 搜索端点

- `GET /-/v1/search`：`q/keywords(逗号≤20)/author/sort(relevance|downloads|updated|newest)/size(1..100,默认20)/from(≥0)`，非法参数 400 `invalid_request`；响应 `{objects:[{package:卡}],total}` + `Cache-Control: public, max-age=30`（§7.5）。**只返回 public 且有 latest tag 的包**——私包不泄漏、tombstone 不出现，保证 `latestVersion`（mod 强依赖字段）恒存在。
- relevance = `2·GREATEST(sim(title), sim(id), 0.6·sim(description)) + 0.5·关键词精确命中 + ln(1+downloads)/20`（平序 downloads→id）；候选匹配 = trgm `%` ∪ ILIKE 子串（**中文/短词靠 ILIKE 路径可靠命中**，中文 e2e 用例坐标/关键词均过）。
- 默认排序：有 q → relevance，无 q → downloads。
- `GET /users/:username/packages`：该 ns 公开包卡片（`{objects,total}` 信封，updated desc）；非法/不存在 username 返回空页。
- `GET /-/v1/me/packages`：Bearer（401 `unauthorized`）；返回 `MePackage[]`（含私包与 tombstone，per-version `canUnpublish`=72h 窗口旗标、`sha256/size/releasedAt/deprecated`、包级 `deprecatedMessage/unpublishedAt/dist-tags`）——与 editor `src/types/registry.ts` 的 `MePackage/MePackageVersion` 对齐。
- `GET /-/v1/downloads/point/last-week/:id`：npm 风格 `{downloads,start,end,package}`（含今日 7 UTC 日，downloads_daily SUM）；未知/私包(匿名)/非法 id 一律 404 防枚举。
- 节流：search **60/分/IP**（ContractRateLimitGuard → 429 契约体）。实现口径：throttler v6 **模块级命名桶**（SearchModule `[{name:'search',ttl:60s,limit:60}]`，PackagesModule `[{name:'report',ttl:24h,limit:5}]`）——guard 的 storage key = 路由+名+IP，模块注入器隔离，与 auth 的 login 桶互不污染。

## 2. RG-3-2 — 治理（deprecate / unpublish / report）

| 规则 | 实现 | 失败返回 |
| --- | --- | --- |
| deprecate 指定版本 | `POST /-/package/:id/deprecate`（owner Bearer，200）`{versions:[..]|"all", message|null}`；`all` = 全部版本行 + `packages.deprecated_message`；`null` = 取消弃用；卡片 `deprecated` 恒镜像 latest 版本 | 401/403 banned·namespace_mismatch/404/400 invalid_request（形状·message>1000）/422 invalid_versions+issues（未知版本） |
| 72h 窗口 | owner 仅撤 `published_at > now-72h` 的版本；**admin（role）例外**，`/packages` 与 `/admin/packages` 两条路由都可走 | 超窗 409 `unpublished_window`（detail: publishedAt, windowHours:72） |
| depended_on | 查全部 **live** 版本行（`dependencies ? id OR services ? id`，GIN jsonb；排除目标行与已 unpublish 行）→ JS `semver.satisfies(ver, range)` 过滤 → 409 `depended_on` + `detail.dependents[{packageId,version,range,via}]`；无效 range 防御性忽略 | — |
| 版本级撤回 | 版本行 `unpublished_at` 置时间（不可变，同 (id,version) 恒 409）；tarball 对象删除（DB 先行，S3 后删仅告警）；manifest/tarball GET 404；packument 版本对象带 `unpublishedAt`（dist 结构完整，mod 严格解析不受影响）；latest 指向被撤版本时重算=剩余 live 最高 semver | 404（不存在/已 unpublish——不可重复撤） |
| **整包 tombstone** | 最后一个 live 版本撤回 → dist_tags 全清 + `packages.unpublished_at`；搜索/作者页不可见；me/packages 可见（unpublishedAt+canUnpublish:false）；**包名永不释放**（owner 行保留、namespace 结构性防抢注）；**owner 以新版本重发布即复活**（unpublished_at 清空、latest 重算、搜索恢复；同版本仍 409）——设计 §8.2 未言明的实现决策，已写进 protocol.md 差异清单 | 重发布同 (id,version) 409 `version_conflict` |
| report | `POST /-/v1/report` 匿名（201 `{id, packageId, status:"open"}`，reporter 恒 null）；校验 package_id 文法/reason ≤2000/detail ≤8000；目标包按**匿名可见性**校验（私包 404 防泄漏）；5/天/IP（'report' 命名桶） | 400 invalid_request / 404 not_found / 429 rate_limited |

全部动作进 audit_log：`deprecate` / `unpublish`（detail `{admin, tombstone, dependentsChecked}`）/ `ban` / `report_disposition`。

## 3. RG-3-3 — admin（/admin/* 全挂 RequireAdminGuard，401 unauthorized · 403 banned · 403 forbidden）

| 路由 | 行为 |
| --- | --- |
| `GET /admin` | 受保护 HTML 控制台（no-store）：粘贴 Bearer key（localStorage）后 fetch 驱动全部 JSON 端点；users/reports/audit 表格 + ban/unban、resolve/dismiss/re-open、强删版本表单——零依赖单文件 |
| `GET /admin/users?limit&offset` | 列表（better-auth user 行，camelCase 列——Kysely adapter 命名与 bearer.ts/whoami 口径一致）+ total；limit 1..200 |
| `POST /admin/users/:id/ban` | `{banned:boolean}` → 封禁效果走 R-P1 既有链（login/whoami/bearer 全 403 banned，e2e 复验）；**禁止自封**；action=ban |
| `GET /admin/reports?status&limit&offset` | open/resolved/dismissed 过滤列表 |
| `POST /admin/reports/:id/disposition` | `{status}` 三态流转（re-open 允许）；非法值 400；action=report_disposition |
| `GET /admin/audit?limit` | audit 尾部新→旧（控制台与核验用） |
| `DELETE /admin/packages/:id/versions/:version` | 强删：**无 72h 窗口，depended_on 保护与 owner 路径同一套**（GovernanceService.unpublish adminBypass）；action=unpublish detail.admin=true |

mutating 路由经 BearerAuthService 再解析 admin 身份作 audit actor（RequireAdminGuard 不挂 req——auth/** 禁改，注释写明）。

## 4. RG-3-4 — 收口

- **Swagger**：`src/modules/registry/swagger.setup.ts`（DocumentBuilder + `addBearerAuth(...,'bearer')`）由 `main.ts` 追加调用（[AUTH-MOUNT] 区未动），`GET /api-docs`（UI）+ `/api-docs-json`（OpenAPI）；`@ApiBearerAuth('bearer')` 挂 publish/PUT dist-tags/deprecate/unpublish/me-packages/admin/*（report 匿名不标）。registry.e2e 直接调同一注册函数断言路径面与 security scheme（OpenAPI 与实现一致性——Nest 生成即一致 + 冒烟 200）。
- **`docs/protocol.md`**：Registry Protocol v1 固化——端点总表（含限额）、search 契约（逐字段 mod 对齐表）、packument/版本对象形状、deprecate/unpublish 规则表、me/packages 与 downloads point 形状、能力位与限额全集、admin 面、**§8 与设计 §7/§8 的 10 条差异清单**（title=slug、ILIKE 候选、新错误码、复活语义、形状补全、reporter 恒 null、内存限流、tombstone 对 mod 不可读等）。
- **registry-info**：`search:true`、`deprecate:true`（distTags 已 true）——连带修正 registry-info.spec 两处 + registry.e2e 一处断言（P0 断言组）。

## 5. 与 mod 解析器的字段对齐表（RegistrySearch.java / RegistryPackument.java 逐字段）

| mod 侧要求 | registry 实现 | e2e 断言 |
| --- | --- | --- |
| search root `objects` array + 每项 `package` object | `{objects:[{package}],total}` | search.e2e 全部用例 |
| `package.id` 必需 string 且 `<author>.<name>` | 恒有（PK） | 「every card carries…」正则断言 |
| `package.latestVersion` **必需** string | 恒有（latest tag join；tombstone/私包排除在候选外） | 同上（typeof 断言 + tombstone 排除用例） |
| `package.title/author/description` 可选 string（缺省 name/author 段/""） | 恒给（0002 反规范化列，回退 id 拆段） | 卡片 toEqual |
| `package.keywords` 可选 string[]（解析端小写化） | 恒给（小写存储） | 卡片 toEqual + 中文关键词过滤 |
| `package.downloads` 可选 number ≥0 | downloads_total（bigint→number） | 卡片 toEqual（500） |
| `package.updatedAt` 可选 string | ISO | 卡片 toEqual |
| `package.deprecated` nullable string | latest 版本 deprecated_message ?? null | 「card deprecated mirrors LATEST」用例 |
| root `total` 必需非负 number | count(*)（命中小于页内行数时取 max，同 mod 容错） | total 断言 |
| packument `schema/id/dist-tags.latest/versions 非空/dist{tarball,sha256,size,fileCount}` | R-P2 已达标，未动 | publish.e2e 回归 45/45 |
| packument 版本 `deprecated`（可空 string） | R-P2 已达标 + R-P3 弃用写入 | governance.e2e |
| tombstone packument：`dist-tags:{}` → mod 按源错误拒绝（预期：包已不存在）；editor/human 可读 | protocol.md §3/§8-9 写明 | governance.e2e tombstone 用例 |

editor 侧（`src/types/registry.ts` 已存在）对齐：search 卡片补 `version`（=latestVersion 别名）、`license`、`visibility` 三个可选字段；`MePackage[]` 形状逐字段对齐（`canUnpublish`/`deprecatedMessage`/`dist-tags`/versions）；其余字段 editor 全部可选，零冲突。

## 6. 测试清单（新增/变更 4 文件 + 3 处既有断言修正）

| 套件 | 覆盖 |
| --- | --- |
| migrations-0002.spec（5） | extension/列/索引存在；migrateToLatest 重放 no-op；**直接重跑 up() 幂等**（IF [NOT] EXISTS 验证）；回填正确性（latest manifest 投影、keywords 小写、author=id 段） |
| search.e2e-spec（22+1） | 卡片形状 toEqual（mod 契约逐字段）+ 每卡 latestVersion 类型断言；q 命中（关键词/描述/id/**中文**）与零命中；keywords 过滤（英文逗号组/中文）；author 过滤与 q+author 组合；**私包五路过滤全不泄漏**；四排序（downloads/updated/newest/relevance，author 域内固定时间戳保证确定性——跨套件共库防污染）；默认排序随 q 切换；分页 size/from+total 恒定；六种非法参数 400；Cache-Control 30s；作者页三态；me/packages（401 两态/含私包/不跨 ns）；downloads point（汇总=3 次真实下载落账、7 日窗口端点语义、404 三态）；**限流独立 app：60/分/IP → 第 61 发 429 契约体 + `X-RateLimit-Limit-search` 头** |
| governance.e2e-spec（24+1） | deprecate：指定版本/卡片镜像 latest/`all`（版本+包级）/null 取消/401·403/400·422/audit；unpublish：窗口内 200（标记+双 404+dist-tags 完整）/latest 重算/非 owner 403·未知 404·已撤 404/**73h → 409 unpublished_window**（SQL 时间平移）/admin `/packages` 旁路（audit admin=true）/`/admin` 路由强删/**depended_on dependencies 与 services 各一**（semver satisfies 正反两例）/撤依赖方解锁/**admin 强删仍被 depended_on 挡**/tombstone 全链（dist-tags 清空+unpublishedAt+搜索消失+me/packages 可见+同版本 409+新版本复活+audit detail）；report：201 匿名行（reporter null）+404/400 校验 |
| admin.e2e-spec（11） | 守卫三态矩阵（401/403 forbidden/200 ×4 路径）+ **banned admin 403 banned**；users 列表字段；ban→login/whoami 403 banned→unban 恢复（audit ban ×2）；ban 参数三态（非 bool/未知用户/自封）；列表参数校验；reports 列表+过滤；disposition 两步流转+非法+未知（audit ×2）；audit 尾部排序；控制台 HTML+no-store；**owner 超窗 409 → admin 路由强删成功（audit admin=true）** |
| registry.e2e-spec（+1） | /api-docs-json：R-P3 全部新路径存在 + PUT /packages 挂 bearer security + securitySchemes.bearer |
| registry-info.spec（修 2 断言）/ semver-latest.spec（+1） | 能力位 search/deprecate=true；buildVersionObject unpublishedAt 仅 tombstone 时出现、dist 完整 |
| 无 env | `pnpm test`：135 skip / 73 过 / 0 失败 |

工程稳定性：boot/teardown 钩子显式 30s 超时（共享 pg 下 12 worker 并行时 5s 默认值会偶发超时——本次验证中实际出现过一次，加固后全量复跑两轮均稳）。

## 7. 实现决策与遗留（交接）

1. **复活语义**（设计未言明）：tombstone 包的 namespace owner 发布**新版本**即复活；同 (id,version) 恒 409、名字结构性不释放（非 owner 无法发布到他人 author 段）。已写入 protocol.md §8-4。
2. **新契约错误码**：`unpublished_window`、`depended_on`、`invalid_versions`（400 形状错误沿用 `invalid_request`）——protocol.md 差异清单 §8-3 汇总。
3. **限流为进程内存**（throttler 模块级命名桶，key=路由+名+IP）：多副本共享存储与反代 trust proxy 是 R-P6 部署项；report 匿名通道 reporter 恒 null（带 Bearer 举报留二期）。
4. **per-version 下载量不存在**（downloads_daily 按 (package,day) 记账）——me/packages 不提供该字段，editor 类型本就可选。
5. 遗留：`?redirect=1` 预签名 302 仍未实现（B-R4 预留，沿 R-P2）；jest 收尾「worker did not exit」警告为 R-P2 已知的 better-auth 残留句柄，不影响结果；packument ETag 派生自 updated_at，tombstone/复活/弃用都 bump updated_at → 缓存天然失效，无独立失效逻辑。
6. 环境事实（同 C）：compose minio 镜像 401 不可得，e2e 全程走进程内 S3 桩（同一 AWS SDK 代码路径）；真 MinIO 可用后零改动覆盖。
