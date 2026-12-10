/**
 * Native background service installer:
 *   - Windows: Scheduled Task imported via XML (no 72h ExecutionTimeLimit, runs on battery too,
 *              and avoids the 261-char /TR limit)
 *   - Linux:   systemd user service (~/.config/systemd/user/minerdeck[-agent].service)
 */
import { randomBytes } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { homedir, platform, tmpdir } from "node:os";
import path from "node:path";
import { exec } from "./io.js";
import { isSea } from "./sea.js";

export interface ServiceOptions {
  mode: "dashboard" | "agent";
  port?: number;
  dataDir?: string;
  /** Path to the CLI script (defaults to process.argv[1] when not running as a standalone SEA binary). */
  scriptPath?: string;
  /** Executable path (defaults to process.execPath). */
  nodePath?: string;
  /** True when running as a standalone Node SEA executable (omits scriptPath from service args). */
  isStandalone?: boolean;
  dryRun?: boolean;
  osPlatform?: NodeJS.Platform;
  runExec?: (cmd: string, args: string[]) => Promise<string>;
}

export interface ServiceResult {
  platform: string;
  name: string;
  detail: string;
  preview: string;
}

export function buildServiceArgs(opts: ServiceOptions): string[] {
  const args: string[] = [];
  if (!opts.isStandalone && opts.scriptPath) args.push(opts.scriptPath);
  if (opts.mode === "agent") args.push("agent");
  if (opts.dataDir) args.push("--data-dir", opts.dataDir);
  if (opts.port) args.push("--port", String(opts.port));
  return args;
}

export function renderSystemdUnit(opts: ServiceOptions): string {
  const node = opts.nodePath ?? process.execPath;
  const args = buildServiceArgs(opts);
  const execStart = [node, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
  const desc = opts.mode === "agent" ? "MinerDeck Remote Rig Agent" : "MinerDeck Dashboard Daemon";
  return [
    "[Unit]",
    `Description=${desc}`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    "Restart=on-failure",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function xmlEsc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function quoteWinArg(a: string): string {
  return /[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a;
}

export function renderWindowsTaskXml(opts: ServiceOptions): string {
  const node = opts.nodePath ?? process.execPath;
  const args = buildServiceArgs(opts).map(quoteWinArg).join(" ");
  const desc = opts.mode === "agent" ? "MinerDeck Remote Rig Agent" : "MinerDeck Dashboard Daemon";
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    `    <Description>${xmlEsc(desc)}</Description>`,
    "  </RegistrationInfo>",
    "  <Triggers>",
    "    <LogonTrigger>",
    "      <Enabled>true</Enabled>",
    "    </LogonTrigger>",
    "  </Triggers>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <RestartOnFailure>",
    "      <Interval>PT1M</Interval>",
    "      <Count>999</Count>",
    "    </RestartOnFailure>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${xmlEsc(node)}</Command>`,
    `      <Arguments>${xmlEsc(args)}</Arguments>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\r\n");
}

export async function installService(opts: ServiceOptions): Promise<ServiceResult> {
  const plat = opts.osPlatform ?? platform();
  const run = opts.runExec ?? exec;
  const standalone = opts.isStandalone ?? isSea();
  const node = opts.nodePath ?? process.execPath;
  const script = standalone ? undefined : (opts.scriptPath ?? process.argv[1]);
  const fullOpts: ServiceOptions = {
    ...opts,
    isStandalone: standalone,
    nodePath: node,
    ...(script ? { scriptPath: script } : {}),
  };

  if (plat === "win32") {
    const taskName = opts.mode === "agent" ? "MinerDeckAgent" : "MinerDeck";
    const xml = renderWindowsTaskXml(fullOpts);
    if (!opts.dryRun) {
      const tmpXml = path.join(tmpdir(), `minerdeck-task-${randomBytes(6).toString("hex")}.xml`);
      // Windows Task Scheduler XML expects UTF-16LE with BOM when declared encoding="UTF-16".
      const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, "utf16le")]);
      try {
        await writeFile(tmpXml, buf);
        await run("schtasks", ["/Create", "/F", "/TN", taskName, "/XML", tmpXml]);
      } finally {
        await unlink(tmpXml).catch(() => undefined);
      }
    }
    return {
      platform: "win32",
      name: taskName,
      detail: opts.dryRun ? "dry-run (no task created)" : `Windows Scheduled Task "${taskName}" installed`,
      preview: xml,
    };
  }

  if (plat === "linux") {
    const unitName = opts.mode === "agent" ? "minerdeck-agent.service" : "minerdeck.service";
    const unitDir = path.join(homedir(), ".config", "systemd", "user");
    const unitPath = path.join(unitDir, unitName);
    const unit = renderSystemdUnit(fullOpts);
    if (!opts.dryRun) {
      await mkdir(unitDir, { recursive: true });
      await writeFile(unitPath, unit, "utf8");
      await run("systemctl", ["--user", "daemon-reload"]);
      await run("systemctl", ["--user", "enable", "--now", unitName]);
    }
    return {
      platform: "linux",
      name: unitName,
      detail: opts.dryRun
        ? `dry-run (${unitPath}) — note: run \`loginctl enable-linger $USER\` for boot start without login`
        : `systemd user unit enabled at ${unitPath} (tip: run \`loginctl enable-linger $USER\` so it starts at boot without logging in)`,
      preview: unit,
    };
  }

  throw new Error(`install-service is currently supported on Windows and Linux (got ${plat})`);
}

export async function uninstallService(
  opts: Pick<ServiceOptions, "mode" | "dryRun" | "osPlatform" | "runExec">,
): Promise<ServiceResult> {
  const plat = opts.osPlatform ?? platform();
  const run = opts.runExec ?? exec;

  if (plat === "win32") {
    const taskName = opts.mode === "agent" ? "MinerDeckAgent" : "MinerDeck";
    const schArgs = ["/Delete", "/F", "/TN", taskName];
    if (!opts.dryRun) {
      await run("schtasks", schArgs);
    }
    return {
      platform: "win32",
      name: taskName,
      detail: opts.dryRun ? "dry-run" : `Windows Scheduled Task "${taskName}" removed`,
      preview: `schtasks ${schArgs.join(" ")}`,
    };
  }

  if (plat === "linux") {
    const unitName = opts.mode === "agent" ? "minerdeck-agent.service" : "minerdeck.service";
    const unitPath = path.join(homedir(), ".config", "systemd", "user", unitName);
    if (!opts.dryRun) {
      await run("systemctl", ["--user", "disable", "--now", unitName]).catch(() => undefined);
      await unlink(unitPath).catch(() => undefined);
      await run("systemctl", ["--user", "daemon-reload"]).catch(() => undefined);
    }
    return {
      platform: "linux",
      name: unitName,
      detail: opts.dryRun ? `dry-run (${unitPath})` : `systemd user unit "${unitName}" removed`,
      preview: `systemctl --user disable --now ${unitName} && rm -f ${unitPath}`,
    };
  }

  throw new Error(`uninstall-service is currently supported on Windows and Linux (got ${plat})`);
}
