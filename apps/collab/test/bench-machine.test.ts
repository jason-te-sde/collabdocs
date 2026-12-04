import os from "node:os";
import { describe, expect, it } from "vitest";
import {
  connectShell,
  cpuModel,
  cpuSeconds,
  cpuShares,
  isQuiet,
  machineOn,
  parseLinuxTop,
  parseProcUsage,
  parseSystemCpu,
  parseTop,
  sampleTopOn,
  systemCpuOn,
} from "../bench/machine";

describe("cpuSeconds (ps time=)", () => {
  it("reads minutes:seconds.hundredths", () => {
    expect(cpuSeconds("0:01.25")).toBeCloseTo(1.25);
    expect(cpuSeconds("12:30.50")).toBeCloseTo(750.5);
  });
  it("reads hours and days", () => {
    expect(cpuSeconds("1:02:03.50")).toBeCloseTo(3723.5);
    expect(cpuSeconds("2-01:00:00")).toBeCloseTo(2 * 86400 + 3600);
  });
  it("refuses text that is not a time", () => {
    expect(() => cpuSeconds("abc")).toThrow(/cpu time/);
  });
});

const TOP = `Processes: 500 total
CPU usage: 50.00% user, 10.00% sys, 40.00% idle

PID    %CPU COMMAND
1      99.0 first-sample-only

Processes: 503 total, 5 running
Load Avg: 1.79, 1.88, 2.05
CPU usage: 16.72% user, 5.30% sys, 77.97% idle
SharedLibs: 644M resident

PID    %CPU COMMAND
533    5.2  airportd
40051  4.9  top
48322  4.5  Finder
`;

describe("parseTop", () => {
  it("uses the last sample: idle share and the busiest processes", () => {
    const sample = parseTop(TOP);
    expect(sample.idlePercent).toBeCloseTo(77.97);
    expect(sample.top).toEqual([
      { pid: 533, cpu: 5.2, command: "airportd" },
      { pid: 40051, cpu: 4.9, command: "top" },
      { pid: 48322, cpu: 4.5, command: "Finder" },
    ]);
  });
  it("refuses output it cannot read", () => {
    expect(() => parseTop("nothing here")).toThrow(/top/);
  });
});

describe("isQuiet", () => {
  const sample = (idlePercent: number, cpus: number[]) => ({
    idlePercent,
    top: cpus.map((cpu, i) => ({ pid: i + 1, cpu, command: "p" })),
  });
  it("is quiet when the machine is mostly idle and no process is busy", () => {
    expect(isQuiet(sample(78, [5, 4]), [])).toBe(true);
  });
  it("is not quiet when the machine is busy", () => {
    expect(isQuiet(sample(60, [5]), [])).toBe(false);
  });
  it("is not quiet when one other process is busy", () => {
    expect(isQuiet(sample(90, [25]), [])).toBe(false);
  });
  it("does not count the run's own processes", () => {
    expect(isQuiet(sample(90, [25]), [1])).toBe(true);
  });
});

// procps-ng `top -b -n 2`: the first iteration reports since boot, the second the last interval.
const LINUX_TOP = `top - 18:20:01 up 3 min,  1 user,  load average: 0.10, 0.20, 0.08
Tasks: 112 total,   1 running, 111 sleeping,   0 stopped,   0 zombie
%Cpu(s):  0.0 us,  0.0 sy,  0.0 ni,100.0 id,  0.0 wa,  0.0 hi,  0.0 si,  0.0 st
MiB Mem :   7937.3 total,   7114.9 free,    356.4 used,    466.0 buff/cache
MiB Swap:      0.0 total,      0.0 free,      0.0 used.   7380.8 avail Mem

    PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND
      1 root      20   0   22032  13184   9344 S  99.0   0.2   0:01.23 first-only

top - 18:20:03 up 3 min,  1 user,  load average: 0.10, 0.20, 0.08
Tasks: 112 total,   1 running, 111 sleeping,   0 stopped,   0 zombie
%Cpu(s):  1.6 us,  0.6 sy,  0.0 ni, 97.5 id,  0.1 wa,  0.0 hi,  0.1 si,  0.1 st
MiB Mem :   7937.3 total,   7114.9 free,    356.4 used,    466.0 buff/cache
MiB Swap:      0.0 total,      0.0 free,      0.0 used.   7380.8 avail Mem

    PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND
   1234 root      20   0 1022032 113184  39344 S  12,5   1.4   0:05.23 node
    567 root      20   0   22032  13184   9344 S   0.5   0.2   0:01.23 do-agent
`;

describe("parseLinuxTop", () => {
  it("uses the last iteration: idle share and the busiest processes", () => {
    const sample = parseLinuxTop(LINUX_TOP);
    expect(sample.idlePercent).toBeCloseTo(97.5);
    expect(sample.top).toEqual([
      { pid: 1234, cpu: 12.5, command: "node" },
      { pid: 567, cpu: 0.5, command: "do-agent" },
    ]);
  });
  it("reads an idle share of 100.0 written without a space", () => {
    const first = LINUX_TOP.split("\n\ntop -")[0]!;
    expect(parseLinuxTop(first).idlePercent).toBe(100);
  });
  it("refuses output it cannot read", () => {
    expect(() => parseLinuxTop("nothing here")).toThrow(/top/);
  });
});

describe("parseProcUsage (/proc/<pid>/stat and status)", () => {
  // A command name may contain spaces and parentheses; the fields start after the last ")".
  const stat =
    "4242 (node (bench) x) S 1 4242 4242 0 -1 4194560 12345 0 0 0 250 50 0 0 20 0 11 0 12345 1022032000 28296 18446744073709551615";
  const status = "Name:\tnode\nVmPeak:\t 999999 kB\nVmRSS:\t  123456 kB\nThreads:\t11\n";
  it("adds user and system ticks and reads the resident set", () => {
    expect(parseProcUsage(stat, status, 100)).toEqual({ rssKiB: 123456, cpuSeconds: 3 });
  });
  it("refuses a stat line it cannot read", () => {
    expect(() => parseProcUsage("4242 node S", status, 100)).toThrow(/stat/);
  });
  it("refuses a status without VmRSS", () => {
    expect(() => parseProcUsage(stat, "Name:\tnode\n", 100)).toThrow(/VmRSS/);
  });
});

describe("parseSystemCpu and cpuShares (/proc/stat)", () => {
  const before = "cpu  1000 0 500 8000 100 0 0 0 0 0\ncpu0 250 0 125 2000 25 0 0 0 0 0\n";
  const after = "cpu  1300 0 600 8500 100 0 0 100 0 0\ncpu0 1 0 1 1 1 0 0 0 0 0\n";
  it("reads the machine's busy, steal and total ticks from the first line", () => {
    expect(parseSystemCpu(before)).toEqual({ busy: 1500, steal: 0, total: 9600 });
  });
  it("gives the busy and steal shares of an interval", () => {
    const shares = cpuShares(parseSystemCpu(before), parseSystemCpu(after));
    expect(shares.busyPercent).toBeCloseTo((400 / 1000) * 100);
    expect(shares.stealPercent).toBeCloseTo((100 / 1000) * 100);
  });
  it("refuses text without a cpu line", () => {
    expect(() => parseSystemCpu("intr 1 2 3")).toThrow(/cpu/);
  });
});

describe("shells", () => {
  it("runs a command through a command prefix, as ssh would", async () => {
    const shell = await connectShell(["sh", "-c"]);
    expect(shell.platform).toBe(process.platform);
    expect(await shell.run("echo one; echo two")).toBe("one\ntwo");
  });
  it("reports a failing command with its output", async () => {
    const shell = await connectShell(["sh", "-c"]);
    await expect(shell.run("echo nope >&2; exit 3")).rejects.toThrow(/nope/);
  });
  it("describes the machine at the other end", async () => {
    const machine = await machineOn(await connectShell(["sh", "-c"]));
    expect(machine.cores).toBe(os.cpus().length);
    expect(machine.cpu.length).toBeGreaterThan(0);
    expect(machine.platform).toContain(os.arch());
    expect(machine.nodeVersion).toMatch(/^v\d+\./);
    expect(Object.keys(machine.loadAverage)).toEqual(["m1", "m5", "m15"]);
  });
  it("samples top at the other end with the command of its platform", async () => {
    const sample = await sampleTopOn(await connectShell(["sh", "-c"]));
    expect(sample.idlePercent).toBeGreaterThanOrEqual(0);
    expect(sample.idlePercent).toBeLessThanOrEqual(100);
    expect(sample.top.length).toBeGreaterThan(0);
  });
  it("reads the machine's CPU ticks at the other end on Linux, and nothing elsewhere", async () => {
    const ticks = await systemCpuOn(await connectShell(["sh", "-c"]));
    if (process.platform === "linux") expect(ticks!.total).toBeGreaterThan(0);
    else expect(ticks).toBeNull();
  });
});

describe("cpuModel", () => {
  it("is the processor's name on this machine", () => {
    expect(cpuModel()).toBe(os.cpus()[0]!.model.trim());
  });
});
