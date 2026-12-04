import { useEffect, useState, type FormEvent } from "react";
import { defaultTempUnit, type TempUnit } from "../format.js";

interface SetupOptions {
  defaultMachineName: string;
  configPath: string;
  miners: Array<{ id: string; displayName: string }>;
  pools: Array<{ id: string; displayName: string; coins: string[] }>;
}

interface Props {
  csrfToken: string;
  onComplete: () => void;
}

export function SetupWizard({ csrfToken, onComplete }: Props) {
  const [opts, setOpts] = useState<SetupOptions | null>(null);
  const [machineName, setMachineName] = useState("rig-1");
  const [coin, setCoin] = useState("pearl");
  const [poolAdapter, setPoolAdapter] = useState("kryptex");
  const [wallet, setWallet] = useState("");
  const [pricePerKwh, setPricePerKwh] = useState("0.15");
  const [tempUnit, setTempUnit] = useState<TempUnit>(() => defaultTempUnit());
  const [heatOn, setHeatOn] = useState(false);
  const [heatFraction, setHeatFraction] = useState("0.35");
  const [minerAdapter, setMinerAdapter] = useState("krig");
  const [profileName, setProfileName] = useState("Everyday");
  const [worker, setWorker] = useState("rig1");
  const [exePath, setExePath] = useState("");
  const [stratumUrl, setStratumUrl] = useState("stratum+ssl://prl.kryptex.network:8048");
  const [logPath, setLogPath] = useState("");
  const [enableNtfy, setEnableNtfy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [issues, setIssues] = useState<string[]>([]);
  const [doneTopic, setDoneTopic] = useState<string | null>(null);

  useEffect(() => {
    void fetch("/api/setup/options")
      .then((r) => (r.ok ? (r.json() as Promise<SetupOptions>) : null))
      .then((d) => {
        if (!d) return;
        setOpts(d);
        setMachineName(d.defaultMachineName);
        setWorker(d.defaultMachineName);
      })
      .catch(() => undefined);
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setIssues([]);
    setBusy(true);
    try {
      const profile: Record<string, unknown> = {
        name: profileName.trim() || "Default",
        miner: minerAdapter,
        exePath: exePath.trim(),
        pool: { adapter: poolAdapter, url: stratumUrl.trim() },
        worker: worker.trim(),
      };
      if (minerAdapter === "bzminer" && logPath.trim()) profile.logPath = logPath.trim();

      const config: Record<string, unknown> = {
        version: 1,
        currency: "USD",
        tempUnit,
        coin,
        wallet: wallet.trim(),
        pool: { adapter: poolAdapter },
        electricity: {
          pricePerKwh: Number(pricePerKwh) || 0,
          ...(heatOn
            ? { heating: { offsetFraction: Number(heatFraction) || 0.35, months: [11, 12, 1, 2, 3] } }
            : {}),
        },
        machine: {
          name: machineName.trim(),
          autostartProfile: "default",
          profiles: { default: profile },
        },
      };

      const res = await fetch("/api/setup/config", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ config, enableNtfy }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        issues?: string[];
        error?: string;
        ntfyTopic?: string | null;
      };
      if (!res.ok || !data.ok) {
        setIssues(data.issues ?? [data.error ?? `Setup failed (${res.status})`]);
        return;
      }
      if (data.ntfyTopic) {
        setDoneTopic(data.ntfyTopic);
      } else {
        window.setTimeout(onComplete, 500);
      }
    } catch {
      setIssues(["Could not reach MinerDeck setup server"]);
    } finally {
      setBusy(false);
    }
  };

  if (doneTopic) {
    return (
      <div className="login-shell">
        <div className="card setup-card">
          <h1>Setup complete</h1>
          <p className="small">
            Your config was saved and MinerDeck is starting up. Subscribe to this private topic in the{" "}
            <b>ntfy</b> app to receive phone alerts:
          </p>
          <div className="topic-box">{doneTopic}</div>
          <p className="small">Keep this topic private — anyone who knows it can read your alerts.</p>
          <button onClick={onComplete}>Open dashboard</button>
        </div>
      </div>
    );
  }

  return (
    <div className="login-shell">
      <form className="card setup-card" onSubmit={(e) => void submit(e)}>
        <h1>MinerDeck · First-run setup</h1>
        <p className="small">
          Writes <code>{opts?.configPath ?? "minerdeck.json"}</code>. Nothing leaves your machine except
          pool/price queries you configure.
        </p>

        <div className="form-grid">
          <label>
            <span className="label">Machine name</span>
            <input value={machineName} onChange={(e) => setMachineName(e.target.value)} required />
          </label>
          <label>
            <span className="label">Electricity ($/kWh)</span>
            <input
              type="number"
              step="any"
              min="0"
              max="5"
              value={pricePerKwh}
              onChange={(e) => setPricePerKwh(e.target.value)}
              required
            />
          </label>
          <label>
            <span className="label">Temperature unit</span>
            <select value={tempUnit} onChange={(e) => setTempUnit(e.target.value as TempUnit)}>
              <option value="F">Fahrenheit (°F)</option>
              <option value="C">Celsius (°C)</option>
            </select>
          </label>
          <label>
            <span className="label">Pool</span>
            <select value={poolAdapter} onChange={(e) => setPoolAdapter(e.target.value)}>
              {(opts?.pools ?? [{ id: "kryptex", displayName: "Kryptex Pool", coins: ["pearl"] }]).map(
                (p) => (
                  <option key={p.id} value={p.id}>
                    {p.displayName}
                  </option>
                ),
              )}
            </select>
          </label>
          <label>
            <span className="label">Coin</span>
            <select value={coin} onChange={(e) => setCoin(e.target.value)}>
              <option value="pearl">Pearl (PRL)</option>
            </select>
          </label>
        </div>

        <label>
          <span className="label">Wallet address</span>
          <input value={wallet} onChange={(e) => setWallet(e.target.value)} placeholder="prl1..." required />
        </label>

        <div className="form-grid">
          <label>
            <span className="label">Miner software</span>
            <select value={minerAdapter} onChange={(e) => setMinerAdapter(e.target.value)}>
              {(
                opts?.miners ?? [
                  { id: "krig", displayName: "KRig" },
                  { id: "bzminer", displayName: "BzMiner" },
                ]
              ).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="label">Worker name</span>
            <input value={worker} onChange={(e) => setWorker(e.target.value)} required />
          </label>
        </div>

        <label>
          <span className="label">Miner executable path (installed by you)</span>
          <input
            value={exePath}
            onChange={(e) => setExePath(e.target.value)}
            placeholder={
              minerAdapter === "krig"
                ? "C:\\Mining\\krig-miner\\krig-miner.exe"
                : "C:\\Mining\\bzminer\\bzminer.exe"
            }
            required
          />
        </label>

        <div className="form-grid">
          <label>
            <span className="label">Stratum pool URL</span>
            <input value={stratumUrl} onChange={(e) => setStratumUrl(e.target.value)} required />
          </label>
          <label>
            <span className="label">Profile label</span>
            <input value={profileName} onChange={(e) => setProfileName(e.target.value)} required />
          </label>
        </div>

        {minerAdapter === "bzminer" && (
          <label>
            <span className="label">BzMiner log path</span>
            <input
              value={logPath}
              onChange={(e) => setLogPath(e.target.value)}
              placeholder="C:\\Mining\\bzminer\\bzminer.worker.log"
            />
          </label>
        )}

        <label className="check-row">
          <input type="checkbox" checked={heatOn} onChange={(e) => setHeatOn(e.target.checked)} />
          <span>Winter heating offset (Nov–Mar, e.g. 0.35–0.40 heat pump)</span>
          {heatOn && (
            <input
              type="number"
              step="any"
              min="0"
              max="1"
              value={heatFraction}
              onChange={(e) => setHeatFraction(e.target.value)}
              style={{ width: 80, marginLeft: "auto" }}
            />
          )}
        </label>

        <label className="check-row">
          <input type="checkbox" checked={enableNtfy} onChange={(e) => setEnableNtfy(e.target.checked)} />
          <span>Enable private phone alerts via ntfy.sh (generates a random topic)</span>
        </label>

        {issues.length > 0 && (
          <div className="bad small">
            {issues.map((msg, i) => (
              <div key={i}>• {msg}</div>
            ))}
          </div>
        )}

        <button type="submit" disabled={busy}>
          {busy ? "Saving…" : "Save config & launch dashboard"}
        </button>
      </form>
    </div>
  );
}
