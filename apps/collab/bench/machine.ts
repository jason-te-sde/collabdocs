import { execFile, execFileSync } from "node:child_process";
import os from "node:os";

/** Seconds of CPU time from the `time=` column of `ps`: [[dd-]hh:]mm:ss[.cc]. */
export function cpuSeconds(text: string): number {
  const match = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s*$/.exec(text);
  if (!match) throw new Error(`cannot read a cpu time from "${text}"`);
  const [, days, hours, minutes, seconds] = match;
  return (
    Number(days ?? 0) * 86400 + Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds)
  );
}

export interface TopSample {
  idlePercent: number;
  top: Array<{ pid: number; cpu: number; command: string }>;
}

/** Reads the last sample of `top -l 2`: the share of idle CPU and the busiest processes. */
export function parseTop(text: string): TopSample {
  const blocks = text.split(/^Processes:/m);
  const last = blocks[blocks.length - 1] ?? "";
  const idle = /([\d.]+)% idle/.exec(last);
  const header = last.indexOf("COMMAND");
  if (blocks.length < 2 || !idle || header < 0) throw new Error("cannot read the output of top");
  const top: TopSample["top"] = [];
  for (const line of last.slice(header).split("\n").slice(1)) {
    const row = /^\s*(\d+)\s+([\d.]+)\s+(.*?)\s*$/.exec(line);
    if (row) top.push({ pid: Number(row[1]), cpu: Number(row[2]), command: row[3]! });
  }
  return { idlePercent: Number(idle[1]), top };
}

/**
 * Reads the last iteration of procps-ng `top -b -n 2`: the idle share from the `%Cpu(s)`
 * line and the processes by the columns their header names. A decimal comma is accepted.
 */
export function parseLinuxTop(text: string): TopSample {
  const blocks = text.split(/^top - /m);
  const last = blocks[blocks.length - 1] ?? "";
  const cpuLine = /^%Cpu\(s\):.*$/m.exec(last)?.[0];
  const idle = cpuLine === undefined ? null : /(\d+(?:[.,]\d+)?)\s*id\b/.exec(cpuLine);
  const lines = last.split("\n");
  const headerAt = lines.findIndex((line) => /^\s*PID\s.*%CPU.*COMMAND/.test(line));
  if (blocks.length < 2 || !idle || headerAt < 0) throw new Error("cannot read the output of top");
  const columns = lines[headerAt]!.trim().split(/\s+/);
  const pidAt = columns.indexOf("PID");
  const cpuAt = columns.indexOf("%CPU");
  const commandAt = columns.indexOf("COMMAND");
  const top: TopSample["top"] = [];
  for (const line of lines.slice(headerAt + 1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < columns.length) continue;
    top.push({
      pid: Number(fields[pidAt]),
      cpu: Number(fields[cpuAt]!.replace(",", ".")),
      command: fields.slice(commandAt).join(" "),
    });
  }
  return { idlePercent: Number(idle[1]!.replace(",", ".")), top };
}

/**
 * CPU seconds (user plus system) and resident memory of one process from Linux's
 * `/proc/<pid>/stat` and `/proc/<pid>/status`. `ps` on Linux gives CPU time in whole
 * seconds only, too coarse for a one-second sample.
 */
export function parseProcUsage(
  stat: string,
  status: string,
  clockTicksPerSecond: number,
): { rssKiB: number; cpuSeconds: number } {
  // The command name is in parentheses and may contain anything, ")" included.
  const close = stat.lastIndexOf(")");
  const fields =
    close < 0
      ? []
      : stat
          .slice(close + 1)
          .trim()
          .split(/\s+/);
  // fields[0] is field 3 of proc(5) (state); utime and stime are fields 14 and 15.
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime)) {
    throw new Error(`cannot read a /proc stat line: "${stat.slice(0, 80)}"`);
  }
  const rss = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
  if (!rss) throw new Error("no VmRSS line in /proc status");
  return { rssKiB: Number(rss[1]), cpuSeconds: (utime + stime) / clockTicksPerSecond };
}

export interface CpuTicks {
  /** user, nice, system, irq and softirq. */
  busy: number;
  /** Time the hypervisor gave to someone else while this machine wanted to run. */
  steal: number;
  /** busy, idle, iowait and steal. */
  total: number;
}

/** The machine's CPU ticks from the first line of Linux's `/proc/stat`. */
export function parseSystemCpu(procStat: string): CpuTicks {
  const line = /^cpu\s+(.*)$/m.exec(procStat);
  if (!line) throw new Error("no cpu line in /proc/stat");
  const [user, nice, system, idle, iowait, irq, softirq, steal] = line[1]!
    .trim()
    .split(/\s+/)
    .map(Number) as number[];
  const busy = user! + nice! + system! + irq! + softirq!;
  return { busy, steal: steal!, total: busy + idle! + iowait! + steal! };
}

/** The share of an interval the machine was busy, and the share stolen from it. */
export function cpuShares(
  before: CpuTicks,
  after: CpuTicks,
): { busyPercent: number; stealPercent: number } {
  const total = after.total - before.total;
  return {
    busyPercent: ((after.busy - before.busy) / total) * 100,
    stealPercent: ((after.steal - before.steal) / total) * 100,
  };
}

/** The thresholds are fixed in docs/benchmarks.md. */
export const QUIET_MIN_IDLE_PERCENT = 70;
export const QUIET_MAX_PROCESS_PERCENT = 20;

/** Quiet: the machine is mostly idle and no process outside the run is busy. */
export function isQuiet(sample: TopSample, ownPids: number[]): boolean {
  if (sample.idlePercent < QUIET_MIN_IDLE_PERCENT) return false;
  return !sample.top.some((p) => !ownPids.includes(p.pid) && p.cpu >= QUIET_MAX_PROCESS_PERCENT);
}

export function sampleTop(): TopSample {
  const out = execFileSync(
    "top",
    ["-l", "2", "-n", "8", "-o", "cpu", "-stats", "pid,cpu,command", "-s", "2"],
    {
      encoding: "utf8",
    },
  );
  return parseTop(out);
}

/** Waits until the machine is quiet, for at most `maxWaitMs`; returns what it saw. */
export async function waitForQuiet(
  maxWaitMs: number,
): Promise<{ quiet: boolean; waitedMs: number; sample: TopSample }> {
  const start = Date.now();
  for (;;) {
    const sample = sampleTop();
    const waitedMs = Date.now() - start;
    if (isQuiet(sample, [process.pid])) return { quiet: true, waitedMs, sample };
    if (waitedMs >= maxWaitMs) return { quiet: false, waitedMs, sample };
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
}

function run(command: string, args: string[]): string {
  return execFileSync(command, args, { encoding: "utf8" }).trim();
}

/** The processor's name: `sysctl` on macOS (as the loopback runs recorded it), else Node's. */
export function cpuModel(): string {
  return process.platform === "darwin"
    ? run("sysctl", ["-n", "machdep.cpu.brand_string"])
    : (os.cpus()[0]?.model.trim() ?? "unknown");
}

/**
 * A way to run shell commands on a machine: `["ssh", "host"]` for another machine,
 * `["sh", "-c"]` for this one. The command is appended as one argument, which both
 * hand to a shell.
 */
export interface Shell {
  readonly prefix: readonly string[];
  readonly platform: "darwin" | "linux";
  run(command: string): Promise<string>;
}

function execPrefix(prefix: readonly string[], command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      prefix[0]!,
      [...prefix.slice(1), command],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              `"${command.slice(0, 120)}" failed (${error.code ?? error.signal}): ${(stderr || stdout).trim().slice(0, 500)}`,
            ),
          );
        } else {
          resolve(stdout.trim());
        }
      },
    );
  });
}

export async function connectShell(prefix: readonly string[]): Promise<Shell> {
  const name = await execPrefix(prefix, "uname -s");
  const platform = name === "Darwin" ? "darwin" : name === "Linux" ? "linux" : null;
  if (!platform) throw new Error(`unsupported platform at the other end: ${name}`);
  return { prefix, platform, run: (command) => execPrefix(prefix, command) };
}

export interface MachineFacts {
  cpu: string;
  cores: number;
  ramGiB: number;
  platform: string;
  nodeVersion: string;
  loadAverage: { m1: number; m5: number; m15: number };
}

const MACHINE_SNIPPET =
  'const os=require("os");const l=os.loadavg();console.log(JSON.stringify({' +
  "cpu:os.cpus()[0].model.trim(),cores:os.cpus().length,ramGiB:Math.round(os.totalmem()/2**30)," +
  "nodeVersion:process.version," +
  'platform:os.type()+" "+os.release()+" "+os.arch(),loadAverage:{m1:l[0],m5:l[1],m15:l[2]}}))';

/** The machine at the other end of a shell, as Node there sees it. */
export async function machineOn(shell: Shell): Promise<MachineFacts> {
  return JSON.parse(await shell.run(`node -e '${MACHINE_SNIPPET}'`)) as MachineFacts;
}

/** One `top` sample at the other end of a shell, with the command of its platform. */
export async function sampleTopOn(shell: Shell): Promise<TopSample> {
  return shell.platform === "darwin"
    ? parseTop(await shell.run("top -l 2 -n 8 -o cpu -stats pid,cpu,command -s 2"))
    : parseLinuxTop(await shell.run("LC_ALL=C top -b -n 2 -d 2 -o %CPU -w 512"));
}

/** Like `waitForQuiet`, at the other end of a shell. */
export async function waitForQuietOn(
  shell: Shell,
  maxWaitMs: number,
  ownPids: number[] = [],
): Promise<{ quiet: boolean; waitedMs: number; sample: TopSample }> {
  const start = Date.now();
  for (;;) {
    const sample = await sampleTopOn(shell);
    const waitedMs = Date.now() - start;
    if (isQuiet(sample, ownPids)) return { quiet: true, waitedMs, sample };
    if (waitedMs >= maxWaitMs) return { quiet: false, waitedMs, sample };
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
}

/** The machine's CPU ticks at the other end of a shell: Linux only, null elsewhere. */
export async function systemCpuOn(shell: Shell): Promise<CpuTicks | null> {
  return shell.platform === "linux" ? parseSystemCpu(await shell.run("cat /proc/stat")) : null;
}

export interface Provenance {
  commit: string;
  dirty: boolean;
  nodeVersion: string;
  machine: { cpu: string; cores: number; ramGiB: number; platform: string };
  loadAverage: { m1: number; m5: number; m15: number };
}

/**
 * Where a result came from. The tree counts as dirty if anything outside the
 * results folder differs from the commit, because the results folder fills up
 * as the runs are made.
 */
export function provenance(repoRoot: string, resultsDirRelative: string): Provenance {
  const git = (...args: string[]) => run("git", ["-C", repoRoot, ...args]);
  const [m1, m5, m15] = os.loadavg() as [number, number, number];
  return {
    commit: git("rev-parse", "HEAD"),
    dirty: git("status", "--porcelain", "--", ".", `:(exclude)${resultsDirRelative}`) !== "",
    nodeVersion: process.version,
    machine: {
      cpu: cpuModel(),
      cores: os.cpus().length,
      ramGiB: Math.round(os.totalmem() / 2 ** 30),
      platform: `${os.type()} ${os.release()} ${os.arch()}`,
    },
    loadAverage: { m1, m5, m15 },
  };
}

/** Resident memory (KiB) and cumulative CPU seconds of one process, from `ps`. */
export function processUsage(pid: number): { rssKiB: number; cpuSeconds: number } {
  const out = run("ps", ["-o", "rss=,time=", "-p", String(pid)]);
  const match = /^\s*(\d+)\s+(\S+)\s*$/.exec(out);
  if (!match) throw new Error(`cannot read the usage of process ${pid}: "${out}"`);
  return { rssKiB: Number(match[1]), cpuSeconds: cpuSeconds(match[2]!) };
}
