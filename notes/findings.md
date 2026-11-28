# 查证笔记（边查边记）

OpenClaw 版本：2026.11.6（/opt/homebrew/lib/node_modules/openclaw）

## 钩子（docs/plugins/hooks/messages.md, reference.md）

- `message_sending`：Modify/gate。可改写 `content`，或返回 `{ cancel: true, cancelReason?, metadata? }`。
  - 每个 handler 拿到的都是原始 content；最后一个返回 content 的胜出；cancel 是终局。
  - `cancel: false` 视为不决定。
- `reply_payload_sending`：Modify/gate。改写规范化后的 ReplyPayload（text、presentation、delivery、media），或 cancel。
  顺序执行，每个 handler 看到上一个的结果。可能带 `usageState`。
- 超时：两者默认 15s/handler；**抛错或超时 = 记日志并跳过该 handler，其他结果保留** → 天然"失败放行原文"。
  运维可在 `plugins.entries.<id>.hooks.timeouts.<hook>` 调，上限 600000ms。
- 超时不取消 handler 本身（需自带 AbortController）。
- 其他可用：`before_prompt_build`（加提示词上下文）、`before_agent_finalize`（看最终回答、可要求再跑一轮）、
  `before_message_write`（同步改写/拦截写入 transcript，不能 await）、`message_sent`（观察）。
- ctx 关联字段：sessionKey、runId、messageId、senderId、trace…

## 现有脚本 brevity_router.py

- stdin JSON {question, candidates[], channel}；deepseek-chat，temperature 0，max_tokens 60；
  输出 {choice, reason}；日志 state/brevity/log.jsonl（at, question[:200], channel, choice, reason, lens）。
- criteria.md 不存在，脚本用内置 DEFAULT_CRITERIA。
- 候选由调用方提供 → 插件里需要自己产生候选（见设计文档第 4 问）。

## 类型签名（dist/config-contracts-DK1jEFRo.d.ts）

```ts
// message_sending
event: { to: string; content: string; replyToId?; threadId?; metadata?: Record<string, unknown> }
ctx:   PluginHookMessageContext { channelId; accountId?; conversationId?; sessionKey?; runId?(出站路径尚未接通，勿依赖); messageId?; senderId?; replyTo*; trace? }
result:{ content?: string; cancel?: boolean; cancelReason?: string; metadata? }

// reply_payload_sending
event: { payload: ReplyPayload(无 trustedLocalMedia); kind: "tool" | "block" | "final"; channel?; sessionKey?; runId?; usageState? }
result:{ payload?: ReplyPayload; cancel?: boolean; reason?: string }
// ReplyPayload 关键字段：text, textMode?:"delta", mediaUrl(s), presentation, isError, isReasoning, isCommentary, spokenText...

// before_agent_finalize
event: { runId?; sessionId; sessionKey?; lastAssistantMessage?; messages?; stopHookActive }
result:{ action?: "continue"|"revise"|"finalize"; reason?; retry?: { instruction; idempotencyKey?; maxAttempts? } }
```

- 出站事件里**没有用户问题**。要拿"这一问"，需在 `message_received` 按 sessionKey 缓存最近一条入站 content。
- `reply_payload_sending` 带 `kind`，可只处理 `final`，跳过 tool/block/reasoning/commentary → 满足"只动最终回复"。

## feishu 通道层（@openclaw/feishu 2026.11.6，~/.openclaw/npm/projects/openclaw-feishu-*/）

- feishu 走核心 `dispatch` → `buildInboundReplyPayloadSendingBeforeDeliver`（dist/deliver-hooks-*.mjs）：
  每个 payload 投递前调用 `reply_payload_sending`，`kind` 为 tool/block/final；返回 null→取消，空内容→抑制。
- 回复钩子的 ctx 来自**入站**上下文：`ctx.messageId` = 用户那条入站消息的 id，`ctx.sessionKey` 同会话 →
  可用 `message_received` 按 messageId 缓存问题，出站时精确配对（sessionKey 兜底）。
- monitor.account-*.mjs:1422：**只要注册了 reply_payload_sending 或 message_sending，feishu 自动关闭预览流式**
  （previewStreamingEnabled = streamingEnabled && !modifyingHooksRegistered）。所以即使将来开 streaming，最终文本仍过钩子，
  不会先流出长版再替换。代价：插件启用期间飞书没有打字机效果（当前 streaming.mode 已是 off，无变化）。
- feishu 自己认识 `cancelled_by_reply_payload_sending_hook` 等抑制原因 → 通道层无需另开插口。
- 结论：钩子足够，不需要改 feishu 插件。

## 配置（~/.openclaw/openclaw.json，只读）

- `plugins.allow` 是白名单（含 context-kernel）→ 新插件 id 必须加进 allow，否则不加载。
- context-kernel 先例：`plugins.load.paths` 指向本地目录 + `plugins.entries.context-kernel.enabled/hooks`。
- message_received / reply_payload_sending **不在** allowConversationAccess 清单内，本插件不需要该授权，也不需要 allowPromptInjection。

## 原型验证记录（2026-11-27）

- `npm test`：16/16 通过（mock fetch，临时目录在项目 tmp/）。
- `npm run smoke`（真实 deepseek-chat）：「明天几点考试」→ short，212→35 字，约 1.8s；「详细说…排复习计划」→ long/keep，约 0.65s。
  首轮短版 114 字、medium 只压到 196 字 → 加了 shortMaxChars/mediumMinChars 和 0.85 压缩比校验后恢复正常。
- 桩 api + 真实 `definePluginEntry` 加载 index.ts：on/shadow 注册 message_received + reply_payload_sending(timeoutMs 15000)；off 注册 0 个。
- `openclaw plugins lint --root .`：0 警告。`plugins validate` 只适用于 tool/feature 插件，对钩子插件报 "does not expose tool or feature authoring metadata"，属于预期。
- 注意：`OPENCLAW_HOME=<scratch>` **不能**隔离 CLI，`plugins list` 仍读到真实注册表 ~/.openclaw/state/openclaw.sqlite（只读命令，未写入）。不要用它做隔离测试。
- 注意：本机 `os.tmpdir()` 指向 ~/.openclaw/tmp，脚本一律写项目 tmp/。

## 线上审计（2026-11-28，日志 2026-11-27 21:14 至 11-28 13:00 CST）

- 事故：飞书里收到"简历第九版…pdf"回显 9 遍 + "Sent. Reply with English + Chinese + why…" 草稿 + 正文。
  插件日志 `origText` 与用户所见一致，说明**原文进钩子前就已如此**；那条判 short、压缩超限被拒，按设计放行原文。
- transcript（`agents/main/agent/openclaw-agent.sqlite` 的 `transcript_events`，部分行 zstd 压缩）：
  message 工具发文件后写入两条同文 assistant 记录，`model` 分别为 `automation-result` 与 `delivery-mirror`
  （`openclawDeliveryMirror.kind = "message-tool-source-reply"`）；随后 deepseek-flash 的最终回复以这段说明开头重复 N 遍，
  `reasoningTokens: 0`，`promptTokens` 412,580。回显次数逐轮增长（2→3→5→7→9→12），因为 transcript 存的是带回显的原文。
- 81 条插件日志里 15 条是这个结构；13 条被压缩替换（用户看到干净版），2 条压缩被拒（原文漏出）。
- 压缩丢成品：4 条把英文成品删掉或整段译成中文（含一条"直接可贴"的作品说明）。
- 校验误伤：URL 正则把 "…?edit=1`，浏览器里已打开。" 整段当 URL；"GitHub" 对 "github.com" 因大小写被判新事实。
- 放行率 12/55（22%），远高于 5% 的目标；延迟 p50 约 1.8s、p90 约 3s、最大 3.4s，符合预期；deepseek 合计约 5.4 万 token。
- 处置：出站清洗、成品保留、校验修正，见 DESIGN。
