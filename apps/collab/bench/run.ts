/**
 * One sync-latency run. See docs/benchmarks.md for the protocol this implements.
 *
 *   DATABASE_URL=... REDIS_URL=... node --import tsx bench/run.ts --editors 50 --label 50-run1
 *
 * It creates a document with one user per editor, starts the real collab server as a
 * separate production-mode process, starts the load-generator processes, measures,
 * and writes one JSON file. The server and the fixture are removed at the end.
 *
 * With --server-shell (for example "ssh root@10.0.0.2", split on spaces) the server runs on
 * the machine at the other end of that shell, in --server-repo, listening on
 * --server-address, and the result goes to results/network/ (Addendum 7 of the protocol).
 * The generator processes stay on this machine, so a latency is always read on one clock.
 *
 * With --generator-shell (once per machine, with --server-shell) some of the generator
 * processes run on other machines, in --generator-repo (Addendum 9): the editors are split
 * into contiguous ranges, one per process, and the processes into equal blocks, one per
 * machine, this one first. Only pairs whose writer and receiver are on one machine are timed;
 * every delivery is counted.
 */
import { fork, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signCollabToken } from "@collabdocs/shared";
import { Redis } from "ioredis";
import pg from "pg";
import * as Y from "yjs";
import { clientIdOf, nameOf, nowMs } from "./client";
import { joinLatencies } from "./join";
import {
  connectShell,
  cpuShares,
  machineOn,
  processUsage,
  provenance,
  systemCpuOn,
  waitForQuiet,
  waitForQuietOn,
  type CpuTicks,
  type Shell,
} from "./machine";
import {
  UsageStream,
  checkSameCommit,
  parsePing,
  refuseIfAnswering,
  samplerScript,
  shellQuote,
  startServerProcess,
} from "./remote";
import { machineOffsets, planWorkers, shiftColumn } from "./multi";
import {
  fetchFile,
  startRemoteWorker,
  type RemoteWorker,
  type WorkerChannel,
} from "./remote-worker";
import { measureSkew } from "./skew";
import { summarize } from "./stats";
import { judgeRun } from "./validity";
import type { WorkerConfig, WorkerResult } from "./worker";

const here = path.dirname(fileURLToPath(import.meta.url));
const collabDir = path.resolve(here, "..");
const repoRoot = path.resolve(collabDir, "../..");
export const RESULTS_DIR = "apps/collab/bench/results";
export const NETWORK_RESULTS_DIR = "apps/collab/bench/results/network";

/** The protocol's values. They are the defaults on purpose: a run states what it changed. */
const DEFAULTS = {
  writerShare: 0.2,
  ratePerWriter: 3,
  readerCursorIntervalMs: 5000,
  warmupSeconds: 10,
  durationSeconds: 60,
  drainSeconds: 5,
  editorsPerWorker: 40,
  quietMaxWaitMinutes: 20,
};

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
/** Every value of an option that may be given more than once. */
function args(name: string): string[] {
  const values: string[] = [];
  process.argv.forEach((value, i) => {
    if (value === `--${name}` && process.argv[i + 1] !== undefined)
      values.push(process.argv[i + 1]!);
  });
  return values;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const num = (name: string, fallback: number) =>
  arg(name) === undefined ? fallback : Number(arg(name));

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const editors = num("editors", NaN);
if (!Number.isInteger(editors) || editors < 2)
  throw new Error("--editors N (at least 2) is required");
const label = arg("label") ?? `${editors}-editors`;
const writerShare = num("writer-share", DEFAULTS.writerShare);
const ratePerWriter = num("rate", DEFAULTS.ratePerWriter);
const warmupSeconds = num("warmup", DEFAULTS.warmupSeconds);
const durationSeconds = num("duration", DEFAULTS.durationSeconds);
const drainSeconds = num("drain", DEFAULTS.drainSeconds);
const editorsPerWorker = num("editors-per-worker", DEFAULTS.editorsPerWorker);
/** The other generator machines (Addendum 9); this machine is machine 0. */
const generatorShellPrefixes = args("generator-shell").map((prefix) => prefix.trim().split(/\s+/));
const machines = 1 + generatorShellPrefixes.length;
const workerCount = num("workers", Math.max(machines, Math.ceil(editors / editorsPerWorker)));
const readerCursorIntervalMs = num("reader-cursor-interval", DEFAULTS.readerCursorIntervalMs);
const port = num("port", 4400);
const serverShellPrefix = arg("server-shell")?.trim().split(/\s+/);
const remote = serverShellPrefix !== undefined;
const serverAddress = arg("server-address") ?? "127.0.0.1";
const serverRepo = arg("server-repo") ?? repoRoot;
const generatorRepo = arg("generator-repo") ?? serverRepo;
if (machines > 1 && !remote) {
  throw new Error("--generator-shell needs --server-shell: the server runs on its own machine");
}
const out = arg("out") ?? path.join(remote ? NETWORK_RESULTS_DIR : RESULTS_DIR, `${label}.json`);
const skipQuietCheck = flag("skip-quiet-check");
/** Every k-th editor writes, so that the writers are spread over the generator processes. */
const isWriter = (i: number) => i % Math.round(1 / writerShare) === 0;

const databaseUrl = need("DATABASE_URL");
const redisUrl = need("REDIS_URL");
const tokenSecret = randomBytes(32).toString("hex");
const redisMessageSecret = randomBytes(32).toString("hex");
const runId = randomBytes(4).toString("hex");
const documentId = `doc_bench_${runId}`;
const userId = (i: number) => `user_bench_${runId}_${i}`;

const children: ChildProcess[] = [];
let tmp = "";
/** With --server-shell: the shell to the server machine, and the server's pid there. */
let serverShell: Shell | null = null;
let remoteServerPid: number | null = null;
/** With --generator-shell: a folder of this run on each other generator machine. */
const remoteDirs: Array<{ shell: Shell; dir: string }> = [];
const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });

/** The versions of the services the server talks to, for the results file. */
async function serviceVersions(): Promise<{ postgres: string; redis: string }> {
  const postgres = (await pool.query<{ server_version: string }>("SHOW server_version")).rows[0]!
    .server_version;
  const redis = new Redis(redisUrl);
  try {
    const info = await redis.info("server");
    return { postgres, redis: /redis_version:(\S+)/.exec(info)?.[1] ?? "unknown" };
  } finally {
    redis.disconnect();
  }
}

async function fixture(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (let i = 0; i < editors; i += 1) {
      await client.query('INSERT INTO "User" ("id", "email", "name") VALUES ($1, $2, $3)', [
        userId(i),
        `bench-${runId}-${i}@bench.invalid`,
        nameOf(i),
      ]);
    }
    await client.query(
      'INSERT INTO "Document" ("id", "title", "ownerId", "updatedAt") VALUES ($1, $2, $3, now())',
      [documentId, "Load test", userId(0)],
    );
    for (let i = 0; i < editors; i += 1) {
      await client.query(
        'INSERT INTO "Membership" ("id", "documentId", "userId", "role") VALUES ($1, $2, $3, $4::"Role")',
        [`m_bench_${runId}_${i}`, documentId, userId(i), i === 0 ? "owner" : "editor"],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function removeFixture(pool: pg.Pool): Promise<void> {
  await pool.query('DELETE FROM "Document" WHERE "id" = $1', [documentId]);
  await pool.query('DELETE FROM "User" WHERE "id" LIKE $1', [`user_bench_${runId}_%`]);
}

async function storedHash(pool: pg.Pool): Promise<string> {
  const doc = new Y.Doc();
  const snapshots = await pool.query<{ state: Buffer }>(
    'SELECT "state" FROM "DocumentSnapshot" WHERE "documentId" = $1 ORDER BY "version"',
    [documentId],
  );
  for (const row of snapshots.rows) Y.applyUpdate(doc, row.state);
  const updates = await pool.query<{ data: Buffer }>(
    'SELECT "data" FROM "DocumentUpdate" WHERE "documentId" = $1 ORDER BY "seq"',
    [documentId],
  );
  for (const row of updates.rows) Y.applyUpdate(doc, row.data);
  return createHash("sha1").update(doc.getText("text").toString()).digest("hex");
}

/**
 * What the server is given. Only what it needs: no limit variable, so every limit is its
 * default. On another machine it listens on --server-address, which the editors dial.
 */
function serverEnv(): Record<string, string> {
  return {
    NODE_ENV: "production",
    DATABASE_URL: databaseUrl,
    REDIS_URL: redisUrl,
    COLLAB_TOKEN_SECRET: tokenSecret,
    REDIS_MESSAGE_SECRET: redisMessageSecret,
    COLLAB_PORT: String(port),
    COLLAB_HOST: serverAddress,
    COLLAB_INSTANCE_ID: "bench",
  };
}

function startServer(logFile: string): ChildProcess {
  // The command of `npm run start -w apps/collab` without the wrapper processes, so that
  // the pid that is measured is the server itself.
  const server = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: collabDir,
    env: { PATH: process.env.PATH ?? "", ...serverEnv() },
    stdio: ["ignore", "ignore", "pipe"],
  });
  server.stderr!.pipe(createWriteStream(logFile));
  children.push(server);
  return server;
}

/** The same server on the machine at the other end of `shell`; resolves with its pid there. */
async function startRemoteServer(
  shell: Shell,
  logFile: string,
): Promise<{ child: ChildProcess; pid: number }> {
  const { child, pid } = startServerProcess(
    shell.prefix,
    serverRepo,
    serverEnv(),
    createWriteStream(logFile),
  );
  children.push(child);
  return { child, pid: await pid };
}

/** Samples the server at the other end of `shell` once a second, stamped on arrival. */
function startRemoteSampler(
  shell: Shell,
  pid: number,
  usage: Array<{ at: number; rssKiB: number; cpuSeconds: number }>,
): UsageStream {
  const stream = new UsageStream();
  const child = spawn(shell.prefix[0]!, [...shell.prefix.slice(1), samplerScript(pid)], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  children.push(child);
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    try {
      for (const sample of stream.push(chunk)) usage.push({ at: nowMs(), ...sample });
    } catch (error) {
      // An unreadable stream ends the sampling; the window check below reports it.
      console.error(`the server sampler failed: ${String(error)}`);
      child.kill("SIGTERM");
    }
  });
  return stream;
}

async function stopRemoteServer(shell: Shell, pid: number): Promise<void> {
  await shell.run(`kill -TERM ${pid} 2>/dev/null; sleep 0.5; kill -KILL ${pid} 2>/dev/null; true`);
}

async function waitHealthy(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await fetch(`http://${serverAddress}:${port}/healthz`);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await sleep(200);
  }
  throw new Error("the collab server did not become healthy");
}

function expectMessage(
  worker: WorkerChannel,
  type: string,
): Promise<{ type: string; [k: string]: unknown }> {
  return new Promise((resolve, reject) => {
    const onMessage = (message: { type: string; error?: string }) => {
      if (message.type === "failed") {
        cleanupListeners();
        reject(new Error(`worker failed: ${message.error}`));
      } else if (message.type === type) {
        cleanupListeners();
        resolve(message);
      }
    };
    const onExit = (code: number | null) => {
      cleanupListeners();
      reject(new Error(`worker exited with ${code} while waiting for ${type}`));
    };
    const cleanupListeners = () => {
      worker.off("message", onMessage);
      worker.off("exit", onExit);
    };
    worker.on("message", onMessage);
    worker.on("exit", onExit);
  });
}

const histogramBounds = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000];
function histogram(latencies: Float64Array): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const bound of histogramBounds) counts[`<=${bound}`] = 0;
  counts[`>${histogramBounds[histogramBounds.length - 1]}`] = 0;
  for (const value of latencies) {
    const bound = histogramBounds.find((b) => value <= b);
    counts[
      bound === undefined ? `>${histogramBounds[histogramBounds.length - 1]}` : `<=${bound}`
    ]! += 1;
  }
  return counts;
}

async function main(): Promise<void> {
  const wallStart = Date.now();
  tmp = mkdtempSync(path.join(os.tmpdir(), "collabdocs-bench-"));

  // With the server on another machine, both machines are checked and described.
  const local = remote ? await connectShell(["sh", "-c"]) : null;
  serverShell = remote ? await connectShell(serverShellPrefix) : null;
  const generatorShells: Shell[] = [];
  for (const prefix of generatorShellPrefixes) generatorShells.push(await connectShell(prefix));
  const maxWaitMs = DEFAULTS.quietMaxWaitMinutes * 60_000;
  const notChecked = { quiet: false, waitedMs: 0, sample: { idlePercent: NaN, top: [] } };
  const quiet = skipQuietCheck
    ? notChecked
    : local
      ? await waitForQuietOn(local, maxWaitMs, [process.pid])
      : await waitForQuiet(maxWaitMs);
  const serverQuiet =
    serverShell && !skipQuietCheck ? await waitForQuietOn(serverShell, maxWaitMs) : notChecked;
  const notQuiet = (machine: string, idle: number) =>
    new Error(
      `the ${machine} did not become quiet within ${DEFAULTS.quietMaxWaitMinutes} minutes (idle ${idle}%)`,
    );
  if (!skipQuietCheck && !quiet.quiet) throw notQuiet("machine", quiet.sample.idlePercent);
  if (!skipQuietCheck && serverShell && !serverQuiet.quiet) {
    throw notQuiet("server machine", serverQuiet.sample.idlePercent);
  }
  const generatorQuiet: Array<typeof quiet> = [];
  for (const [k, shell] of generatorShells.entries()) {
    const check = skipQuietCheck ? notChecked : await waitForQuietOn(shell, maxWaitMs);
    if (!skipQuietCheck && !check.quiet) {
      throw notQuiet(`generator machine ${k + 1}`, check.sample.idlePercent);
    }
    generatorQuiet.push(check);
  }
  const where = provenance(repoRoot, RESULTS_DIR);
  const serverFacts = serverShell
    ? await (async () => {
        const repo = shellQuote(serverRepo);
        const commit = await serverShell!.run(`git -C ${repo} rev-parse HEAD`);
        checkSameCommit(where.commit, commit);
        const status = await serverShell!.run(
          `git -C ${repo} status --porcelain -- . ${shellQuote(`:(exclude)${RESULTS_DIR}`)}`,
        );
        return { commit, dirty: status !== "", ...(await machineOn(serverShell!)) };
      })()
    : null;
  const ping = local
    ? parsePing(await local.run(`ping -c 20 -i 0.2 -q ${shellQuote(serverAddress)}`))
    : null;
  // Each other generator machine: the same commit, its description, its round trip to the
  // server, and a folder for its processes' logs.
  const generatorFacts = await Promise.all(
    generatorShells.map(async (shell) => {
      const repo = shellQuote(generatorRepo);
      const commit = await shell.run(`git -C ${repo} rev-parse HEAD`);
      checkSameCommit(where.commit, commit);
      const status = await shell.run(
        `git -C ${repo} status --porcelain -- . ${shellQuote(`:(exclude)${RESULTS_DIR}`)}`,
      );
      const pingText = await shell.run(`ping -c 20 -i 0.2 -q ${shellQuote(serverAddress)}`);
      const facts = await machineOn(shell);
      const dir = await shell.run("mktemp -d -t collabdocs-bench-XXXXXX");
      if (!/^\/[\w./-]*collabdocs-bench-\w+$/.test(dir)) {
        throw new Error(`unexpected temporary folder on a generator machine: "${dir}"`);
      }
      remoteDirs.push({ shell, dir });
      return { commit, dirty: status !== "", ...facts, ping: parsePing(pingText), dir };
    }),
  );
  const startedAt = new Date().toISOString();

  await refuseIfAnswering(`http://${serverAddress}:${port}/healthz`);
  await fixture(pool);
  const logFile = path.join(tmp, "server.log");
  let server: ChildProcess;
  let serverPid: number;
  if (serverShell) {
    ({ child: server, pid: serverPid } = await startRemoteServer(serverShell, logFile));
    remoteServerPid = serverPid;
  } else {
    server = startServer(logFile);
    serverPid = server.pid!;
  }
  const serverExited = new Promise<never>((_, reject) =>
    server.once("exit", (code) => reject(new Error(`the collab server exited with ${code}`))),
  );
  serverExited.catch(() => {});
  await Promise.race([waitHealthy(), serverExited]);

  const usage: Array<{ at: number; rssKiB: number; cpuSeconds: number }> = [];
  let sampler: NodeJS.Timeout | null = null;
  let remoteUsage: UsageStream | null = null;
  // The most recent sample of the server; on another machine, the next one to arrive.
  const usageNow = async (): Promise<{ rssKiB: number; cpuSeconds: number }> => {
    if (!remoteUsage) return processUsage(serverPid);
    const seen = usage.length;
    for (let i = 0; i < 50 && usage.length === seen; i += 1) await sleep(100);
    if (usage.length === seen) throw new Error("no sample of the server arrived within 5 s");
    return usage[usage.length - 1]!;
  };
  if (serverShell) {
    remoteUsage = startRemoteSampler(serverShell, serverPid, usage);
  }
  const idleUsage = await usageNow();
  if (!serverShell) {
    sampler = setInterval(() => {
      try {
        usage.push({ at: nowMs(), ...processUsage(serverPid) });
      } catch {
        // the process is gone; the exit handler reports it
      }
    }, 1000);
  }

  // Tokens are minted now: they live five minutes.
  const tokens: string[] = [];
  for (let i = 0; i < editors; i += 1) {
    const { token } = await signCollabToken({
      documentId,
      userId: userId(i),
      role: i === 0 ? "owner" : "editor",
      name: nameOf(i),
      secret: tokenSecret,
    });
    tokens.push(token);
  }

  const perWorker = Math.ceil(editors / workerCount);
  const plan = planWorkers(editors, workerCount, machines);
  const workers: Array<ChildProcess | RemoteWorker> = [];
  for (const { worker: w, machine, from: first, to: end } of plan) {
    const share = [];
    for (let i = first; i < end; i += 1) {
      share.push({ index: i, userId: userId(i), token: tokens[i]!, writer: isWriter(i) });
    }
    const config: WorkerConfig = {
      workerIndex: w,
      url: `http://${serverAddress}:${port}`,
      documentId,
      editors: share,
      typingIntervalMs: 1000 / ratePerWriter,
      readerCursorIntervalMs,
      outDir: machine === 0 ? tmp : generatorFacts[machine - 1]!.dir,
      connectBatch: 10,
    };
    if (machine === 0) {
      const worker = fork(path.join(here, "worker.ts"), [], {
        execArgv: ["--import", "tsx"],
        env: { PATH: process.env.PATH ?? "", BENCH_WORKER: JSON.stringify(config) },
      });
      workers.push(worker);
      children.push(worker);
    } else {
      const worker = startRemoteWorker(generatorShells[machine - 1]!.prefix, generatorRepo, config);
      workers.push(worker);
      children.push(worker.child);
    }
  }

  await Promise.race([Promise.all(workers.map((w) => expectMessage(w, "ready"))), serverExited]);
  const connectedUsage = await usageNow();
  // How far apart the clocks of the generator processes are, measured before the run.
  const skews: Array<{ process: number; offsetMs: number; uncertaintyMs: number }> = [];
  for (let w = 0; w < workers.length; w += 1) {
    skews.push({ process: w, ...(await measureSkew(workers[w]!)) });
  }

  // Each machine's clock against this one (this one is exactly zero).
  const offsets = machineOffsets(
    skews,
    plan.map((p) => p.machine),
    machines,
  );

  const startAt = nowMs() + 500;
  const from = startAt + warmupSeconds * 1000;
  const to = from + durationSeconds * 1000;
  // On two machines, how busy each was over the window, and how much the hypervisor took.
  const ticksAt = (time: number) =>
    sleep(Math.max(0, time - nowMs())).then(() =>
      Promise.all([local!, serverShell!, ...generatorShells].map((shell) => systemCpuOn(shell))),
    );
  const windowTicks: Promise<Array<CpuTicks | null>[]> | null = serverShell
    ? Promise.all([ticksAt(from), ticksAt(to)])
    : null;
  windowTicks?.catch(() => {});
  // The window in each process's own clock.
  for (const [w, worker] of workers.entries()) {
    const shift = offsets[plan[w]!.machine]!.offsetMs;
    worker.send({ type: "go", from: from + shift, to: to + shift });
  }
  await Promise.race([sleep(to + drainSeconds * 1000 - nowMs()), serverExited]);

  const results: WorkerResult[] = [];
  const collected = Promise.all(workers.map((w) => expectMessage(w, "result")));
  for (const worker of workers) worker.send({ type: "collect" });
  for (const message of await collected) results.push(message.result as WorkerResult);
  results.sort((a, b) => a.workerIndex - b.workerIndex);
  if (sampler) clearInterval(sampler);
  const ticks = windowTicks ? await windowTicks : null;
  /** 0: this machine, 1: the server machine, 2 and on: the other generator machines. */
  const sharesOf = (machine: number) => {
    const [before, after] = [ticks?.[0]?.[machine], ticks?.[1]?.[machine]];
    return before && after ? cpuShares(before, after) : null;
  };

  // ---- numbers -----------------------------------------------------------------------
  const readRows = (file: string) => {
    const bytes = readFileSync(file);
    return new Float64Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 8);
  };
  const concat = (parts: Float64Array[]) => {
    const all = new Float64Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const part of parts) {
      all.set(part, at);
      at += part.length;
    }
    return all;
  };
  // The logs of processes on other machines are copied here, and their times put on this
  // machine's clock by their machine's offset, so that one window applies to every edit.
  const logsOf = async (r: WorkerResult) => {
    const machine = plan[r.workerIndex]!.machine;
    if (machine === 0) return { sends: readRows(r.sendsFile), receives: readRows(r.receivesFile) };
    const shell = generatorShells[machine - 1]!;
    const copy = (name: string) => path.join(tmp, `machine${machine}-${name}-${r.workerIndex}.bin`);
    await fetchFile(shell.prefix, r.sendsFile, copy("sends"));
    await fetchFile(shell.prefix, r.receivesFile, copy("receives"));
    const back = -offsets[machine]!.offsetMs;
    return {
      sends: shiftColumn(readRows(copy("sends")), 3, 2, back),
      receives: shiftColumn(readRows(copy("receives")), 4, 3, back),
    };
  };
  const logs = await Promise.all(results.map(logsOf));
  const machineOfEditor = new Int32Array(editors);
  for (const p of plan) machineOfEditor.fill(p.machine, p.from, p.to);
  const joined = joinLatencies({
    sends: concat(logs.map((l) => l.sends)),
    receives: concat(logs.map((l) => l.receives)),
    receivers: editors,
    window: { from, to },
    ...(machines > 1
      ? {
          sameClock: (writer: number, receiver: number) =>
            machineOfEditor[writer - clientIdOf(0)] === machineOfEditor[receiver],
        }
      : {}),
  });
  if (joined.latencies.length === 0) throw new Error("no latency was observed");
  const latency = summarize(joined.latencies);

  const inWindow = usage.filter((u) => u.at >= from && u.at <= to);
  const first = inWindow[0]!;
  const last = inWindow[inWindow.length - 1]!;
  let peakCpu = 0;
  for (let i = 1; i < inWindow.length; i += 1) {
    const dt = (inWindow[i]!.at - inWindow[i - 1]!.at) / 1000;
    peakCpu = Math.max(
      peakCpu,
      ((inWindow[i]!.cpuSeconds - inWindow[i - 1]!.cpuSeconds) / dt) * 100,
    );
  }
  const serverStats = {
    rssMiB: {
      idleAfterStart: idleUsage.rssKiB / 1024,
      afterConnecting: connectedUsage.rssKiB / 1024,
      windowMax: Math.max(...inWindow.map((u) => u.rssKiB)) / 1024,
      windowEnd: last.rssKiB / 1024,
    },
    cpuPercentOfOneCore: {
      windowMean: ((last.cpuSeconds - first.cpuSeconds) / ((last.at - first.at) / 1000)) * 100,
      windowPeakOneSecond: peakCpu,
    },
    samples: inWindow.length,
    // On another machine: samples that arrived unreadable (over the whole run).
    ...(remoteUsage ? { samplesDropped: remoteUsage.dropped } : {}),
  };

  const hashes = results.flatMap((r) => r.finals.map((f) => f.hash));
  const counts = new Map<string, number>();
  for (const hash of hashes) counts.set(hash, (counts.get(hash) ?? 0) + 1);
  const [commonHash, commonCount] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]!;
  let persistedMismatch = 1;
  for (let i = 0; i < 20; i += 1) {
    if ((await storedHash(pool)) === commonHash) {
      persistedMismatch = 0;
      break;
    }
    await sleep(500);
  }

  const logText = readFileSync(logFile, "utf8");
  const logLines = logText
    .split("\n")
    .filter((line) => line.includes('"level":"warn"') || line.includes('"level":"error"'));

  const verdict = judgeRun({
    latencyP95Ms: latency.p95,
    generatorLagP99Ms: results.map((r) => r.lag.p99),
    disconnects: results.reduce((n, r) => n + r.disconnects, 0),
    rejections: results.reduce((n, r) => n + r.rejections, 0),
    connectErrors: results.reduce((n, r) => n + r.connectErrors.length, 0),
    serverWarnings: logLines.length,
    missing: joined.missing,
    duplicates: joined.duplicates,
    unmatched: joined.unmatched,
    negative: joined.negative,
    diverged: editors - commonCount,
    persistedMismatch,
    machineQuiet: skipQuietCheck
      ? false
      : quiet.quiet && (!serverShell || serverQuiet.quiet) && generatorQuiet.every((q) => q.quiet),
  });
  const quietCheckOf = (check: typeof quiet) =>
    skipQuietCheck
      ? { skipped: true }
      : {
          skipped: false,
          quiet: check.quiet,
          waitedSeconds: check.waitedMs / 1000,
          idlePercent: check.sample.idlePercent,
          busiestProcessPercent: check.sample.top[0]?.cpu ?? 0,
        };

  const messages = results.reduce(
    (n, r) => ({ sync: n.sync + r.messages.sync, awareness: n.awareness + r.messages.awareness }),
    { sync: 0, awareness: 0 },
  );
  const seconds = durationSeconds;
  let writerCount = 0;
  for (let i = 0; i < editors; i += 1) if (isWriter(i)) writerCount += 1;

  const result = {
    schemaVersion: 1,
    label,
    protocol: "docs/benchmarks.md",
    startedAt,
    wallSeconds: (Date.now() - wallStart) / 1000,
    quietCheck: quietCheckOf(quiet),
    ...where,
    // The machine the server ran on, when it was not this one (`machine` above is this one,
    // which ran the orchestrator and the generator processes).
    ...(serverFacts
      ? {
          serverMachine: {
            commit: serverFacts.commit,
            dirty: serverFacts.dirty,
            nodeVersion: serverFacts.nodeVersion,
            machine: {
              cpu: serverFacts.cpu,
              cores: serverFacts.cores,
              ramGiB: serverFacts.ramGiB,
              platform: serverFacts.platform,
            },
            loadAverage: serverFacts.loadAverage,
            quietCheck: quietCheckOf(serverQuiet),
          },
          network: {
            pingBeforeRun: ping,
            cpuInWindow: {
              machine: sharesOf(0),
              serverMachine: sharesOf(1),
              ...(machines > 1
                ? {
                    generatorMachines: [
                      sharesOf(0),
                      ...generatorShells.map((_, k) => sharesOf(2 + k)),
                    ],
                  }
                : {}),
            },
          },
        }
      : {}),
    // With several generator machines (Addendum 9): each of them, this one first.
    ...(machines > 1
      ? {
          generatorMachines: [
            {
              shell: "this machine",
              commit: where.commit,
              dirty: where.dirty,
              nodeVersion: where.nodeVersion,
              machine: where.machine,
              loadAverage: where.loadAverage,
              quietCheck: quietCheckOf(quiet),
              pingBeforeRun: ping,
            },
            ...generatorFacts.map((facts, k) => ({
              shell: generatorShells[k]!.prefix[0]!,
              commit: facts.commit,
              dirty: facts.dirty,
              nodeVersion: facts.nodeVersion,
              machine: {
                cpu: facts.cpu,
                cores: facts.cores,
                ramGiB: facts.ramGiB,
                platform: facts.platform,
              },
              loadAverage: facts.loadAverage,
              quietCheck: quietCheckOf(generatorQuiet[k]!),
              pingBeforeRun: facts.ping,
            })),
          ].map((entry, m) => {
            const mine = plan.filter((p) => p.machine === m);
            return {
              ...entry,
              clockOffset: offsets[m]!,
              processes: mine.map((p) => p.worker),
              editors: { from: mine[0]!.from, to: mine[mine.length - 1]!.to },
            };
          }),
        }
      : {}),
    services: await serviceVersions(),
    parameters: {
      editors,
      writers: writerCount,
      readers: editors - writerCount,
      scenario: writerShare === 1 ? "all-write" : "one-in-five",
      writerShare,
      editsPerSecondPerWriter: ratePerWriter,
      readerCursorIntervalMs,
      warmupSeconds,
      durationSeconds,
      drainSeconds,
      generatorProcesses: workerCount,
      editorsPerGeneratorProcess: perWorker,
      ...(machines > 1 ? { generatorMachines: machines } : {}),
      server: {
        command: "node --import tsx src/main.ts",
        nodeEnv: "production",
        redisAdapter: true,
        postgresPersistence: true,
        limits: "defaults",
        instances: 1,
      },
      ...(serverShell
        ? { network: { serverAddress, serverShell: serverShell.prefix[0]!, port } }
        : {}),
    },
    traffic: {
      editsInWindow: joined.edits,
      editsPerSecond: joined.edits / seconds,
      syncMessagesDeliveredPerSecond: messages.sync / seconds,
      awarenessMessagesDeliveredPerSecond: messages.awareness / seconds,
    },
    latencyMs: latency,
    // With several generator machines: the pairs across two machines, with the offset between
    // their clocks subtracted. A check on the sample above, not part of it (Addendum 9).
    ...(machines > 1
      ? {
          latencyMsAcrossMachines:
            joined.acrossLatencies.length > 0 ? summarize(joined.acrossLatencies) : null,
        }
      : {}),
    latencyHistogram: histogram(joined.latencies),
    delivery: {
      expected: joined.expected,
      observed: joined.observed,
      missing: joined.missing,
      duplicates: joined.duplicates,
      unmatched: joined.unmatched,
      negative: joined.negative,
      ...(machines > 1
        ? {
            timedOnOneMachine: joined.latencies.length,
            negativeAcrossMachines: joined.acrossNegative,
          }
        : {}),
    },
    server: serverStats,
    clockSkewBetweenGeneratorsAndOrchestrator: skews,
    generator: results.map((r) => ({
      process: r.workerIndex,
      ...(machines > 1 ? { machine: plan[r.workerIndex]!.machine } : {}),
      eventLoopDelayMs: r.lag,
      cpuPercentOfOneCore: ((r.cpuMs.user + r.cpuMs.system) / r.windowMs) * 100,
    })),
    integrity: {
      editorsWithTheCommonFinalDocument: commonCount,
      databaseHoldsTheFinalDocument: persistedMismatch === 0,
      disconnects: results.reduce((n, r) => n + r.disconnects, 0),
      rejections: results.reduce((n, r) => n + r.rejections, 0),
      refusedHandshakes: results.reduce((n, r) => n + r.connectErrors.length, 0),
      serverWarningsAndErrors: logLines.length,
    },
    verdict,
  };

  mkdirSync(path.dirname(path.resolve(repoRoot, out)), { recursive: true });
  writeFileSync(path.resolve(repoRoot, out), `${JSON.stringify(result, null, 2)}\n`);
  console.log(
    `${label}: ${verdict.status}  p50 ${latency.p50.toFixed(1)}  p95 ${latency.p95.toFixed(1)}  p99 ${latency.p99.toFixed(1)} ms  ` +
      `(${joined.observed} samples, server rss max ${serverStats.rssMiB.windowMax.toFixed(0)} MiB, cpu ${serverStats.cpuPercentOfOneCore.windowMean.toFixed(0)}%)`,
  );
  for (const reason of [...verdict.invalid, ...verdict.failed]) console.log(`  - ${reason}`);

  for (const worker of workers) worker.send({ type: "exit" });
  await removeFixture(pool);
  await pool.end();
}

async function shutdown(): Promise<void> {
  // A server on another machine is also stopped by its watcher when this process's end of
  // the connection closes (bench/remote.ts); this stops it at once and reports a failure.
  if (serverShell && remoteServerPid !== null) {
    await stopRemoteServer(serverShell, remoteServerPid).catch((error: unknown) =>
      console.error(`could not stop the collab server on the server machine: ${String(error)}`),
    );
  }
  // The logs of the processes on other generator machines.
  for (const { shell, dir } of remoteDirs) {
    await shell.run(`rm -rf ${shellQuote(dir)}`).catch(() => {});
  }
  for (const child of children) child.kill("SIGTERM");
  await sleep(500);
  for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}

// Interrupted (Ctrl-C, a closed terminal, a kill): the same cleanup as a failed run.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    console.error(`interrupted by ${signal}; cleaning up`);
    void (async () => {
      await removeFixture(pool).catch(() => {});
      await pool.end().catch(() => {});
      await shutdown();
      process.exit(130);
    })();
  });
}

main().then(
  async () => {
    await shutdown();
    process.exit(0);
  },
  async (error: unknown) => {
    console.error(error);
    await removeFixture(pool).catch(() => {});
    await pool.end().catch(() => {});
    await shutdown();
    process.exit(1);
  },
);
