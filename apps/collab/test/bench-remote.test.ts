import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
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

describe("serverScript", () => {
  it("runs the server command with only the variables it was given, and says its pid first", async () => {
    // A stand-in repository whose apps/collab "server" prints its environment.
    const repo = (await sh("d=$(mktemp -d) && mkdir -p $d/apps/collab && echo $d")).stdout.trim();
    const script = serverScript(repo).replace(
      "node --import tsx src/main.ts",
      `sh -c 'echo "env $(env | grep -v -e ^PATH= -e ^PWD= -e ^SHLVL= -e ^_= | sort | tr "\\n" " ")"; pwd'`,
    );
    const env = { COLLAB_PORT: "4400", SECRET: "s p a c e $X" };
    const out = await sh(script, encodeEnv(env));
    const [pidLine, envLine, cwd] = out.stdout.trim().split("\n");
    expect(pidLine).toMatch(/^pid \d+$/);
    expect(envLine).toBe("env COLLAB_PORT=4400 SECRET=s p a c e $X ");
    expect(cwd).toMatch(/apps\/collab$/);
    await sh(`rm -rf ${shellQuote(repo)}`);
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
    child.kill("SIGKILL");
    await sh(`rm -rf ${shellQuote(repo)}`);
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
