# decouple-r4 评估：web 独立发布 + protocol 独立版本化包（先评估，未大改）

日期：2026-12-13 · 仓：`/home/xuqianhui/pi-hub-suite/pi-hub` · 边界：本目录只放结论与判据，不改
`src/` / `web/` / `protocol/` 的实现。相关既有实现：`decouple-r1/r2/r3`、`docs/WEB-SURFACE.md`、
`docs/PROTOCOL-COMPAT.md`、`scripts/check-decouple.mjs`、`scripts/gen-protocol.mjs`。

## 0 结论（先看这三行）

1. **web 面的解耦已经在代码层完成，缺的是「发」**：服务端不认资产名、`PI_HUB_WEB=off` 可整面下线、
   `web/package.json` 已声明独立包 `pi-hub-web@0.34.1`；但 `npm view pi-hub-web` = **404**，CI 只
   `npm pack` 根包。⇒ 独立发布边界成立，判据补「产物级」而不是「源码级」。
2. **protocol 目前是「仓内目录」不是「独立包」**：`protocol/package.json` 存在（`pi-hub-protocol@1.0.0`），
   但 `npm view pi-hub-protocol` = **404**，根包 `dependencies` 里没有它，服务端运行时**不读**契约
   （`src/protocol.mjs` 是常量副本，由门禁对齐）。⇒ 「独立版本化包」是包装 + 生成链迁移问题，不是运行时改造。
3. **破坏性变更判据已有文档口径，缺机检**：`docs/PROTOCOL-COMPAT.md` 定义了「只增不算破坏、删/改算」，
   靠人读矩阵；建议补 `protocol/diff.mjs` 对比上一发布契约，把「加行/升 protocolVersion」变成门禁。

## 1 现状实测（每个数字可回查）

| 事实 | 读数 | 命令 |
|---|---|---|
| 根包已发 | `pi-hub-server@0.34.1` | `npm view pi-hub-server version` |
| web 包未发 | `pi-hub-web` E404 | `npm view pi-hub-web version` |
| 协议包未发 | `pi-hub-protocol` E404 | `npm view pi-hub-protocol version` |
| 根包运行时不依赖契约目录 | `src/protocol.mjs` 自述「npm 包里的 `protocol/` 是给使用方/工具看的，服务端运行时不依赖它存在」 | `read src/protocol.mjs:1-20` |
| 契约消费只在门/工具 | `rg 'protocol/index.mjs' src scripts test web bin` → 仅 `scripts/gen-protocol.mjs` 注释与生成物注释 | 同左 |
| CI 只打根包 | `.github/workflows/ci.yml` 的 `pack` job 只有 `npm pack` + Release 附件；无 `web/`、`protocol/` 发布步骤 | `cat .github/workflows/ci.yml` |
| web 独立包声明 | `web/package.json`：`name=pi-hub-web`、`files:["dist/"]`、`piHub:{protocolVersion:1, serverMin:"0.32.0"}` | `cat web/package.json` |
| 协议包声明 | `protocol/package.json`：`name=pi-hub-protocol`、`version=1.0.0`、`files` 含 `index.mjs/endpoints.json/fixtures`、`exports` 已映射 | `cat protocol/package.json` |
| 生成链是跨仓硬编 | `scripts/gen-protocol.mjs` 默认输出到 `../pi-hub-android/...`（`ANDROID` 由仓根同级推出），`--check` 缺席安卓仓返回 77 | `read scripts/gen-protocol.mjs:25-55` |
| 夹具规模 | `protocol/fixtures/**` 共 131 个文件 | `find protocol/fixtures -type f \| wc -l` |
| web 源体量 | `web/*.js` 合计 7,811 行（入口 `app.js` 已拆模块） | `wc -l web/*.js` |

现状不是「没解耦」，而是**解耦停在仓内**：三件产物（web 静态面 / 契约包 / 服务端）版本号一致
（`0.34.1` / `1` / `0.34.1`），发版仍是一次性整仓。

## 2 ① web 静态面与 hub 进程：独立发布边界与判据

### 2.1 已经成立的边界（不要再改）

- 服务端是「目录子树 + 扩展名白名单 + 哑托管」，不认文件名；`PI_HUB_WEB=off` 时静态面与 `/v1/web/*`
  全 404，`/v1/health` 仍 200（`scripts/check-decouple.mjs` D1–D3 机检）。
- 静态 root 优先级 `PI_HUB_WEB_ROOT` > `web/dist` > `web`；`web/dist` 是自包含产物（`dist/.build.json`
  记录逐文件 sha256，无时间戳，可重复构建）。
- `web/scripts/build.mjs --check` 可判定「产物与源码是否一致」；`web/package.json` 只发 `dist/`。

### 2.2 独立发布的判据（产物级，新增）

| 判据 | 口径 | 现在 | 目标 |
|---|---|---|---|
| W1 产物可重复 | 同一源码两次 `node web/scripts/build.mjs` 逐字节相同 | 已有 `test/web-build.mjs` | 保持 |
| W2 产物自包含 | `dist/` 不出现 `../src`、`node:` import；`dist/.build.json` 文件清单 = 实际文件集合 | `test/web-modules.mjs` 检查源目录，不检查 `dist` | 加 `dist` 同口径断言 |
| W3 版本可独立回滚 | `pi-hub-web@X` + `pi-hub-server@Y`（Y 满足 `piHub.serverMin`）可服务；只换 web root 不动 hub | 手工（`docs/WEB-SURFACE.md` §4b） | 列为发布 step，不新增运行时 |
| W4 兼容声明可机检 | `web/package.json#piHub.protocolVersion` = 生成物 `PROTOCOL_VERSION`；`serverMin` ≤ 根包 `version` | `test/protocol.mjs` 只比版本矩阵，不比 `serverMin` | 加一条断言 |
| W5 纯 API 部署 | `PI_HUB_WEB=off` 下五条 404 + health 200 | D3 已机检 | 保持 |
| W6 发布载体 | GitHub Release 附件 `pi-hub-web-<ver>.tgz`（+ 可选 npm `pi-hub-web`） | 无 | CI `pack` job 增一步 `npm pack web/` 并附 Release |

**边界裁定**：web 与服务端**只共享协议版本号**，不共享进程、不共享发布流水线。
web 可以单独发、单独回滚；服务端升级不得要求 web 同版本，只要求 `protocolVersion` 兼容。
`serverMin` 是「旧 hub 缺端点」的兜底声明，不是同发约束。

### 2.3 仍缺的一步（最小改动）

- CI `pack` job 追加：`npm pack ./web`（产物 `pi-hub-web-<ver>.tgz`）并上传 Release；
  npm 发布仍走人工 `npm-pub`（与根包同口径，不把 token 进 CI）。
- `docs/WEB-SURFACE.md` 补一句「web 包版本 = `web/package.json`，与根包 version 不必相同；
  同版本只是本仓发版习惯」。

## 3 ② `protocol/` 升为独立版本化包 + 客户端 vendoring

### 3.1 现状拆解

- 契约真源 = `protocol/endpoints.json`；Node 消费入口 = `protocol/index.mjs`；夹具 = `protocol/fixtures/**`。
- 服务端**不 import** 契约（常量副本 + 门禁对齐），所以「协议包独立」不会改变服务端运行形态，
  只会改变**门的取数来源**与**客户端的 vendoring 来源**。
- 生成物三件：`web/protocol.generated.js`、`pi-hub-android/.../ProtocolGenerated.kt`、
  `pi-hub-android/app/src/test/resources/protocol-fixtures.json`，由 `scripts/gen-protocol.mjs --write`
  从仓内契约生成，`--check` 逐字节比对。
- 生成器住在 hub 仓、默认写安卓仓（跨仓路径硬编），这是「客户端 vendoring 跟着走」的最大摩擦。

### 3.2 推荐路线（A：单仓多包，先发协议包）

1. **发布** `pi-hub-protocol@1.x`：tag CI 里 `npm pack ./protocol` 并附 Release；npm 人工发布。
   `files` 已含 `index.mjs/endpoints.json/README.md/fixtures`，无需改包内容。
2. **服务端声明依赖但不改运行时**：根 `package.json` 增 `"pi-hub-protocol": "^1.0.0"`（dev/发布锁版本），
   `scripts/check-protocol.mjs` / `gen-protocol.mjs` 优先从**已安装包**取 `endpoints.json`，回落到
   `./protocol/`。这样「契约来源」从「仓内目录」变成「包」，而 `src/` 一行不改。
3. **生成器搬家**：把 `scripts/gen-protocol.mjs` 的主体移进 `protocol/bin/gen.mjs`（包内入口
   `pi-hub-protocol/gen`），hub 仓保留 ≤30 行薄壳（与 `scripts/build-web.mjs` 同一先例）。
   好处：web 仓 / 安卓仓可以只装协议包就跑生成，不再需要 hub 仓路径。
   代价：安卓仓当前是「同级目录」关系；生成器需新增 `--android <dir>`（已有 `--kotlin-out` /
   `--fixtures-out`，本质只需文档化这两个参数）。
4. **客户端 vendoring 记录**：两客户端各放 `protocol.lock.json`：
   ```json
   {"package":"pi-hub-protocol","packageVersion":"1.0.0","protocolVersion":1,
    "contractSha256":"<sha256 endpoints.json>"}
   ```
   `--check` 除逐字节比产物外，再比 lock 与生成物头部的 sha256/版本；升级 = 改 lock + 重生成，
   一次 diff 可审。
5. **版本双轨不变**：包 semver（1.x，加字段可 minor）与 `protocolVersion`（破坏性才 +1）是两件事；
   `docs/PROTOCOL-COMPAT.md` 的矩阵行继续以 `protocolVersion` 为主键。

### 3.3 路线 B（不推荐，仅记录）

拆独立仓 `pi-hub-protocol`：能彻底切断跨仓路径，但契约与 `src/` 常量、三端生成物在同一 PR 里改的
便利会消失，需子模块/CI checkout 两仓。当前规模（131 夹具、73 端点）不值得。

### 3.4 迁移步序（评估后执行，不在本轮）

1. `protocol/package.json` 增 `bin`/`exports["./gen"]`；生成器主体搬入，hub 薄壳改转发。
2. `check-protocol.mjs` 加「包优先、目录回落」，打印实际取数来源（`source=package|dir`）。
3. CI tag job 增 `npm pack ./protocol`，Release 附件；`docs/PROTOCOL-COMPAT.md` 补发布载体行。
4. 客户端加 `protocol.lock.json` + 门禁；先 web（同仓），后安卓（跨仓参数文档化）。

## 4 ③ 破坏性变更的兼容判据（文档已有，补机检）

### 4.1 现行口径（`docs/PROTOCOL-COMPAT.md`，保留不改）

- **不算破坏**：只增字段、只增事件 `type`、只增错误码、新增端点。
- **算破坏**（必须 `protocolVersion` +1 且矩阵加行）：删/改端点路径或方法、删/改事件 `type`、
  删/改错误码 `code`、改帧必要字段语义（`seq` 单调、`live` 边界）、改 `connection` 已发布数值语义。
- 客户端只认 `/v1/health.protocolVersion`，不认产品版本号；`stable/legacy/internal` 状态管弃用周期。

### 4.2 建议的机检（`protocol/diff.mjs <old.json> <new.json>`）

| 输出 | 判据 | 退出码 |
|---|---|---|
| additive | 端点/事件/错误码只增；`connection` 数值不变；`protocolVersion` 不变或 +1 | 0 |
| breaking | 任一项删/改；或 `protocolVersion` 未递增 | 1 |
| unknown | 契约读不到/JSON 坏 | 2 |

CI 里「old」取上一发布 tag 的 `protocol/endpoints.json`（`git show <tag>:protocol/endpoints.json`），
「new」取 HEAD。这样「改了契约忘了升版本/加矩阵行」在 PR 就红，而不是等三端联调。
矩阵行本身仍由 `test/protocol.mjs` 钉版本号（已有）。

### 4.3 客户端兼容的机检（已有，补一条窗口）

- web：生成物 `PROTOCOL_VERSION` 与 `/v1/health.protocolVersion` 在 `test/protocol.mjs` 的矩阵口径内。
- 安卓：`ProtocolGenerated.VERSION` 同上；`TlsTrust`/健康探测路径不读产品版本。
- **新增**：`test/protocol.mjs` 断言 `web/package.json#piHub.protocolVersion == 矩阵当前行`，
  防止「web 包声明了旧的兼容代」。

## 5 本轮不做 / 风险

- 不动 `src/`、`web/`、`protocol/` 实现；不发布任何包；不改 CI。
- 风险：npm 包名 `pi-hub-web` / `pi-hub-protocol` 未占位（当前 404）——真正发布前先确认归属；
  若被占，改名 `@xiaquwan1001/...` 或 `pi-hub-protocol-contract`，matrix 与 `files` 同步改。
- 风险：生成器搬家后安卓仓多一个「装包」前提；用 `--check` 的 77（安卓缺席）语义保持不变，避免假绿。

## 6 复核命令（全部只读）

```bash
cd /home/xuqianhui/pi-hub-suite/pi-hub
npm view pi-hub-web version; npm view pi-hub-protocol version      # 期望 404（现状）
node -e 'const p=require("./package.json");console.log(p.dependencies)'   # 无 pi-hub-protocol（现状）
node scripts/check-protocol.mjs --root ..                          # 契约↔服务端↔三端
node scripts/gen-protocol.mjs --check                              # 生成物漂移（0/1/77）
node scripts/check-decouple.mjs                                    # D1–D5
node web/scripts/build.mjs --check                                 # web 产物可重复
```
