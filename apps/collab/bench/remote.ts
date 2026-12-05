/**
 * The collab server on another machine: the scripts that start and sample it through a
 * shell (`ssh <host>`, or `sh -c` for this machine), and the readers of what they print.
 * See "Addendum 7" of docs/benchmarks.md.
 */
import { spawn, type ChildProcess } from "node:child_process";
import type { Writable } from "node:stream";
import { cpuSeconds, parseProcUsage } from "./machine";

/** Quotes a string for a POSIX shell. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The server's environment as the text `serverScript` reads from stdin: one NAME=value
 * line per variable and an empty line. Sent over stdin, the values (secrets among them)
 * never appear on a command line.
 */
export function encodeEnv(env: Record<string, string>): string {
  let text = "";
  for (const [name, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`not a variable name: "${name}"`);
    }
    if (/[\r\n]/.test(value)) throw new Error(`the value of ${name} contains a line break`);
    text += `${name}=${value}\n`;
  }
  return `${text}\n`;
}

/**
 * Starts the collab server in `<repoDir>/apps/collab` with exactly the variables read from
 * stdin (and the PATH of the machine), the command of `npm run start` without wrappers.
 * Prints `pid <n>` first; the server keeps that pid, because the shells exec into it.
 *
 * The values are exported by a shell that `env -i` starts with nothing but PATH, so they
 * are never arguments of any process. The rest of stdin stays open for the server's life:
 * when it closes (the orchestrator stopped, died, or lost its ssh connection) a watcher
 * stops the server, so a server is never left behind on the other machine.
 */
export function serverScript(repoDir: string): string {
  const inside = [
    "set -e",
    'while IFS= read -r line && [ -n "$line" ]; do export "$line"; done',
    `cd ${shellQuote(repoDir)}/apps/collab`,
    'echo "pid $$"',
    // A background job's stdin is /dev/null in a shell without job control, so the watcher
    // is handed the real one on fd 3.
    "exec 3<&0",
    "(cat <&3 >/dev/null; kill -TERM $$ 2>/dev/null) &",
    "exec node --import tsx src/main.ts </dev/null 3<&-",
  ].join("\n");
  return `exec env -i "PATH=$PATH" sh -c ${shellQuote(inside)}`;
}

/**
 * Starts `serverScript(repoDir)` through a shell prefix, hands it `env` on stdin and sends
 * its stderr to `log`. `pid` resolves with the server's pid on the other machine, or
 * rejects if the shell ends first.
 */
export function startServerProcess(
  prefix: readonly string[],
  repoDir: string,
  env: Record<string, string>,
  log: Writable,
  timeoutMs = 60_000,
): { child: ChildProcess; pid: Promise<number> } {
  const child = spawn(prefix[0]!, [...prefix.slice(1), serverScript(repoDir)], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr!.pipe(log);
  // A shell that ends before it has read its input (ssh that cannot connect, say) makes the
  // write fail with EPIPE; its exit is what reports the failure, below.
  child.stdin!.on("error", () => {});
  // Left open: closing it is what stops the server (see serverScript).
  child.stdin!.write(encodeEnv(env));
  const pid = new Promise<number>((resolve, reject) => {
    let text = "";
    const done = () => {
      clearTimeout(timer);
      child.stdout!.off("data", onData);
      child.off("exit", onExit);
      child.stdout!.resume();
    };
    // A login shell may print something first; the pid line is the one that matters.
    const onData = (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const line = /^pid (\d+)$/m.exec(text);
      if (line) {
        done();
        resolve(Number(line[1]));
      }
    };
    const onExit = (code: number | null) => {
      done();
      reject(new Error(`the collab server exited with ${code} before it started`));
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error(`no pid from the server's shell within ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout!.on("data", onData);
    child.once("exit", onExit);
  });
  return { child, pid };
}

/**
 * Prints the clock rate, then a sample of the process every second until it is gone:
 * `/proc/<pid>/stat` and the VmRSS line on Linux, `ps -o rss=,time=` elsewhere, each
 * followed by a `--` line.
 */
export function samplerScript(pid: number): string {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`not a pid: ${pid}`);
  return [
    'echo "clk $(getconf CLK_TCK)"',
    `while kill -0 ${pid} 2>/dev/null; do`,
    `  if [ -r /proc/${pid}/stat ]; then cat /proc/${pid}/stat 2>&1; grep VmRSS /proc/${pid}/status 2>&1`,
    `  else ps -o rss=,time= -p ${pid} 2>&1; fi`,
    "  echo --",
    "  sleep 1",
    "done",
  ].join("\n");
}

export interface Usage {
  rssKiB: number;
  cpuSeconds: number;
}

/** Reads the output of `samplerScript` as it arrives, in chunks split anywhere. */
export class UsageStream {
  clockTicksPerSecond = 0;
  /** Samples that could not be read, such as the one cut short when the process ended. */
  dropped = 0;
  private partial = "";
  private block: string[] = [];

  push(chunk: string): Usage[] {
    const lines = (this.partial + chunk).split("\n");
    this.partial = lines.pop()!;
    const samples: Usage[] = [];
    for (const line of lines) {
      if (this.clockTicksPerSecond === 0) {
        const clock = /^clk (\d+)$/.exec(line.trim());
        if (!clock) throw new Error(`the sampler did not start with its clock rate: "${line}"`);
        this.clockTicksPerSecond = Number(clock[1]);
      } else if (line === "--") {
        const sample = this.read(this.block);
        if (sample) samples.push(sample);
        else this.dropped += 1;
        this.block = [];
      } else {
        this.block.push(line);
      }
    }
    return samples;
  }

  private read(lines: string[]): Usage | null {
    try {
      if (lines.some((line) => line.startsWith("VmRSS"))) {
        return parseProcUsage(lines[0]!, lines.join("\n"), this.clockTicksPerSecond);
      }
      const ps = lines.length === 1 ? /^\s*(\d+)\s+(\S+)\s*$/.exec(lines[0]!) : null;
      return ps ? { rssKiB: Number(ps[1]), cpuSeconds: cpuSeconds(ps[2]!) } : null;
    } catch {
      return null;
    }
  }
}

export interface PingSummary {
  transmitted: number;
  received: number;
  minMs: number;
  avgMs: number;
  maxMs: number;
  /** Linux's mdev, macOS's stddev. */
  mdevMs: number;
}

/** The summary lines of `ping -c N -q`, as Linux and macOS print them. */
export function parsePing(text: string): PingSummary {
  const counts = /(\d+) packets transmitted, (\d+) (?:packets )?received/.exec(text);
  const rtt = /= ([\d.]+)\/([\d.]+)\/([\d.]+)\/([\d.]+) ms/.exec(text);
  if (!counts || !rtt) throw new Error(`cannot read the summary of ping: "${text.slice(-200)}"`);
  return {
    transmitted: Number(counts[1]),
    received: Number(counts[2]),
    minMs: Number(rtt[1]),
    avgMs: Number(rtt[2]),
    maxMs: Number(rtt[3]),
    mdevMs: Number(rtt[4]),
  };
}

/**
 * Refuses when something already answers at `url`: a server left over from an earlier run
 * would answer the health check of the new one, which then fails to listen.
 */
export async function refuseIfAnswering(url: string): Promise<void> {
  let answered = false;
  try {
    await fetch(url, { signal: AbortSignal.timeout(2000) });
    answered = true;
  } catch {
    // nothing listening (or not answering within two seconds): free
  }
  if (answered) throw new Error(`a server already answers at ${url}; stop it first`);
}

/** The server must run the code the generator runs: refuses different commits. */
export function checkSameCommit(generatorCommit: string, serverCommit: string): void {
  if (generatorCommit !== serverCommit) {
    throw new Error(
      `the generator machine is at ${generatorCommit} and the server machine at ${serverCommit}; check out the same commit on both`,
    );
  }
}
