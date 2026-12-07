# RG-P6 — Docs 侧报告（F-R-1 文档 + F-R-4 官方源冻结）

| 项 | 内容 |
| --- | --- |
| 日期 | 2026-12-07 |
| 仓库 | `NeoMacros-Docs`（**未 commit / 未 push**，改动留在工作区；基线 `master@1f6cfc2`，工作区原有未跟踪 `pnpm-lock.yaml` 与本次无关） |
| 任务 | F-R-1a/b/c/d（文档侧）+ F-R-4 文档仓部分（冻结标记，非删除）+ 任务 6（migration/troubleshooting 巡检） |
| 验证闸门 | 冻结生成器实跑回归 + en/zh 文件清点与 frontmatter 对照 + 相对链路核对 + `bash -n` 两个脚本；按指示未强行全站构建 |
| 实测口径 | 行为描述取自台账 R-P1–R-P5 的既成事实（OAuth 回调 `/api/auth/callback/github`、api-key list 只回 start/prefix、`neom_`+40 位字母数字、`/-/v1/username-available`、`/-/v1/me/username` 改名窗口三错误码、发布管线错误码全集、72h/`depended_on`/tombstone、mod 强依赖 `latestVersion`/`deprecated`/`dist.fileCount`、search 首页 size=100 截断、registry-info 能力位）；R-P3（search/deprecate/unpublish 服务端）尚未落地 → 规范页全程标注「以 registry `/api-docs` 与 `docs/protocol.md` 为准」，未复写完整协议表 |

## 1. 新增 / 改写文件清单（en / zh 对照）

| 动作 | en | zh-cn | 说明 |
| --- | --- | --- | --- |
| 新增 F-R-1a | `content/en/1.guide/14.publishing.md` | `content/zh-cn/1.guide/14.publishing.md` | 注册（邮箱密码 + GitHub OAuth；username=命名空间、slug `[a-z0-9_]{1,64}`、不可改、GitHub 首登 slug 化 + `_2…_99` 冲突后缀 + 首发布前一次性改名窗口）、命名空间归属（author 段===username，403 namespace_mismatch）、API keys（`neom_` 形态、创建只显示一次、list 只见掩码前缀、登录自动签发/轮换 `editor` key）、发布向导六步逐步 + 发布规则表（严格 semver、版本不可变 409、10MiB/200 文件/16 后缀白名单/64KiB 清单/256KiB README/依赖≤32/20 次每天）、撤回与弃用（72h、理由必填、`depended_on`、整包 tombstone、名字永不回收）、自建 registry 指南（Docker + PostgreSQL + S3 兼容；§12 环境变量表逐条中译；`ALLOW_PRIVATE_PACKAGES` 私有开关语义含官方实例=false 全公开） |
| 改写 F-R-1b | `content/en/1.guide/12.marketplace.md` | `content/zh-cn/1.guide/12.marketplace.md` | 协议从静态 index 改为 registry（保留仍然成立的包身份/resolve-install/uninstall/locate/编辑器使用/配置开关段；`cacheTtlMinutes` 改述为逐源 packument 缓存 TTL；新增弃用横幅/private 徽标/dist-tags/sort 四排序条目）；新增「来源与凭据」段（URL+可选 identifier/password → registry-info 探测 + `/-/v1/login` 换 token；密码不落盘、token 永不回显、同源隔离、`source_credentials_expired` 重验证；官方实例全公开匿名）；新增「与 0.9 的兼容性」段（0.10 硬断裂：静态源删除、存量静态源标 `unsupported_source_protocol` 不静默删、official URL 就地迁移；≤0.9 客户端继续由冻结静态源服务、0.10 只认 registry；registry 包对 ≤0.9 不可见）；「自建」段改指发布指南 + 冻结生成器说明；删除整段旧 Marketplace Protocol v1 index.json 示例与规则（该内容职责移交协议规范页） |
| 顺带 F-R-1b | `content/en/1.guide/3.first-script.md`、`content/zh-cn/1.guide/3.first-script.md` | — | 原文并无「发布到源」链接（已核实），仅在末段补一句指向新发布指南（最小改动） |
| 新增 F-R-1c | `api-examples/en/version-matrix.md` | `api-examples/zh/version-matrix.md` | 版本矩阵的手写追加段（见 §2）：0.9.x=Marketplace Protocol v1 静态源（冻结不加包）、0.10.0=Registry Protocol v1 删静态源 + mod 硬依赖三字段（latestVersion/deprecated/dist.fileCount） |
| 追加 F-R-1c | `content/en/3.api/00.version-matrix.md`、`content/zh-cn/3.api/00.version-matrix.md` | — | 上述段已就地追加到现网生成页（见 §2 的机制说明与注意点） |
| 新增 F-R-1d | `content/en/3.api/02.registry-protocol.md` | `content/zh-cn/3.api/02.registry-protocol.md` | Registry Protocol v1 人读版：约定（JSON、错误信封、根资源/`-/`辅助/`/api/auth/*`）、20 行端点摘要表（含 username-available、me/username、registry-info 能力位、login、whoami、packument/版本/tarball、publish/unpublish/deprecate/dist-tags/search/users/me/report/auth/health/api-docs）、packument 形状速览（含顶层 `latestVersion` 注记与 mod 严格解析/三硬依赖字段/search 首页截断）、20 个错误码表 + 3 个 mod 侧源错误码、限额与默认限流表、缓存表（packument 60s+ETag、tarball immutable 只计 200、search 30s）；页首/环境变量处均注明权威 = registry 仓 `docs/protocol.md` + 实例 `/api-docs` Swagger |
| 冻结 F-R-4 | `marketplace/README.md`（新，双语） | 同文件 | registry.json 同目录冻结标记：≤0.9 遗留、冻结不再加包、新包一律经 registry；明示「≤0.9 支持放弃前不得删 public/marketplace 部署步骤」 |
| 冻结 F-R-4 | `scripts/generate-marketplace.mjs` | — | 头注前置 FROZEN (legacy) 段（同 README 口径，指向 marketplace/README.md）；**未改** `marketplace/registry.json`、`marketplace/scripts/*`、`.github/workflows/docs.yml`、构建/部署配置 |
| 管道 | `scripts/sync-generated-docs.sh` | — | 两处最小改动（见 §2）：wipe 白名单加 `02.registry-protocol.md`；新增 `append_raw` 并让 version-matrix 目标改走它（消费 `api-examples/<loc>/version-matrix.md`） |

**编号冲突处理**：无冲突。`1.guide/13.lifecycle-hooks.md` 之后直接顺延 `14.publishing.md`（`99.ai/` 是 AI 集成页组，不动）。`3.api/` 侧新规范页取 `02.registry-protocol.md`（00.overview / 00.version-matrix / 01.glossary 之后顺延，路由 `/api/registry-protocol`，位于 10.modules 树之前）。

## 2. 关键发现与管道级改动（给主线）

1. **`3.api/00.version-matrix.md` 是 builder 生成文件**（`builder` 的 `VersionMatrix.java` → `scripts/sync-generated-docs.sh` 拷贝，且 sync 先 wipe `3.api` 根除三个豁免名外的一切）。任务要求的「加行」若只手改文件，下次 `api:sync` 即被冲掉；该页本体是 `:api-version-matrix` MDC 组件（模块×MC 版本），本就没有 mod 版本行可加。处置：
   - 手写段落放进 **`api-examples/<loc>/version-matrix.md`**（仓库既有的「手写片段追加到生成页」惯例，但不再套 "## Examples" 标题）；
   - sync 脚本新增 `append_raw()`（原样追加、自带标题），version-matrix 目标的追加改走它；当前生成页已手动同内容追加，站点即刻正确，未来重跑 builder+sync 后由 fragment 自动恢复，内容不丢。
   - 后续若希望该段进 builder 本体（VersionMatrix.java 渲染），属 mod 侧注解体系外的静态内容，现方案已够；主线可再裁定。
2. **`02.registry-protocol.md` 同受 sync wipe 影响**：已加入两个 wipe 命令的豁免名单（该文件不是 builder 产物，永不复制，只需免删）。
3. sync 脚本属于**内容管线**而非部署配置——F-R-4 的「不动构建/部署配置」红线未被触碰（`docs.yml`、`registry.json`、`marketplace/scripts/*` 全部原样）；如主线认为 sync 脚本也在冻结范围，这两处 5+10 行改动可回退，但需接受「重跑 api:sync 会删规范页、冲掉矩阵新段」的后果。

## 3. 写进文档的实测行为 vs 待落地项

- **已实测写入**（台账 R-P1–R-P5）：OAuth 回调真路径 `/api/auth/callback/github`；api-key「创建只显示一次、list 只回 start/prefix」；`neom_`+40 位字母数字；`username-available` 非法/占用/缺参一律 `available:false`；改名窗口 `400 invalid_username` / `409 username_taken` / `409 rename_window_closed`（0 包限制）；发布十步错误码全集（含 R-P2 新增契约码 `invalid_visibility`/`invalid_tags`/`not_found`/`storage_unavailable`/`invalid_request`）；changelog 64KiB；title=清单 name；下载只计 200；私有包 404 防枚举；dist-tags upsert 且 `latest` 保留；mod 侧 `registry_unreachable`/`source_credentials_expired`/`unsupported_source_protocol`；search 首页 size=100 截断。
- **标注「以 /api-docs / docs/protocol.md 为准」**：search/deprecate/unpublish/dist-tags 的服务端实现属 R-P3（进行中，protocol.md 由另一代理同批撰写，规范页只引用不复写）；默认限流表中 unpublish/search/report 三条为 §8.1 方案值（login/sign-up/publish 已实测），表中已注明「实例可覆盖、registry-info.limits 与 /api-docs 为准」。
- **交接给 R-P3 的口径**：规范页与版本矩阵段均写明 mod 强依赖 packument 顶层 `latestVersion`、版本级 `deprecated`、`dist.fileCount`（RG-P4 报告的「服务端必须输出」要求），以及 search hit 携带每包 `latestVersion`/`deprecated`——registry 服务端落地时须对齐，否则 mod 按源错误拒绝。

## 4. 任务 6 巡检结果（migration / troubleshooting）

- `4.migration/{00.overview,1.migrating-from-jsmacros,2.migrating-to-packages}.md`（en+zh）：唯一市场相关句是「市场安装的包变成本地修改 → 409 确认」——语义在 0.10 下依旧成立，**不改**。
- `11.troubleshooting.md`（en+zh）：无任何市场/发布相关内容，**不改**。
- 全 content 树 grep `index.json|generate-marketplace|静态源|Marketplace Protocol|marketplace/registry.json`：命中仅 `12.marketplace.md`（已改写）——无其他旧发布流程残留。

## 5. 验证方式与结果

| 验证 | 命令/方式 | 结果 |
| --- | --- | --- |
| 冻结生成器回归 | `node scripts/generate-marketplace.mjs`（经 mise；输出 public/marketplace 为 gitignored 部署产物） | 通过：`index.json -> … (6 packages)`，头注改动零行为影响，Schema 校验与打包全绿 |
| 脚本语法 | `bash -n scripts/sync-generated-docs.sh` | 通过 |
| en/zh 一比一 | 双向 find 对比 content/en ↔ content/zh-cn | 无缺失（一比一保持） |
| frontmatter 对照 | 触达页 title 逐个读取 | en/zh 语义对应，格式与相邻页一致（title/description 引号风格） |
| 相对链路 | 新链接目标逐一人工核对（`./publishing`→14.publishing.md、`../api/registry-protocol`→3.api/02.registry-protocol.md、`./registry-protocol`、`../guide/publishing`、锚点按 GitHub slug 习惯） | 全部可解析（脚本化检查器误报已排除：站点路由约定为去数字前缀） |
| 代码围栏 | 触达页 ``` 计数 | 均为偶数（成对） |
| 全站构建 | 按指示未强行（pnpm 脚本坏的记忆惯例 + 全站构建非低成本） | 以文件清点+frontmatter+链路对照为闸门；新增页仅用既有 MDC 语法（`::note`、表格、jsonc 围栏），构建风险低 |

## 6. 给主线的部署侧注意事项

1. **官方静态源必须继续部署**：`.github/workflows/docs.yml` 中 `node scripts/generate-marketplace.mjs` 步骤与 `public/marketplace/` 的发布链路**原样保留**（≤0.9 客户端唯一包源；已冻结=不再加包，不是停服）。在 mod 放弃 ≤0.9 支持之前删除该步骤 = 立即断供老客户端。
2. **重跑 `builder generateApiDocs` + `api:sync` 安全**：`00.version-matrix.md` 的新段由 `api-examples/<loc>/version-matrix.md` 自动恢复；`02.registry-protocol.md` 已免删。若未来把矩阵新段并入 builder Java 渲染，记得删 fragment，避免重复。
3. `marketplace/registry.json`、`marketplace/scripts/*`、`marketplace/neomacro.schema.json` 未动；`neomacro.schema.json` 仍由 registry 仓 vendored 对齐（F-R-4 的 CI 漂移检查属 registry 侧任务）。
4. 文档站上新增的两条入口路由：`/guide/publishing`（或 `/zh-cn/guide/publishing`）与 `/api/registry-protocol`；站内其余页面未加指向旧静态源协议的链接。
5. 本次改动**未 commit**；Docs 仓是否推送由用户决定（与本仓台账同一规约）。
