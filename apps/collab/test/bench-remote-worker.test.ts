import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { fetchFile, parseWorkerLine, startRemoteWorker } from "../bench/remote-worker";
import { measureSkew } from "../bench/skew";
import type { WorkerConfig } from "../bench/worker";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "bench-remote-worker-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const config = (workerIndex: number): WorkerConfig => ({
  workerIndex,
  url: "http://127.0.0.1:9",
  documentId: "doc_none",
  editors: [],
  typingIntervalMs: 333,
  readerCursorIntervalMs: 5000,
  outDir: tmp,
  connectBatch: 10,
});

const next = (worker: ReturnType<typeof startRemoteWorker>, type: string) =>
  new Promise<{ type: string; [k: string]: unknown }>((resolve, reject) => {
    const onMessage = (message: { type: string }) => {
      if (message.type === type) {
        worker.off("message", onMessage);
        resolve(message);
      }
    };
    worker.on("message", onMessage);
    worker.once("exit", (code) => reject(new Error(`exited with ${code} before ${type}`)));
  });

describe("parseWorkerLine", () => {
  it("reads the worker's own lines and ignores anything else a shell prints", () => {
    expect(parseWorkerLine('@bench {"type":"ready"}')).toEqual({ type: "ready" });
    expect(parseWorkerLine("Welcome to Ubuntu")).toBeNull();
    expect(parseWorkerLine("")).toBeNull();
  });
});

describe("a generator process started through a shell", () => {
  it("connects, answers the clock pings and collects as a forked one does", async () => {
    const worker = startRemoteWorker(["sh", "-c"], repoRoot, config(4));
    await next(worker, "ready");
    const skew = await measureSkew(worker, 20);
    expect(Math.abs(skew.offsetMs)).toBeLessThan(50);
    expect(skew.uncertaintyMs).toBeGreaterThanOrEqual(0);

    const collected = next(worker, "result");
    worker.send({ type: "collect" });
    const { result } = (await collected) as unknown as { result: { workerIndex: number } };
    expect(result.workerIndex).toBe(4);

    const exited = new Promise<number | null>((resolve) => worker.once("exit", resolve));
    worker.send({ type: "exit" });
    expect(await exited).toBe(0);
  }, 30_000);

  it("stops when the connection to it closes, so nothing is left on the other machine", async () => {
    const worker = startRemoteWorker(["sh", "-c"], repoRoot, config(5));
    await next(worker, "ready");
    const exited = new Promise<number | null>((resolve) => worker.once("exit", resolve));
    worker.closeInput();
    expect(await exited).toBe(0);
  }, 30_000);

  it("reports an exit when the shell cannot start the worker", async () => {
    const worker = startRemoteWorker(["sh", "-c"], path.join(tmp, "no-such-repo"), config(6));
    const code = await new Promise<number | null>((resolve) => worker.once("exit", resolve));
    expect(code).not.toBe(0);
    expect(worker.exitCode).not.toBeNull();
  }, 30_000);
});

describe("fetchFile", () => {
  it("copies a binary file byte for byte through a shell", async () => {
    const source = path.join(tmp, "source.bin");
    const bytes = Buffer.alloc(70_000);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 256;
    writeFileSync(source, bytes);
    const target = path.join(tmp, "target.bin");
    await fetchFile(["sh", "-c"], source, target);
    expect(readFileSync(target).equals(bytes)).toBe(true);
  });

  it("fails when the file is not there", async () => {
    await expect(
      fetchFile(["sh", "-c"], path.join(tmp, "missing.bin"), path.join(tmp, "x.bin")),
    ).rejects.toThrow(/missing\.bin/);
  });
});
