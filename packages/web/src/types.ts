export interface AuthStatus {
  client: "local" | "remote";
  remoteAccess: boolean;
  authenticated: boolean;
  needsPassword: boolean;
  needsSetup?: boolean;
  csrfToken: string | null;
}

export interface GpuReading {
  index: number;
  name: string;
  watts: number | null;
  tempC: number | null;
  coreMHz?: number | null;
  memMHz?: number | null;
  utilPct?: number | null;
}

export interface MinerStats {
  miner: string;
  version?: string;
  hashrate: number;
  accepted: number;
  rejected: number;
  stale: number;
}

export interface MachineView {
  name: string;
  worker: string | null;
  source: "local" | "agent" | "pool";
  miner: string | null;
  hashrate: number;
  watts: number | null;
  tempC: number | null;
  coinsPerDay: number;
  revenuePerDay: number;
  powerCostPerDay: number | null;
  profitPerDay: number | null;
  breakEven: number | null;
}

export interface WorkerStats {
  name: string;
  online: boolean;
  hashrate30m: number;
  hashrate3h: number;
  hashrate24h: number;
  valid: number;
  stale: number;
  invalid: number;
  lastShareAt: string | null;
  agent?: string;
}

export interface PeriodTotal {
  amount: number;
  value: number;
  kwh?: number;
  powerCost?: number;
  heatCredit?: number;
  powerComplete?: boolean;
  netProfit?: number | null;
  netProfitWithHeat?: number | null;
}

export interface PayoutRow {
  id: string;
  coin: string;
  at: number;
  amount: number;
  fee: number;
  price: number | null;
  value: number | null;
  status: string;
  txid: string | null;
}

export interface PoolAudit {
  days: number;
  spanDays: number;
  actualCoins: number;
  expectedCoins: number;
  payoutCount: number;
  coverageHours: number;
  coveragePct: number;
  pct: number | null;
  exact: boolean;
}

export interface TuneProgress {
  running: boolean;
  step: number;
  steps: number;
  current: number | null;
  best: { coreLockMHz: number; hashrate: number; watts: number; profitPerDay: number } | null;
  savedAs: string | null;
  error: string | null;
}

export interface AgentView {
  name: string;
  online: boolean;
  profiles: Record<string, string>;
  activeProfile: string | null;
  busy: string | null;
  pausedUntil: number | null;
  autoStopped: boolean;
  autoStopReason: string | null;
}

export interface AuditEntry {
  ts: number;
  actor: string;
  action: string;
  detail: string;
  result: string;
}

export interface DashboardPayload {
  at: number;
  coin: string;
  currency: string;
  tempUnit?: "C" | "F";
  pricePerKwh: number;
  price: {
    symbol: string;
    price: number;
    change24h?: number | null;
    source: string;
  } | null;
  priceLive: boolean;
  priceError: string | null;
  network: {
    hashrate: number;
    blockTimeSec: number;
    blockReward: number;
    poolFee: number;
    height?: number;
  } | null;
  account: {
    confirmed: number;
    unconfirmed: number;
    payoutThreshold: number;
    maturationSec?: number;
    rewardLast7d?: number;
    totalPaid?: number;
  } | null;
  poolError: string | null;
  workers: WorkerStats[];
  local: {
    miner: MinerStats | null;
    devFee: number;
    gpus: GpuReading[];
    activeProfile: string | null;
    profiles: Record<string, string>;
  };
  machines: MachineView[];
  totals: {
    coinsPerDay: number;
    revenuePerDay: number;
    powerCostPerDay: number;
    heatCreditPerDay: number;
    profitPerDay: number;
    breakEven: number | null;
    payout: {
      state: "ready" | "maturing" | "earning" | "unknown";
      confirmedInHours: number | null;
      payoutAt: string | null;
    };
  };
  agents: AgentView[];
  history: Array<{ t: number; hashrate: number; watts: number | null }>;
  alerts: string[];
  events: Array<{ at: number; text: string }>;
  busy: string | null;
  userStopped: boolean;
  autoStopped: boolean;
  autoStopReason: string | null;
  pausedUntil: number | null;
  pauseReason: string | null;
  tune: TuneProgress | null;
  ledger: Record<"today" | "month" | "year" | "all", PeriodTotal>;
  payouts: PayoutRow[];
  audit: PoolAudit;
  bill: {
    kwhPerDay: number;
    mtdKwh: number;
    mtdCost: number;
    projKwh: number;
    projCost: number;
  };
}

export type HistoryData = Record<string, Array<{ t: number; hashrate: number; watts: number | null }>>;
