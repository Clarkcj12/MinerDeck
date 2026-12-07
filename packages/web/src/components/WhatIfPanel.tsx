import { useState } from "react";
import { fmtMoney, fmtNum } from "../format.js";
import type { DashboardPayload } from "../types.js";

interface Props {
  data: DashboardPayload;
}

/**
 * Interactive "What-If" profitability simulator & Hardware ROI tracker.
 * Lets miners slide tariff, coin price %, and network difficulty % to see projected monthly
 * net profit, break-even price, and hardware payback ETA without touching real config.
 */
export function WhatIfPanel({ data }: Props) {
  const [tariff, setTariff] = useState<number>(data.pricePerKwh);
  const [pricePct, setPricePct] = useState<number>(0);
  const [diffPct, setDiffPct] = useState<number>(0);
  const [overrideCost, setOverrideCost] = useState<string>(
    data.hardwareRoi ? String(data.hardwareRoi.cost) : "",
  );

  const cur = data.currency;
  const basePrice = data.price?.price ?? 0;
  const simPrice = Math.max(0, basePrice * (1 + pricePct / 100));
  const diffFactor = Math.max(0.1, 1 + diffPct / 100);
  const simCoinsDay = data.totals.coinsPerDay / diffFactor;
  const simRevDay = simCoinsDay * simPrice;
  const simPowerDay = data.bill.kwhPerDay * tariff;
  const heatRatio =
    data.totals.powerCostPerDay > 0 ? data.totals.heatCreditPerDay / data.totals.powerCostPerDay : 0;
  const simHeatDay = simPowerDay * heatRatio;
  const simProfitDay = simRevDay - simPowerDay + simHeatDay;
  const simBreakEven = simCoinsDay > 0 ? simPowerDay / simCoinsDay : null;

  const costNum = Number(overrideCost) || data.hardwareRoi?.cost || 0;
  const recovered =
    data.hardwareRoi?.recovered ?? Math.max(0, data.ledger.all.netProfit ?? data.ledger.all.value);
  const remaining = Math.max(0, costNum - recovered);
  const pct = costNum > 0 ? Math.min(100, (recovered / costNum) * 100) : 0;
  const simPaybackDays =
    costNum <= 0 ? null : remaining <= 0 ? 0 : simProfitDay > 0 ? Math.ceil(remaining / simProfitDay) : null;

  const isModified = Math.abs(tariff - data.pricePerKwh) > 0.0005 || pricePct !== 0 || diffPct !== 0;

  return (
    <div className="card span12">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <div className="label">What-If Profitability Simulator &amp; Hardware ROI</div>
        {isModified && (
          <button
            style={{ padding: "3px 8px", fontSize: 12 }}
            onClick={() => {
              setTariff(data.pricePerKwh);
              setPricePct(0);
              setDiffPct(0);
            }}
          >
            Reset sliders
          </button>
        )}
      </div>

      <div className="whatif-grid" style={{ marginTop: 10 }}>
        <div>
          <label className="whatif-slider">
            <span className="small">
              Electricity tariff: <b>{fmtMoney(tariff, cur, 3)}/kWh</b>
            </span>
            <input
              type="range"
              min="0"
              max="0.6"
              step="0.005"
              value={tariff}
              onChange={(e) => setTariff(Number(e.target.value))}
            />
          </label>
          <label className="whatif-slider">
            <span className="small">
              Coin price ({pricePct >= 0 ? `+${pricePct}%` : `${pricePct}%`}):{" "}
              <b>{fmtMoney(simPrice, cur, 4)}</b>
            </span>
            <input
              type="range"
              min="-80"
              max="200"
              step="5"
              value={pricePct}
              onChange={(e) => setPricePct(Number(e.target.value))}
            />
          </label>
          <label className="whatif-slider">
            <span className="small">
              Network difficulty ({diffPct >= 0 ? `+${diffPct}%` : `${diffPct}%`}):{" "}
              <b>
                {fmtNum(simCoinsDay, 3)} {data.coin.toUpperCase()}/day
              </b>
            </span>
            <input
              type="range"
              min="-50"
              max="200"
              step="5"
              value={diffPct}
              onChange={(e) => setDiffPct(Number(e.target.value))}
            />
          </label>
        </div>

        <div className="section-box" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="label">Projected outcome</div>
          <div className="big" style={{ fontSize: 22 }}>
            <span className={simProfitDay >= 0 ? "good" : "bad"}>{fmtMoney(simProfitDay, cur, 2)}/day</span>{" "}
            <span className="small">({fmtMoney(simProfitDay * 30, cur, 0)}/mo)</span>
          </div>
          <div className="small">
            Revenue {fmtMoney(simRevDay, cur, 2)}/day · Power {fmtMoney(simPowerDay, cur, 2)}/day
            {simHeatDay > 0 ? ` · Heat +${fmtMoney(simHeatDay, cur, 2)}/day` : ""}
          </div>
          {simBreakEven != null && (
            <div className="small">
              Simulated break-even: <b>{fmtMoney(simBreakEven, cur, 3)}</b>
            </div>
          )}

          <div style={{ marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--line)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span className="label">Hardware ROI</span>
              <input
                type="number"
                min="0"
                step="10"
                placeholder="Rig cost"
                value={overrideCost}
                onChange={(e) => setOverrideCost(e.target.value)}
                style={{
                  width: 110,
                  background: "var(--bg)",
                  color: "var(--fg)",
                  border: "1px solid var(--line)",
                  borderRadius: 6,
                  padding: "3px 6px",
                  fontSize: 12,
                }}
              />
            </div>
            {costNum > 0 ? (
              <>
                <div className="roi-bar" style={{ marginTop: 6 }}>
                  <div className="roi-fill" style={{ width: `${pct}%` }} />
                </div>
                <div className="small" style={{ marginTop: 4 }}>
                  Recovered <b>{fmtMoney(recovered, cur, 2)}</b> / {fmtMoney(costNum, cur, 0)} (
                  {fmtNum(pct, 1)}%) ·{" "}
                  {simPaybackDays === 0 ? (
                    <span className="good">Paid off!</span>
                  ) : simPaybackDays != null ? (
                    <>
                      Est. payback in <b>{simPaybackDays} days</b> ({(simPaybackDays / 30).toFixed(1)} mo)
                    </>
                  ) : (
                    <span className="bad">Unprofitable at simulated rate</span>
                  )}
                </div>
              </>
            ) : (
              <div className="small" style={{ marginTop: 4 }}>
                Set hardware cost in Settings (or above) to track payback progress.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
