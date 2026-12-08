/**
 * minerdeck.json schema. Secrets (agent keys, notifier topics/tokens, password hash) live in a
 * separate secrets.json and are referenced by name, so the config can be shared for help
 * without leaking anything.
 */
import { z } from "zod";

const port = z.number().int().min(1).max(65_535);
const name = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/, "letters, digits, . _ - only");

export const ClockSettingsSchema = z
  .object({
    coreLockMHz: z.number().int().min(0).max(5000).optional(),
    coreOffsetMHz: z.number().int().min(-1000).max(1000).optional(),
    memLockMHz: z.number().int().min(0).max(30_000).optional(),
    memOffsetMHz: z.number().int().min(-3000).max(3000).optional(),
    powerLimitW: z.number().int().min(10).max(1000).optional(),
  })
  .strict();

export const ProfileSchema = z
  .object({
    name: z.string().min(1).max(80),
    /** Miner adapter id, e.g. "krig", "bzminer". */
    miner: z.string().min(1),
    /** Absolute path to the miner executable you installed. */
    exePath: z.string().min(1),
    pool: z.object({ adapter: z.string().min(1), url: z.string().min(1) }).strict(),
    worker: name,
    apiPort: port.default(12_000),
    clocks: ClockSettingsSchema.optional(),
    /** Extra miner arguments, passed as-is in an argv array (never through a shell). */
    extraArgs: z.array(z.string()).max(64).default([]),
    /** Log file for log-based miners (bzminer). */
    logPath: z.string().optional(),
  })
  .strict();

export const ThermalProtectionSchema = z
  .object({
    enabled: z.boolean().default(true),
    criticalTempC: z.number().min(50).max(115).default(85),
    durationSec: z.number().int().min(15).default(120),
    fallbackProfile: z.string().optional(),
  })
  .strict();

export const BreakevenAutostopSchema = z
  .object({
    enabled: z.boolean().default(false),
    minutes: z.number().int().min(5).default(60),
    resumeMarginPct: z.number().min(0).max(100).default(5),
    resumeMinutes: z.number().int().min(5).default(30),
    includeHeating: z.boolean().default(true),
  })
  .strict();

export const WatchdogSchema = z
  .object({
    enabled: z.boolean().default(true),
    startupGraceSec: z.number().int().min(0).default(45),
    noMinerSec: z.number().int().min(10).default(60),
    zeroHashrateSec: z.number().int().min(30).default(180),
    noShareMinutes: z.number().int().min(1).default(20),
    maxRestartsPerHour: z.number().int().min(1).default(4),
  })
  .strict();

export const TouRuleSchema = z
  .object({
    /** Optional days of week (0 = Sun … 6 = Sat). Omit for every day. */
    days: z.array(z.number().int().min(0).max(6)).max(7).optional(),
    /** Start hour in local time (0–23, inclusive). */
    startHour: z.number().int().min(0).max(23),
    /** End hour in local time (1–24, exclusive; may be < startHour for overnight windows). */
    endHour: z.number().int().min(1).max(24),
    pricePerKwh: z.number().min(0).max(5),
  })
  .strict();

export const ScheduleRuleSchema = z
  .object({
    name: z.string().min(1).max(80),
    /** Optional days of week (0 = Sun … 6 = Sat). Omit for every day. */
    days: z.array(z.number().int().min(0).max(6)).max(7).optional(),
    startHour: z.number().int().min(0).max(23),
    endHour: z.number().int().min(1).max(24),
    action: z.enum(["pause", "profile"]),
    profile: z.string().optional(),
  })
  .strict();

export const PowerMeterSchema = z
  .object({
    type: z.enum(["shelly-gen1", "shelly-gen2", "tasmota"]),
    url: z.url(),
    /** Relay/meter index (0 for single-channel plugs). */
    channel: z.number().int().min(0).max(3).default(0),
    /** Opt-in: allow MinerDeck to trigger a 5-second hard power-cycle on this plug. */
    allowPowerCycle: z.boolean().default(false),
  })
  .strict();

export const HeartbeatSchema = z
  .object({
    /** secrets.json values.<key> holding the dead-man ping URL (Healthchecks.io, Uptime Kuma, etc.). */
    urlSecret: z.string().default("heartbeatUrl"),
    intervalSec: z.number().int().min(60).max(86_400).default(300),
  })
  .strict();

export const ConfigSchema = z
  .object({
    $schema: z.string().optional(),
    version: z.literal(1),
    currency: z.string().length(3).default("USD"),
    /** Display unit for temperatures. Thresholds below are always stored in °C. */
    tempUnit: z.enum(["C", "F"]).default("C"),
    coin: z.string().min(1),
    wallet: z.string().min(8),
    pool: z.object({ adapter: z.string().min(1) }).strict(),
    price: z
      .object({
        adapter: z.string().min(1).default("coinbase"),
        /** Override the exchange base symbol per coin, e.g. { "pearl": "PEARL" }. */
        symbols: z.record(z.string(), z.string()).optional(),
      })
      .strict()
      .default({ adapter: "coinbase" }),
    electricity: z
      .object({
        pricePerKwh: z.number().min(0).max(5),
        heating: z
          .object({
            offsetFraction: z.number().min(0).max(1),
            months: z.array(z.number().int().min(1).max(12)).max(12),
          })
          .strict()
          .optional(),
        /** Optional Time-of-Use tariff windows (first matching rule overrides pricePerKwh). */
        tou: z.array(TouRuleSchema).max(24).optional(),
      })
      .strict(),
    server: z
      .object({
        port: port.default(8420),
        remoteAccess: z
          .object({
            enabled: z.boolean().default(false),
            /** CIDR allowlist; presets: Tailscale 100.64.0.0/10, fd7a:115c:a1e0::/48. */
            allow: z.array(z.string()).default(["100.64.0.0/10", "fd7a:115c:a1e0::/48"]),
          })
          .strict()
          .default({ enabled: false, allow: ["100.64.0.0/10", "fd7a:115c:a1e0::/48"] }),
      })
      .strict()
      .default({
        port: 8420,
        remoteAccess: { enabled: false, allow: ["100.64.0.0/10", "fd7a:115c:a1e0::/48"] },
      }),
    /** This machine. */
    machine: z
      .object({
        name: name,
        /** Optional fleet group tag (e.g. "office", "garage") for group controls. */
        group: name.optional(),
        /** Optional hardware purchase cost in configured fiat currency (for ROI / payback tracking). */
        hardwareCost: z.number().min(0).max(1_000_000).optional(),
        /** Optional smart plug / PDU for true AC wall power & hard reboot. */
        powerMeter: PowerMeterSchema.optional(),
        /**
         * Prevent OS idle sleep (display can still turn off):
         *   - "mining" (default): keep awake while a miner is running or autotuning
         *   - "always": keep awake whenever the daemon/agent is running
         *   - "off": never inhibit sleep
         */
        preventSleep: z.enum(["mining", "always", "off"]).default("mining"),
        profiles: z.record(z.string(), ProfileSchema),
        autostartProfile: z.string().optional(),
        watchdog: WatchdogSchema.default(WatchdogSchema.parse({})),
        thermalProtection: ThermalProtectionSchema.default(ThermalProtectionSchema.parse({})),
        breakevenAutostop: BreakevenAutostopSchema.default(BreakevenAutostopSchema.parse({})),
        schedules: z.array(ScheduleRuleSchema).max(24).default([]),
      })
      .strict(),
    /** Other rigs running `minerdeck agent`. Keys live in secrets.json under agents.<name>. */
    agents: z
      .array(
        z
          .object({
            name: name,
            url: z.url(),
            /** Optional fleet group tag (e.g. "office", "garage"). */
            group: name.optional(),
            /** Optional hardware purchase cost in configured fiat currency. */
            hardwareCost: z.number().min(0).max(1_000_000).optional(),
            /** SHA-256 fingerprint of the agent's certificate, pinned on first pairing. */
            certFingerprint: z
              .string()
              .regex(/^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/i)
              .optional(),
          })
          .strict(),
      )
      .default([]),
    notifiers: z
      .array(
        z.discriminatedUnion("type", [
          z
            .object({
              type: z.literal("ntfy"),
              server: z.url().default("https://ntfy.sh"),
              /** secrets.json key holding the topic. */
              topicSecret: z.string().default("ntfyTopic"),
            })
            .strict(),
          z
            .object({
              type: z.literal("webhook"),
              format: z.enum(["generic", "discord", "slack"]).default("generic"),
              /** secrets.json key holding the webhook URL. */
              urlSecret: z.string().default("webhookUrl"),
            })
            .strict(),
          z
            .object({
              type: z.literal("telegram"),
              /** secrets.json key holding the bot token. */
              botTokenSecret: z.string().default("telegramBotToken"),
              /** secrets.json key holding the target chat id. */
              chatIdSecret: z.string().default("telegramChatId"),
            })
            .strict(),
        ]),
      )
      .default([]),
    alerts: z
      .object({
        maxTempC: z.number().min(40).max(110).default(80),
        /** Alert when GPU VRAM/memory junction reaches this °C (when sensor exposes memTempC). */
        maxMemTempC: z.number().min(50).max(125).optional(),
        /** Alert when GPU fan drops below this % while core temp >= 60 °C (stalled fan detector). */
        minFanPct: z.number().min(0).max(100).optional(),
        /** Alert when rejected share percentage exceeds this threshold (after >= 20 shares). */
        maxRejectedPct: z.number().min(0.5).max(100).optional(),
        /** Alert when H/W efficiency drops by this % below rolling baseline. */
        efficiencyDropPct: z.number().min(1).max(100).optional(),
        hashrateDropPct: z.number().min(1).max(100).default(15),
        workerOfflineMinutes: z.number().int().min(1).default(15),
        priceMovePct: z.number().min(1).max(100).default(10),
      })
      .strict()
      .default({ maxTempC: 80, hashrateDropPct: 15, workerOfflineMinutes: 15, priceMovePct: 10 }),
    /** Optional dead-man switch heartbeat ping (Healthchecks.io, Uptime Kuma, etc.). */
    heartbeat: HeartbeatSchema.optional(),
    autotune: z
      .object({
        coreLockMHz: z
          .array(z.number().int().min(0))
          .min(2)
          .max(12)
          .default([0, 2400, 2250, 2100, 1950, 1800]),
        /** Optional power limits (W) to sweep alongside core clocks. */
        powerLimitW: z.array(z.number().int().min(0).max(1000)).max(6).optional(),
        /** Optional memory locks (MHz) to sweep alongside core clocks. */
        memLockMHz: z.array(z.number().int().min(0).max(30_000)).max(6).optional(),
        warmupSec: z.number().int().min(10).default(60),
        measureSec: z.number().int().min(30).default(150),
      })
      .strict()
      .default({ coreLockMHz: [0, 2400, 2250, 2100, 1950, 1800], warmupSec: 60, measureSec: 150 }),
  })
  .strict()
  .superRefine((c, ctx) => {
    const isValid = (key: string) => Object.hasOwn(c.machine.profiles, key);
    if (c.machine.autostartProfile && !isValid(c.machine.autostartProfile)) {
      ctx.addIssue({
        code: "custom",
        path: ["machine", "autostartProfile"],
        message: `no profile named "${c.machine.autostartProfile}"`,
      });
    }
    const fb = c.machine.thermalProtection.fallbackProfile;
    if (fb && !isValid(fb)) {
      ctx.addIssue({
        code: "custom",
        path: ["machine", "thermalProtection", "fallbackProfile"],
        message: `no profile named "${fb}"`,
      });
    }
    for (const [idx, s] of c.machine.schedules.entries()) {
      if (s.action === "profile") {
        if (!s.profile || !isValid(s.profile)) {
          ctx.addIssue({
            code: "custom",
            path: ["machine", "schedules", idx, "profile"],
            message: s.profile
              ? `no profile named "${s.profile}"`
              : "profile is required when action is profile",
          });
        }
      }
    }
  });

export type Config = z.infer<typeof ConfigSchema>;
export type Profile = z.infer<typeof ProfileSchema>;
export type WatchdogConfig = z.infer<typeof WatchdogSchema>;
export type ThermalProtectionConfig = z.infer<typeof ThermalProtectionSchema>;
export type BreakevenAutostopConfig = z.infer<typeof BreakevenAutostopSchema>;
export type TouRule = z.infer<typeof TouRuleSchema>;
export type ScheduleRule = z.infer<typeof ScheduleRuleSchema>;
export type PowerMeterConfig = z.infer<typeof PowerMeterSchema>;
export type HeartbeatConfig = z.infer<typeof HeartbeatSchema>;

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid config:\n  - ${issues.join("\n  - ")}`);
    this.name = "ConfigError";
  }
}

/** Validate and fill defaults. Throws ConfigError with one readable line per problem. */
export function parseConfig(raw: unknown): Config {
  const r = ConfigSchema.safeParse(raw);
  if (r.success) return r.data;
  throw new ConfigError(r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`));
}

/** JSON Schema for editor autocomplete (published as minerdeck.schema.json). */
export function configJsonSchema(): unknown {
  return z.toJSONSchema(ConfigSchema, { io: "input", unrepresentable: "any" });
}
