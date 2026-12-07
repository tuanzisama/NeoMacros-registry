# RG-P0 · RG-0-2 better-auth spike 报告

日期：2026-12-07 · 环境：Windows + Git Bash，node v24.22.3（mise），pnpm 12.25.1，Docker Desktop 29.8.1
测试库：`docker run -d --name rg-auth-pg -p 127.0.0.1:54330:5432 -e POSTGRES_USER=registry -e POSTGRES_PASSWORD=registry -e POSTGRES_DB=registry postgres:16-alpine`（已按任务要求测完清理）

## 结论速览

| # | 任务 | 状态 | 最小复现（jest 用例名，`test/auth.e2e-spec.ts`） |
| --- | --- | --- | --- |
| 1 | toNodeHandler 挂载 /api/auth + raw body 决策 | ✅ 完成 | `item 1: POST /api/auth/sign-up/email over the mounted handler (parsed-body path)`、`item 1: raw-body decision — handler mounted AFTER Nest parser still works (parsed body)` |
| 2 | better-auth 实例（Kysely adapter、emailAndPassword、api-key 插件、additionalFields、GitHub、username 插件） | ⚠️ 完成（api-key 插件因**缺依赖**降级为「检测到即启用」） | `item 2: better-auth instance exposes the expected programmatic API`、`item 2: POST /api/auth/sign-in/username (username plugin route) works over the mount` |
| 3 | 账号表（CLI migrate/generate + CI 自动建表机制） | ✅ 完成（两条路都实测） | beforeAll `ensureAuthTables`（见下文机制）；CLI 命令见 §3.2 |
| 4 | `/-/v1/login` + `/-/whoami`（auth.api.* 内部调用、契约错误体） | ⚠️ 完成（token 铸发有 fallback 分支，同缺依赖） | `item 4: POST /-/v1/login with email + password returns token and user`、`item 4: POST /-/v1/login accepts username as identifier`、`item 4: POST /-/v1/login with wrong password → 401 invalid_credentials`、`item 4: GET /-/whoami with login-issued bearer token → 200`、`item 4: GET /-/whoami without a token → 401 unauthorized`、`item 4: GET /-/whoami with a garbage bearer token → 401 unauthorized` |

验收命令（本机，DATABASE_URL 指向 54330 测试库）：

```
DATABASE_URL=postgres://registry:registry@127.0.0.1:54330/registry \
NODE_OPTIONS=--experimental-vm-modules \
mise x pnpm@12.25.1 -- pnpm -C /c/Projects/fabric-mod/NeoMacros-registry lint typecheck test build
```

结果：lint/typecheck/build 零错；`pnpm test` 4 个 suite 全过（22 passed / 1 skipped）。skipped 的 1 例是 api-key 插件用例（`item 2/4: api-key plugin — createApiKey then whoami 200, bad key 401`），装上 `@better-auth/api-key` 后自动点亮（`itApiKey = hasApiKeyPlugin ? it : it.skip`），无代码改动。

dist 生产路径另做了冒烟：`node dist/main.js`（Node 24 require(esm)）启动正常，`/-/whoami` 无 token → 401、`/-/v1/login` 坏凭据 → 401 契约体、`/api/auth/ok` → `{"ok":true}`。

另跑过无 DATABASE_URL 的 `pnpm test`：本 suite 整体 skip（0 失败）；**但仓库里另有 3 个既有 suite（health/registry-info/registry.e2e，今日并行任务产出）在无 flag 的 jest 下于 import 阶段直接失败**——这是全仓性的 jest ESM 接线问题，不是本任务引入的，见 §5 CI 接线。

---

## 1. 挂载与 raw body 决策

### 1.1 文档说 vs 1.7.29 实际行为

- 文档（better-auth.com/docs/integrations/express）要求 **先挂 handler 再挂 body parser**："Mount the Better Auth handler before body-parsing middleware such as `express.json()`. Body parsers consume the incoming request stream…"
- 实际（better-call@1.4.6，随 better-auth 1.7.29 安装，`dist/adapters/node/request.mjs` 的 `getRequest`）：
  - 流未被消费（`canReadRawBody`）→ 读原始流（首选）；
  - 流已被消费但 `req.body !== undefined` → **`serializeParsedBody` 把已解析 body 重新序列化成流**（JSON 与 form-urlencoded 都支持）。

**决策：保留 Nest 默认全局 JSON parser（不 `bodyParser:false`）。** 理由：① 实测两条路径都通（e2e 有专门用例把 handler 挂在 parser 之后仍 200）；② 免去手工 parser 顺序的维护成本与对其它端点的回归风险；③ 原始流路径仍是首选，只是不再有「parse 掉就挂」的风险。

### 1.2 Nest 12 的中间件顺序（修正了任务前提）

计划假设「全局 json parser 在实例中间件之前解析 body」。读 @nestjs/core 12.6.3 源码（nest-application.js）核实：

- `app.use()` **即时**注册到 express 实例（无缓冲）；
- `init()`（由 `listen()` 触发）才注册：parser middleware → modules → **router**。

因此在 `NestFactory.create()` 之后、`app.listen()` 之前调用 `app.use('/api/auth', handler)`，handler 排在 parser **之前**——better-auth 拿到的是原始流（首选路径）。parse-first 只会发生在 init 之后才注册的中间件上，那正是 better-call 兜底路径覆盖的场景。

### 1.3 Express 5 通配符问题

文档给 Express 5 的写法是 `app.all('/api/auth/*splat', …)`。实测**不需要**：better-call 的 `constructRelativeUrl` 用 `baseUrl + req.url` 还原完整路径，所以 `app.use('/api/auth', toNodeHandler(auth))` 前缀挂载即可（e2e 三个 auth 路由全过）。实现收敛在 `src/modules/auth/mount.ts` 的 `mountBetterAuth(app, auth)`，main.ts 与 e2e 共用，保证测的就是生产接线。

---

## 2. better-auth 实例

`src/modules/auth/auth.ts` → `createAuth(db, env)`，`AuthModule` 提供 `AUTH` 注入符号（ConfigService + 全局 DbModule 的 Kysely）：

- **Kysely adapter**：文档站 `/docs/adapters/kysely` 是 404；1.7.29 的准确用法（来自 @better-auth/core `init-options.d.mts` 类型与 `createKyselyAdapter` 实现）：`database: { db: <Kysely 实例>, type: 'postgres' }`，另有可选 `casing?: 'snake'|'camel'`（默认 camel）、`schemaName?`、`transaction?`（默认 false）、`debugLogs?`。1.6 时代的 `import { kyselyAdapter } from 'better-auth/adapters/kysely'` 在 1.7.29 的 exports map 里**不存在**（无该子路径，`kyselyAdapter` 未被 hoist，属内部件）。本 spike 用 `{ db, type }` 形态，全部用例通过。
- **emailAndPassword: { enabled: true }** ✅（HTTP sign-up/sign-in/email + 程序化 `auth.api.signInEmail` 双验证）。
- **user.additionalFields**：`displayName`（string, required:false）、`role`（string, defaultValue 'user', **input:false**）、`banned`（boolean, defaultValue false, input:false）。sign-up 响应里 role='user'、banned=false 已验证落库与回读。
- **username 插件**（`better-auth/plugins` 的 `username()`，1.7.29 内置 ✅）：
  - `minUsernameLength:1, maxUsernameLength:64`，`usernameValidator: /^[a-z0-9_]{1,64}$/`（= 设计 §4.1 的 slug 语法，与 mod SLUG_PATTERN 一致），`immutableUsername: true`（= B-R11）。
  - user 表加 `username`（unique ✅ 实库确认有 `user_username_key` 唯一约束）与 `displayUsername` 两列（插件 schema 自动带上）。
  - **文档差异**：文档无 `emailOrUsername` 组合登录；1.7.29 的 UsernameOptions 也没有该开关。登录只有 `signInEmail` 与独立的 `signInUsername` 端点。因此「identifier 接受邮箱或用户名」在 **`/-/v1/login` 控制器层实现**：identifier 含 `@` → `auth.api.signInEmail`，否则 → `auth.api.signInUsername`。
- **GitHub socialProviders**：仅当 `GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET` 都非空才注册 `socialProviders.github`（e2e 断言无凭据时 `Object.keys(socialProviders) === []`）。
- **api-key 插件 ⚠️ 缺依赖**：better-auth 核心自 1.7.4 起**不再包含** api-key 插件（dist 无 `createApiKey`/`verifyApiKey`，exports map 无 `./plugins/api-key`），拆到独立包 `@better-auth/api-key`（npm 最新 1.7.9，peer `better-auth ^1.7.9` 与本仓 1.7.29 兼容）。**任务规定不自行装依赖 → 未安装**。代码按「存在即启用」写好：
  - `auth.ts` 的 `loadApiKeyPlugin()`：`createRequire(__filename)` 探测（计算出的 specifier 避开 TS2307）；探测到 → `plugins: [username(), apiKeyPlugin]`；未探测到 → `plugins: [username(), bearer()]`（内置 bearer 插件让 session token 也能走 `Authorization: Bearer`，保证 §5.2/§5.3 契约现在就可端到端验证）。
  - `login.controller.ts` 的 `mintToken()`：插件在 → `auth.api.createApiKey({ body: { userId, name, prefix: 'neom' } })`（契约的 `neom_…` 键）；不在 → 返回 session token（标注 `[RG-P0] fallback`，装包后删分支）。
  - `whoami.controller.ts`：优先 `auth.api.verifyApiKey({ body: { key } })`（可选属性访问，类型来自防御性 shape），否则回落 `auth.api.getSession({ headers })`。两种路径下 user 都查库复核 `banned`（§4.1：封禁用户 token 全 401）。

---

## 3. 账号表

### 3.1 推荐机制（CI 接线）：程序化 `getMigrations` —— 已实测

better-auth 1.7.29 暴露了公开子路径 `better-auth/db/migration`（exports map `./db/migration` → `get-migration`）：

```ts
import { getMigrations } from 'better-auth/db/migration';

const plan = await getMigrations(auth.options); // auth.options 即 BetterAuthOptions
await plan.runMigrations();                    // 幂等；建表/补列/建索引
```

仓库内实现：`test/auth-tables.ts` 的 `ensureAuthTables(db, env)`，在 `test/auth.e2e-spec.ts` 的 `beforeAll` 调用。**CI 无需新增步骤**——jest 的 CI 步骤已注入 `DATABASE_URL`（ci.yml env），套件启动即自动建表（幂等，重复跑 no-op）。若主线想独立成步，可用同一函数包一个 globalSetup/脚本，同样不依赖网络。

实测：CLI 建过的库上再跑 `getMigrations` → `{toBeCreated:[], toBeAdded:[], unsafeChanges:[], schemaProblems:[]}`；空库上跑则建出 user/session/account/verification 四表（与 CLI 结果一致）。

### 3.2 备选机制：`@better-auth/cli` —— 已实测可用，但有版本错位

CLI 入口：仓库根 `auth.ts`（CLI 默认搜索 `./*`、`./utils`、`./lib`、`./src/*` 下的 auth.ts；本仓显式放在根上，`--config auth.ts` 指定）。命令（非交互，CI 无 TTY 也可）：

```
DATABASE_URL=postgres://… BETTER_AUTH_SECRET=… \
  pnpm dlx @better-auth/cli@latest migrate --config auth.ts --yes
```

实测（对 54330 测试库）：成功建出 user/session/account/verification + username/displayName/role/banned 字段 + email/username 唯一约束 + FK，输出与 1.7.29 的 schema 预期完全兼容。

**差异点/风险**：`@better-auth/cli` 最新稳定版 1.4.21 **打包自己的 better-auth core 1.4.21**（dependency 而非 peer），npm 上不存在与 1.7.x 配套的 CLI。本次核实两代 schema 恰好兼容（1.7 的 getMigrations 判 0 差异），但这是巧合而非保证——**结论：CI/自动化一律用 §3.1 程序化路径（版本自洽、离线、无 dlx 网络），CLI 只留给人工运维**。

另外：`generate` 对 Kysely adapter 产出 SQL 文件（需连库 introspect），对我们没有直接用途，不采用。

### 3.3 不进 src/db/migrations ✔

账号表完全由上述机制管理，未触碰 `src/db/migrations/**`，未手写 DDL。

---

## 4. `/-/v1/login` 与 `/-/whoami`

- `POST /-/v1/login`（`src/modules/auth/login.controller.ts`，`@HttpCode(200)`——Nest `@Post` 默认 201，契约要求 200，已修）：
  - identifier 含 `@` → `auth.api.signInEmail({ body: { email, password } })`；否则 `auth.api.signInUsername({ body: { username, password } })`。程序化调用不传 headers，天然绕开 HTTP origin/CSRF 检查（§5.2 spike 目标达成）。
  - 成功 → `{ token, expiresAt, user: { username, displayName } }`；任何 APIError（含封禁）→ `401 {"error":{"code":"invalid_credentials","message":…}}`（防用户枚举，不区分原因）。
- `GET /-/whoami`（`src/modules/auth/whoami.controller.ts`）：Bearer 缺失/无效 → `401 {"error":{"code":"unauthorized","message":…}}`；有效 → `{ user: { username, displayName, role } }`；封禁用户按 §4.1 也回 401。api-key 路径下 user 行用共享 Kysely 查 `user` 表（表类型以局部 `AuthUserRow` 断言——账号表 schema 归 better-auth 管，不进全局 Kysely Database 类型）。
- 契约英文错误体符合 §7（`HttpException` 直接以对象为 body，Nest 不再包 statusCode/message）。

---

## 5. CI 接线清单（需要主线完成）

1. **jest ESM 接线（必须，否则 CI 全部 suite 挂在 import）**：Nest 12、kysely 0.29.9、better-auth 全是 ESM-only；jest 30 需 **Node ≥ 24.9 + `NODE_OPTIONS=--experimental-vm-modules`** 才能原生 require(esm)。改 `.github/workflows/ci.yml`：
   - `setup-node` 的 `node-version: 22` → `24`（22 上即使加 flag 也缺 `vm.SourceTextModule#hasAsyncGraph`，不可用）；
   - test 步骤加 env：`NODE_OPTIONS: --experimental-vm-modules`。
   - 依据：jest 报错信息原文 "Use Node v24.9+ where Jest supports require(esm) natively"；本地 node 24.22.3 + flag 实测 4 个 suite 全绿。
2. **账号表**：无需新步骤——`test/auth.e2e-spec.ts` beforeAll 的 `ensureAuthTables`（`getMigrations().runMigrations()`，幂等）会在 CI DATABASE_URL 上自动建表。可选：如主线想要独立步骤，用 §3.1 同一函数写个 globalSetup，不要用 dlx CLI（§3.2 的版本错位）。
3. **api-key 插件（解锁设计 §5.1 正式凭证形态）**：`pnpm add @better-auth/api-key`（最新 1.7.9）。装完自动生效：api-key 测试用例点亮；`mintToken` 落入 createApiKey 分支（`neom_` 前缀）；此时可删 `login.controller.ts` 里 `[RG-P0] fallback` 的 session-token 分支。若想彻底关掉 session-token 作为 Bearer 的能力，`auth.ts` 里 bearer() 只在插件缺失分支注册，装包后自动消失。
4. **（可选，非阻塞）** better-auth 的 rate limit（§8.1 login 10/10min/IP）后续在 `createAuth` 里开 `rateLimit` 配置；本次未启用以保持 spike 最小面。

## 6. 遗留问题 / 后续任务

- `@better-auth/api-key` 未安装（§5.3）；在其落地前，`/-/v1/login` 的 token 是 session token（形态不是 `neom_<40hex>`，且语义与 §5.1「不用 session 做数据面」不符——**上线前必须装包**）。
- `createRequire(__filename)` 探测 api-key 插件意味着插件经真实 Node require(esm) 加载，与其余 better-auth（jest registry 内）不同 module universe——纯对象插件注入实测无碍（未安装故未实测组合），装包后跑一次全量确认。
- `banned`/`role` 目前是纯字段（input:false），封禁流程（admin 置位）属 RG-3；better-auth `admin()` 插件自带 ban 语义，R-P1 实装时可评估替换手写字段。
- §8.1 的 login/sign-up 限流未配（见 §5.4）。
- Kysely 默认 casing=camel → 账号表列名是 camelCase（`displayName`/`emailVerified`…），与 §6.1 的领域表 snake_case 计划不一致；better-auth 表自管，如需统一可在 `database.casing: 'snake'` 一次切换（需重建账号表）。
- GitHub OAuth 回调链路未实测（无凭据）；`basePath` 保持默认 `/api/auth`，`app.use` 前缀挂载与其兼容。

## 7. 文件清单（本任务新增/修改）

```
src/modules/auth/auth.ts          # createAuth + AUTH 符号 + api-key 插件探测
src/modules/auth/mount.ts         # mountBetterAuth（main.ts 与 e2e 共用）
src/modules/auth/login.controller.ts
src/modules/auth/whoami.controller.ts
src/modules/auth/auth.module.ts   # AUTH provider + controllers
src/main.ts                       # [AUTH-MOUNT] 区块落实现
auth.ts                           # @better-auth/cli 入口（根）
test/auth.e2e-spec.ts             # 15 用例（附录 A 后全数运行）
test/auth-tables.ts               # ensureAuthTables（CI 建表机制）
README.md                         # 追加「版本矩阵」一节
.env                              # 本地（gitignore 内，= .env.example 内容）
plan/reports/RG-P0-auth.md        # 本报告
```

## 附录 A · 2026-12-07 收尾（主线接线后）

主线已按 §5 完成 CI 接线（`pnpm add @better-auth/api-key`、test script 包 `cross-env NODE_OPTIONS=--experimental-vm-modules`、ci.yml node 22→24 + job 级 NODE_OPTIONS）。本次收尾：

**api-key 插件转正（§2/§4 的 ⚠️ 全部消除）**

- `@better-auth/api-key@1.7.29`（与 better-auth 核心同版本）已装。`auth.ts` 改为静态 `import { apiKey } from '@better-auth/api-key'` 无条件注册：`apiKey({ defaultPrefix: 'neom_', defaultKeyLength: 40 })`；`bearer()` 插件与运行时探测机器（`loadApiKeyPlugin`/createRequire）整体删除。
- login/whoami 控制器的 session-token fallback 分支删除；改用插件推断的**类型化端点**：`auth.api.createApiKey` / `auth.api.verifyApiKey`。注意：把 plugins 数组提出来加 `BetterAuthPlugin[]` 注解会抹掉字面量类型、`auth.api` 退化成只剩 `/ok`——插件数组必须内联在 `betterAuth({...})` 里。
- **键格式实测**：`neom_` + 40 位 `[a-zA-Z0-9]`（`generateRandomString(length, 'a-z', 'A-Z')`）——**不是设计 §5.1 写的 40hex**；协议文档措辞应改为「`neom_` + 40 位字母数字」。长度经 `defaultKeyLength: 40` 对齐设计。
- **文档 vs 代码差异（新增）**：`verifyApiKey` 成功结果的 owner 字段是 **`referenceId`**（1.7.29 起 userId/organizationId 合一字段，默认即 userId）；docs/plugins/api-key 页仍写 `key.userId`。
- e2e 变化（15 用例全跑，无 skip）：`neom_` 前缀断言（`/^neom_[a-zA-Z0-9]{40}$/` + `expiresAt: null`）；正式 api-key 用例三件——`auth.api.createApiKey` → whoami 200、未知 `neom_` key → 401、**session token 打 whoami → 401**（验证 §5.1「session 不做数据面」）。

**验收（独立容器 rg-auth-pg:54330，测完已 `docker rm -f`）**：`pnpm lint typecheck test build` 全绿；`pnpm test` 4 suites / **25 passed, 0 skipped**。

**Q&A：node 22→24（≥24.9）是 jest 专属，还是生产运行时也要求？**

**jest 专属。生产运行时只需 Node ≥ 22.12**（更准确说 ≥22.12 的原生 `require(esm)`），`node dist/main.js` 在 node:22-alpine 上可以跑，**docs/registry-design.md §12 的基础镜像不必升 24**。依据：

1. **实测（决定性）**：node **v22.23.5**（mise node@22）运行编译产物 `dist/main.js` 全链路通过——启动成功、`/-/whoami` 无 token 401、`/api/auth/ok` 200、sign-up 200、`/-/v1/login` 返回 `neom_`+40 键、持 key 调 whoami 200。生产 CJS 产物加载 ESM-only 依赖（better-auth/kysely/@nestjs/*）走的是 Node 原生 `require(esm)`，该能力自 **Node 22.12** 起可用（23.0 默认开启并回移到 22.12），22.23.5 ≥ 22.12 满足。
2. **engines 依据**：依赖里最严格的是 kysely `>=22.0.0`；`@nestjs/core >=20`、`pg >=16`；better-auth / @better-auth/api-key 未声明 engines。本仓 `engines: ">=22"` 不变即可（建议在部署文档把下限写死为 **22.12**，防止基础镜像意外回退到 22.11 之前的版本）。
3. **为什么 jest 要 24.9**：jest 30 的 CJS runtime 在自己沙箱里 require `.mjs`，走的是 `vm.SourceTextModule` 的同步求值路径，能力探测为 `SourceTextModule.prototype.hasAsyncGraph === 'function'`——该 API **Node 24.9 才有**（22.x 加 `--experimental-vm-modules` 也没有），所以 jest 报错原文写 "Use Node v24.9+"。这条约束只存在于 jest 进程，与 `node dist/main.js` / `tsx` 无关。

**结论**：§12 的 `node:22-alpine` 保留；CI（ci.yml）保持 node 24 是给 jest 用的，两者互不冲突。
