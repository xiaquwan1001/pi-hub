# 协议契约（packages/protocol，已并入 server）

pi-hub 的**协议契约目录**，位于 `pi-hub-server/packages/protocol/`（maintenance-slim-r2 T6 / D5：
协议已并入 server，不再独立成仓/成 npm 包；旧仓归档与 npm deprecate 待人工）：
`endpoints.json`（端点 / SSE 事件 / 错误码 / 字段 schema 的单一真源）+ 零依赖 Node 消费入口 + 共享夹具 + 生成器。
`import` 时从同目录读 `endpoints.json`，契约改一处，消费方自动跟到。

当前契约（计数随契约变动，**以 `endpoints.json` 为准**；套件容器仓 `tools/readme-counts.mjs --check` 校验）：

<!-- BEGIN generated:protocol-counts -->
契约计数（以 `endpoints.json` 为准）：**95 个端点、40 个 SSE 事件、150 个错误码**，`protocolVersion = 1`。
<!-- END generated:protocol-counts -->
目录里还有 `fixtures/`：契约里每条事件 / 每个错误码 / 每个声明了字段面的端点的**共享负载样本**，
三端单测直接喂它，不用各自编假帧。

## 消费方式（同仓 Node）

本目录是 `pi-hub-server` 仓内的协议真源，**不再有独立 npm 包/依赖声明**；`package.json` 仅保留
`private: true` 的元数据（`name: "@pi-hub/protocol"` 与 `version` 供生成器与客户端 `protocol.lock.json` 对拍作契约谱系标识）。
服务端运行时由 `src/protocol.mjs` 持有常量副本（协议门对齐），不读这里的 JSON；同仓工具/测试直接按路径取：

```js
// pi-hub-server 仓内（按相对路径 import，不再有独立包名）
import {
  PROTOCOL_VERSION, contract, endpoints, endpointsByClient, endpoint,
  endpointPath, events, eventTypes, errors, errorCodes, validate, ENDPOINTS_BY_ID,
} from "./packages/protocol/index.mjs";

PROTOCOL_VERSION;                                  // 1（= /v1/health 回的 protocolVersion）
endpointPath("session-model", { id: "abc" });      // "/v1/sessions/abc/model"
endpointPath("session-model", {});                 // throw RangeError：缺占位参数 id
endpointsByClient("android");                      // android 面声明会调的端点
const { ok, fail } = validate();                   // 契约自检，不抛
```

- 不用 `npm install` 独立协议包（不再发布）；CI 里直接从本仓路径运行夹具与生成器。
- 原始 JSON 真源 = `packages/protocol/endpoints.json`。
- 参数值会做 `encodeURIComponent`；占位符缺参 / 多余参数 / 未知 id 都是 `RangeError` 且消息带名字。
- `contract` 深冻结；`ENDPOINTS_BY_ID` 是冻结 `Map`；契约文件缺失或非法 JSON 时加载即抛（消息带绝对路径）。

## 浏览器端 / 安卓端生成物

本目录是 **Node 侧**（用 `node:fs` 读盘），不能直接进浏览器。浏览器/打包器与安卓改用生成物（由本目录生成器 `bin/gen.mjs` 生成，**勿手改**）：

- `packages/web/protocol.generated.js`（随附网页，纯 ESM、无 `node:` import）：
  `PROTOCOL_VERSION` / `CONNECTION` / `SHARED` / `EVENT_TYPES` / `ERROR_CODES` / `EVENT_FIELDS` / `ENDPOINT_FIELDS` / `ENDPOINTS`。
- 安卓 `pi-hub-android/app/src/main/java/dev/pi/hub/ProtocolGenerated.kt`（`object ProtocolGenerated`，含
  `Shared` / `ProtoField` / `EndpointFields` / `EVENT_FIELDS` / `ENDPOINT_FIELDS` / `ENDPOINT_PATHS`）+ 夹具快照
  `app/src/test/resources/protocol-fixtures.json`。
- A4 并行承接（显式，未切换默认）：`gen.mjs --write|--check --protocol-verifier` 把 KT/夹具写到
  `pi-hub-android/protocol-verifier/src/{main/kotlin/dev/pi/hub/ProtocolGenerated.kt,test/resources/protocol-fixtures.json}`，
  锁仍在安卓仓根 `protocol.lock.json`；同一契约新旧 KT/夹具与 web 产物逐字节一致。
- 两者与契约的一致性由 `node packages/protocol/bin/gen.mjs --check` 逐字节核对
  （0=同步 / 1=漂移 / 77=侧仓缺席）。服务端 `scripts/gen-protocol.mjs` 只是转发壳。

## 字段 schema（dispatch-r14 P-SCHEMA / dispatch-r15 P-PROTO）

契约除了名字还声明字段形状：`endpoints.json` 的 `events[].fields`（当前 40 条事件全部声明，`data` 负载字段表，必须含 `type:string`）
与 `endpoints[].request|response.fields`（当前 22 条端点：`health` / `settings-*` / `models` / `commands` / `subagents` / `subagent-steer` /
`session-*` / `files` / `workspace` / `workspaces*` / `session-bridge-answer` 等；计数与名单以 `endpoints.json` 为准）。

- 方向语义：`response.fields` = 成功响应的 JSON body 顶层字段面（非 JSON 响应不声明 —— `files` 的响应是二进制流，
  所以它只有 `request`）；`request.fields` = 请求入参（POST = JSON body；GET/HEAD = 查询参数，线上均为 `string`）。
- 透传/动态结构用开放对象（`object` 不带 `fields`）：`session-entries.entries[]`、`subagents.states`、
  `models[].cost`、`session-history.messages[].usage`。条件出现的字段标 `required:false`。
- 字段描述项：`{ name, type, required?, nullable?, items?, fields? }`（缺省 `required=true` / `nullable=false`）。
- `type` ∈ `string | number | integer | boolean | object | array | any`；`object` 带 `fields` 时递归核对，
  `array` 带 `items` 时核对元素。判定实现只有一份：`bin/schema.mjs`（生成器 / 夹具测试 / 服务端 `check-protocol.mjs` 共用）。
- 生成物：web `EVENT_FIELDS` / `ENDPOINT_FIELDS`；安卓 `ProtoField` / `EndpointFields` + `EVENT_FIELDS` / `ENDPOINT_FIELDS`。
  与契约一致性由 `node packages/protocol/bin/gen.mjs --check` 逐字节核对；`pi-hub-server/scripts/check-protocol.mjs` 另核结构与漂移。
- 契约 diff（`bin/diff.mjs`）：字段路径新增 = 只增；同路径 `type`/`required`/`nullable` 改了或字段/整段 schema
  被删 = 破坏（`protocolVersion` 必须 +1）。

## 跨端共享常量与 i18n 公共键（client-audit 02 R2）

- **共享常量**：`endpoints.json#shared` 是两端同口径业务常量的单一真源（值域由 `bin/schema.mjs#validateSharedConstants` 校验）：
  `image.maxEdge=1568` / `image.quality=82`；`attachments.max=5` / `maxImages=4` / `maxBytes=32MiB`；
  `search.backfill.{maxPages:5,maxRows:400,zeroStreak:2,pageSize:100,debounceMs:250}`；`workspace.tierDays=[7,30]`；
  `sessionSearch.{minQuery:2,maxQuery:200,limit:20,limitMax:50,snippetRadius:40,snippetMax:140,maxSnippets:3,maxFilesPerRequest:200,maxBytesPerRequest:33554432,maxFileBytes:67108864,ratePerMinute:30,schemaVersion:1}`。
  生成器把它落到 web `SHARED` 与安卓 `ProtocolGenerated.Shared`，两端业务模块只引用生成常量，不再各自写死数字。
  `node packages/protocol/bin/gen.mjs --check` 守漂移；`--selftest` 是正/阴控（篡改契约或生成物里的共享常量必红、缺常量 rc=2；
  另含 `--protocol-verifier` 新旧逐字节、只改夹具正文/错锁/缺件必红等反例）。
- **i18n 公共键目录**：`fixtures/i18n/common.zh-CN.json` / `common.en.json` 收两端同名同值且语义相同的公共键
  （当前 183 键；`subagent.badge` / `subagent.back` 等 UI 适配差异键留在各端本地）。两端键表必须包含这些键且与真源逐字一致：
  `node packages/protocol/bin/check-i18n-common.mjs --check`（`--selftest` 注入坏样本：改值/缺键必红）；服务端 `scripts/gate.sh --fast` 已接入。

## 夹具（`fixtures/`）

```
fixtures/sse/<event-type>.json    {"frame":"event"|"live"|"gap","event":"message"|"", "data":{...}}
fixtures/errors/<code>.json       {"http":409,"body":{"error":"...","code":"<code>"}}
fixtures/connection/<name>.json   {"frame":"live"|"gap"|"comment","data":{...},"why":"..."}
fixtures/endpoints/<id>.json      {"why":"...","request":{...},"response":{...}}（声明了哪侧就有哪侧）
```

- 覆盖口径：契约 `events[]` 里 `clients` 非空的每一条、`errors[]` 的每一条、声明了 `request`/`response` 字段面的端点每一条
  都必须有样本（缺=FAIL、多=FAIL）。
- 字段对照：每条事件样本的 `data` / 端点样本的 `request`·`response` 逐字段对照契约字段 schema
  （必填/类型/nullable/未声明键，见上节）。
- 校验：`node packages/protocol/fixtures.test.mjs [--fixtures <dir>] [--contract <json>]`（0=全绿 / 1=有红），
  `--selftest` 跑阴控（坏样本必红）。
- `frame`：普通 data 事件 = `event`（`event:"message"`）；边界帧 = 契约 `resume.boundaryFrame`；
  缺口帧 = `replay.gapFrame`；`connection/comment-ping.json` 的 `frame:"comment"` 是 `: ping` 注释帧（无 data）。

## 版本与弃用

元数据版本（`package.json#version`）与协议版本（`protocolVersion`）是两件事：后者只在**破坏性**变更时 +1，只增字段不算。
端点/事件的 `status` 取 `stable` / `legacy` / `internal`（错误码无 `internal`），`legacy` = 保留但新客户端不要用。
完整口径见 [PROTOCOL.md](../../docs/PROTOCOL.md)「版本与弃用策略」，
逐代矩阵见 [PROTOCOL-COMPAT.md](../../docs/PROTOCOL-COMPAT.md)。

门禁（在 `pi-hub-server` 仓根跑）：

```bash
node packages/protocol/test.mjs                    # 契约静态合法性 + 元数据形状 + 夹具
node packages/protocol/fixtures.test.mjs --selftest # 夹具覆盖/字段 schema（含坏样本阴控）
node packages/protocol/bin/gen.mjs --check         # 生成物 + 两份 protocol.lock.json 逐字节同步
node packages/protocol/bin/gen.mjs --selftest      # 共享常量正/阴控（篡改/缺键必红）
node packages/protocol/bin/check-i18n-common.mjs --check     # i18n 公共键目录 ↔ 两端键表逐字一致
node packages/protocol/bin/check-i18n-common.mjs --selftest  # i18n 公共键阴控（改值/缺键必红）
node packages/protocol/diff.test.mjs               # 契约 diff 规则（只增/破坏）
node scripts/check-protocol.mjs --root .. --strict --selftest   # 三方消费对照
node scripts/check-compat.mjs                      # 兼容矩阵 C1..C10（+ --selftest）
```

## 并入 server 后的形态（非独立发布包）

- 不再有独立 npm 协议包：`package.json` 是 `private: true` 元数据（`name: "@pi-hub/protocol"`，无 `publishConfig` / `bin` / `exports` / `files`），
  旧独立协议仓归档与 npm deprecate 待人工。
- 随 `pi-hub-server` 包一起发布在 `packages/protocol/`（server `package.json#files` 含 `packages/protocol`）。
- 生成器默认落点按目录位置推：协议在 `<server>/packages/protocol` 时，web 落 `<server>/packages/web/`、安卓落 `<suite>/pi-hub-android/`；
  显式 `--web-out` / `--android <dir>` 可指定，缺席的侧报 SKIP（77），不是假绿。
- 客户端 vendoring：各客户端仓的 `protocol.lock.json`（`packageVersion` / `protocolVersion` / `contractSha256`），
  与生成物一起由 `--write` 写出、`--check` 逐字节核对；`package` 字段 = `"@pi-hub/protocol"`（中性契约谱系标识）。

## 许可

MIT（与套件其它包一致）。契约与文档随服务端仓一同维护。
