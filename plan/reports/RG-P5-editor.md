# RG-P5 — editor 账号区与发布 UI（E-R-1…E-R-5）

| 项 | 内容 |
| --- | --- |
| 日期 | 2026-12-07 |
| 仓库 | `NeoMacros-editor`（未 commit / 未 push，改动留在工作区） |
| 基线 | main（设计 §2.2 勘察口径：client.ts NM1 / marketplace.ts 26-165 / connection.ts 396-427 / credentials.ts IndexedDB / marketplace.ts:248-302 SSE / dev-stub 9454）；**mod 契约对齐 R-P4 提交 0a830a8（0.10.0）**，见 §1.5 |
| 验证闸门 | `pnpm build`（vue-tsc -b && vite build）**零错误**（最终 `✓ built`）+ Playwright 对 dev-stub 全流程实测 |
| 依赖变更 | +`better-auth@1.7.29`、+`@better-auth/api-key@1.7.29`（后者最终未 import，见「与设计的偏差」#3；保留为后续真实 client 接线的备选，锁定文件变更属正常） |

## 1. 逐任务状态

### E-R-1 registry client — 完成 ✅

**mod 契约对齐（R-P4 0a830a8，集成时修正）**：

- `X-Neo-Manifest` 头 = **JSON 字符串编码**（mod 把 neomacro.json 文本 JSON.stringify 后放入头）。`publishPack()` 读头时：起始为 `"` → `JSON.parse` 解包；兼容 percent-encoding（本仓 dev-stub 早期口径）；其余四头（X-Neo-Package-Id/Version/Sha256/Size）普通文本直读。已实测：编辑器上传使用解包后的 manifest 文本 → registry 的 manifest_mismatch 复核通过（tarball 内清单与 manifest part 逐字节一致）。
- **api-key list 服务端根本不返回全文 key**（只有 start/prefix）——「只显示一次」由服务端强制；前端类型按契约删除 `key` 字段，列表只渲染掩码。

| 交付物 | 说明 |
| --- | --- |
| `src/api/registryTokens.ts` | IndexedDB 新库 `neomacros-registry` / store `registry-tokens`（keyPath=`registryBaseUrl`），模式仿 credentials.ts；**与设备凭据物理分库** |
| `src/api/registry.ts` | 独立 fetch 封装 `registryRequest()`：Bearer 注入、`{error:{code,message}}` 归一化为 `ApiError`、**401 → 清该 base 的 token → 触发登录弹窗钩子**；`setRegistryUnauthorizedHandler()` 由 account store 注册。**全程不 import PanelClient / connection store**（401 旁路红线，grep 可证：registry.ts 无 client/onUnauthorized 引用） |
| registry base URL | localStorage `neomacros-panel-registry-v1`，默认 `import.meta.env.VITE_REGISTRY_URL ?? 'https://registry.neomacros.tuanzi.ink'`；`registryConfig` reactive 镜像 + `setRegistryBaseUrl()`（变更后重建 better-auth client）；SettingsView 可改并即时探测（`/-/v1/registry-info`） |
| better-auth client | `createAuthClient({ baseURL, disableDefaultFetchPlugins: true })`；`disableDefaultFetchPlugins` 关掉 signIn.social 的自动整页跳转（改为弹窗优先）。client 实例经自建最小接口 `RegistryAuthClient` 断言（单点 cast，调用点全强类型） |
| 端点封装 | registry-info / username-available / login（token 落库）/ whoami / search / packument / me-packages / deprecate / unpublish / dist-tags GET·PUT / publish（multipart）；api-key create/list/delete（`/api/auth/api-key/*`，cookie 会话）；`isVersionConflict()` / `dependedOnFrom()` 助手 |

### E-R-2 账号区 — 完成 ✅

| 交付物 | 说明 |
| --- | --- |
| `src/stores/account.ts` | reactive 单例：user / restoring / 四个 UI 开关；`initAccount()`（token→whoami 恢复；无 token→getSession 兜底换 key）；`requireSignIn()` 动作闸门（登录成功续跑，发布入口用）；`signOut()`；`switchRegistryBase()`；401 钩子 → 清登录态+弹登录。**session 不落盘**：只存 API key，刷新后 whoami 恢复 |
| `AccountModal.vue` | 登录/注册 tab；username 实时校验（slug `[a-z0-9_]{1,64}` 即时 + 350ms 去抖查 `/-/v1/username-available`，taken/可用双态展示）；GitHub 按钮（弹窗 520×640 优先，`window.open` 返回 null → 整页跳转回退）；OAuth 回调落地经 `handleOAuthPopupLanding()`（postMessage 通知 opener + 自关，opener 收到后 `restoreFromBrowserSession()` 换 key；弹窗被手动关闭也有 500ms 轮询兜底） |
| `ApiKeysModal.vue` | 创建（key **只显示一次**：freshKey 卡片 + 复制按钮，显式「我已保存」后才丢弃全文）/ 列表（一律掩码：`start` + 遮罩，**即使响应带全文也只显示掩码**）/ 撤销。登录时自动签发名为 `editor` 的 key 并尽力吊销同名旧 key |
| `AccountSection.vue` | 市场左栏底部账号组：未登录=登录按钮；已登录=username + Popover 菜单（我的包 / API keys / 退出）+ registry 地址脚注 |
| SettingsView 账号段 | 新「Registry 账号」卡片：登录态行（username/API keys/我的包/退出）+ 实例地址输入 + 「验证」（registry-info 探测，能力徽标 search/distTags/deprecate/privatePackages，关掉的划线显示）+ 「保存」（switchRegistryBase → 按新 base 重新恢复会话） |
| 全局挂载 | App.vue 挂 AccountModal / ApiKeysModal / MyPackagesModal（marketplace 左栏与设置页共用），boot 调 `initAccount()` + `handleOAuthPopupLanding()` |

### E-R-3 发布向导 + 我的包 — 完成 ✅

| 交付物 | 说明 |
| --- | --- |
| `PublishWizard.vue`（六步 §10.2） | ① 选本地包（`compat==='ok'`，排除待迁移；来自市场/本地修改徽标提示）→ ② `POST /api/v1/marketplace/publish/status/{id}`（经 mod NM1）问题列表 + 清单摘要（版本号读清单不可改）→ ③ changelog + visibility（仅 `registryInfo.capabilities.privatePackages===true` 显示；官方实例隐藏）→ ④ `POST /api/v1/marketplace/publish/pack`（octet-stream + X-Neo-* 头，展示 sha256/size；X-Neo-Manifest 缺失时回落 files API 读清单）→ ⑤ `PUT /packages/:id` 直连 registry（Bearer，multipart manifest/tarball/changelog/visibility；**409 version_conflict → 「版本已存在且不可变，请升版本号」**）→ ⑥ 成功页（packument 链接 + 「完成并刷新市场源」走现有 refresh 端点）。入口未登录先弹登录（requireSignIn 续跑） |
| `MyPackagesModal.vue` | `GET /-/v1/me/packages` 列表（含私有）：版本表（releasedAt / 弃用·可撤回状态 / 大小）+ deprecate（`POST /-/package/:id/deprecate`，整包或 latest，message 空=取消弃用）+ unpublish（`DELETE /packages/:id/versions/:v`，`canUnpublish=false` 禁用；**409 depended_on → dependents 列表弹窗**）+ dist-tags 管理（latest 之外的 tag 增删，PUT 前先 GET 合并） |

### E-R-4 源管理与市场视图 — 完成 ✅

| 位置 | 变化 |
| --- | --- |
| SourcesModal | 「添加 registry 源」：URL + 可选 identifier/password + 「验证并添加」（mod sources 端点探测 registry-info + `/-/v1/login` 换 token；401 invalid_credentials / registry 不可达等**契约英文直出**）；旧 headers 编辑保留（收进「高级」折叠，通用兜底）；编辑表单新增可选凭据补登/重验证（PUT credentials）。源行显示 registryInfo 实例名徽标 + 私有包/dist-tags/动态搜索能力徽标 |
| ScriptDetailView | 弃用横幅（整包 `deprecated` 或选中版本级，danger 样式）+ `private` 徽标（标题行 chip）+ 版本历史页 dist-tags 行（tag → v，点「查看」切版本）+ 逐版本弃用 chip 与消息 |
| ScriptCard | `已弃用` / `private` 徽标（catalog 增补字段） |
| CatalogQuery sort | `MarketplaceSort` 改为 `relevance \| downloads \| updated \| newest`（与 registry /-/v1/search 对齐）；下拉选项 按相关性/下载最多/最近更新/最新发布；store 默认 relevance |
| supportsRemoteSearch | registry 源恒 true（dev-stub sourceView 落实；UI 徽标「动态搜索」） |
| 类型 §9.4 | `MarketplaceSource`+`registryInfo`；`AddSourceRequest`/`UpdateSourceRequest`+`credentials`；`MarketplaceCatalogItem`+`deprecated`/`visibility`（author 已有）；`MarketplaceVersion`+`deprecated`；`MarketplaceScriptDetail`+`distTags`/`deprecated`/`visibility`/`registryUrl`；`PublishPackResult` |

### E-R-5 dev-stub — 完成 ✅

| 交付物 | 说明 |
| --- | --- |
| `dev-stub/targz.mjs` | 最小 ustar 打包/解包（`createTarGz` / `extractTarGz`），三处共用：mod publish/pack、registry tarball 服务与发布复核、marketplace 安装解包（sha256 对压缩归档字节，口径与 mod 一致） |
| `dev-stub/registry-seed.mjs` | 共享种子：假账号表（tuanzi@example.com/password123=admin、alice@example.com/password123）+ 官方示例 5 包（packument 语义 + 内联文件，publishedAt 均 >72h → 种子包不可撤回） |
| `dev-stub/registry.mjs` | **独立假 registry，端口 9456（REGISTRY_PORT 可覆盖）**，内存态；`/-/v1/registry-info`、`/-/v1/login`（identifier 支持邮箱/用户名）、`/-/v1/username-available`、`/-/whoami`、`/-/v1/search`（四排序/author/keywords/分页，私有包不泄漏）、`/-/v1/me/packages`（含 canUnpublish 72h 判定）、`/packages/:id` packument（私有包匿名 404）、单版本、tarball（ETag=sha256 + immutable，计数）、`PUT /packages/:id`（§7.3 简化管线：Bearer→manifest 校验→namespace_mismatch→private_disabled 门→解包复核+manifest 逐字节比对→version_conflict→latest 重算→201）、`DELETE /packages/:id/versions/:v`（72h 窗口 + depended_on+dependents + 整包下架 tombstone）、deprecate、dist-tags GET/PUT（latest 忽略）；**better-auth 最小仿真**：sign-up/email（username slug+唯一）、sign-in/email、sign-out、get-session（cookie `registry_session`，SameSite=Lax——dev 下 editor(localhost:3121) 与 registry(localhost:9456) 同 site 可带 cookie）、sign-in/social + callback/github（假 GitHub → 自动建 github_demo 账号 → 302 回 callbackURL）、api-key create/list/delete（session 鉴权，list 不回全文）。CORS 全放开（origin 回显 + credentials） |
| `dev-stub/marketplace.mjs` | 改 registry 语义：**official 源 = 真连 `http://localhost:9456`**（catalog=逐源 `/-/v1/search` + 逐包 packument 投影；registry 离线自动回落种子）；community_demo = 同构内存（registry 形状内联种子）；详情单包 packument 即时刷新（弃用/dist-tags 治理变化立即可见）；带 token 的源合并 `me/packages`（私有包进目录，对应「装私包」走查）；安装 = dist.tarball 下载（**同源隔离带 Bearer**，sha256 校验）→ 解包 → 落盘（与 Phase 4 相同的 writeScriptFiles/本地修改检测/409 冲突）；种子回落包直接用内联文件现造归档；`POST/PUT /sources` 接受 credentials（探测+换 token，密码不落盘不回显）；**publish 桩两端点**：`POST /api/v1/marketplace/publish/status/{id}`（清单/依赖在 registry 存在性检查 → `{ok,problems,manifest}`）、`POST /api/v1/marketplace/publish/pack`（读宏目录 → 内存现造 tar.gz → octet-stream + X-Neo-Package-Id/Version/Sha256/Size/Manifest；**manifest 头按 mod 0a830a8 契约 JSON 字符串编码**，非 ASCII 再转义为 \uXXXX 形式保 Node 头安全，JSON.parse 后与原文逐字一致，已实测上传通过 manifest_mismatch 复核） |
| `dev-stub/server.mjs` | 启动时探测 9456，不存活则 **detached spawn registry.mjs**（长驻复用，重复 `pnpm stub` 不会重复起）；CORS expose 增加 X-Neo-*（浏览器才能读到打包头）；其余（NM1/SSE/宏目录）零改动 |
| `.env.local`（gitignored） | `VITE_REGISTRY_URL=http://localhost:9456`（dev 默认指向本地桩；**必须用 localhost 而非 127.0.0.1**，否则 cookie 跨站不带） |

## 2. pnpm build 结果

```
> neomacros-editor@0.0.0 build > vue-tsc -b && vite build
✓ built in 2.6s   （vue-tsc 零错误；多轮迭代中的全部 TS 错误已清零）
```

## 3. 与设计的偏差

1. **`/-/v1/login` 不用于 editor 登录 UI**：editor 登录走 better-auth（sign-in/email），`/-/v1/login` 按设计是 mod/CLI 的换 token 通道。registry client 仍封装了 `registryLogin()` 备用，但账号 UI 未接（避免两条登录路径并存）。
2. **GitHub OAuth 弹窗优先需要 `disableDefaultFetchPlugins`**：better-auth vanilla client 默认对 social 响应自动 `window.location.href` 整页跳转，无法先弹窗。故创建 client 时关闭默认 fetch 插件，由 account store 自己拿 `{url}` 后 `window.open` → 被拦再整页。行为符合 §10.1「弹出窗口被拦时回退整页跳转」，实现层多了一步手工控制。
3. **API keys 用「better-auth 的 HTTP 契约」而非 better-auth client 插件**：`apiKeyClient` 已拆到独立包 `@better-auth/api-key/client`，且其 client 动作类型依赖 `$InferServerPlugin` 的服务端类型推导（本仓无 server 侧定义），strict vue-tsc 下不稳定。改为在 registry client 里按同一 `/api/auth/api-key/create|list|delete` 契约（含 `keyId` 请求体、list `{keys}` 响应、create 全量返回）封装强类型函数，调用形状与官方 client 完全一致。依赖 `@better-auth/api-key` 已装（供后续如需原生 atoms 时切换）。
4. **key 只显示一次的对策（任务要求写明）**：创建响应是唯一一次全文曝光点——ApiKeysModal 用独立「freshKey」卡片展示+复制，用户点「我已保存，关闭」后组件内丢弃全文；列表渲染一律走 `masked()`（start 前缀 + `•`×8），并防御性忽略 list 响应中可能出现的 `key` 字段（有值也绝不展示）。此外每次登录自动吊销旧的 `editor` 命名 key（session 存续期无法读回旧全文，重新签发是唯一安全路径）。
5. **「验证」按钮 = 「验证并添加」**：mod 契约（§9.3/§5.3）里 registry-info 探测与 login 换 token 发生在 `POST /marketplace/sources` 本身，没有独立的探测端点。故添加按钮即验证（探测失败/401 时**不添加**并原样展示错误）。编辑已有源走 `PUT /sources/{id}` + credentials（同样先 login 再保存）。
6. **私有包出现在目录里是 stub 的 token 视野扩展**：registry `/-/v1/search` 按设计不泄漏私有包；dev-stub marketplace 对带 token 的源额外拉 `/-/v1/me/packages` 合入目录，否则「装私包」走查无处可点。真实 mod 如何呈现私有包（search 不可见时）设计未覆盖，需要 R-P4 侧或协议层面裁定（已可按 packument 寻址直装，目录入口待定）。
7. **registry stub 的部分治理规则简化**：未实现 rate limit（429）、封禁（403 banned）、tarball 扩展名白名单、audit_log、ETag/304 条件请求；这些是 registry 本仓（R-P1/R-P2）的职责，桩端对 editor UI 无感。`X-Neo-Manifest` 头已对齐 mod 0a830a8 契约（JSON 字符串编码；桩端非 ASCII 转义为 unicode escape 以过 Node 头校验，语义与 Java 裸 UTF-8 字节等价）；editor 端 `publishPack()` 见起始引号即 JSON.parse 解包，另保留 percent-encoding 兼容分支。
8. **registry 内存态不持久**：`pnpm stub` 重启即清空账号/包（种子重灌）。发布→撤回等走查需在一次运行内完成；报告的走查清单已按此编排。
9. **顺手修复的一个既有小问题**：直链进入 `/marketplace`（含详情路由）时 boot 竞态会以「未配置服务地址」失败且不自愈——MarketplaceView 增加了 `connection.status → online` 时重跑 `syncRoute()` 的兜底（与 App.vue 的 onOnline 模式一致）。

## 4. 给用户的 Playwright 手动走查清单

前置（两个终端）：

```bash
# 终端 1：mod 桩（会自动拉起 registry 桩 9456，日志可见「registry 桩已自动启动」）
mise x pnpm@12.25.1 -- pnpm -C NeoMacros-editor stub
# 终端 2：editor dev（3121）
mise x pnpm@12.25.1 -- pnpm -C NeoMacros-editor dev
# .env.local 已把 registry 默认指向 http://localhost:9456（用 localhost，勿用 127.0.0.1，cookie 才能带上）
```

浏览器打开 `http://localhost:3121`，连接 `127.0.0.1:9454`（本机浏览器免 token 配对）。

1. **注册**：市场左栏底部「登录 registry」→「注册」tab → 填邮箱/密码/用户名 → 观察用户名实时校验（试 `Tuanzi-1` 语法报错；`tuanzi` 已占用提示；`walker` 显示「可用」）→ 注册成功左栏出现 `@walker`。
2. **发 key**：`@walker` 菜单 → API keys → 看到登录时自动签发的 `editor` key（掩码）→ 新建一个 key → **全文只显示一次**，点复制 → 「我已保存，关闭」→ 列表里只剩掩码 → 撤销新建的 key。
3. **加带凭据源**：先按第 6 步发布一个私有包（或先做第 6 步再回来）→「管理市场来源」→ official 源「编辑」→ 填 identifier/password → 保存 → 源行出现实例名徽标（NeoMacros Dev Registry）+ 私有包/dist-tags 徽标。（错误路径：把「添加 registry 源」的 URL 填 `http://localhost:9999` → 「验证并添加」→ 错误原样展示，源不被添加。）
4. **装私包**：刷新索引 → 目录出现你的私有包（`private` 徽标）→ 详情页 `private` chip → 安装 → resolve 计划 → 安装成功（mod 桩日志可见 tarball 下载）。
5. **发布全流程**：先在脚本页「新建宏」（author=你的用户名，如 walker/demo_pkg）→ 市场「发布包」→ 选包 → 前置检查（可故意声明一个 registry 上不存在的依赖，观察 `dependency_not_found`）→ 填 changelog（可见性开关仅当 registry 开私有时显示）→ 打包（sha256/size）→ 上传 → 成功页「查看 packument」→「完成并刷新市场源」→ 目录立即可见新包。
6. **409 文案**：同一包（版本未变）再走一遍向导到「上传到 registry」→ 显示「**版本已存在且不可变，请升版本号**」。回清单文件改 version 后重发即成功。
7. **unpublish（72h 窗口）**：`@walker` → 我的包 → 新发布版本显示「可撤回」→ 撤回 → toast + packument 变 tombstone（dist-tags 清空）。种子包（发布超 72h）按钮禁用；若发布一个依赖方包再撤回被依赖版本 → 409 depended_on 弹窗列 dependents。
8. **deprecate 横幅**：我的包 → 弃用 → 填消息 → 提交 → 打开该包详情页 → 顶部红色弃用横幅 + 「已弃用」chip + 版本页签 dist-tags 行（tag → vX）。取消弃用 = 弃用消息留空提交。
9. **GitHub OAuth（桩）**：登录弹窗 →「使用 GitHub 登录」→ 弹窗假流程 → 自动创建 `github_demo` 账号 → 主窗口自动换取 key 登录为 `@github_demo`。（真实 GitHub 需 registry 侧配 provider，桩只验证编辑器侧弹窗/回退/回调编排。）
10. **设置页**：设置 → Registry 账号卡片 → 账号行与 API keys/我的包/退出按钮 → 「验证」显示能力徽标 → 改实例地址（如指向一个不存在的 URL）→ 验证报错原样展示 → 保存后左栏账号随新 base 重新恢复（未登录）。

**红线复查（走查时顺手确认）**：registry 401 时（如在 registry 侧撤销 token 后到「我的包」刷新）只弹 registry 登录弹窗，**绝不出现**顶部「重新配对」红横幅或连接页跳转——401 旁路生效。

## 5. dev-stub 端口与启动方式

| 桩 | 端口 | 启动 |
| --- | --- | --- |
| mod 桩（NM1/SSE/宏/市场/publish） | 9454（`STUB_PORT` 可覆盖） | `pnpm stub`（= `node dev-stub/server.mjs`） |
| registry 假后端 | **9456**（`REGISTRY_PORT` 可覆盖；`REGISTRY_NAME`、`ALLOW_PRIVATE_PACKAGES=false` 可关私有能力） | 随 `pnpm stub` 自动 spawn（detached 长驻，已在跑则复用）；也可手动 `node dev-stub/registry.mjs` |

种子账号：`tuanzi@example.com / password123`（admin，名下有 5 个官方示例包）、`alice@example.com / password123`；GitHub 登录=自动 `github_demo`。全部数据内存态，重启即重置。

## 6. 变更文件清单（未 commit）

新增：
- `src/api/registry.ts` / `src/api/registryTokens.ts`
- `src/stores/account.ts`
- `src/types/registry.ts`
- `src/components/account/`（AccountModal / ApiKeysModal / MyPackagesModal / AccountSection）
- `src/components/marketplace/PublishWizard.vue`
- dev-stub（gitignored，本地开发后端）：`dev-stub/registry.mjs`、`dev-stub/registry-seed.mjs`、`dev-stub/targz.mjs`、`.env.local`

修改：
- `src/types/marketplace.ts`（§9.4 扩展 + sort 联合类型）
- `src/api/marketplace.ts`（publishStatus / publishPack / credentials 透传）
- `src/stores/marketplace.ts`（默认 sort relevance）
- `src/components/marketplace/`（MarketplaceView：账号组/发布入口/sort/online 兜底；SourcesModal：registry 表单+徽标+凭据编辑；ScriptDetailView：弃用横幅/私有徽标/dist-tags；ScriptCard：徽标）
- `src/components/settings/SettingsView.vue`（Registry 账号段 + 实例地址验证/保存）
- `src/App.vue`（账号弹窗全局挂载 + initAccount + OAuth 落地处理）
- `package.json` / `pnpm-lock.yaml`（better-auth 依赖）
- dev-stub（gitignored）：`dev-stub/marketplace.mjs`（registry 语义重写）、`dev-stub/server.mjs`（spawn registry + expose X-Neo-* 头）
