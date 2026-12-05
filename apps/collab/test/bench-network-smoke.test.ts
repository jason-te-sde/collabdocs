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
describe("bench/run.ts against a server started through a shell", () => {
  it("writes a result that describes both machines, the round trip and the server", async () => {
    const out = path.join(tmp, "smoke.json");
    const args = [
      "--import",
      "tsx",
      "bench/run.ts",
      ...["--editors", "6", "--warmup", "1", "--duration", "3", "--drain", "2"],
      ...["--server-shell", "sh -c", "--server-address", "127.0.0.1", "--server-repo", repoRoot],
      ...["--port", "4471", "--label", "smoke-network", "--out", out, "--skip-quiet-check"],
    ];
    const run = await new Promise<{ code: number; output: string }>((resolve) => {
      execFile(
        process.execPath,
        args,
        {
          cwd: collabDir,
          env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl(), REDIS_URL: redisUrl() },
          timeout: 110_000,
        },
        (error, stdout, stderr) =>
          resolve({ code: error ? Number(error.code ?? 1) : 0, output: stdout + stderr }),
      );
    });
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
  }, 120_000);
});
