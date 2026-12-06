import { useEffect } from "react";
import { fmtDateTime, fmtHashrate, fmtMoney, fmtNum, fmtTemp } from "../format.js";
import type { AgentView, AuditEntry, DashboardPayload, GpuReading, MachineView } from "../types.js";

interface Props {
  machine: MachineView;
  data: DashboardPayload;
  auditLog: AuditEntry[];
  onClose: () => void;
  onPowerCycle?: () => void;
}

function fmtUptime(sec: number | null | undefined): string {
  if (sec == null) return "--";
  const d = Math.floor(sec / 86_400);
  const h = Math.floor((sec % 86_400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function RigDetailModal({ machine, data, auditLog, onClose, onPowerCycle }: Props) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const isLocal = machine.source === "local";
  const agent: AgentView | undefined =
    machine.source === "agent" ? data.agents.find((a) => a.name === machine.name) : undefined;
  const gpus: GpuReading[] = isLocal ? data.local.gpus : (agent?.gpus ?? []);
  const miner = isLocal ? data.local.miner : (agent?.miner ?? null);
  const devices = miner?.devices ?? [];
  const cur = data.currency;
  const versionMismatch = agent?.version && data.version && agent.version !== data.version ? true : false;
  const rigAudit = auditLog.filter(
    (a) =>
      (isLocal && !a.action.startsWith("agent:")) ||
      a.action.includes(`agent:${machine.name}:`) ||
      a.detail.includes(machine.name),
  );

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <div>
            <h2>
              {machine.name} {machine.group && <span className="pill">{machine.group}</span>}
            </h2>
            <div className="small">
              {machine.source} · {machine.miner ?? "idle"} ·{" "}
              {machine.powerSource === "wall" ? "Wall power (smart plug)" : "GPU board power"}
            </div>
          </div>
          <button type="button" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="drawer-body">
          <div className="form-grid">
            <div className="section-box">
              <div className="label">Hashrate &amp; Efficiency</div>
              <div className="big" style={{ fontSize: 20 }}>
                {fmtHashrate(machine.hashrate)}
              </div>
              <div className="small">
                {machine.efficiencyHw
                  ? fmtHashrate(machine.efficiencyHw, 2).replace("/s", "/W")
                  : "efficiency n/a"}
              </div>
            </div>
            <div className="section-box">
              <div className="label">Power &amp; Net Profit</div>
              <div className="big" style={{ fontSize: 20 }}>
                {machine.watts != null ? `${fmtNum(machine.watts, 0)} W` : "--"}
              </div>
              <div className="small">
                {machine.powerSource === "wall" && machine.gpuWatts != null
                  ? `GPU ${fmtNum(machine.gpuWatts, 0)} W · `
                  : ""}
                Profit{" "}
                <span className={(machine.profitPerDay ?? 0) >= 0 ? "good" : "bad"}>
                  {fmtMoney(machine.profitPerDay, cur, 2)}/day
                </span>
              </div>
            </div>
          </div>

          {agent && (
            <div className="section-box">
              <div className="label">Agent Health &amp; Protocol</div>
              <div className="small" style={{ marginTop: 6 }}>
                Version: <b>{agent.version ?? "unknown"}</b>{" "}
                {versionMismatch && <span className="warn">(dashboard is {data.version})</span>}
                {" · "}Protocol v{agent.protocolVersion ?? 1}
                <br />
                Uptime: <b>{fmtUptime(agent.uptimeSec)}</b> · Poll latency:{" "}
                <b>{agent.pollLatencyMs != null ? `${agent.pollLatencyMs} ms` : "--"}</b> · Clock skew:{" "}
                <b>
                  {agent.clockSkewMs != null
                    ? `${agent.clockSkewMs >= 0 ? "+" : ""}${agent.clockSkewMs} ms`
                    : "--"}
                </b>
              </div>
              {agent.alerts && agent.alerts.length > 0 && (
                <div className="bad small" style={{ marginTop: 6 }}>
                  {agent.alerts.map((al, i) => (
                    <div key={i}>⚠ {al}</div>
                  ))}
                </div>
              )}
            </div>
          )}

          {isLocal && (
            <div className="section-box">
              <div className="label">Daemon Health</div>
              <div className="small" style={{ marginTop: 6 }}>
                Version: <b>{data.version ?? "dev"}</b> · Uptime: <b>{fmtUptime(data.uptimeSec)}</b>
                {miner && (
                  <>
                    <br />
                    Shares: {miner.accepted} accepted · {miner.rejected} rejected · {miner.stale} stale
                  </>
                )}
              </div>
              {data.powerCycleAvailable && onPowerCycle && (
                <div className="btns" style={{ marginTop: 8 }}>
                  <button
                    type="button"
                    className="resume"
                    onClick={() => {
                      if (
                        window.confirm(
                          "Trigger a 5-second smart-plug hard power cycle? Only use if the rig is hung.",
                        )
                      ) {
                        onPowerCycle();
                      }
                    }}
                  >
                    ⚡ Hard Power-Cycle Plug (5s)
                  </button>
                </div>
              )}
            </div>
          )}

          <div className="label">GPUs ({gpus.length})</div>
          {gpus.length ? (
            gpus.map((g) => {
              const dev = devices.find((d) => d.index === g.index);
              const devEff =
                dev && dev.hashrate > 0 && g.watts && g.watts > 0
                  ? fmtHashrate(dev.hashrate / g.watts, 2).replace("/s", "/W")
                  : null;
              return (
                <div key={g.index} className="section-box">
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                    <b>
                      GPU {g.index}: {g.name}
                    </b>
                    <span className="small">{g.vendor ?? "gpu"}</span>
                  </div>
                  <div className="small" style={{ marginTop: 4 }}>
                    Core: <b>{fmtTemp(g.tempC, data.tempUnit)}</b>
                    {g.memTempC != null && (
                      <>
                        {" · "}VRAM: <b>{fmtTemp(g.memTempC, data.tempUnit)}</b>
                      </>
                    )}
                    {g.fanPct != null && (
                      <>
                        {" · "}Fan: <b>{fmtNum(g.fanPct, 0)}%</b>
                      </>
                    )}
                    {" · "}Power: <b>{g.watts != null ? `${fmtNum(g.watts, 1)} W` : "--"}</b>
                  </div>
                  <div className="small" style={{ marginTop: 2 }}>
                    Clocks: {g.coreMHz ?? "--"} MHz core / {g.memMHz ?? "--"} MHz mem
                    {g.utilPct != null ? ` · Util ${fmtNum(g.utilPct, 0)}%` : ""}
                    {dev ? ` · ${fmtHashrate(dev.hashrate)}` : ""}
                    {devEff ? ` (${devEff})` : ""}
                  </div>
                </div>
              );
            })
          ) : (
            <div className="small">No per-GPU sensor telemetry available for this rig.</div>
          )}

          <div className="label" style={{ marginTop: 4 }}>
            Recent audit actions
          </div>
          {rigAudit.length ? (
            <div className="section-box">
              {rigAudit.slice(0, 8).map((a, i) => (
                <div key={i} className="small" style={{ padding: "2px 0" }}>
                  {fmtDateTime(a.ts)} · <b>{a.actor}</b> {a.action} {a.detail} →{" "}
                  <span className={a.result === "ok" ? "good" : "warn"}>{a.result}</span>
                </div>
              ))}
            </div>
          ) : (
            <div className="small">No recent control events for this rig.</div>
          )}
        </div>

        <div className="drawer-foot">
          <button type="button" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
