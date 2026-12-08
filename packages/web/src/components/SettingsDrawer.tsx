import { useEffect, useRef, useState, type FormEvent } from "react";
import { currencySymbol, tempFromInput, tempInputValue, type TempUnit } from "../format.js";

interface ProfileCfg {
  name: string;
  miner: string;
  exePath: string;
  pool: { adapter: string; url: string };
  worker: string;
  apiPort: number;
  clocks?: {
    coreLockMHz?: number;
    coreOffsetMHz?: number;
    memLockMHz?: number;
    memOffsetMHz?: number;
    powerLimitW?: number;
  };
  extraArgs: string[];
  logPath?: string;
}

interface AgentCfg {
  name: string;
  url: string;
  group?: string;
  hardwareCost?: number;
  certFingerprint?: string;
}

interface PowerMeterCfg {
  type: "shelly-gen1" | "shelly-gen2" | "tasmota";
  url: string;
  channel: number;
  allowPowerCycle: boolean;
}

interface TouRuleCfg {
  days?: number[];
  startHour: number;
  endHour: number;
  pricePerKwh: number;
}

interface ScheduleRuleCfg {
  name: string;
  days?: number[];
  startHour: number;
  endHour: number;
  action: "pause" | "profile";
  profile?: string;
}

interface MinerDeckConfig {
  version: 1;
  currency: string;
  tempUnit?: TempUnit;
  coin: string;
  wallet: string;
  pool: { adapter: string };
  price: { adapter: string; symbols?: Record<string, string> };
  electricity: {
    pricePerKwh: number;
    heating?: { offsetFraction: number; months: number[] };
    tou?: TouRuleCfg[];
  };
  server: { port: number; remoteAccess: { enabled: boolean; allow: string[] } };
  machine: {
    name: string;
    group?: string;
    hardwareCost?: number;
    powerMeter?: PowerMeterCfg;
    preventSleep?: "mining" | "always" | "off";
    profiles: Record<string, ProfileCfg>;
    autostartProfile?: string;
    watchdog: {
      enabled: boolean;
      startupGraceSec: number;
      noMinerSec: number;
      zeroHashrateSec: number;
      noShareMinutes: number;
      maxRestartsPerHour: number;
    };
    thermalProtection: {
      enabled: boolean;
      criticalTempC: number;
      durationSec: number;
      fallbackProfile?: string;
    };
    breakevenAutostop: {
      enabled: boolean;
      minutes: number;
      resumeMarginPct: number;
      resumeMinutes: number;
      includeHeating: boolean;
    };
    schedules?: ScheduleRuleCfg[];
  };
  agents: AgentCfg[];
  notifiers: Array<
    | { type: "ntfy"; server: string; topicSecret: string }
    | { type: "webhook"; format: "generic" | "discord" | "slack"; urlSecret: string }
    | { type: "telegram"; botTokenSecret: string; chatIdSecret: string }
  >;
  alerts: {
    maxTempC: number;
    maxMemTempC?: number;
    minFanPct?: number;
    maxRejectedPct?: number;
    efficiencyDropPct?: number;
    hashrateDropPct: number;
    workerOfflineMinutes: number;
    priceMovePct: number;
  };
  autotune: {
    coreLockMHz: number[];
    powerLimitW?: number[];
    memLockMHz?: number[];
    warmupSec: number;
    measureSec: number;
  };
}

interface PairingStatus {
  active: boolean;
  paired: boolean;
  name: string | null;
  expiresAt: number | null;
  commands: Array<{ label: string; command: string }>;
  linuxCommands?: Array<{ label: string; command: string }>;
  pairedUrl: string | null;
}

interface Props {
  csrfToken: string;
  onClose: () => void;
  onSaved: () => void;
}

type Tab = "economics" | "guards" | "profiles" | "agents";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function optInt(raw: string): number | undefined {
  if (raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

/**
 * A °C threshold edited in the user's unit. Keeps the typed text as a draft so clearing the field
 * doesn't write 0 °F (−17.8 °C); only finite numbers are converted and stored.
 */
function TempInput({
  valueC,
  unit,
  onChangeC,
}: {
  valueC: number;
  unit: TempUnit;
  onChangeC: (c: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      type="number"
      step="any"
      value={draft ?? String(tempInputValue(valueC, unit))}
      onChange={(e) => {
        setDraft(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value.trim() !== "" && Number.isFinite(n)) onChangeC(tempFromInput(n, unit));
      }}
      onBlur={() => setDraft(null)}
    />
  );
}

export function SettingsDrawer({ csrfToken, onClose, onSaved }: Props) {
  const [tab, setTab] = useState<Tab>("economics");
  const [cfg, setCfg] = useState<MinerDeckConfig | null>(null);
  const [savedCfgJson, setSavedCfgJson] = useState<string>("");
  const [showDiff, setShowDiff] = useState(false);
  const [agentKeysPresent, setAgentKeysPresent] = useState<string[]>([]);
  const [canPersist, setCanPersist] = useState(true);
  const [canEdit, setCanEdit] = useState(true);
  const [newAgentKeys, setNewAgentKeys] = useState<Record<string, string>>({});
  const [newProfKey, setNewProfKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [issues, setIssues] = useState<string[]>([]);
  const [savedMsg, setSavedMsg] = useState("");
  const [pairName, setPairName] = useState("laptop");
  const [pairStatus, setPairStatus] = useState<PairingStatus | null>(null);
  const [pairCmdIdx, setPairCmdIdx] = useState(0);
  const [pairOs, setPairOs] = useState<"win" | "linux">("win");
  const [pairErr, setPairErr] = useState("");
  const [copied, setCopied] = useState(false);
  const [testAlertMsg, setTestAlertMsg] = useState("");

  // A reload (e.g. from the pairing poll) must never land on top of a save: none start while a save
  // is in flight (they run once it ends), and any that started before the save are discarded.
  const saving = useRef(false);
  const reloadAfterSave = useRef(false);
  const saveEpoch = useRef(0);

  const loadConfig = (): Promise<void> => {
    if (saving.current) {
      reloadAfterSave.current = true;
      return Promise.resolve();
    }
    const epoch = saveEpoch.current;
    return fetch("/api/config")
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (
          d: {
            config: MinerDeckConfig;
            agentKeysPresent: string[];
            canPersist: boolean;
            canEdit?: boolean;
          } | null,
        ) => {
          if (!d || epoch !== saveEpoch.current) return; // a save started since: this is stale
          setCfg(d.config);
          setSavedCfgJson(JSON.stringify(d.config, null, 2));
          setAgentKeysPresent(d.agentKeysPresent);
          setCanPersist(d.canPersist);
          setCanEdit(d.canEdit ?? true);
        },
      )
      .catch(() => setIssues(["Failed to load current config"]));
  };

  useEffect(() => {
    void loadConfig();
    void fetch("/api/pair/status")
      .then((r) => (r.ok ? (r.json() as Promise<PairingStatus>) : null))
      .then((st) => st && setPairStatus(st))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!pairStatus?.active) return;
    const id = window.setInterval(() => {
      void fetch("/api/pair/status")
        .then((r) => (r.ok ? (r.json() as Promise<PairingStatus>) : null))
        .then((st) => {
          if (!st) return;
          setPairStatus(st);
          if (st.paired) {
            void loadConfig();
            onSaved();
          }
        })
        .catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(id);
  }, [pairStatus?.active, onSaved]);

  const startPairing = async () => {
    setPairErr("");
    setCopied(false);
    try {
      const r = await fetch("/api/pair/start", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ name: pairName.trim() || "laptop" }),
      });
      const j = (await r.json()) as PairingStatus & { error?: string };
      if (!r.ok) {
        setPairErr(j.error ?? `Failed (${r.status})`);
        return;
      }
      setPairCmdIdx(0);
      setPairStatus(j);
    } catch {
      setPairErr("Could not start pairing");
    }
  };

  const sendTestAlert = async () => {
    setTestAlertMsg("Sending…");
    try {
      const r = await fetch("/api/alerts/test", {
        method: "POST",
        headers: { "X-CSRF-Token": csrfToken },
      });
      const j = (await r.json().catch(() => ({}))) as { result?: string; error?: string };
      setTestAlertMsg(r.ok ? (j.result ?? "Sent") : (j.error ?? `Failed (${r.status})`));
    } catch {
      setTestAlertMsg("Could not reach daemon");
    }
  };

  const exportConfigJson = () => {
    if (!cfg) return;
    const blob = new Blob([JSON.stringify(cfg, null, 2) + "\n"], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "minerdeck.json";
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const cancelPairing = async () => {
    await fetch("/api/pair/cancel", {
      method: "POST",
      headers: { "X-CSRF-Token": csrfToken },
    }).catch(() => undefined);
    setPairStatus(null);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    if (!cfg) return;
    setIssues([]);
    setSavedMsg("");
    setBusy(true);
    saving.current = true;
    saveEpoch.current++;
    try {
      // Clean optional empty fields so strict Zod validation passes cleanly
      const cleanedProfiles: Record<string, ProfileCfg> = {};
      for (const [k, p] of Object.entries(cfg.machine.profiles)) {
        const clocks = p.clocks
          ? Object.fromEntries(Object.entries(p.clocks).filter(([, v]) => v !== undefined))
          : undefined;
        const copy: ProfileCfg = {
          name: p.name,
          miner: p.miner,
          exePath: p.exePath,
          pool: { adapter: p.pool.adapter, url: p.pool.url },
          worker: p.worker,
          apiPort: p.apiPort,
          extraArgs: p.extraArgs,
          ...(clocks && Object.keys(clocks).length > 0 ? { clocks } : {}),
          ...(p.logPath?.trim() ? { logPath: p.logPath.trim() } : {}),
        };
        cleanedProfiles[k] = copy;
      }

      const cleanedAgents = cfg.agents.map((a) => ({
        name: a.name.trim(),
        url: a.url.trim(),
        ...(a.certFingerprint?.trim() ? { certFingerprint: a.certFingerprint.trim() } : {}),
      }));

      const payload: MinerDeckConfig = {
        ...cfg,
        machine: {
          ...cfg.machine,
          profiles: cleanedProfiles,
          ...(cfg.machine.autostartProfile ? { autostartProfile: cfg.machine.autostartProfile } : {}),
          thermalProtection: {
            enabled: cfg.machine.thermalProtection.enabled,
            criticalTempC: cfg.machine.thermalProtection.criticalTempC,
            durationSec: cfg.machine.thermalProtection.durationSec,
            ...(cfg.machine.thermalProtection.fallbackProfile
              ? { fallbackProfile: cfg.machine.thermalProtection.fallbackProfile }
              : {}),
          },
        },
        agents: cleanedAgents,
      };
      if (!cfg.machine.autostartProfile) delete payload.machine.autostartProfile;

      const res = await fetch("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ config: payload, agentKeys: newAgentKeys }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        config?: MinerDeckConfig;
        agentKeysPresent?: string[];
        issues?: string[];
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setIssues(data.issues ?? [data.error ?? `Save failed (${res.status})`]);
        return;
      }
      if (data.config) {
        setCfg(data.config);
        setSavedCfgJson(JSON.stringify(data.config, null, 2));
      }
      if (data.agentKeysPresent) setAgentKeysPresent(data.agentKeysPresent);
      setNewAgentKeys({});
      setSavedMsg(canPersist ? "Saved & applied live." : "Applied live (demo mode — not persisted to disk).");
      onSaved();
    } catch {
      setIssues(["Could not reach MinerDeck daemon"]);
    } finally {
      setBusy(false);
      saving.current = false;
      if (reloadAfterSave.current) {
        reloadAfterSave.current = false;
        void loadConfig();
      }
    }
  };

  if (!cfg) {
    return (
      <div className="drawer-backdrop" onClick={onClose}>
        <div className="drawer" onClick={(e) => e.stopPropagation()}>
          <div className="drawer-head">
            <h2>Settings</h2>
            <button onClick={onClose}>✕</button>
          </div>
          <div className="small">Loading…</div>
        </div>
      </div>
    );
  }
  const unit: TempUnit = cfg.tempUnit ?? "C";

  const heat = cfg.electricity.heating;
  const profileKeys = Object.keys(cfg.machine.profiles);

  const toggleMonth = (mo: number) => {
    const cur = heat?.months ?? [11, 12, 1, 2, 3];
    const next = cur.includes(mo) ? cur.filter((x) => x !== mo) : [...cur, mo].sort((a, b) => a - b);
    setCfg({
      ...cfg,
      electricity: {
        ...cfg.electricity,
        heating: { offsetFraction: heat?.offsetFraction ?? 0.38, months: next },
      },
    });
  };

  const updateProfile = (key: string, patch: Partial<ProfileCfg>) => {
    setCfg({
      ...cfg,
      machine: {
        ...cfg.machine,
        profiles: {
          ...cfg.machine.profiles,
          [key]: { ...cfg.machine.profiles[key]!, ...patch },
        },
      },
    });
  };

  const addProfile = () => {
    const key = (newProfKey.trim() || `p${profileKeys.length + 1}`).replace(/[^A-Za-z0-9._-]/g, "");
    if (!key || key in cfg.machine.profiles) return;
    const first = cfg.machine.profiles[profileKeys[0] ?? ""];
    setCfg({
      ...cfg,
      machine: {
        ...cfg.machine,
        profiles: {
          ...cfg.machine.profiles,
          [key]: {
            name: key,
            miner: first?.miner ?? "krig",
            exePath: first?.exePath ?? "",
            pool: {
              adapter: cfg.pool.adapter,
              url: first?.pool.url ?? "stratum+ssl://prl.kryptex.network:8048",
            },
            worker: first?.worker ?? cfg.machine.name,
            apiPort: first?.apiPort ?? 12000,
            extraArgs: [],
          },
        },
      },
    });
    setNewProfKey("");
  };

  const deleteProfile = (key: string) => {
    if (profileKeys.length <= 1) return;
    const rest = { ...cfg.machine.profiles };
    delete rest[key];
    const nextTp = { ...cfg.machine.thermalProtection };
    if (nextTp.fallbackProfile === key) delete nextTp.fallbackProfile;
    const nextSchedules = (cfg.machine.schedules ?? []).filter(
      (s) => !(s.action === "profile" && s.profile === key),
    );
    setCfg({
      ...cfg,
      machine: {
        ...cfg.machine,
        profiles: rest,
        thermalProtection: nextTp,
        schedules: nextSchedules,
        ...(cfg.machine.autostartProfile === key ? { autostartProfile: Object.keys(rest)[0] } : {}),
      },
    });
  };

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <form className="drawer" onClick={(e) => e.stopPropagation()} onSubmit={(e) => void save(e)}>
        <div className="drawer-head">
          <h2>Settings</h2>
          <button type="button" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="btns" style={{ marginTop: 0 }}>
          {(
            [
              ["economics", "Economics"],
              ["guards", "Guards & Alerts"],
              ["profiles", `Profiles (${profileKeys.length})`],
              ["agents", `Agents (${cfg.agents.length})`],
            ] as const
          ).map(([id, lbl]) => (
            <button key={id} type="button" className={tab === id ? "active" : ""} onClick={() => setTab(id)}>
              {lbl}
            </button>
          ))}
        </div>

        {!canEdit && (
          <div className="small">
            Read-only: settings and rig pairing can only be changed on the mining PC itself (localhost).
          </div>
        )}

        <fieldset
          className="drawer-body"
          // Locked while saving too, so the save's response can't overwrite edits made meanwhile.
          disabled={!canEdit || busy}
          style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
        >
          {tab === "economics" && (
            <>
              <div className="form-grid">
                <label>
                  <span className="label">Electricity ($/kWh)</span>
                  <input
                    type="number"
                    step="any"
                    min="0"
                    max="5"
                    value={cfg.electricity.pricePerKwh}
                    onChange={(e) =>
                      setCfg({
                        ...cfg,
                        electricity: { ...cfg.electricity, pricePerKwh: Number(e.target.value) || 0 },
                      })
                    }
                  />
                </label>
                <label>
                  <span className="label">Machine name</span>
                  <input
                    value={cfg.machine.name}
                    onChange={(e) => setCfg({ ...cfg, machine: { ...cfg.machine, name: e.target.value } })}
                  />
                </label>
              </div>

              <div className="form-grid">
                <label>
                  <span className="label">Rig group (optional)</span>
                  <input
                    placeholder="e.g. office, garage"
                    value={cfg.machine.group ?? ""}
                    onChange={(e) => {
                      const nextM = { ...cfg.machine };
                      if (e.target.value.trim()) nextM.group = e.target.value.trim();
                      else delete nextM.group;
                      setCfg({ ...cfg, machine: nextM });
                    }}
                  />
                </label>
                <label>
                  <span className="label">Hardware cost ({currencySymbol(cfg.currency).trim()}, ROI)</span>
                  <input
                    type="number"
                    min="0"
                    step="10"
                    placeholder="0"
                    value={cfg.machine.hardwareCost ?? ""}
                    onChange={(e) => {
                      const nextM = { ...cfg.machine };
                      const v = Number(e.target.value);
                      if (e.target.value.trim() !== "" && Number.isFinite(v) && v >= 0)
                        nextM.hardwareCost = v;
                      else delete nextM.hardwareCost;
                      setCfg({ ...cfg, machine: nextM });
                    }}
                  />
                </label>
              </div>

              <label>
                <span className="label">Prevent OS sleep</span>
                <select
                  value={cfg.machine.preventSleep ?? "mining"}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      machine: {
                        ...cfg.machine,
                        preventSleep: e.target.value as "mining" | "always" | "off",
                      },
                    })
                  }
                >
                  <option value="mining">While mining (default — display can still turn off)</option>
                  <option value="always">Always while MinerDeck is running</option>
                  <option value="off">Off (allow OS sleep)</option>
                </select>
              </label>

              <div className="section-box">
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={Boolean(cfg.machine.powerMeter)}
                    onChange={(e) => {
                      const nextM = { ...cfg.machine };
                      if (e.target.checked) {
                        nextM.powerMeter = {
                          type: "shelly-gen2",
                          url: "http://192.168.1.50",
                          channel: 0,
                          allowPowerCycle: false,
                        };
                      } else {
                        delete nextM.powerMeter;
                      }
                      setCfg({ ...cfg, machine: nextM });
                    }}
                  />
                  <span>Smart-plug wall power meter (Shelly / Tasmota)</span>
                </label>
                {cfg.machine.powerMeter && (
                  <>
                    <div className="form-grid" style={{ marginTop: 8 }}>
                      <label>
                        <span className="small">Plug type</span>
                        <select
                          value={cfg.machine.powerMeter.type}
                          onChange={(e) =>
                            setCfg({
                              ...cfg,
                              machine: {
                                ...cfg.machine,
                                powerMeter: {
                                  ...cfg.machine.powerMeter!,
                                  type: e.target.value as PowerMeterCfg["type"],
                                },
                              },
                            })
                          }
                        >
                          <option value="shelly-gen2">Shelly Plus (Gen2)</option>
                          <option value="shelly-gen1">Shelly (Gen1)</option>
                          <option value="tasmota">Tasmota</option>
                        </select>
                      </label>
                      <label>
                        <span className="small">Channel (0–3)</span>
                        <input
                          type="number"
                          min="0"
                          max="3"
                          value={cfg.machine.powerMeter.channel}
                          onChange={(e) =>
                            setCfg({
                              ...cfg,
                              machine: {
                                ...cfg.machine,
                                powerMeter: {
                                  ...cfg.machine.powerMeter!,
                                  channel: Number(e.target.value) || 0,
                                },
                              },
                            })
                          }
                        />
                      </label>
                    </div>
                    <label style={{ marginTop: 6 }}>
                      <span className="small">Plug HTTP URL</span>
                      <input
                        value={cfg.machine.powerMeter.url}
                        placeholder="http://192.168.1.50"
                        onChange={(e) =>
                          setCfg({
                            ...cfg,
                            machine: {
                              ...cfg.machine,
                              powerMeter: { ...cfg.machine.powerMeter!, url: e.target.value },
                            },
                          })
                        }
                      />
                    </label>
                    <label className="check-row" style={{ marginTop: 6 }}>
                      <input
                        type="checkbox"
                        checked={cfg.machine.powerMeter.allowPowerCycle}
                        onChange={(e) =>
                          setCfg({
                            ...cfg,
                            machine: {
                              ...cfg.machine,
                              powerMeter: {
                                ...cfg.machine.powerMeter!,
                                allowPowerCycle: e.target.checked,
                              },
                            },
                          })
                        }
                      />
                      <span className="small">Allow 5-second hard power-cycle from dashboard</span>
                    </label>
                  </>
                )}
              </div>

              <label>
                <span className="label">Wallet address</span>
                <input value={cfg.wallet} onChange={(e) => setCfg({ ...cfg, wallet: e.target.value })} />
              </label>

              <div className="section-box">
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={Boolean(heat && heat.offsetFraction > 0)}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setCfg({
                          ...cfg,
                          electricity: {
                            ...cfg.electricity,
                            heating: {
                              offsetFraction: heat?.offsetFraction || 0.38,
                              months: heat?.months ?? [11, 12, 1, 2, 3],
                            },
                          },
                        });
                      } else {
                        const elec = { pricePerKwh: cfg.electricity.pricePerKwh };
                        setCfg({ ...cfg, electricity: elec });
                      }
                    }}
                  />
                  <span>Winter heating offset (GPU heat replaces home heating)</span>
                </label>

                {heat && (
                  <>
                    <label style={{ marginTop: 8 }}>
                      <span className="label">
                        Offset fraction (0.3–0.4 heat pump · 1.0 electric resistance)
                      </span>
                      <input
                        type="number"
                        step="any"
                        min="0"
                        max="1"
                        value={heat.offsetFraction}
                        onChange={(e) =>
                          setCfg({
                            ...cfg,
                            electricity: {
                              ...cfg.electricity,
                              heating: { ...heat, offsetFraction: Number(e.target.value) || 0 },
                            },
                          })
                        }
                      />
                    </label>
                    <div className="label" style={{ marginTop: 8 }}>
                      Heating months
                    </div>
                    <div className="month-grid">
                      {MONTHS.map((m, idx) => (
                        <button
                          key={m}
                          type="button"
                          className={heat.months.includes(idx + 1) ? "active" : ""}
                          onClick={() => toggleMonth(idx + 1)}
                        >
                          {m}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>

              <div className="section-box">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div className="label">Time-of-Use (TOU) tariff windows</div>
                  <button
                    type="button"
                    style={{ padding: "3px 8px", fontSize: 12 }}
                    onClick={() =>
                      setCfg({
                        ...cfg,
                        electricity: {
                          ...cfg.electricity,
                          tou: [
                            ...(cfg.electricity.tou ?? []),
                            { startHour: 16, endHour: 21, pricePerKwh: cfg.electricity.pricePerKwh * 1.5 },
                          ],
                        },
                      })
                    }
                  >
                    + Add window
                  </button>
                </div>
                <div className="small" style={{ marginTop: 4 }}>
                  Optional peak/off-peak rates (local hours 0–24). First matching window overrides the base
                  tariff.
                </div>
                {(cfg.electricity.tou ?? []).map((rule, idx) => (
                  <div key={idx} className="form-grid" style={{ marginTop: 8, alignItems: "end" }}>
                    <label>
                      <span className="small">Start–End hour (0–24)</span>
                      <div style={{ display: "flex", gap: 6 }}>
                        <input
                          type="number"
                          min="0"
                          max="23"
                          value={rule.startHour}
                          onChange={(e) => {
                            const next = [...(cfg.electricity.tou ?? [])];
                            next[idx] = { ...rule, startHour: Number(e.target.value) || 0 };
                            setCfg({ ...cfg, electricity: { ...cfg.electricity, tou: next } });
                          }}
                        />
                        <input
                          type="number"
                          min="1"
                          max="24"
                          value={rule.endHour}
                          onChange={(e) => {
                            const next = [...(cfg.electricity.tou ?? [])];
                            next[idx] = { ...rule, endHour: Number(e.target.value) || 24 };
                            setCfg({ ...cfg, electricity: { ...cfg.electricity, tou: next } });
                          }}
                        />
                      </div>
                    </label>
                    <label>
                      <span className="small">Rate ({currencySymbol(cfg.currency).trim()}/kWh)</span>
                      <div style={{ display: "flex", gap: 6 }}>
                        <input
                          type="number"
                          step="any"
                          min="0"
                          max="5"
                          value={rule.pricePerKwh}
                          onChange={(e) => {
                            const next = [...(cfg.electricity.tou ?? [])];
                            next[idx] = { ...rule, pricePerKwh: Number(e.target.value) || 0 };
                            setCfg({ ...cfg, electricity: { ...cfg.electricity, tou: next } });
                          }}
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const next = (cfg.electricity.tou ?? []).filter((_, i) => i !== idx);
                            const elec = { ...cfg.electricity };
                            if (next.length) elec.tou = next;
                            else delete elec.tou;
                            setCfg({ ...cfg, electricity: elec });
                          }}
                        >
                          ✕
                        </button>
                      </div>
                    </label>
                  </div>
                ))}
              </div>
            </>
          )}

          {tab === "guards" && (
            <>
              <div className="section-box">
                <div className="label">Display</div>
                <div className="form-grid" style={{ marginTop: 6 }}>
                  <label>
                    <span className="small">Temperature unit (dashboard, settings and alerts)</span>
                    <select
                      value={unit}
                      onChange={(e) => setCfg({ ...cfg, tempUnit: e.target.value as TempUnit })}
                    >
                      <option value="F">Fahrenheit (°F)</option>
                      <option value="C">Celsius (°C)</option>
                    </select>
                  </label>
                </div>
              </div>
              <div className="section-box">
                <div className="label">Alerts</div>
                <div className="form-grid" style={{ marginTop: 6 }}>
                  <label>
                    <span className="small">Max temp alert (°{unit})</span>
                    <TempInput
                      key={`max-${unit}`}
                      valueC={cfg.alerts.maxTempC}
                      unit={unit}
                      onChangeC={(c) => setCfg({ ...cfg, alerts: { ...cfg.alerts, maxTempC: c } })}
                    />
                  </label>
                  <label>
                    <span className="small">Hashrate drop (%)</span>
                    <input
                      type="number"
                      value={cfg.alerts.hashrateDropPct}
                      onChange={(e) =>
                        setCfg({ ...cfg, alerts: { ...cfg.alerts, hashrateDropPct: Number(e.target.value) } })
                      }
                    />
                  </label>
                  <label>
                    <span className="small">Worker offline (min)</span>
                    <input
                      type="number"
                      value={cfg.alerts.workerOfflineMinutes}
                      onChange={(e) =>
                        setCfg({
                          ...cfg,
                          alerts: { ...cfg.alerts, workerOfflineMinutes: Number(e.target.value) },
                        })
                      }
                    />
                  </label>
                  <label>
                    <span className="small">Price move alert (%)</span>
                    <input
                      type="number"
                      value={cfg.alerts.priceMovePct}
                      onChange={(e) =>
                        setCfg({ ...cfg, alerts: { ...cfg.alerts, priceMovePct: Number(e.target.value) } })
                      }
                    />
                  </label>
                  <label>
                    <span className="small">Max VRAM temp (°{unit}, opt.)</span>
                    <input
                      type="number"
                      step="any"
                      placeholder="off"
                      value={
                        cfg.alerts.maxMemTempC != null ? tempInputValue(cfg.alerts.maxMemTempC, unit) : ""
                      }
                      onChange={(e) => {
                        const nextAl = { ...cfg.alerts };
                        const n = Number(e.target.value);
                        if (e.target.value.trim() !== "" && Number.isFinite(n)) {
                          nextAl.maxMemTempC = tempFromInput(n, unit);
                        } else {
                          delete nextAl.maxMemTempC;
                        }
                        setCfg({ ...cfg, alerts: nextAl });
                      }}
                    />
                  </label>
                  <label>
                    <span className="small">Min fan % when hot (opt.)</span>
                    <input
                      type="number"
                      placeholder="off (e.g. 15)"
                      value={cfg.alerts.minFanPct ?? ""}
                      onChange={(e) => {
                        const nextAl = { ...cfg.alerts };
                        const v = optInt(e.target.value);
                        if (v !== undefined) nextAl.minFanPct = v;
                        else delete nextAl.minFanPct;
                        setCfg({ ...cfg, alerts: nextAl });
                      }}
                    />
                  </label>
                  <label>
                    <span className="small">Max rejected shares % (opt.)</span>
                    <input
                      type="number"
                      step="any"
                      placeholder="off (e.g. 5)"
                      value={cfg.alerts.maxRejectedPct ?? ""}
                      onChange={(e) => {
                        const nextAl = { ...cfg.alerts };
                        const n = Number(e.target.value);
                        if (e.target.value.trim() !== "" && Number.isFinite(n)) nextAl.maxRejectedPct = n;
                        else delete nextAl.maxRejectedPct;
                        setCfg({ ...cfg, alerts: nextAl });
                      }}
                    />
                  </label>
                  <label>
                    <span className="small">Efficiency drop % (H/W, opt.)</span>
                    <input
                      type="number"
                      step="any"
                      placeholder="off (e.g. 15)"
                      value={cfg.alerts.efficiencyDropPct ?? ""}
                      onChange={(e) => {
                        const nextAl = { ...cfg.alerts };
                        const n = Number(e.target.value);
                        if (e.target.value.trim() !== "" && Number.isFinite(n)) nextAl.efficiencyDropPct = n;
                        else delete nextAl.efficiencyDropPct;
                        setCfg({ ...cfg, alerts: nextAl });
                      }}
                    />
                  </label>
                </div>
                <div className="btns" style={{ marginTop: 8, alignItems: "center" }}>
                  <button type="button" onClick={() => void sendTestAlert()}>
                    Send test alert
                  </button>
                  {testAlertMsg && <span className="small">{testAlertMsg}</span>}
                </div>
              </div>

              <div className="section-box">
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={cfg.machine.watchdog.enabled}
                    onChange={(e) =>
                      setCfg({
                        ...cfg,
                        machine: {
                          ...cfg.machine,
                          watchdog: { ...cfg.machine.watchdog, enabled: e.target.checked },
                        },
                      })
                    }
                  />
                  <span>Watchdog (auto-start &amp; restart stalled miners)</span>
                </label>
                <div className="form-grid" style={{ marginTop: 8 }}>
                  <label>
                    <span className="small">No-share timeout (min)</span>
                    <input
                      type="number"
                      value={cfg.machine.watchdog.noShareMinutes}
                      onChange={(e) =>
                        setCfg({
                          ...cfg,
                          machine: {
                            ...cfg.machine,
                            watchdog: { ...cfg.machine.watchdog, noShareMinutes: Number(e.target.value) },
                          },
                        })
                      }
                    />
                  </label>
                  <label>
                    <span className="small">Max restarts / hour</span>
                    <input
                      type="number"
                      value={cfg.machine.watchdog.maxRestartsPerHour}
                      onChange={(e) =>
                        setCfg({
                          ...cfg,
                          machine: {
                            ...cfg.machine,
                            watchdog: { ...cfg.machine.watchdog, maxRestartsPerHour: Number(e.target.value) },
                          },
                        })
                      }
                    />
                  </label>
                </div>
              </div>

              <div className="section-box">
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={cfg.machine.thermalProtection.enabled}
                    onChange={(e) =>
                      setCfg({
                        ...cfg,
                        machine: {
                          ...cfg.machine,
                          thermalProtection: { ...cfg.machine.thermalProtection, enabled: e.target.checked },
                        },
                      })
                    }
                  />
                  <span>Thermal protection (fallback profile or stop if critically hot)</span>
                </label>
                <div className="form-grid" style={{ marginTop: 8 }}>
                  <label>
                    <span className="small">Critical temp (°{unit})</span>
                    <TempInput
                      key={`crit-${unit}`}
                      valueC={cfg.machine.thermalProtection.criticalTempC}
                      unit={unit}
                      onChangeC={(c) =>
                        setCfg({
                          ...cfg,
                          machine: {
                            ...cfg.machine,
                            thermalProtection: { ...cfg.machine.thermalProtection, criticalTempC: c },
                          },
                        })
                      }
                    />
                  </label>
                  <label>
                    <span className="small">Duration (sec)</span>
                    <input
                      type="number"
                      value={cfg.machine.thermalProtection.durationSec}
                      onChange={(e) =>
                        setCfg({
                          ...cfg,
                          machine: {
                            ...cfg.machine,
                            thermalProtection: {
                              ...cfg.machine.thermalProtection,
                              durationSec: Number(e.target.value),
                            },
                          },
                        })
                      }
                    />
                  </label>
                </div>
                <label style={{ marginTop: 8 }}>
                  <span className="small">Fallback profile (empty = stop miner)</span>
                  <select
                    value={cfg.machine.thermalProtection.fallbackProfile ?? ""}
                    onChange={(e) => {
                      const nextTp = { ...cfg.machine.thermalProtection };
                      if (e.target.value) nextTp.fallbackProfile = e.target.value;
                      else delete nextTp.fallbackProfile;
                      setCfg({
                        ...cfg,
                        machine: {
                          ...cfg.machine,
                          thermalProtection: nextTp,
                        },
                      });
                    }}
                  >
                    <option value="">Stop miner</option>
                    {profileKeys.map((k) => (
                      <option key={k} value={k}>
                        {cfg.machine.profiles[k]!.name} ({k})
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="section-box">
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={cfg.machine.breakevenAutostop.enabled}
                    onChange={(e) =>
                      setCfg({
                        ...cfg,
                        machine: {
                          ...cfg.machine,
                          breakevenAutostop: { ...cfg.machine.breakevenAutostop, enabled: e.target.checked },
                        },
                      })
                    }
                  />
                  <span>Break-even auto-pause &amp; hysteresis auto-resume</span>
                </label>
                <div className="form-grid" style={{ marginTop: 8 }}>
                  <label>
                    <span className="small">Pause after below (min)</span>
                    <input
                      type="number"
                      value={cfg.machine.breakevenAutostop.minutes}
                      onChange={(e) =>
                        setCfg({
                          ...cfg,
                          machine: {
                            ...cfg.machine,
                            breakevenAutostop: {
                              ...cfg.machine.breakevenAutostop,
                              minutes: Number(e.target.value),
                            },
                          },
                        })
                      }
                    />
                  </label>
                  <label>
                    <span className="small">Resume margin (% above)</span>
                    <input
                      type="number"
                      step="any"
                      value={cfg.machine.breakevenAutostop.resumeMarginPct}
                      onChange={(e) =>
                        setCfg({
                          ...cfg,
                          machine: {
                            ...cfg.machine,
                            breakevenAutostop: {
                              ...cfg.machine.breakevenAutostop,
                              resumeMarginPct: Number(e.target.value),
                            },
                          },
                        })
                      }
                    />
                  </label>
                  <label>
                    <span className="small">Resume sustain (min)</span>
                    <input
                      type="number"
                      value={cfg.machine.breakevenAutostop.resumeMinutes}
                      onChange={(e) =>
                        setCfg({
                          ...cfg,
                          machine: {
                            ...cfg.machine,
                            breakevenAutostop: {
                              ...cfg.machine.breakevenAutostop,
                              resumeMinutes: Number(e.target.value),
                            },
                          },
                        })
                      }
                    />
                  </label>
                  <label className="check-row" style={{ alignSelf: "end", paddingBottom: 8 }}>
                    <input
                      type="checkbox"
                      checked={cfg.machine.breakevenAutostop.includeHeating}
                      onChange={(e) =>
                        setCfg({
                          ...cfg,
                          machine: {
                            ...cfg.machine,
                            breakevenAutostop: {
                              ...cfg.machine.breakevenAutostop,
                              includeHeating: e.target.checked,
                            },
                          },
                        })
                      }
                    />
                    <span className="small">Include heating offset</span>
                  </label>
                </div>
              </div>

              <div className="section-box">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div className="label">Mining schedules (quiet / peak hours)</div>
                  <button
                    type="button"
                    style={{ padding: "3px 8px", fontSize: 12 }}
                    onClick={() =>
                      setCfg({
                        ...cfg,
                        machine: {
                          ...cfg.machine,
                          schedules: [
                            ...(cfg.machine.schedules ?? []),
                            { name: "Peak pause", startHour: 16, endHour: 21, action: "pause" },
                          ],
                        },
                      })
                    }
                  >
                    + Add schedule
                  </button>
                </div>
                {(cfg.machine.schedules ?? []).map((sch, idx) => (
                  <div key={idx} className="form-grid" style={{ marginTop: 8, alignItems: "end" }}>
                    <label>
                      <span className="small">Label</span>
                      <input
                        value={sch.name}
                        onChange={(e) => {
                          const next = [...(cfg.machine.schedules ?? [])];
                          next[idx] = { ...sch, name: e.target.value };
                          setCfg({ ...cfg, machine: { ...cfg.machine, schedules: next } });
                        }}
                      />
                    </label>
                    <label>
                      <span className="small">Hours (start–end)</span>
                      <div style={{ display: "flex", gap: 6 }}>
                        <input
                          type="number"
                          min="0"
                          max="23"
                          value={sch.startHour}
                          onChange={(e) => {
                            const next = [...(cfg.machine.schedules ?? [])];
                            next[idx] = { ...sch, startHour: Number(e.target.value) || 0 };
                            setCfg({ ...cfg, machine: { ...cfg.machine, schedules: next } });
                          }}
                        />
                        <input
                          type="number"
                          min="1"
                          max="24"
                          value={sch.endHour}
                          onChange={(e) => {
                            const next = [...(cfg.machine.schedules ?? [])];
                            next[idx] = { ...sch, endHour: Number(e.target.value) || 24 };
                            setCfg({ ...cfg, machine: { ...cfg.machine, schedules: next } });
                          }}
                        />
                      </div>
                    </label>
                    <label>
                      <span className="small">Action</span>
                      <select
                        value={sch.action}
                        onChange={(e) => {
                          const act = e.target.value as "pause" | "profile";
                          const next = [...(cfg.machine.schedules ?? [])];
                          if (act === "profile") {
                            next[idx] = { ...sch, action: act, profile: sch.profile ?? profileKeys[0] ?? "" };
                          } else {
                            const { profile: _removed, ...rest } = sch;
                            next[idx] = { ...rest, action: act };
                          }
                          setCfg({ ...cfg, machine: { ...cfg.machine, schedules: next } });
                        }}
                      >
                        <option value="pause">Pause miner</option>
                        <option value="profile">Switch profile</option>
                      </select>
                    </label>
                    <div style={{ display: "flex", gap: 6, alignItems: "end" }}>
                      {sch.action === "profile" && (
                        <select
                          value={sch.profile ?? ""}
                          onChange={(e) => {
                            const next = [...(cfg.machine.schedules ?? [])];
                            next[idx] = { ...sch, profile: e.target.value };
                            setCfg({ ...cfg, machine: { ...cfg.machine, schedules: next } });
                          }}
                        >
                          {profileKeys.map((k) => (
                            <option key={k} value={k}>
                              {cfg.machine.profiles[k]!.name}
                            </option>
                          ))}
                        </select>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          setCfg({
                            ...cfg,
                            machine: {
                              ...cfg.machine,
                              schedules: (cfg.machine.schedules ?? []).filter((_, i) => i !== idx),
                            },
                          })
                        }
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          {tab === "profiles" && (
            <>
              <label>
                <span className="label">Autostart profile</span>
                <select
                  value={cfg.machine.autostartProfile ?? ""}
                  onChange={(e) => {
                    const nextMachine = { ...cfg.machine };
                    if (e.target.value) nextMachine.autostartProfile = e.target.value;
                    else delete nextMachine.autostartProfile;
                    setCfg({ ...cfg, machine: nextMachine });
                  }}
                >
                  <option value="">None</option>
                  {profileKeys.map((k) => (
                    <option key={k} value={k}>
                      {cfg.machine.profiles[k]!.name} ({k})
                    </option>
                  ))}
                </select>
              </label>

              {Object.entries(cfg.machine.profiles).map(([key, p]) => (
                <div key={key} className="section-box">
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <b>
                      {p.name} <span className="small">({key})</span>
                    </b>
                    {profileKeys.length > 1 && (
                      <button
                        type="button"
                        onClick={() => deleteProfile(key)}
                        style={{ padding: "3px 8px", fontSize: 12 }}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                  <div className="form-grid" style={{ marginTop: 8 }}>
                    <label>
                      <span className="small">Label</span>
                      <input value={p.name} onChange={(e) => updateProfile(key, { name: e.target.value })} />
                    </label>
                    <label>
                      <span className="small">Adapter</span>
                      <select value={p.miner} onChange={(e) => updateProfile(key, { miner: e.target.value })}>
                        <option value="krig">krig</option>
                        <option value="bzminer">bzminer</option>
                        <option value="lolminer">lolminer</option>
                        <option value="rigel">rigel</option>
                      </select>
                    </label>
                    <label>
                      <span className="small">Worker</span>
                      <input
                        value={p.worker}
                        onChange={(e) => updateProfile(key, { worker: e.target.value })}
                      />
                    </label>
                    <label>
                      <span className="small">API port</span>
                      <input
                        type="number"
                        value={p.apiPort}
                        onChange={(e) => updateProfile(key, { apiPort: Number(e.target.value) || 12000 })}
                      />
                    </label>
                  </div>
                  <label style={{ marginTop: 6 }}>
                    <span className="small">Executable path</span>
                    <input
                      value={p.exePath}
                      onChange={(e) => updateProfile(key, { exePath: e.target.value })}
                    />
                  </label>
                  <label style={{ marginTop: 6 }}>
                    <span className="small">Pool stratum URL</span>
                    <input
                      value={p.pool.url}
                      onChange={(e) => updateProfile(key, { pool: { ...p.pool, url: e.target.value } })}
                    />
                  </label>
                  {p.miner === "bzminer" && (
                    <label style={{ marginTop: 6 }}>
                      <span className="small">BzMiner log path</span>
                      <input
                        value={p.logPath ?? ""}
                        onChange={(e) => updateProfile(key, { logPath: e.target.value })}
                      />
                    </label>
                  )}
                  <div className="form-grid" style={{ marginTop: 6 }}>
                    <label>
                      <span className="small">Core lock (MHz)</span>
                      <input
                        type="number"
                        placeholder="stock"
                        value={p.clocks?.coreLockMHz ?? ""}
                        onChange={(e) => {
                          const v = optInt(e.target.value);
                          const c = { ...p.clocks };
                          if (v === undefined) delete c.coreLockMHz;
                          else c.coreLockMHz = v;
                          updateProfile(key, { clocks: c });
                        }}
                      />
                    </label>
                    <label>
                      <span className="small">Core offset (MHz)</span>
                      <input
                        type="number"
                        placeholder="none"
                        value={p.clocks?.coreOffsetMHz ?? ""}
                        onChange={(e) => {
                          const v = optInt(e.target.value);
                          const c = { ...p.clocks };
                          if (v === undefined) delete c.coreOffsetMHz;
                          else c.coreOffsetMHz = v;
                          updateProfile(key, { clocks: c });
                        }}
                      />
                    </label>
                    <label>
                      <span className="small">Mem lock (MHz)</span>
                      <input
                        type="number"
                        placeholder="stock"
                        value={p.clocks?.memLockMHz ?? ""}
                        onChange={(e) => {
                          const v = optInt(e.target.value);
                          const c = { ...p.clocks };
                          if (v === undefined) delete c.memLockMHz;
                          else c.memLockMHz = v;
                          updateProfile(key, { clocks: c });
                        }}
                      />
                    </label>
                    <label>
                      <span className="small">Power limit (W)</span>
                      <input
                        type="number"
                        placeholder="stock"
                        value={p.clocks?.powerLimitW ?? ""}
                        onChange={(e) => {
                          const v = optInt(e.target.value);
                          const c = { ...p.clocks };
                          if (v === undefined) delete c.powerLimitW;
                          else c.powerLimitW = v;
                          updateProfile(key, { clocks: c });
                        }}
                      />
                    </label>
                  </div>
                </div>
              ))}

              <div style={{ display: "flex", gap: 8 }}>
                <input
                  placeholder="New profile id (e.g. stock)"
                  value={newProfKey}
                  onChange={(e) => setNewProfKey(e.target.value)}
                />
                <button type="button" onClick={addProfile} style={{ whiteSpace: "nowrap" }}>
                  + Add profile
                </button>
              </div>
            </>
          )}

          {tab === "agents" && (
            <>
              <div className="section-box">
                <div className="label">1-Command Rig Pairing (easiest)</div>
                <div className="small" style={{ marginTop: 4 }}>
                  Starts a temporary 10-minute pairing link on your local network. Paste one PowerShell line
                  on your laptop to download the agent, configure TLS + firewall, and register automatically.
                </div>

                {pairStatus?.active && pairStatus.commands.length > 0 ? (
                  <div style={{ marginTop: 10 }}>
                    <div className="btns" style={{ marginTop: 0, marginBottom: 6 }}>
                      <button
                        type="button"
                        className={pairOs === "win" ? "active" : ""}
                        style={{ padding: "4px 8px", fontSize: 12 }}
                        onClick={() => setPairOs("win")}
                      >
                        Windows (PowerShell)
                      </button>
                      <button
                        type="button"
                        className={pairOs === "linux" ? "active" : ""}
                        style={{ padding: "4px 8px", fontSize: 12 }}
                        onClick={() => setPairOs("linux")}
                      >
                        Linux (sh)
                      </button>
                    </div>
                    {pairStatus.commands.length > 1 && (
                      <div className="btns" style={{ marginTop: 0, marginBottom: 6 }}>
                        {pairStatus.commands.map((c, idx) => (
                          <button
                            key={c.label}
                            type="button"
                            className={pairCmdIdx === idx ? "active" : ""}
                            style={{ padding: "4px 8px", fontSize: 12 }}
                            onClick={() => setPairCmdIdx(idx)}
                          >
                            {c.label}
                          </button>
                        ))}
                      </div>
                    )}
                    {(() => {
                      const list =
                        pairOs === "linux" && pairStatus.linuxCommands?.length
                          ? pairStatus.linuxCommands
                          : pairStatus.commands;
                      const cmd = list[pairCmdIdx]?.command ?? list[0]!.command;
                      return (
                        <>
                          <div className="topic-box" style={{ fontSize: 12 }}>
                            {cmd}
                          </div>
                          <div className="small" style={{ marginTop: 6 }}>
                            Run in{" "}
                            <b>{pairOs === "linux" ? "a Linux terminal" : "an Administrator PowerShell"}</b>{" "}
                            on <b>{pairStatus.name}</b> — waiting for it to check in…
                          </div>
                          <div className="btns">
                            <button
                              type="button"
                              className="active"
                              onClick={() => {
                                void navigator.clipboard?.writeText(cmd);
                                setCopied(true);
                                window.setTimeout(() => setCopied(false), 2000);
                              }}
                            >
                              {copied ? "Copied!" : "Copy command"}
                            </button>
                            <button type="button" onClick={() => void cancelPairing()}>
                              Cancel
                            </button>
                          </div>
                        </>
                      );
                    })()}
                  </div>
                ) : (
                  <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                    <input
                      value={pairName}
                      onChange={(e) => setPairName(e.target.value)}
                      placeholder="Rig name (e.g. laptop)"
                    />
                    <button
                      type="button"
                      className="active"
                      style={{ whiteSpace: "nowrap" }}
                      onClick={() => void startPairing()}
                    >
                      + Pair new rig
                    </button>
                  </div>
                )}

                {pairStatus?.paired && (
                  <div className="good small" style={{ marginTop: 8 }}>
                    ✓ Paired <b>{pairStatus.name}</b> ({pairStatus.pairedUrl}) — polling live!
                  </div>
                )}
                {pairErr && (
                  <div className="bad small" style={{ marginTop: 6 }}>
                    {pairErr}
                  </div>
                )}
              </div>

              <div className="label" style={{ marginTop: 4 }}>
                Paired agents ({cfg.agents.length})
              </div>

              {cfg.agents.map((ag, idx) => {
                const hasKey = agentKeysPresent.includes(ag.name);
                return (
                  <div key={idx} className="section-box">
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <b>
                        {ag.name || "New agent"} {hasKey && <span className="good small">● key saved</span>}
                      </b>
                      <button
                        type="button"
                        onClick={() => setCfg({ ...cfg, agents: cfg.agents.filter((_, i) => i !== idx) })}
                        style={{ padding: "3px 8px", fontSize: 12 }}
                      >
                        Remove
                      </button>
                    </div>
                    <div className="form-grid" style={{ marginTop: 6 }}>
                      <label>
                        <span className="small">Agent name</span>
                        <input
                          value={ag.name}
                          placeholder="laptop"
                          onChange={(e) => {
                            const next = [...cfg.agents];
                            next[idx] = { ...ag, name: e.target.value };
                            setCfg({ ...cfg, agents: next });
                          }}
                        />
                      </label>
                      <label>
                        <span className="small">HTTPS URL</span>
                        <input
                          value={ag.url}
                          placeholder="https://rig2:8421"
                          onChange={(e) => {
                            const next = [...cfg.agents];
                            next[idx] = { ...ag, url: e.target.value };
                            setCfg({ ...cfg, agents: next });
                          }}
                        />
                      </label>
                    </div>
                    <label style={{ marginTop: 6 }}>
                      <span className="small">Certificate SHA-256 fingerprint</span>
                      <input
                        value={ag.certFingerprint ?? ""}
                        placeholder="AA:BB:CC:..."
                        onChange={(e) => {
                          const next = [...cfg.agents];
                          next[idx] = { ...ag, certFingerprint: e.target.value };
                          setCfg({ ...cfg, agents: next });
                        }}
                      />
                    </label>
                    <label style={{ marginTop: 6 }}>
                      <span className="small">
                        Agent key {hasKey ? "(leave blank to keep saved key)" : "(saved to secrets.json)"}
                      </span>
                      <input
                        type="password"
                        value={newAgentKeys[ag.name] ?? ""}
                        placeholder={hasKey ? "••••••••" : "Paste agentKey from remote secrets.json"}
                        onChange={(e) => setNewAgentKeys({ ...newAgentKeys, [ag.name]: e.target.value })}
                      />
                    </label>
                  </div>
                );
              })}

              <button
                type="button"
                onClick={() =>
                  setCfg({
                    ...cfg,
                    agents: [...cfg.agents, { name: "laptop", url: "https://laptop:8421" }],
                  })
                }
              >
                + Add remote agent
              </button>
            </>
          )}
        </fieldset>

        {issues.length > 0 && (
          <div className="bad small">
            {issues.map((msg, i) => (
              <div key={i}>• {msg}</div>
            ))}
          </div>
        )}
        {savedMsg && <div className="good small">{savedMsg}</div>}

        {showDiff && (
          <div className="section-box" style={{ maxHeight: 180, overflow: "auto" }}>
            <div className="label">Config diff preview</div>
            {(() => {
              const before = savedCfgJson.split("\n");
              const after = JSON.stringify(cfg, null, 2).split("\n");
              const maxLen = Math.max(before.length, after.length);
              const changed: Array<{ kind: "+" | "-"; line: string }> = [];
              for (let i = 0; i < maxLen; i++) {
                if (before[i] !== after[i]) {
                  if (before[i] !== undefined) changed.push({ kind: "-", line: before[i]! });
                  if (after[i] !== undefined) changed.push({ kind: "+", line: after[i]! });
                }
              }
              if (!changed.length) return <div className="small">No unsaved changes.</div>;
              return (
                <pre className="diff-pre">
                  {changed.slice(0, 60).map((c, i) => (
                    <div key={i} className={c.kind === "+" ? "good" : "bad"}>
                      {c.kind} {c.line}
                    </div>
                  ))}
                </pre>
              );
            })()}
          </div>
        )}

        <div className="drawer-foot">
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" onClick={onClose}>
              Close
            </button>
            <button type="button" onClick={() => setShowDiff((v) => !v)}>
              {showDiff ? "Hide diff" : "Diff"}
            </button>
            <button type="button" onClick={exportConfigJson}>
              Export JSON
            </button>
          </div>
          <button type="submit" className="active" disabled={busy || !canEdit}>
            {busy ? "Saving…" : "Save & apply"}
          </button>
        </div>
      </form>
    </div>
  );
}
