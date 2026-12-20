import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { databaseUrl, redisUrl } from "./support";

const collabDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(collabDir, "../..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "bench-network-smoke-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/**
 * The network mode of bench/run.ts end to end, with `sh -c` standing in for `ssh <host>`:
 * the same scripts start, sample and stop the server, and the same fields are written.
 * Short and with the quiet check skipped, so the result is always marked invalid; this
 * checks the harness, not the server.
 */
function runBench(args: string[]): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", "bench/run.ts", ...args],
      {
        cwd: collabDir,
        env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl(), REDIS_URL: redisUrl() },
        timeout: 110_000,
      },
      (error, stdout, stderr) =>
        resolve({ code: error ? Number(error.code ?? 1) : 0, output: stdout + stderr }),
    );
  });
}

describe("bench/run.ts against a server started through a shell", () => {
  it("writes a result that describes both machines, the round trip and the server", async () => {
    const out = path.join(tmp, "smoke.json");
    const run = await runBench([
      ...["--editors", "6", "--warmup", "1", "--duration", "3", "--drain", "2"],
      ...["--server-shell", "sh -c", "--server-address", "127.0.0.1", "--server-repo", repoRoot],
      ...["--port", "4471", "--label", "smoke-network", "--out", out, "--skip-quiet-check"],
    ]);
    expect(run.code, run.output).toBe(0);

    const result = JSON.parse(readFileSync(out, "utf8"));
    expect(result.parameters.network).toMatchObject({
      serverAddress: "127.0.0.1",
      serverShell: "sh",
    });
    expect(result.network.pingBeforeRun.received).toBeGreaterThan(0);
    expect(result.server.samplesDropped).toBeLessThanOrEqual(1);
    expect(result.serverMachine.machine.cores).toBe(os.cpus().length);
    expect(result.serverMachine.commit).toBe(result.commit);
    expect(result.serverMachine.nodeVersion).toMatch(/^v\d+\./);
    expect(result.server.samples, "server samples in the window").toBeGreaterThan(0);
    expect(result.server.cpuPercentOfOneCore.windowMean).toBeGreaterThan(0);
    expect(result.delivery.missing).toBe(0);
    expect(result.delivery.observed).toBeGreaterThan(0);
    expect(result.integrity.databaseHoldsTheFinalDocument).toBe(true);
    expect(result.integrity.serverWarningsAndErrors).toBe(0);
    expect(result.verdict.status).toBe("invalid");
    expect(result.generatorMachines).toBeUndefined();
    expect(result.latencyMsAcrossMachines).toBeUndefined();
  }, 120_000);

  it("spreads the generator processes over several machines and merges them into one result", async () => {
    const out = path.join(tmp, "smoke-multi.json");
    const run = await runBench([
      ...["--editors", "8", "--workers", "4", "--warmup", "1", "--duration", "3", "--drain", "2"],
      ...["--server-shell", "sh -c", "--server-address", "127.0.0.1", "--server-repo", repoRoot],
      ...["--generator-shell", "sh -c", "--generator-repo", repoRoot],
      ...["--port", "4472", "--label", "smoke-multi", "--out", out, "--skip-quiet-check"],
    ]);
    expect(run.code, run.output).toBe(0);

    const result = JSON.parse(readFileSync(out, "utf8"));
    expect(result.parameters.generatorMachines).toBe(2);
    expect(result.parameters.generatorProcesses).toBe(4);
    expect(result.generator.map((g: { machine: number }) => g.machine)).toEqual([0, 0, 1, 1]);
    expect(result.generatorMachines).toHaveLength(2);
    const [here, there] = result.generatorMachines;
    expect(here).toMatchObject({ shell: "this machine", editors: { from: 0, to: 4 } });
    expect(there).toMatchObject({ shell: "sh", editors: { from: 4, to: 8 } });
    expect(there.commit).toBe(result.commit);
    expect(there.machine.cores).toBe(os.cpus().length);
    expect(there.pingBeforeRun.received).toBeGreaterThan(0);
    expect(there.quietCheck).toEqual({ skipped: true });
    expect(here.clockOffset).toEqual({ offsetMs: 0, uncertaintyMs: 0 });
    expect(Math.abs(there.clockOffset.offsetMs)).toBeLessThan(50);
    expect(result.network.cpuInWindow.generatorMachines).toHaveLength(2);
    expect(result.network.cpuInWindow.generatorMachines[1].busyPercent).toBeGreaterThan(0);

    // Every delivery is counted; only the pairs on one machine are timed.
    expect(result.delivery.missing).toBe(0);
    expect(result.delivery.observed).toBe(
      result.latencyMs.count + result.latencyMsAcrossMachines.count,
    );
    expect(result.delivery.timedOnOneMachine).toBe(result.latencyMs.count);
    expect(result.latencyMs.count).toBeGreaterThan(0);
    expect(result.integrity.editorsWithTheCommonFinalDocument).toBe(8);
    expect(result.integrity.databaseHoldsTheFinalDocument).toBe(true);
    expect(result.verdict.status).toBe("invalid");
  }, 120_000);
});
