import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  UsageStream,
  checkSameCommit,
  encodeEnv,
  parsePing,
  refuseIfAnswering,
  samplerScript,
  serverScript,
  shellQuote,
  startServerProcess,
} from "../bench/remote";

const sh = (script: string, stdin = ""): Promise<{ code: number; stdout: string }> =>
  new Promise((resolve) => {
    const child = execFile("sh", ["-c", script], (error, stdout) =>
      resolve({ code: error ? Number(error.code ?? 1) : 0, stdout }),
    );
    // A script that exits before reading its input makes this write fail with EPIPE.
    child.stdin!.on("error", () => {});
    child.stdin!.end(stdin);
  });

describe("shellQuote", () => {
  it("survives a round trip through a shell, quotes and spaces included", async () => {
    const value = `it's a "path" with $HOME and spaces`;
    expect((await sh(`printf %s ${shellQuote(value)}`)).stdout).toBe(value);
  });
});

describe("encodeEnv", () => {
  it("writes one NAME=value line per variable and ends with an empty line", () => {
    expect(encodeEnv({ A: "1", B_2: "x=y" })).toBe("A=1\nB_2=x=y\n\n");
  });
  it("refuses a value with a line break, which would end the list early", () => {
    expect(() => encodeEnv({ A: "one\ntwo" })).toThrow(/A/);
    expect(() => encodeEnv({ A: "one\rtwo" })).toThrow(/A/);
  });
  it("refuses a name that is not a shell variable name", () => {
    expect(() => encodeEnv({ "A=B": "1" })).toThrow(/A=B/);
    expect(() => encodeEnv({ "": "1" })).toThrow(/name/);
  });
});

/**
 * A stand-in machine: a repository whose `node` prints where it runs and the variables it
 * was given (those the shell adds by itself left out), then waits; and an `env` that
 * records its arguments before running the real one.
 */
function standIn(): { dir: string; repo: string; path: string; argv: () => string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bench-remote-"));
  mkdirSync(path.join(dir, "repo/apps/collab"), { recursive: true });
  mkdirSync(path.join(dir, "bin"));
  writeFileSync(
    path.join(dir, "bin/env"),
    `#!/bin/sh\necho '#call' >> '${dir}/argv'\nprintf '%s\\n' "$@" >> '${dir}/argv'\nexec /usr/bin/env "$@"\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(dir, "bin/node"),
    [
      "#!/bin/sh",
      'echo "cwd $(pwd)"',
      // The real env: the recording one would write into the directory again.
      "/usr/bin/env | grep -v -e '^PATH=' -e '^PWD=' -e '^OLDPWD=' -e '^SHLVL=' -e '^_=' | sort | sed 's/^/env /'",
      "echo started",
      "exec sleep 30",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return {
    dir,
    repo: path.join(dir, "repo"),
    path: `${path.join(dir, "bin")}:${process.env.PATH}`,
    argv: () => readFileSync(path.join(dir, "argv"), "utf8"),
  };
}

/** Kills a stand-in and waits for it to be gone before its directory is removed. */
async function finish(child: ChildProcess, dir: string): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}

/** How many times the recording `env` ran. */
const calls = (argv: string) => argv.split("\n").filter((line) => line === "#call").length;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("the server's start on the other machine", () => {
  it("gives the server exactly its variables in apps/collab, says the pid first, and puts no value on a command line", async () => {
    const machine = standIn();
    const child = spawn("sh", ["-c", serverScript(machine.repo)], {
      env: { PATH: machine.path, HOME: "/home/someone" },
      stdio: ["pipe", "pipe", "inherit"],
    });
    child.stdin.write(encodeEnv({ SECRET: "s3cr3t value $X", COLLAB_PORT: "4400" }));
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    for (let i = 0; i < 50 && !out.includes("started"); i += 1) await sleep(100);
    const lines = out.trim().split("\n");
    expect(lines[0]).toMatch(/^pid \d+$/);
    expect(lines[1]).toMatch(/^cwd .*\/repo\/apps\/collab$/);
    expect(lines.filter((line) => line.startsWith("env "))).toEqual([
      "env COLLAB_PORT=4400",
      "env SECRET=s3cr3t value $X",
    ]);
    expect(machine.argv()).not.toContain("s3cr3t");
    // Only the server's start runs the recording env: nothing else writes into the stand-in's
    // directory, which the test removes while the stand-in may still be running.
    expect(calls(machine.argv())).toBe(1);
    await finish(child, machine.dir);
  });
  it("ends the server when the connection that started it closes", async () => {
    const machine = standIn();
    const child = spawn("sh", ["-c", serverScript(machine.repo)], {
      env: { PATH: machine.path },
      stdio: ["pipe", "pipe", "inherit"],
    });
    child.stdin.write(encodeEnv({ SECRET: "x" }));
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    for (let i = 0; i < 50 && !out.includes("started"); i += 1) await sleep(100);
    const pid = Number(/^pid (\d+)$/m.exec(out)![1]);
    expect(alive(pid)).toBe(true);
    // What the server machine sees when the orchestrator, or its ssh, goes away.
    child.stdin.end();
    for (let i = 0; i < 50 && alive(pid); i += 1) await sleep(100);
    expect(alive(pid), "the server outlived the connection that started it").toBe(false);
    await finish(child, machine.dir);
  });
});

describe("startServerProcess", () => {
  it("reports a shell that ends before reading the variables, without an unhandled write error", async () => {
    // More than a pipe buffer of input, and a shell that exits without reading any of it:
    // writing the rest then fails with EPIPE, which must not escape as an uncaught error.
    const { pid } = startServerProcess(
      ["sh", "-c", "exit 3"],
      "/nowhere",
      { BIG: "x".repeat(1 << 20) },
      new PassThrough().resume(),
    );
    await expect(pid).rejects.toThrow(/exited with 3 before it started/);
    // Let the failed write surface, if it is going to.
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  it("finds the pid line after whatever a login shell prints first", async () => {
    const machine = standIn();
    const { child, pid } = startServerProcess(
      ["sh", "-c", `echo 'Welcome!'; PATH='${machine.path}'; eval "$0"`],
      machine.repo,
      { A: "1" },
      new PassThrough().resume(),
      5000,
    );
    expect(await pid).toBeGreaterThan(0);
    child.stdin!.end();
    await finish(child, machine.dir);
  });
  it("resolves with the pid the script prints", async () => {
    const repo = (await sh("d=$(mktemp -d) && mkdir -p $d/apps/collab && echo $d")).stdout.trim();
    const { child, pid } = startServerProcess(
      ["sh", "-c"],
      repo,
      { A: "1" },
      new PassThrough().resume(),
    );
    // The stand-in "node" is whatever PATH finds first; the pid line comes before the exec.
    expect(await pid).toBeGreaterThan(0);
    await finish(child, repo);
  });
});

describe("samplerScript and UsageStream", () => {
  it("samples a live process once a second and stops when it is gone", async () => {
    const victim = spawn("sh", ["-c", "sleep 2.5"]);
    const out = await sh(samplerScript(victim.pid!));
    const stream = new UsageStream();
    const samples = stream.push(out.stdout);
    expect(stream.clockTicksPerSecond).toBeGreaterThan(0);
    expect(samples.length).toBeGreaterThanOrEqual(2);
    expect(samples.length).toBeLessThanOrEqual(4);
    for (const sample of samples) {
      expect(sample.rssKiB).toBeGreaterThan(0);
      expect(sample.cpuSeconds).toBeGreaterThanOrEqual(0);
    }
  });
  it("assembles samples from chunks split anywhere", () => {
    const stream = new UsageStream();
    const text = "clk 100\n  1024 0:01.50\n--\n  2048 0:02.00\n--\n";
    const samples = [...text].flatMap((char) => stream.push(char));
    expect(samples).toEqual([
      { rssKiB: 1024, cpuSeconds: 1.5 },
      { rssKiB: 2048, cpuSeconds: 2 },
    ]);
  });
  it("reads the Linux form of a sample", () => {
    const stream = new UsageStream();
    const stat = "77 (node) S 1 77 77 0 -1 0 0 0 0 0 150 50 0 0 20 0 1 0 1 1 1 1";
    expect(stream.push(`clk 100\n${stat}\nVmRSS:\t 5000 kB\n--\n`)).toEqual([
      { rssKiB: 5000, cpuSeconds: 2 },
    ]);
  });
  it("drops a sample cut short when the process ended, and keeps the rest", () => {
    const stream = new UsageStream();
    const samples = stream.push(
      "clk 100\n  1024 0:01.50\n--\ncat: /proc/77/stat: No such file\n--\n",
    );
    expect(samples).toEqual([{ rssKiB: 1024, cpuSeconds: 1.5 }]);
    expect(stream.dropped).toBe(1);
  });
});

describe("parsePing", () => {
  it("reads the summary of Linux ping", () => {
    const text =
      "--- 10.124.0.3 ping statistics ---\n20 packets transmitted, 20 received, 0% packet loss, time 3805ms\nrtt min/avg/max/mdev = 0.321/0.402/0.512/0.051 ms\n";
    expect(parsePing(text)).toEqual({
      transmitted: 20,
      received: 20,
      minMs: 0.321,
      avgMs: 0.402,
      maxMs: 0.512,
      mdevMs: 0.051,
    });
  });
  it("reads the summary of macOS ping", () => {
    const text =
      "--- 127.0.0.1 ping statistics ---\n20 packets transmitted, 20 packets received, 0.0% packet loss\nround-trip min/avg/max/stddev = 0.040/0.070/0.112/0.020 ms\n";
    expect(parsePing(text)).toMatchObject({ transmitted: 20, received: 20, avgMs: 0.07 });
  });
  it("refuses a run with no round trip", () => {
    expect(() =>
      parsePing("20 packets transmitted, 0 received, 100% packet loss, time 3805ms\n"),
    ).toThrow(/ping/);
  });
});

describe("refuseIfAnswering", () => {
  it("refuses to start a server where one already answers, and accepts a free port", async () => {
    const stale = createServer((_, response) => response.end("ok"));
    await new Promise<void>((resolve) => stale.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(stale.address() as AddressInfo).port}/healthz`;
    await expect(refuseIfAnswering(url)).rejects.toThrow(/already answers/);
    await new Promise((resolve) => stale.close(resolve));
    await expect(refuseIfAnswering(url)).resolves.toBeUndefined();
  });
});

describe("checkSameCommit", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  it("accepts the same commit on both machines", () => {
    expect(() => checkSameCommit(a, a)).not.toThrow();
  });
  it("refuses different commits and names both", () => {
    expect(() => checkSameCommit(a, b)).toThrow(new RegExp(`${a}.*server machine.*${b}`));
  });
});
