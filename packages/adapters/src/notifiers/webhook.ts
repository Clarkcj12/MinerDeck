/**
 * Webhook (Generic JSON, Discord, Slack) and Telegram Bot notifiers.
 */
import type { Notification, Notifier } from "@minerdeck/core";
import type { Post } from "./ntfy.js";

const DISCORD_COLORS: Record<number, number> = {
  5: 0xf2575c, // red
  4: 0xf5b84a, // amber
  3: 0x5aa9ff, // blue
  2: 0x8b93a7,
  1: 0x8b93a7,
};

export function createWebhook(opts: {
  url: string;
  format?: "generic" | "discord" | "slack";
  post: Post;
}): Notifier {
  const u = new URL(opts.url);
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error("webhook URL must be http:// or https://");
  }
  const format = opts.format ?? "generic";
  return {
    id: `webhook:${format}`,
    async send(n: Notification) {
      let body: unknown;
      if (format === "discord") {
        body = {
          embeds: [
            {
              title: n.title,
              description: n.message,
              color: DISCORD_COLORS[n.priority] ?? 0x5aa9ff,
            },
          ],
        };
      } else if (format === "slack") {
        body = { text: `*${n.title}*\n${n.message}` };
      } else {
        body = {
          source: "minerdeck",
          title: n.title,
          message: n.message,
          priority: n.priority,
          tags: n.tags ?? [],
          at: new Date().toISOString(),
        };
      }
      await opts.post(opts.url, JSON.stringify(body), { "Content-Type": "application/json" });
    },
  };
}

const TELEGRAM_TOKEN_RE = /^\d+:[A-Za-z0-9_-]{20,}$/;

export function createTelegram(opts: { botToken: string; chatId: string; post: Post }): Notifier {
  const token = opts.botToken.trim();
  if (!TELEGRAM_TOKEN_RE.test(token)) {
    throw new Error("Telegram bot token must match <digits>:<token>");
  }
  if (!opts.chatId.trim()) {
    throw new Error("Telegram chatId is required");
  }
  return {
    id: "telegram",
    async send(n: Notification) {
      const url = `https://api.telegram.org/bot${token}/sendMessage`;
      await opts.post(
        url,
        JSON.stringify({
          chat_id: opts.chatId.trim(),
          text: `${n.title}\n${n.message}`,
          disable_notification: n.priority <= 2,
        }),
        { "Content-Type": "application/json" },
      );
    },
  };
}
