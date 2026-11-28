import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
// @ts-ignore 纯 JS 核心，便于脱离 openclaw 单测
import { createQuestionCache, handleReplyPayload, resolveConfig } from "./src/router.mjs";

export default definePluginEntry({
  id: "brevity-router",
  name: "Brevity Router",
  description: "在最终回复发出前由判断器选档（short/medium/long），失败一律放行原文。",
  register(api) {
    const cfg = resolveConfig((api.pluginConfig ?? {}) as Record<string, unknown>);
    if (cfg.mode === "off" || Object.keys(cfg.channels).length === 0) {
      // 不注册任何钩子：feishu 的预览流式等行为与未安装时完全一致
      api.logger.info(`brevity-router: ${cfg.mode === "off" ? "mode=off" : "no channels configured"}, no hooks registered`);
      return;
    }
    const cache = createQuestionCache(cfg.questionTtlMs);

    api.on("message_received", (event, ctx) => {
      try {
        if (!Object.prototype.hasOwnProperty.call(cfg.channels, ctx.channelId)) return;
        if (typeof event.content !== "string" || !event.content.trim()) return;
        cache.put(event.content, {
          messageId: event.messageId ?? ctx.messageId,
          sessionKey: event.sessionKey ?? ctx.sessionKey,
        });
      } catch {
        /* 观察钩子，吞掉 */
      }
    });

    api.on(
      "reply_payload_sending",
      (event, ctx) => handleReplyPayload(event, ctx, { cfg, cache, logger: api.logger }),
      // 宿主超时同样放行；略高于插件内 budget，让插件先自行收尾写日志
      { timeoutMs: cfg.budgetMs + 3000 },
    );

    api.logger.info(`brevity-router: mode=${cfg.mode}, channels=${Object.keys(cfg.channels).join(",")}`);
  },
});
