import { useState, type FormEvent } from "react";

interface Props {
  onSuccess: (csrfToken: string) => void;
}

export function LoginView({ onSuccess }: Props) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const data = (await res.json()) as { ok?: boolean; csrfToken?: string; error?: string };
      if (!res.ok || !data.csrfToken) {
        setError(data.error ?? `Login failed (${res.status})`);
        return;
      }
      onSuccess(data.csrfToken);
    } catch {
      setError("Could not reach MinerDeck daemon");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-shell">
      <form className="card login-card" onSubmit={(e) => void submit(e)}>
        <h1>MinerDeck</h1>
        <p className="small">Remote access is enabled. Enter your dashboard password to continue.</p>
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="Password"
          autoFocus
          required
        />
        {error && <div className="bad small">{error}</div>}
        <button type="submit" disabled={busy || !password}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </div>
  );
}
