import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LineChart, type ChartSeries } from "./components/LineChart.js";
import { LoginView } from "./components/LoginView.js";
import { RigDetailModal } from "./components/RigDetailModal.js";
import { SettingsDrawer } from "./components/SettingsDrawer.js";
import { SetupWizard } from "./components/SetupWizard.js";
import { WhatIfPanel } from "./components/WhatIfPanel.js";
import {
  currencySymbol,
  fmtClock,
  fmtDateTime,
  fmtHashrate,
  fmtMoney,
  fmtNum,
  fmtPayoutEta,
  fmtRemaining,
  fmtTemp,
  pickHashrateUnit,
} from "./format.js";
import type {
  AuditEntry,
  AuthStatus,
  DashboardPayload,
  HistoryData,
  HistoryPoint,
  MachineView,
} from "./types.js";

const COLORS = ["#5aa9ff", "#3ecf8e", "#c792ea", "#f5b84a", "#f2575c"];

type HistMetric = "hashrate" | "watts" | "profit";
type CsvFormat = "default" | "koinly" | "cointracker";

export function App() {
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [data, setData] = useState<DashboardPayload | null>(null);
  const [localHistory, setLocalHistory] = useState<HistoryPoint[]>([]);
  const [connected, setConnected] = useState(false);
  const [histHours, setHistHours] = useState<24 | 168 | 720>(24);
  const [histMetric, setHistMetric] = useState<HistMetric>("hashrate");
  const [csvFormat, setCsvFormat] = useState<CsvFormat>("default");
  const [history, setHistory] = useState<HistoryData>({});
  const [auditLog, setAuditLog] = useState<AuditEntry[]>([]);
  const [ctlMsg, setCtlMsg] = useState<string>("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [selectedRig, setSelectedRig] = useState<string | null>(null);
  const [fleetGroup, setFleetGroup] = useState<string>("");
  const [flash, setFlash] = useState<"" | "up" | "down">("");
  const prevPrice = useRef<number | null>(null);
  const flashTimer = useRef<number | null>(null);

  const loadAuth = useCallback(async () => {
    try {
      const r = await fetch("/api/auth/status");
      if (r.ok) setAuth((await r.json()) as AuthStatus);
    } catch {
      /* daemon unreachable; retry via SSE */
    }
  }, []);

  useEffect(() => {
    void loadAuth();
  }, [loadAuth]);

  const loadHistory = useCallback(async (hours: number) => {
    try {
      const r = await fetch(`/api/history?hours=${hours}`);
      if (r.ok) setHistory((await r.json()) as HistoryData);
    } catch {
      /* ignore */
    }
  }, []);

  const loadAudit = useCallback(async () => {
    try {
      const r = await fetch("/api/audit?limit=12");
      if (r.ok) setAuditLog((await r.json()) as AuditEntry[]);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    if (!auth?.authenticated || auth.needsSetup) return;
    void loadHistory(histHours);
    const id = window.setInterval(() => void loadHistory(histHours), 5 * 60_000);
    return () => window.clearInterval(id);
  }, [auth?.authenticated, auth?.needsSetup, histHours, loadHistory]);

  useEffect(() => {
    if (!auth?.authenticated || auth.needsSetup) return;
    void loadAudit();
    const id = window.setInterval(() => void loadAudit(), 30_000);
    return () => window.clearInterval(id);
  }, [auth?.authenticated, auth?.needsSetup, loadAudit]);

  useEffect(() => {
    if (!auth?.authenticated || auth.needsSetup) return;
    const es = new EventSource("/api/events");
    es.onopen = () => setConnected(true);
    es.onmessage = (ev) => {
      setConnected(true);
      const next = JSON.parse(ev.data as string) as DashboardPayload;
      const px = next.price?.price ?? null;
      if (px != null && prevPrice.current != null && px !== prevPrice.current) {
        setFlash(px > prevPrice.current ? "up" : "down");
        if (flashTimer.current != null) window.clearTimeout(flashTimer.current);
        flashTimer.current = window.setTimeout(() => {
          flashTimer.current = null;
          setFlash("");
        }, 900);
      }
      if (px != null) prevPrice.current = px;
      if (Array.isArray(next.history)) {
        setLocalHistory(next.history);
      } else if (next.historyPoint) {
        const pt = next.historyPoint;
        setLocalHistory((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.t === pt.t) return prev; // pure price tick — keep same reference!
          const cutoff = pt.t - 3_600_000;
          const kept = prev.length && prev[0]!.t < cutoff ? prev.filter((p) => p.t >= cutoff) : prev;
          return [...kept, pt];
        });
      }
      setData(next);
    };
    es.onerror = () => setConnected(false);
    return () => {
      es.close();
      if (flashTimer.current != null) {
        window.clearTimeout(flashTimer.current);
        flashTimer.current = null;
      }
    };
  }, [auth?.authenticated, auth?.needsSetup]);

  const postControl = async (url: string, body: Record<string, unknown>, label?: string) => {
    if (!auth?.csrfToken) return;
    setCtlMsg(`${label ? `${label}: ` : ""}working…`);
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": auth.csrfToken },
        body: JSON.stringify(body),
      });
      const j = (await r.json().catch(() => ({}))) as { result?: string; error?: string };
      setCtlMsg(
        `${label ? `${label}: ` : ""}${r.ok ? (j.result ?? "ok") : (j.error ?? `refused (${r.status})`)}`,
      );
      window.setTimeout(() => void loadAudit(), 400);
    } catch {
      setCtlMsg("request failed");
    }
  };

  const logout = async () => {
    if (!auth?.csrfToken) return;
    await fetch("/api/auth/logout", {
      method: "POST",
      headers: { "X-CSRF-Token": auth.csrfToken },
    }).catch(() => undefined);
    setData(null);
    setLocalHistory([]);
    await loadAuth();
  };

  const localSeries = useMemo<ChartSeries[]>(() => {
    if (!localHistory.length) return [];
    const { div, unit } = pickHashrateUnit(localHistory.map((p) => p.hashrate));
    return [
      {
        name: "Hashrate",
        color: "#5aa9ff",
        unit,
        pts: localHistory.map((p) => [p.t / 1000, p.hashrate / div]),
      },
      {
        name: "Power",
        color: "#f5b84a",
        unit: " W",
        dp: 0,
        pts: localHistory.map((p) => [p.t / 1000, p.watts]),
      },
    ];
  }, [localHistory]);

  const curRate = data?.pricePerKwh ?? 0;
  const curCurrency = data?.currency ?? "USD";

  const historySeries = useMemo<{ names: string[]; series: ChartSeries[]; unit: string }>(() => {
    const names = Object.keys(history);
    if (histMetric === "watts") {
      return {
        names,
        unit: "W",
        series: names.map((n, i) => ({
          name: n,
          color: COLORS[i % COLORS.length]!,
          unit: " W",
          dp: 0,
          pts: (history[n] ?? []).map((p) => [p.t, p.watts]),
        })),
      };
    }
    if (histMetric === "profit") {
      const sym = currencySymbol(curCurrency);
      return {
        names,
        unit: `${sym.trim()}/day`,
        series: names.map((n, i) => ({
          name: n,
          color: COLORS[i % COLORS.length]!,
          unit: `/d`,
          dp: 2,
          pts: (history[n] ?? []).map((p) => {
            if (p.coinsPerDay == null || p.price == null) return [p.t, null];
            const rev = p.coinsPerDay * p.price;
            const pwr = p.watts != null ? ((p.watts * 24) / 1000) * curRate : 0;
            return [p.t, rev - pwr];
          }),
        })),
      };
    }
    const allHr = names.flatMap((n) => (history[n] ?? []).map((p) => p.hashrate));
    const { div, unit } = pickHashrateUnit(allHr);
    return {
      names,
      unit: `${unit}/s`,
      series: names.map((n, i) => ({
        name: n,
        color: COLORS[i % COLORS.length]!,
        unit,
        pts: (history[n] ?? []).map((p) => [p.t, p.hashrate / div]),
      })),
    };
  }, [history, histMetric, curRate, curCurrency]);

  if (auth?.needsSetup && auth.csrfToken) {
    return (
      <SetupWizard
        csrfToken={auth.csrfToken}
        onComplete={() => {
          void loadAuth();
        }}
      />
    );
  }

  if (auth?.needsPassword) {
    return (
      <LoginView
        onSuccess={(csrfToken) => setAuth({ ...auth, authenticated: true, needsPassword: false, csrfToken })}
      />
    );
  }

  if (!data) {
    return (
      <div className="login-shell">
        <div className="card login-card">
          <h1>MinerDeck</h1>
          <div className="small">Connecting to daemon…</div>
        </div>
      </div>
    );
  }

  const coin = data.coin.toUpperCase();
  const cur = data.currency;
  const gpus = data.local.gpus;
  const gpu0 = gpus[0];
  const gpuBoardWatts = gpus.reduce((s, g) => s + (g.watts ?? 0), 0);
  const totLocalWatts = data.local.wallWatts ?? gpuBoardWatts;
  const localPowerSource = data.local.powerSource ?? "gpu";
  const selectedMachine: MachineView | null = selectedRig
    ? (data.machines.find((m) => m.name === selectedRig) ?? null)
    : null;
  const miner = data.local.miner;
  const eff =
    miner && miner.hashrate > 0 && totLocalWatts > 0
      ? `${fmtHashrate(miner.hashrate / totLocalWatts, 2).replace("/s", "/W")}`
      : null;
  const price = data.price?.price ?? 0;
  const chg = data.price?.change24h ?? null;
  const tuneRunning = !!data.tune?.running;
  const canCtl = !data.busy && !tuneRunning;
  const isPaused = !!(data.pausedUntil || data.autoStopped);
  const be = data.totals.breakEven;
  const beHeat =
    be && data.totals.heatCreditPerDay > 0 && data.totals.powerCostPerDay > 0
      ? be * (1 - data.totals.heatCreditPerDay / data.totals.powerCostPerDay)
      : null;
  const unmeasuredMachines = data.machines.filter((m) => m.watts == null).map((m) => m.name);
  const bucketSec = (histHours <= 24 ? 5 : histHours <= 168 ? 60 : 360) * 60;
  const curYear = new Date().getFullYear();
  const csvFormatQuery = csvFormat === "default" ? "" : `&format=${csvFormat}`;
  const csvAllQuery = csvFormat === "default" ? "" : `?format=${csvFormat}`;

  return (
    <>
      <header>
        <h1>MinerDeck · {coin}</h1>
        <span className="sub">
          {gpus.length > 1 ? `${gpus.length}× GPUs` : (gpu0?.name ?? "GPU")} ·{" "}
          {miner ? `${miner.miner.toUpperCase()} ${miner.version ?? ""}` : "idle"}
        </span>
        <span className={`pill ${connected ? "live" : "warn"}`}>
          {connected ? (data.priceLive ? "● Live" : "● Connected") : "Reconnecting…"}
        </span>
        {data.price && (
          <span className={`price ${flash}`} title={data.price.source}>
            {coin} {fmtMoney(price, cur, 4)}
            {chg != null && (
              <small className={chg >= 0 ? "good" : "bad"}>
                {chg >= 0 ? "▲" : "▼"} {fmtNum(Math.abs(chg) * 100, 1)}%
              </small>
            )}
          </span>
        )}
        <span className="clock">{fmtClock(data.at)}</span>
        <button onClick={() => setSettingsOpen(true)} style={{ padding: "4px 10px", fontSize: 12 }}>
          ⚙ Settings
        </button>
        {auth?.client === "remote" && (
          <button onClick={() => void logout()} style={{ padding: "4px 10px", fontSize: 12 }}>
            Sign out
          </button>
        )}
      </header>
      {settingsOpen && auth?.csrfToken && (
        <SettingsDrawer
          csrfToken={auth.csrfToken}
          onClose={() => setSettingsOpen(false)}
          onSaved={() => void loadAudit()}
        />
      )}
      {selectedMachine && (
        <RigDetailModal
          machine={selectedMachine}
          data={data}
          auditLog={auditLog}
          onClose={() => setSelectedRig(null)}
          onPowerCycle={() => void postControl("/api/control", { action: "power-cycle" }, "smart-plug")}
        />
      )}

      <main>
        <div className="card span3">
          <div className="label">Hashrate (this machine)</div>
          <div className="big">{fmtHashrate(miner?.hashrate)}</div>
          <div className="small">
            {eff ? `${eff} · ` : ""}
            {data.local.activeProfile
              ? `profile: ${data.local.profiles[data.local.activeProfile] ?? data.local.activeProfile}`
              : "not managed"}
          </div>
          {miner?.devices && miner.devices.length > 1 && (
            <div className="small" style={{ marginTop: 4 }}>
              {miner.devices.map((d) => `GPU${d.index}: ${fmtHashrate(d.hashrate)}`).join(" · ")}
            </div>
          )}
        </div>

        <div className="card span3">
          <div className="label">
            Power{" "}
            <span className="pill" style={{ marginLeft: 4 }}>
              {localPowerSource === "wall" ? "Wall" : "GPU"}
            </span>
          </div>
          <div className="big">{totLocalWatts > 0 ? `${fmtNum(totLocalWatts, 0)} W` : "--"}</div>
          {localPowerSource === "wall" && gpuBoardWatts > 0 && (
            <div className="small">GPU board {fmtNum(gpuBoardWatts, 0)} W (incl. PSU/sys overhead)</div>
          )}
          {gpus.length <= 1 ? (
            <div className="small">
              {gpu0?.tempC != null
                ? `${fmtTemp(gpu0.tempC, data.tempUnit)}${gpu0.memTempC != null ? ` (mem ${fmtTemp(gpu0.memTempC, data.tempUnit)})` : ""}${gpu0.fanPct != null ? ` · fan ${fmtNum(gpu0.fanPct, 0)}%` : ""}${gpu0.coreMHz ? ` · ${gpu0.coreMHz}/${gpu0.memMHz ?? "--"} MHz` : ""}`
                : "no sensor data"}
            </div>
          ) : (
            <div className="small" style={{ marginTop: 2 }}>
              {gpus.map((g) => (
                <div key={g.index}>
                  GPU{g.index}: {g.watts != null ? `${fmtNum(g.watts, 0)}W` : "?"} ·{" "}
                  {fmtTemp(g.tempC, data.tempUnit)}
                  {g.fanPct != null ? ` · fan ${fmtNum(g.fanPct, 0)}%` : ""}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="card span3">
          <div className="label">Shares this run</div>
          <div className="big">
            {miner ? (
              <>
                {miner.accepted} <span className="small">✓</span>{" "}
                <span className={miner.rejected ? "bad" : "small"}>{miner.rejected} rejected</span>
              </>
            ) : (
              "--"
            )}
          </div>
          <div className="small">
            {miner ? `${miner.stale} stale · dev fee ${fmtNum(data.local.devFee * 100, 0)}%` : ""}
          </div>
        </div>

        <div className="card span3">
          <div className="label">Profit (all machines)</div>
          <div className="big">
            <span className={data.totals.profitPerDay >= 0 ? "good" : "bad"}>
              {fmtMoney(data.totals.profitPerDay, cur, 2)}/day
            </span>
          </div>
          <div className="small">
            ≈ {fmtMoney(data.totals.profitPerDay * 30, cur, 0)}/mo · {fmtNum(data.totals.coinsPerDay, 3)}{" "}
            {coin}/day
            {data.totals.heatCreditPerDay > 0
              ? ` · incl. +${fmtMoney(data.totals.heatCreditPerDay, cur, 2)}/day heat offset`
              : ""}
            {unmeasuredMachines.length > 0 ? ` · power unknown for ${unmeasuredMachines.join(", ")}` : ""}
          </div>
        </div>

        <div className="card span8">
          <div className="label">This machine · last hour</div>
          <div className="legend">
            <span>
              <i style={{ background: "var(--accent)" }} />
              Hashrate
            </span>
            <span>
              <i style={{ background: "var(--warn)" }} />
              Power W
            </span>
          </div>
          <LineChart series={localSeries} sharedY={false} maxGapSec={60} />
        </div>

        <div className="card span4">
          <div className="label">Alerts</div>
          <div style={{ margin: "6px 0 12px" }}>
            {data.alerts.length ? (
              data.alerts.map((a, i) => (
                <div key={i} className="bad" style={{ padding: "4px 0" }}>
                  ⚠ {a}
                </div>
              ))
            ) : (
              <div className="good" style={{ padding: "4px 0" }}>
                All good
              </div>
            )}
          </div>
          <div className="label">Recent events</div>
          <div className="events" style={{ marginTop: 4 }}>
            {data.events.slice(0, 12).map((e, i) => (
              <div key={i}>
                {fmtClock(e.at)} {e.text}
              </div>
            ))}
          </div>
        </div>

        <div className="card span8">
          <div className="label">Earnings by machine (estimate)</div>
          <div className="tbl-wrap">
            <table>
              <thead>
                <tr>
                  <th>Machine</th>
                  <th>Hashrate</th>
                  <th>Watts</th>
                  <th>Temp</th>
                  <th>{coin}/day</th>
                  <th>Rev/day</th>
                  <th>Power/day</th>
                </tr>
              </thead>
              <tbody>
                {data.machines.map((mc) => (
                  <tr key={`${mc.source}-${mc.name}`}>
                    <td>
                      <button
                        type="button"
                        className="link-btn"
                        title="Inspect per-GPU stats & rig health"
                        onClick={() => setSelectedRig(mc.name)}
                      >
                        {mc.name}
                      </button>
                      {mc.group ? (
                        <span className="pill" style={{ marginLeft: 6 }}>
                          {mc.group}
                        </span>
                      ) : null}
                      {mc.miner ? <span className="small"> ({mc.miner})</span> : null}
                    </td>
                    <td>{fmtHashrate(mc.hashrate)}</td>
                    <td>
                      {mc.watts != null ? fmtNum(mc.watts, 0) : "?"}
                      {mc.powerSource === "wall" ? <span className="small"> wall</span> : null}
                    </td>
                    <td>{fmtTemp(mc.tempC, data.tempUnit)}</td>
                    <td>{fmtNum(mc.coinsPerDay, 3)}</td>
                    <td>{fmtMoney(mc.revenuePerDay, cur, 2)}</td>
                    <td>{mc.powerCostPerDay != null ? fmtMoney(mc.powerCostPerDay, cur, 2) : "n/a"}</td>
                  </tr>
                ))}
                <tr className="total">
                  <td>Total</td>
                  <td />
                  <td />
                  <td />
                  <td>{fmtNum(data.totals.coinsPerDay, 3)}</td>
                  <td>{fmtMoney(data.totals.revenuePerDay, cur, 2)}</td>
                  <td>{fmtMoney(data.totals.powerCostPerDay, cur, 2)}</td>
                </tr>
              </tbody>
            </table>
          </div>
          {data.network && (
            <div className="small" style={{ marginTop: 8 }}>
              Tariff {fmtMoney(data.pricePerKwh, cur, 3)}/kWh · network {fmtHashrate(data.network.hashrate)} ·
              block reward {fmtNum(data.network.blockReward, 1)} {coin} every {data.network.blockTimeSec}s ·
              pool fee {fmtNum(data.network.poolFee * 100, 0)}%
            </div>
          )}
        </div>

        <div className="card span4">
          <div className="label">Pool balance &amp; workers</div>
          {data.account ? (
            <>
              <div className="big">
                {fmtNum(data.account.confirmed + data.account.unconfirmed, 3)} /{" "}
                {fmtNum(data.account.payoutThreshold, 0)} {coin}
              </div>
              <div className="small">
                {fmtNum(data.account.confirmed, 3)} confirmed · {fmtNum(data.account.unconfirmed, 3)} pending
                · next payout {fmtPayoutEta(data.totals.payout, data.account.maturationSec)}
                {data.account.rewardLast7d != null
                  ? ` · 7-day reward ${fmtNum(data.account.rewardLast7d, 2)} ${coin}`
                  : ""}
              </div>
            </>
          ) : (
            <div className="big">--</div>
          )}
          <div style={{ marginTop: 10 }}>
            {data.workers.map((w) => (
              <div key={w.name} className="small">
                <span className="dot" style={{ background: w.online ? "var(--good)" : "var(--bad)" }} />
                {w.name} · {fmtHashrate(w.hashrate30m)} · {w.valid} valid
                {w.stale ? `, ${w.stale} stale` : ""}
                {w.invalid ? `, ${w.invalid} invalid` : ""}
              </div>
            ))}
          </div>
          {data.poolError && (
            <div className="small warn" style={{ marginTop: 6 }}>
              {data.poolError}
            </div>
          )}
        </div>

        <div className="card span8">
          <div className="label">History · all machines (shared scale)</div>
          <div className="btns" style={{ margin: "6px 0 8px", justifyContent: "space-between" }}>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {(
                [
                  [24, "24 h"],
                  [168, "7 days"],
                  [720, "30 days"],
                ] as const
              ).map(([h, lbl]) => (
                <button key={h} className={histHours === h ? "active" : ""} onClick={() => setHistHours(h)}>
                  {lbl}
                </button>
              ))}
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {(
                [
                  ["hashrate", "Hashrate"],
                  ["watts", "Power W"],
                  ["profit", "Est. Profit"],
                ] as const
              ).map(([m, lbl]) => (
                <button key={m} className={histMetric === m ? "active" : ""} onClick={() => setHistMetric(m)}>
                  {lbl}
                </button>
              ))}
            </div>
          </div>
          <div className="legend">
            {historySeries.names.length ? (
              historySeries.names.map((n, i) => (
                <span key={n}>
                  <i style={{ background: COLORS[i % COLORS.length] }} />
                  {n} ({historySeries.unit.trim()})
                </span>
              ))
            ) : (
              <span>Collecting… history fills in once a minute.</span>
            )}
          </div>
          <LineChart series={historySeries.series} sharedY maxGapSec={bucketSec * 3} height={210} />
        </div>

        <div className="card span4">
          <div className="label">Power bill &amp; break-even</div>
          <div className="big">{fmtNum(data.bill.kwhPerDay, 1)} kWh/day</div>
          <div className="small">
            ≈ {fmtMoney(data.bill.kwhPerDay * data.pricePerKwh, cur, 2)}/day ·{" "}
            {fmtMoney(data.bill.kwhPerDay * data.pricePerKwh * 30, cur, 0)}/month at{" "}
            {fmtMoney(data.pricePerKwh, cur, 3)}/kWh
            <br />
            Month so far: {fmtNum(data.bill.mtdKwh, 1)} kWh ({fmtMoney(data.bill.mtdCost, cur, 2)}) ·
            projected {fmtNum(data.bill.projKwh, 0)} kWh ({fmtMoney(data.bill.projCost, cur, 2)})
          </div>
          {be && (
            <div className="small" style={{ marginTop: 10 }}>
              Break-even (raw power): <b>{fmtMoney(be, cur, 3)}</b>
              {beHeat ? (
                <>
                  {" "}
                  · after heat offset: <b>{fmtMoney(beHeat, cur, 3)}</b>
                </>
              ) : null}{" "}
              (now {fmtMoney(price, cur, 3)},{" "}
              <span className={price > be ? "good" : "bad"}>{fmtNum(price / be, 1)}×</span>)
              <br />
              {data.machines
                .filter((m) => m.breakEven != null)
                .map((m) => `${m.name}: ${fmtMoney(m.breakEven, cur, 3)}`)
                .join(" · ")}
            </div>
          )}
          <div className="small" style={{ marginTop: 10 }}>
            {data.audit.pct != null ? (
              <>
                {data.audit.spanDays >= data.audit.days - 0.2
                  ? `${data.audit.days}-day`
                  : `${fmtNum(data.audit.spanDays, 1)}-day`}{" "}
                pool check: received <b>{fmtNum(data.audit.actualCoins, 3)}</b> vs expected{" "}
                {fmtNum(data.audit.expectedCoins, 3)} {coin} (
                <span className={data.audit.pct >= 90 ? "good" : data.audit.pct >= 80 ? "warn" : "bad"}>
                  <b>{fmtNum(data.audit.pct, 0)}%</b>
                </span>
                {data.audit.exact ? "" : ", est."})
              </>
            ) : data.audit.coverageHours > 0 ? (
              `Pool check: collecting samples (${fmtNum(data.audit.coverageHours / 24, 1)} / 3.0 days needed)…`
            ) : null}
          </div>
        </div>

        <div className="card span6">
          <div className="label">Miner &amp; rig controls</div>
          <div className="btns">
            {Object.entries(data.local.profiles).map(([k, name]) => (
              <button
                key={k}
                className={k === data.local.activeProfile ? "active" : ""}
                disabled={!canCtl}
                onClick={() => {
                  if (window.confirm(`Switch this machine to "${name}"?`)) {
                    void postControl("/api/control", { action: "start", profile: k });
                  }
                }}
              >
                {name}
              </button>
            ))}
            <button
              disabled={!canCtl || (!data.local.activeProfile && !miner)}
              onClick={() => void postControl("/api/control", { action: "stop" })}
            >
              Stop
            </button>
            {isPaused ? (
              <button
                className="resume"
                disabled={!canCtl}
                onClick={() => void postControl("/api/control", { action: "resume" })}
              >
                Resume now
              </button>
            ) : (
              <>
                <button
                  disabled={!canCtl || (!data.local.activeProfile && !miner)}
                  onClick={() => void postControl("/api/control", { action: "pause", minutes: 60 })}
                >
                  Pause 1h
                </button>
                <button
                  disabled={!canCtl || (!data.local.activeProfile && !miner)}
                  onClick={() => void postControl("/api/control", { action: "pause", minutes: 120 })}
                >
                  Pause 2h
                </button>
              </>
            )}
            {tuneRunning ? (
              <button
                className="resume"
                onClick={() => void postControl("/api/control", { action: "tune-cancel" })}
              >
                Cancel tune
              </button>
            ) : (
              <button
                disabled={!canCtl}
                onClick={() => {
                  if (
                    window.confirm(
                      "Auto-tune this machine? Tests clock locks (~20 min) and saves the most profitable.",
                    )
                  ) {
                    void postControl("/api/control", { action: "tune" });
                  }
                }}
              >
                Auto-tune
              </button>
            )}
          </div>
          {data.busy && (
            <div className="small warn" style={{ marginTop: 6 }}>
              {data.busy}…
            </div>
          )}
          {data.tune && (
            <div className={`small ${data.tune.running ? "warn" : "good"}`} style={{ marginTop: 6 }}>
              {data.tune.running
                ? `Tuning: step ${data.tune.step}/${data.tune.steps} (${data.tune.current || "stock"} MHz${data.tune.currentPowerLimitW ? ` / ${data.tune.currentPowerLimitW}W` : ""})…`
                : data.tune.best
                  ? `Last tune: best ${data.tune.best.coreLockMHz || "stock"} MHz · ${fmtHashrate(data.tune.best.hashrate)} @ ${fmtNum(data.tune.best.watts, 0)} W · ${fmtMoney(data.tune.best.profitPerDay, cur, 2)}/day`
                  : data.tune.error
                    ? `Tune ${data.tune.cancelled ? "cancelled" : `failed: ${data.tune.error}`}`
                    : ""}
            </div>
          )}
          {ctlMsg && (
            <div className="small" style={{ marginTop: 6 }}>
              {ctlMsg}
            </div>
          )}
          <div className="small" style={{ marginTop: 8 }}>
            {data.pausedUntil ? (
              <span className="warn">Paused — auto-resumes in {fmtRemaining(data.pausedUntil)}</span>
            ) : data.autoStopped ? (
              <span className="warn">Auto-paused ({data.autoStopReason ?? "guard"})</span>
            ) : data.userStopped ? (
              <span className="warn">Watchdog paused (you pressed Stop) — pick a profile to resume</span>
            ) : (
              <span className="good">● Watchdog &amp; thermal protection active</span>
            )}
          </div>

          {data.agents.length > 0 && (
            <div style={{ marginTop: 14 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <div className="label">Fleet quick actions</div>
                {data.groups && data.groups.length > 0 && (
                  <select
                    aria-label="Fleet target group"
                    value={fleetGroup}
                    onChange={(e) => setFleetGroup(e.target.value)}
                    style={{
                      background: "#222836",
                      color: "var(--fg)",
                      border: "1px solid var(--line)",
                      borderRadius: 6,
                      padding: "3px 8px",
                      fontSize: 12,
                    }}
                  >
                    <option value="">All rigs</option>
                    {data.groups.map((g) => (
                      <option key={g} value={g}>
                        Group: {g}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <div className="btns" style={{ marginTop: 4 }}>
                <button
                  disabled={!canCtl}
                  onClick={() => {
                    const scope = fleetGroup ? `group "${fleetGroup}"` : "all rigs";
                    if (window.confirm(`Pause ${scope} for 1 hour?`)) {
                      void postControl(
                        "/api/fleet/control",
                        { action: "pause", minutes: 60, ...(fleetGroup ? { group: fleetGroup } : {}) },
                        "fleet",
                      );
                    }
                  }}
                >
                  Pause {fleetGroup || "all"} 1h
                </button>
                <button
                  disabled={!canCtl}
                  onClick={() => {
                    const scope = fleetGroup ? `group "${fleetGroup}"` : "all rigs";
                    if (window.confirm(`Pause ${scope} for 2 hours?`)) {
                      void postControl(
                        "/api/fleet/control",
                        { action: "pause", minutes: 120, ...(fleetGroup ? { group: fleetGroup } : {}) },
                        "fleet",
                      );
                    }
                  }}
                >
                  Pause {fleetGroup || "all"} 2h
                </button>
                <button
                  className="resume"
                  disabled={!canCtl}
                  onClick={() => {
                    const scope = fleetGroup ? `group "${fleetGroup}"` : "all rigs";
                    if (window.confirm(`Resume mining on ${scope}?`)) {
                      void postControl(
                        "/api/fleet/control",
                        { action: "resume", ...(fleetGroup ? { group: fleetGroup } : {}) },
                        "fleet",
                      );
                    }
                  }}
                >
                  Resume {fleetGroup || "all"}
                </button>
              </div>
              {data.agents.map((ag) => {
                const agCtl = ag.online && !ag.busy && !ag.tune?.running;
                const agPaused = !!(ag.pausedUntil || ag.autoStopped);
                const verMismatch = ag.version && data.version && ag.version !== data.version;
                return (
                  <div key={ag.name} style={{ marginTop: 10 }}>
                    <div className="label">
                      <button type="button" className="link-btn" onClick={() => setSelectedRig(ag.name)}>
                        {ag.name}
                      </button>{" "}
                      {ag.group && <span className="pill">{ag.group}</span>}{" "}
                      {ag.online ? (
                        <span className="good">
                          ●{ag.pollLatencyMs != null ? ` ${ag.pollLatencyMs}ms` : ""}
                        </span>
                      ) : (
                        <span className="bad">○ offline</span>
                      )}{" "}
                      {verMismatch && (
                        <span className="warn" title={`Agent ${ag.version} vs dashboard ${data.version}`}>
                          ⚠ v{ag.version}
                        </span>
                      )}
                    </div>
                    <div className="btns">
                      {Object.entries(ag.profiles).map(([k, n]) => (
                        <button
                          key={k}
                          className={k === ag.activeProfile ? "active" : ""}
                          disabled={!agCtl}
                          onClick={() => {
                            if (window.confirm(`Switch ${ag.name} to "${n}"?`)) {
                              void postControl(
                                `/api/agents/${encodeURIComponent(ag.name)}/control`,
                                {
                                  action: "start",
                                  profile: k,
                                },
                                ag.name,
                              );
                            }
                          }}
                        >
                          {n}
                        </button>
                      ))}
                      <button
                        disabled={!agCtl}
                        onClick={() =>
                          void postControl(
                            `/api/agents/${encodeURIComponent(ag.name)}/control`,
                            { action: "stop" },
                            ag.name,
                          )
                        }
                      >
                        Stop
                      </button>
                      {agPaused ? (
                        <button
                          className="resume"
                          disabled={!agCtl}
                          onClick={() =>
                            void postControl(
                              `/api/agents/${encodeURIComponent(ag.name)}/control`,
                              { action: "resume" },
                              ag.name,
                            )
                          }
                        >
                          Resume
                        </button>
                      ) : (
                        <button
                          disabled={!agCtl}
                          onClick={() =>
                            void postControl(
                              `/api/agents/${encodeURIComponent(ag.name)}/control`,
                              { action: "pause", minutes: 120 },
                              ag.name,
                            )
                          }
                        >
                          Pause 2h
                        </button>
                      )}
                      {ag.tune?.running && (
                        <button
                          className="resume"
                          onClick={() =>
                            void postControl(
                              `/api/agents/${encodeURIComponent(ag.name)}/control`,
                              { action: "tune-cancel" },
                              ag.name,
                            )
                          }
                        >
                          Cancel tune
                        </button>
                      )}
                    </div>
                    {ag.pausedUntil && (
                      <div className="small warn">
                        Paused — auto-resumes in {fmtRemaining(ag.pausedUntil)}
                      </div>
                    )}
                    {ag.tune?.running && (
                      <div className="small warn">
                        Tuning: step {ag.tune.step}/{ag.tune.steps} ({ag.tune.current || "stock"} MHz)…
                      </div>
                    )}
                    {ag.busy && <div className="small warn">{ag.busy}…</div>}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="card span6">
          <div className="label">Control audit log</div>
          <div className="tbl-wrap" style={{ marginTop: 6 }}>
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Actor</th>
                  <th>Action</th>
                  <th>Detail</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {auditLog.length ? (
                  auditLog.map((a, i) => (
                    <tr key={`${a.ts}-${i}`}>
                      <td className="small">{fmtDateTime(a.ts)}</td>
                      <td>{a.actor}</td>
                      <td>{a.action}</td>
                      <td className="small">{a.detail || "–"}</td>
                      <td className={a.result === "ok" ? "good" : "warn"}>{a.result}</td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={5} className="small">
                      No control actions recorded yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        <WhatIfPanel data={data} />

        <div className="card span12">
          <div className="label">Ledger · payouts received &amp; realized net profit (valued at receipt)</div>
          <div className="totals-grid">
            {(
              [
                ["Today", data.ledger.today],
                ["This month", data.ledger.month],
                ["This year", data.ledger.year],
                ["All time", data.ledger.all],
              ] as const
            ).map(([title, v]) => {
              const useHeat = (v.heatCredit ?? 0) > 0;
              const net = useHeat ? v.netProfitWithHeat : v.netProfit;
              return (
                <div key={title}>
                  <div className="label">{title}</div>
                  <div className="total-val">
                    {fmtNum(v.amount, 3)} {coin}
                  </div>
                  <div className="small">{fmtMoney(v.value, cur, 2)} when received</div>
                  {v.powerComplete && net != null ? (
                    <div className="small">
                      Power {fmtMoney(v.powerCost, cur, 2)}
                      {useHeat ? ` (−${fmtMoney(v.heatCredit, cur, 2)} heat)` : ""} ·{" "}
                      <span className={net >= 0 ? "good" : "bad"}>Net {fmtMoney(net, cur, 2)}</span>
                    </div>
                  ) : v.powerCost != null && v.powerCost > 0 ? (
                    <div className="small">Power tracked so far: {fmtMoney(v.powerCost, cur, 2)}</div>
                  ) : null}
                </div>
              );
            })}
          </div>
          <div className="tbl-wrap">
            <table>
              <thead>
                <tr>
                  <th>Received</th>
                  <th>{coin}</th>
                  <th>Price then</th>
                  <th>Value</th>
                  <th>Transaction</th>
                </tr>
              </thead>
              <tbody>
                {data.payouts.map((p) => (
                  <tr key={p.id}>
                    <td>{fmtDateTime(p.at)}</td>
                    <td>{fmtNum(p.amount, 4)}</td>
                    <td>{p.price != null ? fmtMoney(p.price, cur, 4) : "--"}</td>
                    <td>{p.value != null ? fmtMoney(p.value, cur, 2) : "--"}</td>
                    <td className="small" title={p.txid ?? p.id}>
                      {(p.txid ?? p.id).slice(0, 12)}…
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="btns" style={{ marginTop: 10, alignItems: "center" }}>
            <select
              aria-label="CSV export format"
              value={csvFormat}
              onChange={(e) => setCsvFormat(e.target.value as CsvFormat)}
              style={{
                background: "#222836",
                color: "var(--fg)",
                border: "1px solid var(--line)",
                borderRadius: 8,
                padding: "7px 10px",
                font: "inherit",
              }}
            >
              <option value="default">Format: Standard CSV</option>
              <option value="koinly">Format: Koinly</option>
              <option value="cointracker">Format: CoinTracker</option>
            </select>
            <a href={`/api/export/payouts.csv?year=${curYear}${csvFormatQuery}`}>
              <button>Download tax CSV ({curYear})</button>
            </a>
            <a href={`/api/export/payouts.csv${csvAllQuery}`}>
              <button>Download all payouts (CSV)</button>
            </a>
            {auth?.client === "local" && (
              <a href="/api/backup/ledger.db">
                <button>Backup SQLite DB</button>
              </a>
            )}
          </div>
          <div className="small" style={{ marginTop: 6 }}>
            Mined coins are generally taxable income at fair market value when received. Record only, not tax
            advice.
          </div>
        </div>
      </main>
    </>
  );
}
