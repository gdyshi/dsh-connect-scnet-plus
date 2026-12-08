# dsh-connect-scnet-plus

[![CI](https://github.com/gdyshi/dsh-connect-scnet-plus/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/gdyshi/dsh-connect-scnet-plus/actions/workflows/ci.yml)

<p align="center"><b>把本机已登录的超算互联网（SCNet）模型接入 DeepSeek Harness —— 不用二次登录、不用粘贴 API Key，客户端里的 30+ 个模型直接出现在模型选择器里，并可逐模型开关、设定上下文预算与思考档位。</b></p>

一个独立的 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) bundle 插件。你已经在自己的机器上登录了「超算互联网 / SCNet（计算服务）」客户端，插件只是把那份**已有的登录态**接到 DSH 的模型选择器上，让你在写代码的地方直接用到它。

它不提供账号、不共享凭据、不绕过计费。每一次调用都消耗**你自己账号**的额度，按上游真实计费；插件对客户端凭据**只读**，从不改写。

## 能做什么

- **零配置接入**：首次启动即自动发现本机凭据并加载模型目录，不需要另填 Key 或再登录一次。
- **逐模型开关**：插件详情页的「模型」tab 里勾选想用的模型；不勾 = 不做限制（全部可用），勾了就只显示勾选的。
- **逐模型上下文预算**：给 1M 窗口的模型设一个较小的上限，降低单次成本、拖慢上下文膨胀。只会缩小，填大了也不会凭空多出上下文。
- **思考档位真正生效**：选择低/中/高会真的改变上游的推理量，「关闭」会真的让模型停止思考。
- **一键诊断**：`node lib/bin.js` 输出凭据、目录来源、网关连通性、授权状态、模型启用状态与 pi-ai 世代。
- **授权每天自检**：每天用当前 key 探测一次网关（`GET /models`），把「授权还有效吗」写进诊断与详情页；网关返回 401 时立即重扫凭据，重新登录后不用重启 DSH。
- **报错说人话**：转发失败会区分「授权失效 / 证书问题 / 超时 / 网络不可达 / 上游故障」，并给出对应动作，不再一律显示成「网络错误」。
- **重新登录不用重启**：凭据每 5 分钟自动重扫。
- **每日签到（活动福利）**：`node lib/bin.js checkin` 自动领取客户端「每日免费领 3000 万 Tokens」活动——幂等（以服务端 `status: 20` 为准）、本地日切、失败退避、状态持久化，重复执行不会重复领取。

## 与基础版的区别

| | 基础版 | plus |
|---|---|---|
| 插件详情页设置卡片 | 无 | 「模型 / 说明」两个 tab |
| 逐模型启用 / 停用 | 无 | 勾选框，默认全不勾 = 全部可用 |
| 逐模型上下文预算 | 无 | 可设上限，只缩不放 |
| 思考档位 | 无（恒定 off） | 六档可选，「关闭」真的关闭 |
| 图片历史回放 | 不支持 | 支持（接入宿主 attachments 服务） |
| 凭据 TTL 重扫 | 无 | 5 分钟自动重扫，重新登录无需重启 |
| 授权状态自检 | 无 | 每天一次；401 立即重扫凭据 |
| 诊断 | 无 | `node lib/bin.js` |
| 凭据只读 | 是 | 是 |

## 安装要求

- DSH 0.2.x（`@deepseek-ai/dsh-llm` / `dsh-llm-pi-ai` peer 范围内）
- 本机已安装并登录过 scnet 客户端（凭据在 `~/.sclaw/agent/scnet-credentials/`）
- pi-ai 版本**无需手动对齐**，插件会自适应（原理见 [pi-ai 版本](#pi-ai-版本自动适配不需要手动对齐)）

```sh
dsh plugin --profile desktop add github:gdyshi/dsh-connect-scnet-plus
```

安装后**重启一次 DSH**。

## 使用

- 设置 → 已安装插件 → `dsh-connect-scnet-plus` → 详情页的「模型」tab
- 默认全部不勾选 = 不做限制（所有模型可用）；勾选部分模型后，只有勾选的出现在模型选择器里
- 改动即时写进插件设置，宿主约 10 秒重建模型表，不用重启

## 自动化与质量门禁

一条命令跑完本地全部门禁，与 CI 完全同源：

```sh
npm run gate                  # 全量门禁（清单见下方 docs 或 --list）
npm run gate -- --lane fast   # 提交前快速档
npm run gate -- --list        # 查看门禁注册表
```

CI 在 Node 22.19 / 24 × Ubuntu / Windows 上运行，任何矩阵腿失败都会让 `all checks passed` 变红；推 `v*` tag 会自动重跑门禁、打包 tarball 并创建 Release。设计原则、门禁明细与排障见 [docs/AUTOMATION.zh.md](docs/AUTOMATION.zh.md)。

## 凭据只读声明

只读扫描以下文件，**绝不写入**任何客户端文件、sclaw 目录或宿主配置：

- `~/.sclaw/agent/scnet-credentials/*.json`（读 `type: "api_key"` 的 key）
- `~/.sclaw/agent/models.json`（读模型目录）
- `%APPDATA%/scnet-client/config.json`（每日签到读 `desktopAutoLogin` 加密凭据，仅解密用于登录换取会话，不写回、不落盘明文）

日志与诊断输出中的 key 一律脱敏（前 6 后 4）。sk-key 只在本机 loopback shim 内注入，不进入 DSH 设置文件。

## 诊断

```sh
node lib/bin.js        # 凭据 / 目录 / 网关连通性 / 模型启用状态 / pi-ai 版本
node lib/bin.js checkin --dry-run   # 只查询今日领取状态，不领取
node lib/bin.js checkin             # 执行一次每日签到（幂等，可重复跑）
```

每日签到通过客户端保存的自动登录凭据换取一次性会话 Cookie 后调用活动网关
（协议细节见 [docs/TECHNICAL.md](docs/TECHNICAL.md)）；签到状态持久化在
`~/.dsh-connect-scnet-plus/checkin-state.json`，当天已领取就直接短路。
想每天自动跑，用系统定时任务或 DSH 计划任务调用上面的命令即可。


## pi-ai 版本：自动适配，不需要手动对齐

`@earendil-works/pi-ai` 是**可选 peer**：装插件时 pnpm 可能给 profile 装一份旧版
（例如 0.82.1），而宿主自己内置的是 1.x。两代 pi-ai 消费的 **context 形状不同**：

- 0.87+ / 1.x：归一化 transcript，system prompt 与 tools 挂在首条 system 消息上
- 0.82 / 0.85：扁平 `{systemPrompt, tools, messages}`，且没有 system 分支

版本错配的典型症状是每个请求在本地 32ms 内崩掉、上游零流量：

```
PI_AI_ERROR: Cannot read properties of undefined (reading 'length')
```

**本插件会自己处理这件事**（做法与 dsh-connect-workbuddy 的 issues #24/#25/#26 一致）：

- 启动时用 `import.meta.resolve` + 读 manifest 判断插件**实际解析到**哪一代
  （不 import，避免加载期崩溃）
- 适配器按世代自动折叠 / 展开 transcript，两代都能正常收发，**不需要你改版本**
- 想知道当前判定结果，跑诊断：

```sh
node lib/bin.js
```

输出里 `piAi.generation` 是 `modern` 或 `legacy`，`piAi.resolvedLocally`
说明是否解析到本地副本。

## 故障排查

**`PI_AI_ERROR: Cannot read properties of undefined (reading 'length')`**：宿主内置
pi-ai 会把 system prompt 折成 system 消息，而插件解析到的旧版 pi-ai(<0.87)
无法处理。把 profile 的 `@earendil-works/pi-ai` 对齐到宿主内置版本即可。

**`pi-ai image input requires the durable attachment service`**：本版已接入
`ctx.get("attachments")`,若仍出现说明宿主未提供该服务。

**模型选择器里一个 scnet 模型都没有**：检查 `cordis.patch.yml` 是否残留
`modelSwitches` 段；清空即可恢复全部模型。

**报错 `scnet_gateway_error`**：看响应里的 `verdict` 字段，它说明是哪一层出的问题：

- `unauthorized`（HTTP 401）：凭据被网关拒绝。在 scnet 客户端重新登录一次，插件会自动重扫；仍然失败就 `node lib/bin.js` 看 `authorization` 段。
- `tls` / `timeout` / `unreachable`（HTTP 502/504）：**不是授权问题**。分别是证书校验失败（多为本机代理或系统时间）、连接超时、完全连不上网关；换网络或修正代理后重试。
- `upstream-error` / `rate-limited`：SCNet 网关自身故障或限流，稍后重试即可。
- `missing-credential`：本机没有发现 key，先确认 scnet 客户端已登录。

## 风险提示 / 免责声明

- 依赖 scnet 客户端**非官方开放接口**（客户端内部缓存与网关），上游调整后插件可能失效。
- 通过个人 API Key 调用网关受服务条款约束，请自行评估账号风险（限流、封禁等）。本项目与超算互联网官方无关。
- 免费与计费模型的具体价格以官方为准；「免费」标注仅依据客户端缓存的 `priceLabel`。
- 使用本项目产生的任何后果由使用者自行承担。

## License

MIT

实现细节见 [docs/TECHNICAL.md](docs/TECHNICAL.md)。
