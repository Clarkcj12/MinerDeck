import { useEffect, useRef, useState } from "react";
import { fmtNum } from "../format.js";

export interface ChartSeries {
  name: string;
  color: string;
  unit?: string;
  dp?: number;
  /** Array of [unixSeconds, value] pairs, sorted ascending by unixSeconds. */
  pts: Array<[number, number | null]>;
}

interface Props {
  series: ChartSeries[];
  sharedY?: boolean;
  /** Break the line across gaps larger than this many seconds. */
  maxGapSec?: number;
  height?: number;
}

interface HoverTip {
  x: number;
  timeLabel: string;
  dots: Array<{ x: number; y: number; color: string }>;
  rows: Array<{ name: string; color: string; value: string }>;
}

interface PlotGeometry {
  w: number;
  h: number;
  leftPad: number;
  rightPad: number;
  topPad: number;
  plotW: number;
  plotH: number;
  x0: number;
  xSpan: number;
  cleaned: Array<Omit<ChartSeries, "pts"> & { pts: Array<[number, number]>; yMap: (y: number) => number }>;
}

function fmtAxisTime(tsSec: number, spanSec: number): string {
  const d = new Date(tsSec * 1000);
  if (spanSec > 36 * 3600) return d.toLocaleDateString([], { month: "short", day: "numeric" });
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function fmtTipTime(tsSec: number): string {
  return new Date(tsSec * 1000).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** O(log N) nearest point lookup on sorted [t, value] pairs. */
function nearestPoint(pts: Array<[number, number]>, targetT: number): [number, number] {
  let lo = 0;
  let hi = pts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pts[mid]![0] < targetT) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(pts[lo - 1]![0] - targetT) <= Math.abs(pts[lo]![0] - targetT)) {
    return pts[lo - 1]!;
  }
  return pts[lo]!;
}

export function LineChart({ series, sharedY = false, maxGapSec = 0, height = 185 }: Props) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const geomRef = useRef<PlotGeometry | null>(null);
  const [tip, setTip] = useState<HoverTip | null>(null);
  const [widthTick, setWidthTick] = useState(0);

  // Track container resize directly via ResizeObserver (with window resize fallback).
  useEffect(() => {
    const el = wrapRef.current;
    if (el && typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => setWidthTick((n) => n + 1));
      ro.observe(el);
      return () => ro.disconnect();
    }
    const onResize = () => setWidthTick((n) => n + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Draw static canvas ONLY when series/layout changes — never on hover!
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;

    const pxW = Math.round(w * dpr);
    const pxH = Math.round(h * dpr);
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
    }
    const g = canvas.getContext("2d");
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);

    const cleanedRaw = series.map((s) => ({
      ...s,
      pts: s.pts.filter((p): p is [number, number] => p[1] != null && !Number.isNaN(p[1])),
    }));
    const allPts = cleanedRaw.flatMap((s) => s.pts);
    if (allPts.length < 2) {
      geomRef.current = null;
      return;
    }

    const leftPad = sharedY ? 46 : 8;
    const rightPad = 60;
    const topPad = 10;
    const botPad = 20;
    const plotW = Math.max(10, w - leftPad - rightPad);
    const plotH = Math.max(10, h - topPad - botPad);

    let x0 = Infinity;
    let x1 = -Infinity;
    for (const p of allPts) {
      if (p[0] < x0) x0 = p[0];
      if (p[0] > x1) x1 = p[0];
    }
    const xSpan = x1 - x0 || 1;
    const X = (x: number) => leftPad + ((x - x0) / xSpan) * plotW;

    let gy0 = Infinity;
    let gy1 = -Infinity;
    if (sharedY) {
      for (const p of allPts) {
        if (p[1] < gy0) gy0 = p[1];
        if (p[1] > gy1) gy1 = p[1];
      }
      gy0 = Math.min(gy0, 0);
      gy1 += (gy1 - gy0) * 0.12 || 1;
    }

    // Horizontal gridlines & shared Y labels
    g.strokeStyle = "rgba(139,147,167,0.14)";
    g.lineWidth = 1;
    g.font = "11px system-ui";
    for (let k = 0; k <= 2; k++) {
      const yy = topPad + plotH * (k / 2);
      g.beginPath();
      g.moveTo(leftPad, yy);
      g.lineTo(w - rightPad, yy);
      g.stroke();
      if (sharedY) {
        const val = gy1 - (gy1 - gy0) * (k / 2);
        g.fillStyle = "#8b93a7";
        g.textAlign = "right";
        g.fillText(fmtNum(val, Math.abs(val) >= 100 ? 0 : 1), leftPad - 6, yy + 4);
      }
    }

    // X-axis labels
    g.fillStyle = "#8b93a7";
    g.textAlign = "left";
    g.fillText(fmtAxisTime(x0, xSpan), leftPad, h - 4);
    g.textAlign = "center";
    g.fillText(fmtAxisTime(x0 + xSpan / 2, xSpan), leftPad + plotW / 2, h - 4);
    g.textAlign = "right";
    g.fillText(fmtAxisTime(x1, xSpan), w - rightPad, h - 4);

    const endLabels: Array<{ y: number; color: string; text: string }> = [];
    const cleanedWithMaps: PlotGeometry["cleaned"] = [];

    for (const s of cleanedRaw) {
      if (s.pts.length < 2) continue;
      let y0: number;
      let y1: number;
      if (sharedY) {
        y0 = gy0;
        y1 = gy1;
      } else {
        y0 = Infinity;
        y1 = -Infinity;
        for (const p of s.pts) {
          if (p[1] < y0) y0 = p[1];
          if (p[1] > y1) y1 = p[1];
        }
        const pad = (y1 - y0) * 0.15 || 1;
        y0 -= pad;
        y1 += pad;
      }
      const Y = (y: number) => topPad + plotH - ((y - y0) / (y1 - y0 || 1)) * plotH;
      cleanedWithMaps.push({ ...s, yMap: Y });

      g.strokeStyle = s.color;
      g.lineWidth = 2;
      g.beginPath();
      s.pts.forEach((p, idx) => {
        const px = X(p[0]);
        const py = Y(p[1]);
        const prev = s.pts[idx - 1];
        if (idx === 0 || (maxGapSec > 0 && prev && p[0] - prev[0] > maxGapSec)) g.moveTo(px, py);
        else g.lineTo(px, py);
      });
      g.stroke();

      const lastPt = s.pts[s.pts.length - 1]!;
      endLabels.push({
        y: Math.max(topPad + 8, Math.min(topPad + plotH, Y(lastPt[1]) + 4)),
        color: s.color,
        text: `${fmtNum(lastPt[1], s.dp ?? 1)}${s.unit ?? ""}`,
      });
    }

    // De-overlap right-edge labels
    endLabels.sort((a, b) => a.y - b.y);
    for (let i = 1; i < endLabels.length; i++) {
      if (endLabels[i]!.y - endLabels[i - 1]!.y < 13) endLabels[i]!.y = endLabels[i - 1]!.y + 13;
    }
    g.textAlign = "left";
    for (const lb of endLabels) {
      g.fillStyle = lb.color;
      g.fillText(lb.text, w - rightPad + 6, Math.min(h - botPad, lb.y));
    }

    geomRef.current = {
      w,
      h,
      leftPad,
      rightPad,
      topPad,
      plotW,
      plotH,
      x0,
      xSpan,
      cleaned: cleanedWithMaps,
    };
  }, [series, sharedY, maxGapSec, widthTick]);

  // Pure DOM crosshair + O(log N) tooltip lookup — zero canvas redraws on pointer move.
  const handlePointer = (clientX: number) => {
    const c = canvasRef.current;
    const geom = geomRef.current;
    if (!c || !geom) return;
    const x = clientX - c.getBoundingClientRect().left;
    if (x < geom.leftPad || x > geom.w - geom.rightPad) {
      setTip(null);
      return;
    }
    const targetT = geom.x0 + ((x - geom.leftPad) / geom.plotW) * geom.xSpan;
    const X = (t: number) => geom.leftPad + ((t - geom.x0) / geom.xSpan) * geom.plotW;
    const rows: HoverTip["rows"] = [];
    const dots: HoverTip["dots"] = [];
    for (const s of geom.cleaned) {
      if (!s.pts.length) continue;
      const best = nearestPoint(s.pts, targetT);
      if (maxGapSec > 0 && Math.abs(best[0] - targetT) > maxGapSec) continue;
      dots.push({ x: X(best[0]), y: s.yMap(best[1]), color: s.color });
      rows.push({
        name: s.name,
        color: s.color,
        value: `${fmtNum(best[1], s.dp ?? 1)}${s.unit ?? ""}`,
      });
    }
    setTip(rows.length ? { x, timeLabel: fmtTipTime(targetT), dots, rows } : null);
  };

  return (
    <div className="chart-wrap" ref={wrapRef}>
      <canvas
        ref={canvasRef}
        style={{ height }}
        onMouseMove={(e) => handlePointer(e.clientX)}
        onMouseLeave={() => setTip(null)}
        onTouchMove={(e) => {
          if (e.touches[0]) handlePointer(e.touches[0].clientX);
        }}
        onTouchEnd={() => setTip(null)}
      />
      {tip && geomRef.current && (
        <>
          <div
            className="chart-crosshair"
            style={{ left: tip.x, top: geomRef.current.topPad, height: geomRef.current.plotH }}
          />
          {tip.dots.map((d, idx) => (
            <div key={idx} className="chart-dot" style={{ left: d.x, top: d.y, background: d.color }} />
          ))}
          <div
            className="tip"
            style={{
              left: tip.x + 170 > geomRef.current.w ? Math.max(4, tip.x - 165) : tip.x + 12,
            }}
          >
            <div className="tip-time">{tip.timeLabel}</div>
            {tip.rows.map((r) => (
              <div key={r.name}>
                <span style={{ color: r.color }}>●</span> {r.name}: <b>{r.value}</b>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
