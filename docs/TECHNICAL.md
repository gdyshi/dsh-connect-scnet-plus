# dsh-connect-scnet-plus 技术说明

本文件保存实现细节与设计说明。插件页显示的是根目录 README.md 的精简版。

## 工作原理

scnet 客户端把 OpenAI 兼容的 LLM 网关留在本机工具链里:

- 网关:`https://api.scnet.cn/api/llm/v1`(`/chat/completions`、`/models`,支持 SSE、tool calls、`reasoning_content`)
- 鉴权:`Authorization: Bearer sk-…`,key 缓存在 `~/.sclaw/agent/scnet-credentials/<hash>.json`
- 模型目录(含 contextWindow / maxTokens / 输入模态 / 价格标签)缓存在 `~/.sclaw/agent/models.json` 的 `providers.scnet.models` + `visibleModelIds`

插件做五件事:

1. **凭据发现(只读)**:优先级为 插件设置里的 `apiKey` → 环境变量 `SCNET_API_KEY` → 扫描 `~/.sclaw/agent/scnet-credentials/*.json` 中所有 `type: "api_key"` 的 key。结果按 5 分钟 TTL 重扫。
2. **模型目录**:优先读本机 `models.json`(按 `visibleModelIds` 过滤),失败则请求网关 `GET /models`;内存缓存 10 分钟。免费模型在显示名上标注「· 免费」。
3. **安全 loopback shim**:provider 所有模型的 `baseUrl` 指向本机 `127.0.0.1:<随机端口>`,由每次进程启动时随机生成的 secret 保护(Host/Origin 回环校验 + 常数时间 Bearer 比对)。shim 收到请求后把 `Authorization` 替换为真实 sk-key 转发到网关,上游响应(含 SSE)原样透传。转发失败按**层**分类返回 `scnet_gateway_error`(超时 504、TLS/不可达 502),不再把 Node 的裸网络错误一律当 500 抛出。
4. **provider 注册**:通过宿主 `llm` 服务 `registerAdapter` / `registerConfigurableProviders` 注册名为 `scnet` 的 provider。
5. **授权健康(每天一次)**:`lib/auth-health.js` 每天用当前 key 请求一次 `GET /models`,记录 `authorization` 判定。判定以**失败层**为准:只有 401/403 算「授权失效」,证书/超时/网络故障一律标注「这不是授权问题」——这正是「网络提示错误 → 以为是授权到期」的根因。收到 401 时立刻触发一次凭据重扫(旁路 5 分钟 TTL),重新登录写入的新 key 当次生效;重扫后 key 未变则维持 `unauthorized` 并提示重新登录。判定结果同时出现在 `/status`(插件详情页)与 `node lib/bin.js` 的 `authorization` 段。

## 模型开关

设置字段 `modelSwitches`:一个模型一个布尔值。默认全部不勾选 = 不做限制(所有模型可用);勾选任意模型后,只有勾选的出现在模型选择器里。清空配置不会让模型页空白。

浏览器端卡片照 `dsh-connect-workbuddy` 的结构实现:`inject: ["slots","locale"]`,软获取 `configForms`,`whileServed` 绑定命名空间,注册进 `plugins.bundle.config` 槽位,消费宿主传入的表单快照。

## 每日签到（活动福利 · 每日免费领 3000 万 Tokens）

从客户端 4.2.x 逆向出的协议（逆向自 `%TEMP%\scnet-423\resources\app.asar` 的 i18n 命名空间 `activityBenefits` 与 pinia store `activity-benefits`）：

1. **凭据**：客户端把自动登录凭据用 AES-256-GCM 加密存在 `%APPDATA%/scnet-client/config.json` 的 `desktopAutoLogin`：`key = sha256(JSON.stringify(["local-v1:", baseUrl, userId]))`，`blob = base64(iv[12] | authTag[16] | ciphertext)`，明文 `{username, password}`。
2. **会话**：`POST {base}/ac/api/auth/loginDesktopClient.action`（表单 username/password）→ 响应 `Set-Cookie: Token=<uuid>`（网关**只认**这个会话 Cookie，不认客户端 JWT）。
3. **活动列表**：`POST {base}/acx/operation/market/activity/published/list`，body `{activityType:"clientActivity", status:"enable", page:1, size:20, …}` → `records[]`（`marketActivityId`、`eligible`、`activityGoals`…）。
4. **领取状态**：`POST {base}/acx/market/coupon/redeem-status`，body `{activityCode}` → `data.status`，**20 = 今日已领取**（幂等的唯一事实来源，与客户端 `claimed` 判定一致）。
5. **领取**：`POST {base}/acx/market/coupon/claim-and-redeem`，body `{activityCode}`。

调度规则照搬 `dsh-connect-workbuddy` 的 auto-checkin 设计（`lib/checkin.js` 纯逻辑 + `lib/checkin-client.js` 网络侧）：本地日切（`localDayKey`）、退避梯队 `[30s,60s,2m,5m,15m]`、梯队耗尽后 30 分钟尾部节奏、状态持久化在 `~/.dsh-connect-scnet-plus/checkin-state.json`、当天已领取（本地或服务端任一确认）即短路。`scripts/checkin.test.mjs` 用假凭据断言纯规则与解密形状；真实网络流程由 `node lib/bin.js checkin` 手动联调（不进门禁）。


## 凭据只读声明

本插件 **只读** 以下文件,**绝不写入** 任何客户端文件、sclaw 目录或宿主配置:

- `~/.sclaw/agent/scnet-credentials/*.json`(读 sk-key)
- `~/.sclaw/agent/models.json`(读模型目录)

诊断输出与日志中的 key 一律脱敏(前 6 后 4)。

## 风险提示 / 免责声明

- 本插件依赖 scnet 客户端 **非官方开放接口**(客户端内部缓存与网关),上游随时可能调整,调整后插件可能失效。
- 通过个人 API Key 调用网关受服务条款约束,**请自行评估账号风险**(限流、封禁等)。本项目与超算互联网官方无关。
- 免费与计费模型的具体价格以官方为准;本插件标注「免费」仅依据客户端缓存的 `priceLabel` 字段。
- 使用本项目产生的任何后果由使用者自行承担,作者不承担责任。

## 跨 provider 历史重放与上下文溢出救援

适配层按 `dsh-connect-workbuddy` 验证过的语义处理两件事(独立实现):

1. **重放准备**(lib/replay-semantics.js 的 sanitizeOptions):先对齐自己路由名下被宿主降级成 `api:'dsh-foreign'` 的历史 assistant 消息,再对真外来的消息无条件删除其 thinking 块(redacted 除外),同路由换模型的消息不动;另做结构加固,防止宿主 dsh-llm-pi-ai 层在畸形形状上崩溃。
2. **上下文溢出救援**(lib/context-rescue.js):上游确认溢出时,在错误事件继续传递**之前**折叠最旧的历史(tokenMeter 测量 → compaction.compactRegion,目标 60% 窗口、单块 35% 预算、最多 8 轮、tail 边最多收缩 24 次、单次折叠 180s 超时),避免宿主压缩请求自己超限的死锁。错误事件原样转发,是否重试由宿主决定。

## 自动化与可测性边界

本地与 CI 使用同一个门禁入口：`npm run gate` → `scripts/gate.mjs`（fast/slow 车道；清单以 `GATES` 与 [AUTOMATION.zh.md](AUTOMATION.zh.md) 为唯一事实来源）。设计、门禁清单与排障见 [AUTOMATION.zh.md](AUTOMATION.zh.md)。

为了让「门禁」真正可执行，纯逻辑与宿主边界做了拆分：

- `lib/replay-semantics.js`：跨 provider 历史重放的完整规则（身份修复、加固、外来 thinking 丢弃）。不 import 任何宿主包，`scripts/replay-semantics.test.mjs` 直接断言这份**真实实现**，而不是测试文件里的逻辑副本。
- `lib/rescue-wrap.js`：上下文溢出救援的 stream 包装器，pi-ai 的两个原语由 `lib/adapter.js` 注入；`scripts/context-rescue.test.mjs` 用假事件流断言「救援在错误事件转发前发生、错误原样转发、缺 sessionId/window 时旁路」。运行时路径不变。
- `lib/auth-health.js`：授权判定与每日节奏的纯逻辑（失败分层、401 后重扫、日志只报状态跃迁），探针、时钟、定时器全部注入；`scripts/auth-health.test.mjs` 用假时钟 + 本机 loopback mock 断言这份真实实现，不联网、不读 `~/.sclaw`。
- `scripts/check-syntax.mjs` 用 `node --check` 只解析、不执行模块：`import()` 整模块会触发顶层副作用（起 shim、读凭据），不是语法检查。
- 测试自足：不联网、不读写 `~/.sclaw`；shim 测试只连自己起的 loopback mock，凭据/目录用临时目录与构造数据。
- `scripts/live-check.mjs` 是手动联调脚本（需要真实凭据与网络），刻意不进 CI，也不进任何门禁。

## License

MIT
