/**
 * Generator processes on another machine (Addendum 9 of docs/benchmarks.md): `bench/worker.ts`
 * started through a shell (`ssh <host>`, or `sh -c` for this machine), speaking JSON lines on
 * its stdin and stdout in place of Node's IPC, and the copy of its logs back to this machine.
 *
 *   orchestrator -> worker   the WorkerConfig as the first line, then one message per line
 *   worker -> orchestrator   one message per line, each prefixed with LINE_MARK
 *
 * The configuration (the editors' tokens among it) goes over stdin, never on a command line.
 * When stdin closes (the orchestrator stopped, died or lost its connection) the worker exits.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createWriteStream } from "node:fs";
import { createInterface } from "node:readline";
import { shellQuote } from "./remote";
import type { WorkerConfig } from "./worker";

/** Marks the worker's own lines, so that whatever a login shell prints is ignored. */
export const LINE_MARK = "@bench ";

export function encodeLine(message: object): string {
  return `${LINE_MARK}${JSON.stringify(message)}\n`;
}

export function parseWorkerLine(line: string): { type: string; [k: string]: unknown } | null {
  if (!line.startsWith(LINE_MARK)) return null;
  return JSON.parse(line.slice(LINE_MARK.length)) as { type: string };
}

/** The worker in `<repoDir>/apps/collab`, with nothing in its environment but PATH, as when forked. */
export function workerScript(repoDir: string): string {
  return `cd ${shellQuote(repoDir)}/apps/collab && exec env -i "PATH=$PATH" node --import tsx bench/worker.ts`;
}

/**
 * What the orchestrator needs of a generator process, forked (a ChildProcess) or on another
 * machine (a RemoteWorker): `message` and `exit` events, and `send`.
 */
export interface WorkerChannel {
  send(message: object): unknown;
  on(event: "message", listener: (message: WorkerMessage) => void): unknown;
  on(event: "exit", listener: (code: number | null) => void): unknown;
  off(event: "message", listener: (message: WorkerMessage) => void): unknown;
  off(event: "exit", listener: (code: number | null) => void): unknown;
}

/** A message from a generator process (bench/worker.ts lists them). */
export interface WorkerMessage {
  type: string;
  error?: string;
  id?: number;
  t?: number;
  result?: unknown;
}

/** A worker at the other end of a shell; emits `message` and, once its output is read, `exit`. */
export class RemoteWorker extends EventEmitter {
  exitCode: number | null = null;

  constructor(readonly child: ChildProcess) {
    super();
    // A shell that ends before it has read its input makes the write fail with EPIPE; the
    // exit below is what reports it.
    child.stdin!.on("error", () => {});
    createInterface({ input: child.stdout!, crlfDelay: Infinity }).on("line", (line) => {
      const message = parseWorkerLine(line);
      if (message) this.emit("message", message);
    });
    child.on("close", (code, signal) => {
      this.exitCode = code ?? (signal ? 128 : 1);
      this.emit("exit", code);
    });
  }

  send(message: object): boolean {
    if (!this.child.stdin!.writable) return false;
    this.child.stdin!.write(`${JSON.stringify(message)}\n`);
    return true;
  }

  /** Ends the worker's input; it stops its editors and exits. */
  closeInput(): void {
    this.child.stdin!.end();
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    return this.child.kill(signal);
  }
}

export function startRemoteWorker(
  prefix: readonly string[],
  repoDir: string,
  config: WorkerConfig,
): RemoteWorker {
  const child = spawn(prefix[0]!, [...prefix.slice(1), workerScript(repoDir)], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const worker = new RemoteWorker(child);
  worker.send(config);
  return worker;
}

/** Copies a file from the other end of a shell, byte for byte. */
export function fetchFile(
  prefix: readonly string[],
  remotePath: string,
  localPath: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(localPath);
    const written = new Promise((done) => out.once("finish", done));
    const child = spawn(prefix[0]!, [...prefix.slice(1), `cat ${shellQuote(remotePath)}`], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => (stderr += chunk));
    child.stdout!.pipe(out);
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) {
        out.destroy();
        reject(new Error(`could not copy ${remotePath} (${code}): ${stderr.trim().slice(0, 300)}`));
      } else {
        void written.then(() => resolve());
      }
    });
  });
}
