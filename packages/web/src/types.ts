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
  memTempC?: number | null;
  fanPct?: number | null;
  coreMHz?: number | null;
  memMHz?: number | null;
  utilPct?: number | null;
  vendor?: "nvidia" | "amd" | "intel" | "unknown";
}

export interface MinerStats {
  miner: string;
  version?: string;
  hashrate: number;
  accepted: number;
  rejected: number;
  stale: number;
  devices?: Array<{ index: number; name?: string; hashrate: number; pci?: string }>;
}

export interface MachineView {
  name: string;
  worker: string | null;
  group?: string | null;
  source: "local" | "agent" | "pool";
  miner: string | null;
  hashrate: number;
  watts: number | null;
  gpuWatts?: number | null;
  powerSource?: "wall" | "gpu";
  efficiencyHw?: number | null;
  tempC: number | null;
  coinsPerDay: number;
  revenuePerDay: number;
  powerCostPerDay: number | null;
  profitPerDay: number | null;
  breakEven: number | null;
}

export interface HardwareRoi {
  cost: number;
  recovered: number;
  remaining: number;
  pctRecovered: number;
  paybackDays: number | null;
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

export interface TuneResult {
  coreLockMHz: number;
  powerLimitW?: number;
  memLockMHz?: number;
  hashrate: number;
  watts: number;
  profitPerDay: number;
}

export interface TuneProgress {
  running: boolean;
  step: number;
  steps: number;
  current: number | null;
  currentPowerLimitW?: number | null;
  currentMemLockMHz?: number | null;
  best: TuneResult | null;
  savedAs: string | null;
  error: string | null;
  cancelled?: boolean;
}

export interface TuneRunSummary {
  at: number;
  profile: string;
  best: TuneResult;
  savedAs: string;
}

export interface AgentView {
  name: string;
  group?: string | null;
  online: boolean;
  profiles: Record<string, string>;
  activeProfile: string | null;
  busy: string | null;
  pausedUntil: number | null;
  autoStopped: boolean;
  autoStopReason: string | null;
  tune?: TuneProgress | null;
  alerts?: string[];
  protocolVersion?: number;
  version?: string | null;
  uptimeSec?: number | null;
  pollLatencyMs?: number | null;
  clockSkewMs?: number | null;
  wallWatts?: number | null;
  powerSource?: "wall" | "gpu";
  gpus?: GpuReading[];
  miner?: MinerStats | null;
}

export interface AuditEntry {
  ts: number;
  actor: string;
  action: string;
  detail: string;
  result: string;
}

export interface HistoryPoint {
  t: number;
  hashrate: number;
  watts: number | null;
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
    wallWatts?: number | null;
    powerSource?: "wall" | "gpu";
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
  history?: HistoryPoint[];
  historyPoint?: HistoryPoint | null;
  alerts: string[];
  events: Array<{ at: number; text: string }>;
  busy: string | null;
  userStopped: boolean;
  autoStopped: boolean;
  autoStopReason: string | null;
  pausedUntil: number | null;
  pauseReason: string | null;
  tune: TuneProgress | null;
  tuneHistory?: TuneRunSummary[];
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
  version?: string;
  protocolVersion?: number;
  uptimeSec?: number;
  groups?: string[];
  powerCycleAvailable?: boolean;
  hardwareRoi?: HardwareRoi | null;
}

export interface LedgerChartPoint {
  t: number;
  hashrate: number;
  watts: number | null;
  price?: number | null;
  coinsPerDay?: number | null;
}

export type HistoryData = Record<string, LedgerChartPoint[]>;
