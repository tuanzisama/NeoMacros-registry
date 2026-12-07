# RG-P4 报告（2026-12-07，mod 端 R-P4 · neomacros 0.10.0）

## 结论

**R-P4（M-R-1…M-R-7）完成**。mod 端市场客户端已从「静态 index.json 多源」整体重写为 Registry Protocol v1 registry client：packument 为唯一包数据源、逐源并行 `/-/v1/search`、registry-info 探测与缓存、源凭据换 token、`publish/pack` + `publish/status` 发布打包通道、Web 契约 §9.4 扩展、OpenAPI golden 重录、版本 0.10.0。**未 commit / 未 push**（按指示叠加在工作区未推送提交之上）。

基线（动手前）：`main@f6f32d9`（设计基线 50d0660 之上 +2 提交，与 §0 备注一致）。验证口径按 `.github/workflows/ci.yml` 两个 job 的命令逐一执行。

## 基线与结果对照

| 阶段 | 命令（ci.yml 等价） | 结果 |
| --- | --- | --- |
| 动手前 compile job | `:doc-api:build :ports:build :core:build :engine:build :e2e:build :product:1.21.6:build :product:26.1.2:build :product:26.2:build :product:26.3:build --continue` | 全绿，**1820 用例**（core 862 · engine 100 · e2e 101 · doc-api 20 · ports 9 · product 四节点各 182） |
| 动手后 compile job | 同上（全量重跑） | 全绿，**1827 用例，0 失败**（core 862+3=865 · engine 100 · e2e 101 · doc-api 20 · ports 9 · product 四节点各 182+1=183） |
| 动手后 unit job | `:doc-api:test :ports:test :core:test :engine:test :e2e:test` | 全绿（另跑一遍确认，与 compile job 内 test 任务一致） |

用例口径说明：core 净 +3（`RegistryProtocolTest` 新增 5 用例，`MarketplaceCoreTest` 删除 2 个 index 解析用例）；product 每节点 +1（`MarketplaceApiIntegrationTest` 从 2 个用例扩为 3 个，新增 `marketplaceSourcesFileMigratesStaticSourcesAndOfficialUrl`；既有两用例内新增 publish pack/status、packument TTL/ETag/304 缓存、registry 登录与 static 拒绝等断言段）；`DependencyPlannerTest` 11 用例语义平移到 packument 模型。

## M-R-1..7 逐项状态

### M-R-1 RegistryPackument + fetchPackument + packument LRU + registry-info ✅

- 新 `core/…/marketplace/RegistryPackument.java`：§7.2 形状的**严格**解析（自家协议，无宽容降级）：schema==1、id 必为合法 package_id、versions 非空对象且键==version 字段、dist-tags.latest 必须指向已发布版本、dist.tarball 必为绝对 http(s)、sha256 必为 64hex、dependencies/services 只收 npm 短形式（长形式=协议违规→源错误）、错误型可选字段（title 数字等）一律抛 `IllegalArgumentException`→按源错误处理。缺失的可选字段走协议默认值（visibility=public、downloads=0 等）。「缺失=默认、形状错=错误」是唯一的宽容线。
- `RegistryPackument.Packument.resolveVersion(null)` 解析 **dist-tags.latest**（不是最高 semver——测试里 1.3.0-rc.1 排前但 latest 仍指 1.2.0，已用例钉死）。
- `fetchPackument`：平移原 fetchSourceIndex 的 TTL（`cacheTtlMinutes`，默认 15min）+ ETag/If-None-Match + Last-Modified 条件请求；**每源 packument LRU**（容量 32/源，复用归档 LRU 的 access-order 模式）；失败保留旧 packument（stale-while-error，镜像旧行为）；HTTP 404 为「该源未发布此包」的确定态。
- `RegistryInfo.java`（`/-/v1/registry-info` 严格解析）+ `RegistrySearch.java`（`/-/v1/search` 的 `{objects:[{package}],total}` 严格解析）；加源时探测 registry-info 并缓存（`infoCache`），源视图回显 `registryInfo`。
- 条件请求/缓存命中集成用例：第二次 detail 在 TTL 内不重发请求；refresh 把缓存标 stale（**保留 validators**）→ 下次 fetch 带 If-None-Match → stub 回 304 → 仍服务缓存内容（§9.3「发布后 refresh 立即可见」与 304 复用兼得）。

### M-R-2 catalog/detail/installed/locate 走 packument+search；删除 MarketplaceIndex ✅

- catalog = 逐源并行 `/-/v1/search`（沿用 fetchAllParallel 的线程池模式）；搜索失败该源标 err（statuses 非阻塞黄条语义不变）。mod 侧 sort→registry sort 映射：popular→downloads、updated→updated、name/rating→downloads（聚合后本地排序照旧）。
- 详情 = packument 投影（readme 直接来自 packument.readme，readmeUrl/readmeCache 机制删除）；installed 逐 (sourceId,packageId) 并行取 packument 取 latest；locate 逐源按包取 packument（首个命中源胜出）。
- **`MarketplaceIndex.java` 已删除**（core）。main 源码 `MarketplaceIndex` 零引用（grep 核对：仅剩本报告与测试语言）；capabilities.searchEndpoint/scriptEndpoint 模板回退（原 :1460-1509）随之删除，`expandTemplate` 删除。
- 计划器（`DependencyPlanner`）改 packument 供给：`Context.scriptOf→packumentOf(sourceId,packageId)`、`probe(url)→probe(url,packageId)`（陌生源=registry base，按包探测 packument）；**「下载归档读清单」回退分支收敛为错误路径**——strict 解析下依赖信息恒存在（index 时代的 warn-and-drop `parseDependencyMap` 不复存在，形状错=源错误），planner 里也不再有 sha256 缺失的 unverified 警告（协议恒带 sha256）。

### M-R-3 源模型：credentials→token、source_credentials_expired、unsupported_source_protocol、official URL ✅

- `MarketplaceAddSourceRequest` 增 `credentials?: {identifier,password}`；`MarketplaceUpdateSourceRequest` 增同形字段（=「重新验证」）。addSource 流：validateHttpUrl → registry-info 探测（失败 404 `registry_unreachable`）→ 有凭据时 `POST /-/v1/login`（§5.2）→ 源记录存 `token` + `tokenIssuedAt`（**identifier/password 不落盘**）。
- token 走既有同源隔离通道：`authHeaders()` = 存量自定义 headers + `Authorization: Bearer <token>`（token 存在且目标与源 URL 同 (scheme,host,port) 时），只发给同源请求，值永不回显（API 只回 `tokenIssuedAt`）。集成用例：private registry 的 packument/search 都校验 Bearer；tarball 在跨源 CDN 上，`cdnReceivedAuth` 哨兵仍为 null。
- 登录 401 → API 401 `invalid_credentials`（用例覆盖，且失败不落任何源记录）。
- 401 语义：源请求（packument/search/registry-info）返回 401 且该源带 token → 源 err = **`source_credentials_expired`**（sources 视图 error 字段、catalog statuses 原样透出；不自动重试登录，密码已丢弃）。
- 迁移（§9.1）：`looksLikeStaticIndex(url)`（路径以 `.json` 结尾）识别静态源——**不静默删除**：加载保留记录，所有 fetch 短路为 err `unsupported_source_protocol`，sources 视图 ok=false、supportsRemoteSearch=false；addSource/updateSource 对静态 URL 直接 422 同码。内置 official 源 URL 改 `https://registry.neomacros.tuanzi.ink`（B-R13）；旧存档中 builtin official 若仍指向旧静态 URL 则**就地改写**到新 base（builtin 跟随代码），其余用户静态源照上述标 err——有专项用例 `marketplaceSourcesFileMigratesStaticSourcesAndOfficialUrl` 钉死两种路径。

### M-R-4 install/install-url/resolve/uninstall 全链在 packument 源上回归 ✅

- install：packument.resolveVersion → dist.tarball 下载 → sha256（压缩字节口径）→ inspect → checkEngines → commit；planId 重放/同意门/plan_stale/事务回滚/in_use/locate 全链用例在 registry stub 上全绿。
- install-url（直链）路径零语义变化：manifest 依赖走同一 planner，长形式 `{version,url}` 的 url 语义平移为 registry base URL。
- **安装事务/解包校验/哈希口径零改动**：`TarGzPackageExtractor` 一字未动（sha256 对压缩归档字节、fileHashes 原样字节）；previewFiles 的 index `previewFiles` 快捷路径随协议删除（packument 无此字段），预览恒走「下载归档→inspect」主路径。
- 既有回滚/替换约束（DependencyPlanner REPLACE :299-325）原样保留，11 个 planner 用例语义平移全绿。

### M-R-5 publish/pack + publish/status ✅

- `POST /api/v1/marketplace/publish/pack`（body `{id}`）：读本地包文件夹 → `createTarGz` → **以安装同款规则 `TarGzPackageExtractor.inspect` 全量复核**（含 package_id 匹配与迁移状态）→ 待迁移包 422 → 响应 `application/octet-stream` + `X-Neo-Package-Id/X-Neo-Version/X-Neo-Sha256/X-Neo-Size/X-Neo-Manifest`。**契约实现备注**：HTTP 头不能含换行，`X-Neo-Manifest` 值为 neomacro.json 文本的 **JSON 字符串编码**（wire 安全、无损，编辑器侧 `JSON.parse(header)` 还原原文）——与 §9.3 字面表述有此一处实现性偏差，已写进端点 @NmDesc 与 OpenAPI golden。
- `GET /api/v1/marketplace/publish/status/{id}`：packLocal 复核（失败→ `needs_migration`/`manifest_invalid`）+ engines（`engines_unsatisfied`）+ 依赖在 registry 的存在性与范围可满足（依赖声明带 url 走该源/陌生探测，否则逐启用源探测 packument；`dependency_missing`/`dependency_unsatisfied`）→ `{ok,problems[]}`。
- NM1 照常（全部端点在 NM1 保护下）。闭环用例：pack → 字节注册进模拟 registry（packument+tarball stub）→ 经市场安装 → InstalledRecord 的 archiveSha256 == pack 响应 X-Neo-Sha256 且 fileHashes == 重新 inspect 产物（provenance 逐字节对上）。

### M-R-6 Web 契约 §9.4 + golden + stub 改造 ✅

- 详情响应增 `distTags`/`deprecated`（latest 弃用消息，null=当前）/`visibility`/`registryUrl`（= base+/packages/:id）；catalog 条目增 `deprecated`（bool，latest 弃用）与既有 `author`（=namespace，搜索 hit 供给）；sources 增 `registryInfo`（schema/name/capabilities/authModes/limits 投影）+ `tokenIssuedAt`，请求增 `credentials`；token 永不回显。
- stub 全面 registry 化（JDK HttpServer）：publicRemote = registry-info/search/packument(带 ETag+304)/tarball；privateRemote = registry-info/login(校验 identifier+password，错则 401 invalid_credentials)/Bearer 门 packument+search；externalCdn 跨源泄露哨兵沿用；depRemote/strangerRemote registry 形态；新增 publishRegistry 模拟上传端。
- OpenAPI golden 已重录：走仓内既有惯例（PM-P0/T-510 报告记载的 `JAVA_TOOL_OPTIONS="-Dneomacros.refreshGolden=true -Dneomacros.goldenPath=…"` 流程；任务书里「从失败 XML but-was 侧提取」的等价机制——该 golden 比对测试自带官方重录开关）。golden diff：marketplace 组 13→15 路径模板（+publish/pack、publish/status/{id}），SourceView/Detail/CatalogItem/AddSource/UpdateSource schema 扩展如期。

### M-R-7 版本 0.10.0 + lang + 命令回归 ✅

- `gradle.properties` `version=0.1.0 → 0.10.0`（stonecutter 链路中唯一的版本定义点：`product/node-common.gradle.kts` 的 `providers.gradleProperty("version")` 与 ci.yml publish-dev 都从这里取）。
- lang en/zh 增 `neomacros.market.source_credentials_expired` / `neomacros.market.unsupported_source_protocol`；`/neomacros deps install` 的失败与 planner problem 输出按错误码附一行本地化提示（契约文案仍英文，B-R9）。`/neomacros deps list|install|confirm` 走的 `planLocalDependencies`/`installDependencyPlan` 服务面零改动，集成用例回归覆盖。
- Meta `contract` 未动（市场契约变化由 OpenAPI 版本化承载，editor 以字段探测为准；§9.4 未要求 bump contract）。

## 删除清单核对表（§9.2）

| 对象（设计原文） | 状态 |
| --- | --- |
| `MarketplaceIndex`（静态 index 解析器） | **已删除**（core），main 源码零引用 |
| fetchSourceIndex TTL+ETag（:1393-1452） | 平移为 `fetchPackument`/`fetchRegistryInfo`（逐包+逐源 registry-info） |
| capabilities.searchEndpoint/scriptEndpoint 模板回退（:1460-1509） | 已删除（`resolveScriptsForQuery`/`findScriptInSource`/`expandTemplate` 全部移除） |
| index `previewFiles` 快捷路径 | 已删除（packument 无此字段，预览恒走归档 inspect） |
| readmeUrl/readmeCache | 已删除（readme 来自 packument） |
| 安装事务/解包校验/信任哈希/本地修改检测 | **零改动**（commitOne/executePlan/rollback/InstalledScriptStore 原样） |
| 源 header 机制 + 同源隔离 | **零改动**（token 以 `Authorization: Bearer` 并入同源隔离通道） |
| 计划器 REPLACE 约束（:299-325） | **零改动** |
| 卸载 in_use（:856-873） | **零改动** |

## Golden 重录说明

产物：`product/src/test/resources/web/openapi-golden.json`（1 文件，git diff 可查）。流程：改契约 → `OpenApiGoldenTest` 失败 → `JAVA_TOOL_OPTIONS="-Dneomacros.refreshGolden=true -Dneomacros.goldenPath=<abs path>" ./gradlew :product:26.3:test --tests OpenApiGoldenTest` 重录 → 复跑全量转绿。未走「失败 XML but-was 手工提取」，因为该仓 golden 测试自带官方重录开关（plan/reports/PM-P0.md 记载的同一流程），结果等价。

## 遗留问题 / 注意事项

1. **search 分页**：catalog 每源取 `/-/v1/search` 首页 `size=100`（协议上限 size≤100），聚合后本地排序分页。单源 >100 包时 discover 视图只见前 100（npm 客户端同款取舍）。若 R-P3 服务端确定游标语义，可再加跨页拉取；当前请求形状（q/sort/size/from）已按 §7.1，服务端实现即可对接。
2. **catalog 卡片的 compat 与 dependencyCount 退化为 unknown/0**：search hit（§7.1 形状）不携带 engines/依赖明细；卡片字段保留、值退化，详情页仍从 packument 完整评估。若 R-P3 的 search hit 决定携带派生字段，mod 侧补投影即可（DTO 已留位）。
3. **`MarketplaceSourceView.scriptCount` 恒 0**：registry 无「包总数」端点；字段为契约稳定保留。catalog statuses 的 scriptCount 现为该源 search 首页命中数（语义变化已与 §9.4 一致——statuses 描述的是本次搜索）。
4. **X-Neo-Manifest 为 JSON 编码值**（见 M-R-5 备注）：editor（R-P5）解析时需 `JSON.parse` 一次；Docs 仓 Registry Protocol 人读版（F-R-1）建议照抄端点 @NmDesc 的表述。
5. **mod 0.10 与官方包可见性**：B-R17 的硬断裂后果照旧——0.10 客户端在 registry 手工重发布（F-R-3）前看不到旧官方包；内置 official 源已指向新 base。
6. **registry 服务端对齐**：registry 仓当前仅 R-P0/P1 落地（registry-info/login/whoami/health，capabilities 恒 false）；packument/search/发布（R-P2/R-P3）未实现。mod 的 stub 即按 §7 形状先行，服务端落地后建议用 mod 集成测试的 stub JSON 作为协议样例核对（尤其 search hit 的 `latestVersion`/`deprecated` 与 packument `dist.fileCount` 为 mod 强依赖字段——**服务端必须输出**，否则 mod 按源错误拒绝）。
7. **`docs/releasing.md` 的 0.1.0 示例未回改**（其性质为通用说明文档，版本示例本就滞后于真实里程碑）；如需严格一致可在主线提交时顺手替换为 0.10.0。

## 变更文件清单（本仓，未 commit）

| 文件 | 动作 |
| --- | --- |
| `gradle.properties` | 改：version 0.10.0 |
| `core/src/main/java/…/marketplace/RegistryPackument.java` | 新 |
| `core/src/main/java/…/marketplace/RegistryInfo.java` | 新 |
| `core/src/main/java/…/marketplace/RegistrySearch.java` | 新 |
| `core/src/main/java/…/marketplace/MarketplaceIndex.java` | **删** |
| `core/src/test/java/…/marketplace/RegistryProtocolTest.java` | 新（5 用例） |
| `core/src/test/java/…/marketplace/MarketplaceCoreTest.java` | 改（删 2 个 index 用例） |
| `product/src/main/java/…/marketplace/MarketplaceService.java` | 重写（registry client） |
| `product/src/main/java/…/marketplace/MarketplaceSourceStore.java` | 改（token 字段/official URL/静态识别/迁移） |
| `product/src/main/java/…/marketplace/dependency/DependencyPlanner.java` | 改（packument Context） |
| `product/src/main/java/…/web/v1/MarketplaceDtos.java` | 改（§9.4 扩展 + publish DTO） |
| `product/src/main/java/…/web/v1/MarketplaceApiV1.java` | 改（+2 端点、描述更新） |
| `product/src/main/java/…/fabric/NeoMacrosFabric.java` | 改（deps 命令本地化提示挂钩） |
| `product/src/main/resources/assets/neomacros/lang/en_us.json`、`zh_cn.json` | 改（+2 键） |
| `product/src/test/java/…/marketplace/DependencyPlannerTest.java` | 重写（packument 模型） |
| `product/src/test/java/…/web/MarketplaceApiIntegrationTest.java` | 重写（registry stub + publish + 迁移用例） |
| `product/src/test/resources/web/openapi-golden.json` | 重录 |
