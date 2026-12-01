/**
 * ntfy (https://ntfy.sh): free push notifications, no account. Uses the JSON publish API so
 * titles can contain any characters. Anyone who knows the topic can read it, so topics must be
 * long random strings and messages must never include wallets or keys (enforced by the daemon).
 */
import type { Notifier } from "@minerdeck/core";

export type Post = (url: string, body: string, headers: Record<string, string>) => Promise<void>;

const TAGS: Record<number, string> = { 5: "rotating_light", 4: "warning" };

export function createNtfy(opts: { server: string; topic: string; post: Post }): Notifier {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(opts.topic)) {
    throw new Error("ntfy topic must be 16–64 letters, digits, _ or - (use a long random one)");
  }
  return {
    id: "ntfy",
    async send(n) {
      const tags = n.tags ?? (TAGS[n.priority] ? [TAGS[n.priority]!] : []);
      await opts.post(
        opts.server.replace(/\/+$/, "") + "/",
        JSON.stringify({ topic: opts.topic, title: n.title, message: n.message, priority: n.priority, tags }),
        { "Content-Type": "application/json" },
      );
    },
  };
}
