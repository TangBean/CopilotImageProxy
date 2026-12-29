# Copilot Image Proxy 2.0

在 Codex 与 `@jeffreycao/copilot-api` 之间压缩 Responses 请求里的图片，并统一启动、停止两者。适用于长任务反复携带 Blender 截图、渲染图和纹理图的情况。当前支持 Windows。

```text
Codex → 图片代理 127.0.0.1:4142 → 受管 copilot-api 127.0.0.1:4141 → GitHub Copilot
```

每次实际启动新实例时，启动器在线查询官方包的 `latest`，通过 npm 缓存准备该版本，再执行其 `package.json` 声明的 CLI 入口。**不修改官方包或 npx 缓存中的代码；不会在每个推理请求到来时更新版本。** 查询失败会报错，不会静默退回旧版。

## 安装与前台运行

代理本身要求 Node.js 22.16 或更新版本。启动时使用的 Node.js 还需满足上游最新版的版本要求，可运行 `npm view @jeffreycao/copilot-api@latest engines.node` 查看。构建使用 npm 和 Windows 自带的 .NET Framework C# 编译器。首次启动自动构建本项目的 Job supervisor，后续复用构建缓存。

```powershell
Set-Location 'D:\Codes\Github\CopilotImageProxy'
npm ci
npm start
```

`npm start` 或无参数启动等价于向官方 CLI 传入 `start --proxy-env`。它同时启动图片代理与 copilot-api，前台保留标准输入输出，便于完成认证；`Ctrl+C` 停止整套服务。

需要直接使用命令名时，在本项目执行一次 `npm link`，之后可运行：

```powershell
copilot-image-proxy
copilot-image-proxy -- --help
copilot-image-proxy -- auth
copilot-image-proxy -- start --proxy-env --host 127.0.0.1 --port 4143
```

未安装命令名时，等价入口为：

```powershell
node 'D:\Codes\Github\CopilotImageProxy\src\index.mjs' -- start --proxy-env
node 'D:\Codes\Github\CopilotImageProxy\src\index.mjs' --config '.\config.json' -- start --proxy-env
```

`--` 之后是原 copilot-api 的参数列表。启动器保留参数值、顺序、调用者工作目录和用户环境，通过 `shell: false` 执行官方 CLI。`auth`、`debug`、`mcp`、官方帮助等非服务器命令继承标准输入输出及退出码，**不会额外启动 4142**。本项目自身的简短帮助用 `--proxy-help`。

只有 `start` 进入代理托管模式。上游 `--host` / `--port` 仍交给原 CLI，并用于派生代理实际连接的地址；例如上述 `--port 4143` 改变的是上游端口，图片代理仍按自己的配置监听 4142。

## 后台运行与生命周期

先在前台完成需要交互的认证，再使用后台脚本：

```powershell
& 'D:\Codes\Github\CopilotImageProxy\scripts\start.ps1' -CopilotArgs @('start', '--proxy-env')
& 'D:\Codes\Github\CopilotImageProxy\scripts\stop.ps1'
```

也可指定其他配置文件。`-Config` 和 CLI 的 `--config` 都接受绝对路径，相对路径按**调用者当前目录**解析：

```powershell
& 'D:\Codes\Github\CopilotImageProxy\scripts\start.ps1' -Config '.\proxy-config.json' -CopilotArgs @('start', '--proxy-env', '--port', '4143')
```

后台启动使用隐藏进程，日志位于项目 `.run` 目录；不创建开机任务。重复启动会核验已记录的运行身份及配置、参数和启动上下文，发生变化时要求先停止再启动。后台脚本只接受受管的 `start`，其他命令使用前台 CLI。

Windows Job Object 绑定本次启动的代理及其 npm/copilot 子孙。正常停止先尝试关闭 HTTP 请求，再由 supervisor 回收整组；关闭终端、硬杀启动器、代理或 supervisor 也会触发回收。**没有自动重启或自动重放推理请求。** 外部进程占用前端或上游端口时启动失败，不会接管或杀掉该进程。

停止脚本先验证 supervisor 的 PID、启动时间和可执行文件路径，再使用认证控制管道；失联时只终止已验证且持有 handle 的 supervisor。`.run/service.json` 包含运行身份与本地控制令牌，不应作为公开报告。详细流程和限制见 [受管启动说明](docs/managed-launcher.md)。

健康检查：

```powershell
Invoke-RestMethod 'http://127.0.0.1:4142/healthz'
```

返回包含 `service`、`status`、`pid` 和 `version: 2.0.0`。受管启动会先确认上游监听属于本次 Job 且有 HTTP 响应；健康检查仍不代表账号、所选模型或真实推理已验收。

## 配置

默认读取项目根目录的 `config.json`，修改后重启。文件可只覆盖部分字段：

```json
{
  "host": "127.0.0.1",
  "port": 4142,
  "upstream": "http://127.0.0.1:4141",
  "maxEdge": 1280,
  "jpegQuality": 80,
  "maxOutputMiB": 24,
  "maxInputMiB": 128,
  "cacheMiB": 64,
  "imageConcurrency": 2,
  "connectTimeoutMs": 10000,
  "upstreamStartupTimeoutMs": 180000,
  "maxImageQueueMiB": 256,
  "logLevel": "info",
  "sessionIndexPath": null,
  "sqliteDbPath": null,
  "usageTimezone": "+08:00"
}
```

| 字段 | 含义 |
| --- | --- |
| `host` / `port` | 图片代理前端的监听地址与端口；地址限本机回环。与上游 CLI 的同名参数分别生效。 |
| `upstream` | 保留的底层 HTTP 代理配置字段；受管 `start` 会用原 CLI 的实际监听设置覆盖它。 |
| `maxEdge` / `jpegQuality` | 静态图最长边与不透明图 JPEG 质量，默认 1280 / 80；不会放大小图。 |
| `maxOutputMiB` | 转换后完整请求体的本地预算，默认 24 MiB，包含文字、工具定义、图片与 JSON 结构。 |
| `maxInputMiB` | 接收请求及解压后请求分别适用的大小上限，默认 128 MiB。 |
| `cacheMiB` | 图片结果及缓存索引的内存预算，默认 64 MiB；设为 0 禁用跨请求缓存。不是进程总内存上限。 |
| `imageConcurrency` | 共享的图片转换并发上限，默认 2。 |
| `connectTimeoutMs` | 建立上游连接的超时，默认 10 秒；不限制整次推理或 SSE 的读取时长。 |
| `upstreamStartupTimeoutMs` | 等待 copilot-api 就绪的时限，默认 180 秒。 |
| `maxImageQueueMiB` | 图片候选请求的 worker 队列容量预算，默认 256 MiB；满时本地返回 503，不发送上游。 |
| `logLevel` | 代理日志最低级别，默认 `info`；支持 `debug`、`info`、`warn`、`error`、`silent`，修改后手动重启生效。 |
| `sessionIndexPath` | Codex 会话标题索引路径；默认 `null`，使用当前用户主目录下的 `.codex/session_index.jsonl`。可指定非空路径字符串，相对路径按代理进程当前目录解析。 |
| `sqliteDbPath` | 相对日用量及 Today 小时速度的只读 SQLite 路径。默认 `null` 时优先使用 `COPILOT_API_SQLITE_DB_PATH`，否则读取上游 API home 中的 `copilot-api.sqlite`。受管启动使用上游的 `--api-home` 或 `COPILOT_API_HOME`，默认目录为 `~/.local/share/copilot-api`。相对路径按启动时的工作目录解析。 |
| `usageTimezone` | 相对日的自然日时区，默认 `+08:00`；支持 `Z` 或 `-14:00` 到 `+14:00` 的固定 UTC 偏移（`±HH:mm`），例如 `-05:00`、`+05:30`。不支持地区名或夏令时切换。 |

升级时，如果代理的 `config.json` 包含 `plaintextCollaborationModels` 或 `earlyResponseErrorModels`，请删除对应字段。即使值是空数组 `[]`，启动器也会将它识别为未知字段。

**24 MiB 是本项目选择的预算，不是 GitHub 公布的请求限制。** 超限时返回 `413 / proxy_payload_budget_exceeded` 和字节统计，且上游请求次数为零。代理不删图，不继续降低画质。可以提前整理上下文，或显式调整画质和预算。

## 请求处理与性能边界

- 处理 `POST /responses`、`/responses/compact` 及带 `/v1` 前缀的对应路由。图片位置包括消息 `content[]`、`function_call_output.output[]` 和 `custom_tool_call_output.output[]`。历史里仍携带的旧图也会处理。
- 不透明静态图转换为 JPEG；真正透明的图保留 PNG；处理方向与色彩空间。动画、多帧、无法处理的图保留原内容。已满足要求且重编码无收益的图保留原数据。
- 保留图片顺序、文字、工具调用 ID 和其他字段。不下载 HTTP 图片 URL，也不改写 `file_id`。
- 请求体含 `input_image` 或 Unicode 转义标记 `\u` 时，代理解析 JSON 并查找图片。其他请求体通过字节预算检查后原样转发，JSON 格式由上游验证。
- 图片候选请求的 JSON 与图片处理使用按需创建的单例 worker，避免这些同步计算占用 HTTP 主线程。队列有独立容量上限；worker 的性能实测以验收记录为准。
- 两级内存缓存分别识别相同 data URL 和相同解码内容，保存最终输出 URL，重复历史图命中时避免再次解码或有损编码。缓存不把原图写到磁盘，缓存容量不等于整个服务的 RSS。
- 支持解压 zstd、gzip 和 deflate 入站请求，向上游发送普通 JSON 并更新长度、编码相关 headers。`GET /healthz` 由本地处理。Web Console 的会话标题、相对日用量和 Today 小时速度在上游确认访问范围后读取本地数据。代理按下述规则接入 Console 资源，其余路由按字节流透传。
- Responses 的 HTTP 状态码和响应正文按上游返回值透传，SSE 逐块转发并遵守背压。客户端取消会取消对应上游请求。每个入站请求最多发出一次上游请求。Codex 自身的重试仍可能产生新的入站请求。

## Web Console 用量页面

- [只读用量](http://127.0.0.1:4142/console/usage)使用上游的普通 API Key。旧书签 `/usage-viewer` 自动跳到这个页面，保留 `period` 和 `tab`。
- [管理控制台](http://127.0.0.1:4142/console)使用 Admin API Key，登录后打开 **Token 使用**。速度、费用和用量明细跟随 API Key 和上游凭据筛选。
- 两个页面都使用当前地址的同源 API。旧书签中的 `endpoint` 参数会被忽略。切换代理时，直接打开对应主机和端口下的 Console。

### 相对自然日与会话标题

打开[昨天的用量](http://127.0.0.1:4142/console/usage?period=-1d)，或在地址栏使用 `period=-2day`、`period=-34d` 查询前天、34 天前。每个值选中 **N 天前的一个自然日**。以 `usageTimezone` 下当天的 00:00 为起点，次日 00:00 为终点，包含起点，排除终点。例如当地今天是 2026-11-04 时，`-34d` 对应 2026-10-01 全天。周期选择器会显示服务端日期标签 `2026-10-01 (-34 Day)`。选择、刷新、切换标签和翻页保留当前周期。

`GET /token-usage` 以及其下的 `/daily`、`/events`、`/sessions`、`/traces` 列表和对应的 `/admin/token-usage` 接口支持相对日。请求记录列表按上游规则使用 API Key、追踪 ID 和结果筛选，单条追踪详情和导出由上游提供。

- `-Nd` 和 `-Nday` 忽略大小写，允许数字与后缀之间有一个空格或下划线。`-34%20D`、`-34+Day`、`-34_day` 均规范化为 `-34day`。
- N 必须为无前导零的正整数，目标日期最早为当地 1970-01-01。日期早于保留的数据时返回空列表或零用量。越界值、`-0d`、`-01d`、`-1days`、重复的 `period` 和 `from` / `to` 参数返回 400。
- 相对日用量响应的 `period` 为 `custom`，`range` 包含毫秒和 UTC 起止时间、`display_label`。追踪列表沿用上游的 `items` 和 `total` 结构。原生周期由上游直接响应。

Session 明细和事件明细按 `session_id` 显示 Codex 标题，悬停可查看原始 ID。标题来自 `session_index.jsonl`，每个 ID 取 `updated_at` 最新的记录。索引修改时间或大小变化后会重新读取，损坏行会跳过。索引不可读、标题为空或没有匹配记录时显示 ID，包括未收录的子代理会话。

### 按模型查看速度和费用

非 Today 周期下，原生「按天趋势」下方依次显示 **输出速度 (tokens/s)** 和 **费用 (USD)**。相对日只显示一个日期点。Today 显示当天逐小时的速度图，模型表和请求列表可以先于小时图加载。

- 点击图下的模型按钮可单独查看一条线并调整纵轴。费用图的「总计」显示当天 USD 总计，「全部」恢复所有曲线。悬停、点击或键盘聚焦时间点会更新虚线和图下数值。各图的筛选与时间选择独立，操作在浏览器内完成。
- 同一个模型在两张图中颜色一致，图例自动换行，跟随上游语言和亮暗主题。Lifetime 保留全部日期和历史模型。缺失值显示 `—` 并断线，真实零值和孤立测量点保留圆点。
- 刷新时保留并淡化当前曲线，完成后保留有效选择。模型消失时回到 All，日期失效时选择最近有有效数值的时间点，全部缺失时选择最后一个时间点。切换周期或凭据时清除旧数据，加载失败后隐藏失败图表的旧值。

原生周期直接读取 `/token-usage/daily` 或 `/admin/token-usage/daily` 返回的 `days[].byModel[]`。速度使用官方的 `output_tokens_per_second`。上游按请求记录首个符合条件的事件（开始推理、产生正文或输出工具参数等），生成耗时为 `duration_ms - first_token_ms - COALESCE(safeguard_duration_ms, 0)`。每个点用有效请求的输出 token 总数除以生成耗时合计秒数。同一请求的多条记录合并计时，审核等待只扣一次。例如总耗时 5 秒、首个事件在第 2 秒、审核等待 1 秒、输出 100 个 token，速度为 50 tokens/s。

费用取各模型的 `costs[]` 中的 USD 项，优先使用 `amount`，否则取 `total_cost_nanos / 1e9`。Total 直接取 `days[].totals.costs[]` 中的 USD 金额。其他币种独立保留在原生表格里。提示值保留有效小数，1 nano USD 也可见。

`GET /token-usage/hourly?period=today` 及其管理接口使用上游 Today 范围。响应提供 24 个 `hours` 桶，每桶包含 `hour`、`start_ms`、`end_ms` 和 `byModel`。横轴固定为 00:00–23:00，当前小时随刷新更新，未来小时留空。请求归入最后一条记录所在小时。跨 Today 边界、取消或计时不完整的请求从速度统计中排除。

小时从上游午夜起每 60 分钟划分，适用于日内 UTC 时差固定的日期（包括当前 `+08:00` 环境）。上游响应缺少时区规则，夏令时切换日可能错标自然小时，回拨日的 Today 范围超过 24 小时后会返回 502。`usageTimezone` 仅控制相对日。

### 接入方式与访问范围

代理在 Console HTML 的 `<head>` 中加入独立的异步模块 `/__cip/usage-viewer-client.mjs`。上游 JavaScript、样式、图标和内容安全策略沿用原版。扩展模块加载失败时原生控制台仍能启动。图表单独加载，图表故障时仍可使用周期选择和会话标题。

扩展在浏览器中观察当前页面对应的同源用量 GET 请求，从响应副本读取数据。只读页使用 `/token-usage`，管理页使用 `/admin/token-usage`。周期选择器按选项值识别，图表放在用量明细前，可以通过明细区 ID 或标签页结构定位。上游改变接口或移除这些控件时，相关扩展可能暂时不可用。切换 Key 或筛选范围会取消旧的扩展请求。

管理页按上游凭据筛选时，`upstream_provider` 和 `upstream_credential` 必须同时提供且都有值。相对日和小时查询遇到凭据组合不完整、无法识别或重复的筛选参数时返回 400，避免误报全局统计。

会话标题、相对日和小时接口先携带当前请求的凭据向相应的上游普通或管理接口查询一条 Today 记录，确认可访问范围。追踪列表单独通过上游追踪接口验证，并沿用只读字段限制。上游拒绝认证时沿用其错误响应。启用按 API Key 隔离时，普通 Key 的本地数据扩展返回 403，原生周期的日趋势仍取该 Key 的用量。

相对日和小时查询在 worker 内读取 `sqliteDbPath` 指向的 SQLite，只读事务遇到数据库不可读或表结构不兼容时返回 501。普通相对日和小时接口允许来自 `localhost`、`127.0.0.1` 和 `[::1]` 的 HTTP(S) 跨来源访问及预检。

## 日志与重启

代理自身日志只写请求类型、字节数、处理计数、耗时和状态等元数据。默认 `logLevel: "info"` 只输出启动、停止和简短异常：正常请求、健康检查、客户端断开以及完整图片/缓存统计只在 `debug` 级别显示。HTTP 4xx 使用 `warn`，HTTP 5xx、上游流异常和内部错误使用 `error`。`warn` / `error` 可进一步减少日志，`silent` 关闭代理自己的结构化日志。

调试时将 `config.json` 的 `logLevel` 改为 `debug` 后手动重启，可以恢复完整 JSON 请求统计。`status: 200` 仅代表收到响应头，不保证流完整结束；`abortSource` 记录代理首先观察到的断开来源（`client`、`upstream` 或 `proxy`），不代表网络故障根因。客户端断开后清理上游连接产生的事件不会再误记为上游错误。`durationMs` 是整个请求的耗时，不是图片编码耗时。

后台日志也会收录官方 CLI 的原始 stdout/stderr；这部分内容由上游命令及其日志选项决定，代理的 `logLevel` 不会过滤它。准备好后，在原来启动服务的工作目录及代理环境中打开 PowerShell，手动重启受管的两个服务：

```powershell
& 'D:\Codes\Github\CopilotImageProxy\scripts\stop.ps1'
# 等停止命令成功结束后，再执行启动。
& 'D:\Codes\Github\CopilotImageProxy\scripts\start.ps1' -CopilotArgs @('start', '--proxy-env')
```

启动时会重新确认 npm `latest`，原 copilot-api 包保持不修改。前台运行可在原终端按 `Ctrl+C`，退出后重新执行 `copilot-image-proxy`。

## 从 v1 迁移、接入与验证

本节的 v1 / v2 指图片代理产品版本。

第一次切换到 v2 时，先使用旧版停止方式关闭 v1 的 4142，再停止原先独立运行的 4141。确认两个端口释放后启动 v2；v2 不会自动接管旧进程。之后启动或停止 v2 就同时管理两者。

Codex provider 的 `base_url` 指向图片代理，例如 `http://127.0.0.1:4142`；原地址带 `/v1` 时保留该后缀。模型、认证和 compact 配置不需要由本项目改写。启动器不会自动修改 Codex 配置。

回滚时先暂停新请求，停止整套 v2，按原方式独立启动官方 copilot-api，确认上游恢复后再把 Codex `base_url` 改回原地址。v2 停止时其受管的 4141 也会停止，不能沿用 v1“停代理后上游仍运行”的假设。

```powershell
npm run build:supervisor
npm test
```

构建产物位于 `bin/`，不纳入源码提交。问题背景见 [研究记录](docs/research.md)；[v1 验收记录](docs/validation.md) 只代表旧版本结果。v2 的 CLI、生命周期与 worker 性能结果统一记录在 [v2 验收记录](docs/validation-v2.md)，不能把旧版测试数字当作新版结论。

[10 月 3 日](docs/session-replay-20261003.md) 与 [10 月 4 日](docs/session-replay-20261004.md) 的 session replay 调查记录保留为历史资料，其中的旧省略方案不代表当前实现。

## 验收脚本输入

两个联机脚本 `validate-live.mjs` 和 `validate-tool-roundtrip.mjs` 默认使用 `gpt-6.2-astra`。要验证其他模型，在代理 URL 后传入模型名，例如 `node scripts/validate-live.mjs rollout.jsonl report.json http://127.0.0.1:4142 gpt-6.2-sol`。

`scripts/validate-sample.mjs` 和 `scripts/validate-tool-roundtrip.mjs` 要求 rollout 至少包含 1 张内嵌图片；`scripts/validate-live.mjs` 的追加图片场景要求至少 2 张。脚本只读取 `response_item` 中消息及工具结果的 `input_image`，不重复统计 UI 镜像。样本不足或 JSONL 损坏时立即失败，不发送模型请求；无图片样本不能作为图片代理验收通过的证据。
