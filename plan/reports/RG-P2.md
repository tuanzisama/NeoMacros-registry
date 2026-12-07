# RG-P2 — 包核心（发布/读取/dist-tags/测试基建）报告

| 项 | 内容 |
| --- | --- |
| 任务 | R-P2（RG-2-1…RG-2-4），方案 `docs/registry-design.md` §6.2/§7.2–§7.5/§8.1 |
| 日期 | 2026-12-07 |
| 验收 | `pnpm lint / typecheck / test / build` 全绿 ×2：无 env（e2e skip 0 失败，71 通过/73 skip）与带 `DATABASE_URL`+`S3_ENDPOINT`（**8 suites / 144 tests 全过**，与并行 auth 套件共库合跑）；`node dist/main.js` 生产冒烟（/health 200、packument/tarball 404 契约体、`dist/modules/packages/neomacro.schema.json` 随构建产出） |

## 0. 文件清单（全部在本代理所有权内）

```
src/common/api-error.ts            错误契约 helper（{error:{code,message,detail?}}，英文契约 B-R9）
src/common/manifest-constants.ts   MANIFEST_FILE、PACKAGE_ID_PATTERN、SLUG_PATTERN、tarballKey、PUBLISH_DAILY_LIMIT
src/common/tarball-contract.ts     扩展名白名单 + mod 解包器规则移植（路径校验/escapesPackage/ canonicalJson/sha256）
src/common/semver.d.ts             semver 7.8.6 的本地 ambient 类型（见 §5 依赖缺口）
src/modules/packages/              neomacro.schema.json（vendored，与 Docs 仓字节一致）
  manifest-schema.ts               ajv 加载 vendored Schema（provenance 注释在此：JSON 不能带注释）
  manifest-semantic.ts             语义规则（§3.4 表 + MacroManifest 移植）
  manifest-validator.ts            步骤③入口：解析 + 64KiB cap + Schema + 语义 → 422 invalid_manifest+issues[]
  tarball-inspector.ts             步骤⑥⑦：gzip cap/条目数/白名单/symlink/穿越/单顶层目录/AppleDouble/逐字段比对/main·exports 复核
  version-utils.ts                 pickLatestVersion（最高 semver）/ minModVersion / mcVersions 派生
  packument.ts                     §7.2 packument 与版本对象构造（逐字段照做）
  db-views.ts                      领域表复合 Kysely 视图 + bigint→number / utcDay
  bearer.ts                        Bearer→verifyApiKey→user（banned 旗标带回给调用方分流 401/403）
  publish.service.ts               十步管线（方法名 step2…step9 与 §7.3 表逐条对应）
  packages-read.service.ts         可见性门（私有包非 owner → 404 防枚举）+ packument/版本/tarball/dist-tags 读取
  dist-tags.service.ts             PUT dist-tags（latest 保留、upsert、audit_log action=tag）
  download-counter.ts              异步落账 downloads_daily upsert + downloads_total++（flush() 供测试）
  conditional.ts                   ETag/304（quote 不敏感）+ §7.5 Cache-Control
  multer-error.filter.ts           multer 错误 → 413 size_exceeded / 422 invalid_manifest / 400（仅挂发布路由）
  packages.controller.ts           PUT/GET /packages/:id、GET versions/:version、GET /packages/:id/-/:file
  dist-tags.controller.ts          GET/PUT /-/package/:id/dist-tags
  packages.module.ts               装配 + REGISTRY_LIMITS（ConfigService 派生）
src/modules/storage/               s3-env.ts（S3_* 读取 + S3Client，缺 env → null 客户端）+ storage.service.ts + storage.module.ts
test/helpers/build-tarball.ts      RG-2-4：ustar+PAX 归档现场构造 + 全部恶意反例构造器
test/helpers/s3-stub.ts            进程内 S3 兼容桩（无 MinIO 环境的回退，见 §4）
test/manifest-validator.spec.ts    Schema+语义每条拒绝规则单测
test/tarball-inspector.spec.ts     检包器全部反例单测
test/semver-latest.spec.ts         latest 重算 + packument 派生字段单测
test/publish.e2e-spec.ts           全链 e2e（45 用例）
```

## 1. RG-2-1 — 发布十步 ↔ 实现位置（§7.3 逐条）

multipart：`manifest`（文本）+ `tarball`（文件）+ `changelog?` + `visibility?`；FileInterceptor 内存存储，multer 侧只设安全帽（文件 64MiB/字段 1MiB，硬上限防御），**精确限额在管线内按配置执行**（装饰器无法读 ConfigService）。multer 错误经 `multer-error.filter.ts` 映射（仅挂发布控制器，非全局）。

| # | 步骤 | 实现位置 | 失败返回 |
| --- | --- | --- | --- |
| 1 | Bearer → verifyApiKey → 用户 | `packages.controller.ts publish()` → `bearer.ts requireUser()`（auth.ts 实例原样消费，未改 auth/**） | 401 `unauthorized` |
| 2 | banned / publish 20 次/天/用户（audit_log 当日 actor+action=publish 计数） | `publish.service.ts step2UserGuards()`（`utcDayStart()` 为 UTC 日界；`PUBLISH_DAILY_LIMIT=20`） | 403 `banned` / 429 `rate_limited` |
| 3 | manifest 过 ajv Schema + 语义校验 | `manifest-validator.ts`（schema → `manifest-schema.ts`；语义 → `manifest-semantic.ts`）；cap 64KiB | 422 `invalid_manifest`+`issues[]` |
| 4 | author 段 === username；URL :id === manifest.package_id | `step4Namespace()`；:id 不匹配清单按 422 `manifest_mismatch`（身份不符语义），作者段不符 403 | 403 `namespace_mismatch` / 422 `manifest_mismatch` |
| 5 | visibility=private 且 ALLOW_PRIVATE_PACKAGES=false | `step5Visibility()` | 422 `private_disabled`（非法 visibility 值 → 422 `invalid_visibility`，契约新增码，见 §6） |
| 6 | tarball 尺寸/条目数/扩展名白名单 | `step6TarballLimits()`（压缩 ≤maxTarballMb → 413）+ `tarball-inspector.ts readArchive()`（条目数/白名单 → 422） | 413 `size_exceeded` / 422 `invalid_tarball` |
| 7 | 服务端解包复核 | `step7UnpackReview()` → `inspectTarball()`：gunzipSync maxOutputLength（解压总量 ≤ maxTarballMb，与 mod 同口径）、tar v8 `TarReaderSync` 逐条目校验（拒绝 symlink/hardlink/设备、`validateArchivePath` 穿越校验、单顶层目录 unwrap=mod 同款、AppleDouble 忽略、重复条目拒绝）、neomacro.json 与 manifest part 逐字段比对（canonicalJson 排序键）、main/默认 index.js/exports 目标存在且不越包 | 422 `invalid_tarball`（结构）/ `manifest_mismatch`（内容不符） |
| 8 | (package_id,version) 不可变 | `step8Immutability()` 预检；事务内 `onConflict doNothing + returning` 再兜底并发竞态 | 409 `version_conflict` |
| 9 | S3 PUT → DB 事务 | `step9Persist()`：先 `StorageService.putTarball`（tarballs/<id>/<ver>.tar.gz, application/gzip），事务内 version 行（含 readme=归档内 README.md ≤256KiB、changelog、sha256/size/file_count）→ packages upsert（onConflict 仅 updated_at；**首个发布的 visibility/owner 不被后续覆盖**，报告 §6）→ dist_tags latest 重算=pickLatestVersion → audit_log(actor,action=publish,subject=id@ver)。事务任何失败 → 补偿 `deleteTarball`，零副作用 | — |
| 10 | 201 `{id,version,dist{tarball,sha256,size,fileCount}}` | 控制器返回；「失效 packument 缓存」由 ETag 派生自 `updated_at` 天然实现（发布即更新 updated_at → 新 ETag，无服务端缓存需要清） | — |

## 2. RG-2-2 — 读取（packument/版本/tarball）

- **GET /packages/:id**：`packages-read.service.ts` → `packument.ts buildPackument`，§7.2 逐字段（schema/id/title/author/description/license/homepage/supportURL/keywords/visibility/downloads/updatedAt/dist-tags/versions/readme）。`title` 取 latest 清单 `name`（slug；Schema 无显示名字段——§6 决策）。`readme` = latest 版存库 README。ETag=`"packument-<id>-<updatedAtMs>"`，If-None-Match → 304，`Cache-Control: public, max-age=60`；私有 → `private, no-store`。
- **GET /packages/:id/versions/:version**：版本对象 = packument.versions[v] 同形；ETag=sha256、immutable。
- **GET /packages/:id/-/:file**：文件名文法 `<package_id>-<version>.tar.gz`（slug 无 `-`，拆分无歧义）→ 版本行 → S3 GetObject 服务端代理流（B-R4，`?redirect=1` 未实现仅预留）；ETag=sha256、`Cache-Control: public, max-age=31536000, immutable`、Content-Type application/gzip、Content-Length=对象字节数；If-None-Match → 304（**不计下载**）。200 时 `DownloadCounter.countDownload` 异步 upsert `downloads_daily`(UTC 日, count+1) + `downloads_total`+1（事务，fire-and-forget，失败仅日志；`flush()` 供测试确定性断言）。
- **私有包防枚举**：匿名/非 owner 访问私有包的 packument/版本/tarball/dist-tags 全部 404 `not_found`（与不存在包同形）；owner Bearer 命中 author 段即放行。带 Bearer 但 key 无效 → 401（撤销可感知）；banned 用户有效 key 读路径按 401（与 /-/whoami 口径一致）。

## 3. RG-2-3 — dist-tags

- **GET /-/package/:id/dist-tags**：匿名；私有包走同一可见性门（非 owner 404）。
- **PUT**（owner Bearer）：`dist-tags.service.ts`。body `{tag: version}`；`latest` 保留（发布时自动=最高 semver）→ 422 `invalid_tags`+issues[]；tag 文法 `[A-Za-z0-9._-]{1,100}`；目标版本不存在 → 同 422+issues。**upsert 语义**（提到的 tag 更新，未提的不删——§7.1 无 DELETE 端点，§6 决策）；写 audit_log(action=tag)。401/403 banned/403 namespace_mismatch/404 齐备。

## 4. RG-2-4 — 测试基建

- **build-tarball.ts**：零依赖 POSIX ustar 写入器（校验和、PAX `path` 扩展头支持 >100 字节/非 ASCII 路径，与 mod `createTarGz` 同布局）；`buildValidPackage`（根布局或单顶层目录、可注入 index.js/README/额外文件/清单覆盖）；恶意反例构造器：`traversalTarball`、`symlinkTarball`、`hardlinkTarball`、`doubleTopDirTarball`、`manyFilesTarball`、`oversizeTarball`（随机字节→不可压缩）、`corruptTarball`。
- **e2e（test/publish.e2e-spec.ts，45 用例）**：注册→直发 api-key→PUT 发布→201 dist→packument 字段→304→版本 GET→tarball 流（字节相等+三处 sha256 一致）→tarball 304→下载计数（flush 后 downloads_total+1、downloads_daily 行存在）→latest 重算（0.9.0 不动 latest；1.10.0 数值级胜 1.9/1.0）→409 重发布（audit 无第二行=无副作用）→audit 留痕→dist-tags 全套→缺失资源 404→步骤①-⑦各失败分支逐一断言（401/403 banned/429 rate_limited/422 invalid_manifest·invalid_tarball·manifest_mismatch·invalid_visibility/413/409/403 namespace_mismatch）→私有包 owner/匿名/非 owner×4 端点→`ALLOW_PRIVATE_PACKAGES=false` 第二应用实例（422 private_disabled + public 正常）。
- **限额测试技巧**：429 用例不真发 20 次——直接为测试用户插入 20 条 audit_log 种子行（跑后清理）；各用户发布次数 ≤3，远离 20/天上限；每 run 唯一用户名（suffix）保证对既有库可重放。
- **门控**：`DATABASE_URL` 且 Node ≥24.9 ESM runtime 才跑；否则 describe.skip 0 失败。**S3_ENDPOINT 未设时自动起进程内 S3 桩**（见下）。

### 环境事实修正：compose MinIO 未在跑，镜像不可得（处理：进程内 S3 桩）

任务描述称 compose 的 minio 已在跑——实测只有 pg（`docker ps` 仅 neomacros-registry-pg）。minio/minio 镜像经本机配置的镜像源（xuanyuan.run）拉取返回 401，直连 docker.io/quay.io 不可达，多个公共镜像源均拒（denied/需登录/超时）；compose 文件禁改，故按以下方案落地：

- `test/helpers/s3-stub.ts`：进程内 S3 兼容桩（PUT/GET/DELETE path-style + NoSuchKey 404 XML，SigV4 头收下不验）。e2e 在 `S3_ENDPOINT` 缺失时自动起桩并把 `S3_ENDPOINT/S3_BUCKET/...` 指向它——**被测代码路径不变**（StorageModule → 真实 S3Client → HTTP wire），只换 wire 端点。
- 已验证两条路径：仅 `DATABASE_URL`（桩回退）45/45 过；`S3_ENDPOINT` 显式提供（另一桩进程，走 readStorageEnv 的完整配置分支）45/45 过。**compose minio 一旦可用，同一命令即对真 MinIO 执行**（S3_ENDPOINT 指向 127.0.0.1:9000 即可，无需改代码）。
- 生产冒烟 `node dist/main.js` 无 S3 env 正常启动（StorageService 惰性 503 `storage_unavailable`），/health、404 契约体正确。

## 5. 扩展名白名单（B-R5，与 TarGzPackageExtractor 双端同表）

| 表 | 扩展名 |
| --- | --- |
| TEXT（编辑器代码审阅可见） | `js` `mjs` `cjs` `yml` `yaml` `json` `md` `txt` `properties` `lang` |
| ASSET（安全静态媒体） | `png` `jpg` `jpeg` `webp` `ogg` `wav` |
| 合计白名单 | 16 种；常量在 `src/common/tarball-contract.ts`（TEXT_EXTENSIONS/ASSET_EXTENSIONS/ALLOWED_EXTENSIONS），单测断言与 mod 源逐项一致 |

同表规则（全部移植）：目录条目跳过、symlink/hardlink 拒绝、其它类型（设备/FIFO 等）拒绝、路径段非法字符（控制字符/`:*?"<>|\`）、`..`/`.`/空段/尾点尾空格拒绝、绝对路径与反斜杠拒绝、AppleDouble（`._*`/`__MACOSX/`）忽略、单顶层目录 unwrap（归档根有 neomacro.json 则不 unwrap，mod 同款）、重复条目拒绝、压缩与解压同用一个 maxTarballMb 上限、条目数 ≤maxFiles。

## 6. 实现决策（方案未明确处，均已落在代码注释）

1. **version 必须 valid semver**（strict x.y.z，允许 prerelease）：`latest` 重算=最高 semver 需要	total ordering；Schema 对 version 只约束非空。部分版本（`0.9`）在 registry 拒绝（422），mod 端不受影响。
2. **首发布定 visibility/owner**：后续发布 onConflict 只更新 updated_at，不改 visibility（变更属治理范畴，R-P3 可再议）。
3. **dist-tags PUT = upsert**：不删未提及 tag（§7.1 无 DELETE；editor 管理面板语义）。
4. **契约新增错误码**：`invalid_visibility`（非法 visibility 值）、`invalid_tags`（dist-tags body 错误）、`not_found`（读取 404）、`storage_unavailable`（503，S3 未配置）、`invalid_request`（multipart 结构错）。§7.3 枚举码全部原样。
5. **changelog 上限 64KiB**（§8.1 未定，取与 manifest 同值）→ 400 `invalid_request`。
6. **packument.title = 清单 name（slug）**：Schema 无显示名字段；§7.2 示例的 "Coord HUD" 无来源，editor 侧可自行渲染。
7. **minModVersion = semver.minVersion(engines.neomacros)**；`*` → "0.0.0"（展示字段，mod 侧仅展示用）。
8. **下载计数口径**：仅 200 计（304 不计）；`downloads_total` 为增量缓存，packument 读它而非每请求 SUM。
9. **tarball URL base** 由请求派生（X-Forwarded-Proto/Host 优先，兼容反代），无新增 env。

## 7. 与并行 auth（R-P1）的冲突与处理

- **零文件冲突**：auth 代理只动 `src/modules/auth/**`、admin/search、README/package.json/registry-tasks 等；我只新增 common/packages/storage/test 文件与填充两模块空壳。app.module.ts/auth.ts 均未改。
- **消费面**：按约 import `auth.ts` 的 `auth` 实例（`AUTH` token 由 AuthModule 提供）+ `auth.api.verifyApiKey`；`key.referenceId`→user 行查询沿用 whoami 口径。
- **共库合跑**：两套 e2e 同时对 compose pg 跑，`git status` 里双方文件互不重叠；最终验收时 auth 套件亦全绿（144/144 含其 27 用例）。
- **交接发现（重要，属 auth 域）**：`@better-auth/api-key` 对每把 key 自带**验证限流，默认 10 次 verifyApiKey/天**（`rateLimit.enabled` 默认 true，`maxRequests ?? 10`，timeWindow 864e5ms）。`/-/v1/login` 签发的数据面 key 未传 `rateLimitEnabled:false`，生产上第 11 次 Bearer 校验起会全部 401（本 e2e 初版即因此暴露）。建议：`login.controller.ts` 的 `createApiKey`（以及 R-P1 的 api-key 管理端点）统一传 `rateLimitEnabled:false`（或大幅调高限额）；registry 侧 Bearer 校验每次发布/读都调 verifyApiKey，频次天然高。auth.ts 归属不在本代理，未代改。

## 8. 依赖缺口与遗留（交接）

1. **`@types/semver` 未安装**（勿自装规约）：已用 `src/common/semver.d.ts` 声明所用子集（valid/validRange/sort/rsort/rcompare/minVersion）。后续 `pnpm add -D @types/semver` 后可直接删除该文件。
2. **`registry-info.controller.ts`（registry/**，禁改）的 `distTags:false` 能力位**：RG-2-3 已交付 dist-tags 端点，该能力位应翻转（其注释本就写明「端点上线时翻」）——留给主线/后续 phase 一行改动。
3. **compose minio 镜像拉取被镜像源 401**：需人工处理（docker login 镜像源 / 换源 / 手动导入镜像）。此后跑带 env 验收即可覆盖真 MinIO 路径。
4. **jest 收尾警告**（"Jest did not exit one second after…"）：better-auth 实例与连接池关闭后有残留句柄，不影响结果（auth.e2e 基线同样存在），非本阶段引入。
5. `?redirect=1` 预签名 302（B-R4 预留）未实现，R-P3+ 按需。
6. auth 表与领域表无 FK（0001 迁移既有决策）：publish 前置 user 查询 + 唯一用户名规则保证 `owner_user_id` 引用有效。

## 9. 测试清单（对应 RG-2-4 验收「反例逐一 422/413」「条件请求与计数有用例」）

| 套件 | 覆盖 |
| --- | --- |
| manifest-validator.spec（22 用例） | Schema：必缺/未知字段/slug/package_id 形状/lifecycle/exports 键值/URI/engines 形状/permissions·keywords/依赖长形；语义：id≠author.name/依赖键非法/自引用/范围不可解析/空白范围/engines.neomacros/组合依赖>32（边界 32 过）/version 非 semver（含 `0.9`、空白）；exports 越包 helper；64KiB cap |
| tarball-inspector.spec（19 用例） | 白名单常量表；根清单/单顶层 unwrap/PAX 长路径/AppleDouble/重复条目；manifest 不匹配/归档清单坏 JSON/package_id 不符/入口缺失/main·exports 缺失与越包；穿越/symlink/hardlink/双顶层/坏扩展/超条目/解压超限/坏 gzip/空归档 |
| semver-latest.spec（10 用例） | 最高 semver/数值级比较/9<10/prerelease 低于同核 release/空表/忽略非法项/desc 排序/minModVersion/mcVersions/版本对象逐字段/tarball URL 文法 |
| publish.e2e-spec（45 用例） | §4 清单；另断言 DB 三处一致（package_versions/dist_tags/downloads_daily/audit_log 直查）与 S3 对象字节相等 |
| 无 env | `pnpm test`：2 skipped（两套 e2e）0 失败，71 单测过 |
