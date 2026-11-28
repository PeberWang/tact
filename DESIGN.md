# brevity-router 设计文档

> OpenClaw 2026.11.6 / @openclaw/feishu 2026.11.6，2026-11-27 查证。逐条出处见 `notes/findings.md`。

产品原则：一次只给一个回答，长短由判断器决定，不做可展开的多层。

## 一、四个问题

### 1. 官方钩子能否在发出前拿到正文并替换？

能。有两个候选：

| 钩子 | 入参 | 返回 | 中止 |
|---|---|---|---|
| `message_sending` | `{ to, content, replyToId?, threadId?, metadata? }` | `{ content? }` 替换正文 | `{ cancel: true, cancelReason? }`，终局 |
| `reply_payload_sending` | `{ payload: ReplyPayload, kind: "tool"\|"block"\|"final", channel?, sessionKey?, runId?, usageState? }` | `{ payload? }` 替换整个 payload | `{ cancel: true, reason? }` |

两者共用 ctx `PluginHookMessageContext`：`channelId, accountId?, conversationId?, sessionKey?, messageId?, senderId?, replyTo*, trace?`。

选 **`reply_payload_sending`**，原因：
- 有 `kind`，可以只处理 `final`，tool/block/reasoning/commentary 一律不碰。
- 作用于分块前的规范化 payload，不会按 4000 字分块后逐块乱改；`message_sending` 在入站回复路径上已标为 "legacy"。
- 多个 handler 顺序执行、各自看到上一个的结果，与别的插件叠加时行为可预期。

失败语义（hooks/reference.md 表格）：`reply_payload_sending` 每个 handler 默认超时 15s，**抛错或超时时记日志并跳过该 handler，保留原 payload**。宿主层面本来就是失败放行；插件自己再包一层 try/catch 和总时限，做双保险。

缺口：出站事件里没有用户的提问。解决办法：在 feishu 入站回复路径上，回复钩子的 ctx 来自入站上下文，`ctx.messageId` 就是用户那条消息的 id。用 `message_received` 按 messageId 缓存提问（sessionKey 兜底，TTL 10 分钟），出站时拿 messageId 配对。

### 2. 钩子不够时 feishu 通道层有没有插口？

不需要。查证结果：
- feishu 回复走核心 dispatch，再走 `buildInboundReplyPayloadSendingBeforeDeliver`（dist/deliver-hooks-*.mjs），每个 payload 都会调用钩子。
- feishu 认识 `cancelled_by_reply_payload_sending_hook`、`empty_after_reply_payload_sending_hook` 这两种抑制原因。
- `monitor.account-*.mjs:1422`：只要注册了 `reply_payload_sending` 或 `message_sending`，feishu 会**自动关闭预览流式**。所以将来就算打开 streaming，也不会出现长版先流出去、再被替换的情况。当前 `streaming.mode` 本来就是 off，没有变化。
- 通道层另有 `dispatcherOptions.beforeDeliver`，但那是 feishu 插件内部的代码，要改就得改第三方包，排除。

### 3. 三条路径的代价

| 路径 | 代价 | 判断 |
|---|---|---|
| 改内核 / 改 feishu 包 | 每次 `openclaw update` 都会被覆盖，还要维护补丁；违反"不改内核版本"的要求 | 否 |
| 外挂代理（在 feishu 与网关之间，或网关与模型之间加一层 HTTP 代理） | 要接管飞书事件订阅或 provider baseURL，签名和鉴权都得重做；看不到 kind，分不清工具进度和最终回复；代理一挂就整条通道断掉，与"失败放行"正相反 | 否 |
| **写插件（官方钩子）** | 实验性 SDK，跟版本走，需要在升级后回归测试；启用期间飞书没有流式 | **选这条** |

理由：官方钩子正好覆盖"发出前改正文"。宿主自带失败放行。开关只需改 `plugins.allow/entries/load.paths`，与 context-kernel 同一套做法，不碰 cron 和通道配置。

### 4. 多版候选怎么来、调用几次、token 成本

方案 A：主模型一次写三版。`before_prompt_build` 注入要求，让主模型按标签输出短、中、长三版，出站时拆开再选一版。
- 好处是不必为生成另调模型，三版风格一致。
- 坏处：
  - 主模型（贵）的输出 token 要多 40–70%。
  - 三版都会写进 transcript，污染后续上下文。
  - 插件一旦失败，带标签的原文就漏给用户，"放行原文"没法成立。
  - 需要 `allowConversationAccess` 和提示词注入权限。
  - cron、心跳等产出也会被一并改写。

方案 B（选用）：**原文即长版，短版和中版从原文压缩而来。**
1. 主模型照常回答，原文就是最长一档 `long`，transcript 不变。
2. 判断器（deepseek-chat）读 criteria、提问、渠道和原文，只输出 `{"tier":"short|medium|long","reason":"一句话"}`。
3. 判为 long 时直接放行，共 1 次额外调用。判为 short 或 medium 时，再做 1 次压缩调用，只允许删减和改写原文。
4. 机械校验压缩结果，不过关就放行原文：
   - 结果必须比原文短；
   - 数字、URL、英文专名必须在原文里出现过；
   - 不得出现"详见、展开、长版"这类指向别处的说法。

满足产品约束：
- 一次只发一个回答。
- 短版、中版由长版删减而来，事实是长版的子集，三版不会冲突。
- 校验拦掉指向别处的说法，短版能独立读懂。
- 判断器只能降档、不能升档，因为升档要主模型补内容。将来可以用 `before_agent_finalize` 的 revise 来做，本期不做。

成本（中文约 0.6–0.7 token/字，L 为原文字数，criteria 约 300 token）：

| 情形 | 额外调用 | 输入 token | 输出 token |
|---|---|---|---|
| 原文 ≤ `bypassChars`（默认 200 字） | 0 | 0 | 0 |
| 判 long | 1 | ≈ 450 + 0.65L | ≤ 60 |
| 判 short/medium | 2 | ≈ 650 + 1.3L | ≤ 60 + 目标长度×0.65 |

例：L = 1200 字、判 short，约 2.2k 输入、约 150 输出，全部计在 deepseek-chat 上，主模型不多花一分。延迟增加 1–2 次 deepseek 往返（实测再记进 HANDOFF 的评估里）。

## 二、处理流程

```
message_received ──► 缓存 {question, at} by messageId / sessionKey（只缓存配置里列出的渠道）

reply_payload_sending(kind=final)
  ├─ 停用条件：mode=off / 存在 OFF 文件 / 渠道不在名单 / 非纯文本（有 media、presentation、isError、isReasoning、isCommentary）
  │            / 找不到对应提问（cron、心跳、主动推送） / 原文 ≤ bypassChars ──► 原样放行（return undefined）
  ├─ judge() ──► long ──► 放行
  │           └► short/medium ──► rewrite() ──► validate() ──► 通过：替换 payload.text；不过：放行
  ├─ 任一步抛错或超时（总时限默认 8s，AbortController） ──► 放行
  └─ mode=shadow：全程照算、照写日志，但永远放行原文
每条都写一行 state/brevity/log.jsonl
```

同一个提问只消费一次：只处理这一问的第一个 final 文本，后续 final 原样放行。

## 三、配置（plugins.entries.brevity-router.config）

默认值一律取保守的一侧：不写或写错，都不会改动用户看到的正文。要替换回复，必须同时显式写 `mode: "on"` 和 `channels`。

| 键 | 默认 | 说明 |
|---|---|---|
| `mode` | `"shadow"` | `on` / `shadow`（只记录不替换）/ `off`；不写或写成其他值都按 `shadow` |
| `channels` | `{}` | 生效渠道 → 设备档（写进判断器提示）；为空时不注册任何钩子 |
| `bypassChars` | `200` | 原文不超过这个字数就不走流程 |
| `shortMaxChars` | `100` | short 目标字数；校验上限为它的 1.5 倍 |
| `mediumMinChars` | `350` | 原文短于这个字数时，判 medium 也按 long 放行（压缩没有空间） |
| `budgetMs` | `8000` | 插件内总时限，到时放行原文；宿主超时设为 budget+3s |
| `questionTtlMs` | `300000` | 提问缓存 5 分钟；更晚出来的回复不处理，避免配错提问 |
| `logText` | `false` | 评估期打开，日志里存原文和压缩版，供人工标注 |
| `model` | `"deepseek-chat"` | 判断器和压缩模型 |
| `stateDir` | `~/.openclaw/workspace/state/brevity` | criteria.md、log.jsonl、OFF 开关文件 |

DeepSeek key 读取顺序：先读环境变量 `DEEPSEEK_API_KEY`，再读 `~/.openclaw/.env`，与 `brevity_router.py` 一致。key 不写进代码和日志。

## 四、风险

- SDK 标为实验性：升级 OpenClaw 后先跑 `npm test` 和 `openclaw plugins inspect`，再在 shadow 模式观察一天。
- 压缩模型可能改写语气；校验只拦得住数字、链接、专名这类硬事实，拦不住细微的语义偏移。评估时抽样人工核对（见 HANDOFF）。
- 用户感知到的延迟会增加；飞书在插件启用期间没有流式。
