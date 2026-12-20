import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  RemoteWorker,
  expectMessage,
  fetchFile,
  parseWorkerLine,
  startRemoteWorker,
  workerScript,
} from "../bench/remote-worker";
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

  it("fails when the copy cannot be written here", async () => {
    const source = path.join(tmp, "small.bin");
    writeFileSync(source, Buffer.from([1, 2, 3]));
    await expect(
      fetchFile(["sh", "-c"], source, path.join(tmp, "no-such-dir", "x.bin")),
    ).rejects.toThrow(/no-such-dir/);
  });

  it("fails when the file is not there", async () => {
    await expect(
      fetchFile(["sh", "-c"], path.join(tmp, "missing.bin"), path.join(tmp, "x.bin")),
    ).rejects.toThrow(/missing\.bin/);
  });
});

describe("a generator process that stops answering", () => {
  const gone = async () => {
    const worker = startRemoteWorker(["sh", "-c"], path.join(tmp, "no-such-repo"), config(7));
    await new Promise((resolve) => worker.once("exit", resolve));
    return worker;
  };

  it("is reported at once when it has already exited, instead of waited for", async () => {
    const worker = await gone();
    await expect(expectMessage(worker, "result")).rejects.toThrow(/exited/);
  });

  it("is reported when its message does not come in time", async () => {
    const worker = startRemoteWorker(["sh", "-c"], repoRoot, config(8));
    await expectMessage(worker, "ready", 20_000);
    await expect(expectMessage(worker, "result", 300)).rejects.toThrow(/within 300 ms/);
    worker.closeInput();
  }, 30_000);

  it("ends the clock measurement instead of hanging", async () => {
    const worker = await gone();
    await expect(measureSkew(worker, 5)).rejects.toThrow(/exited/);
  });

  it("is reported when its shell cannot be started at all", async () => {
    const worker = startRemoteWorker(["/no/such/shell"], repoRoot, config(9));
    const code = await new Promise<number | null>((resolve) => worker.once("exit", resolve));
    expect(code).not.toBe(0);
    expect(worker.exitCode).not.toBeNull();
  });
});

describe("a generator process given everything in one write", () => {
  const started = () =>
    new RemoteWorker(
      spawn("sh", ["-c", workerScript(repoRoot)], { stdio: ["pipe", "pipe", "inherit"] }),
    );

  it("handles a message that arrives with its configuration", async () => {
    const worker = started();
    const exited = new Promise<number | null>((resolve) => worker.once("exit", resolve));
    worker.child.stdin!.write(
      `${JSON.stringify(config(10))}\n${JSON.stringify({ type: "exit" })}\n`,
    );
    expect(await exited).toBe(0);
  }, 30_000);

  it("stops cleanly when its input ends right after the configuration", async () => {
    const worker = started();
    const exited = new Promise<number | null>((resolve) => worker.once("exit", resolve));
    worker.child.stdin!.end(`${JSON.stringify(config(11))}\n`);
    expect(await exited).toBe(0);
  }, 30_000);
});
