#!/usr/bin/env node
// Keeps the performance numbers honest: every number in the Performance section of the README
// and of docs/results.md is bound to its source.
//
// usage: node scripts/benchmarks/readme-numbers.mjs [--write] [--readme README.md]
//                                                   [--page docs/results.md] [--results DIR]
//                                                   [--docs docs/benchmarks.md]
//
// The README's section has one generated block:
//   performance-summary  one row per size, one column per placement (loopback, one data
//                        center, coast to coast): the median p95, or why there is none; the
//                        machines and round trips; how busy the server was with the clients
//                        on several machines
// The results page's section has the full blocks (their links are relative to docs/):
//   performance-text   the claim, the setup, the scenarios, the integrity summary, the
//                      goal-2 verdict and the medians by size
//   performance-table  one row per run, the verdict on the claim, and which instrument
//                      measured the generator lag in which runs
//   network, wan       one block per entry of SETTINGS whose folder of results has files
//                      (results/network/, Addendum 7; results/wan/, Addendum 8): the two
//                      machines, the round trip, the medians next to loopback's, the server
//                      CPU, integrity, and a table with each run's round trip
//   network-multi,     the same for the runs with the clients on several machines
//   wan-multi          (results/network-multi/ and results/wan-multi/, Addendum 9), with each
//                      generator machine's round trip and the busiest one's CPU
// This script writes them from the committed results files and compares them exactly (after
// normalising Markdown table padding). Every number in a block is the value of a field of the
// results files (or one of the claim constants below, which must also appear in the protocol,
// docs/benchmarks.md), printed at a fixed precision. The rest of each section is hand-written
// and must not contain a number at all: no digit and no spelled-out number.
//
//   (default)  check: exit 1 and list the problems
//   --write    regenerate the blocks in both files
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const TEXT_START = "<!-- performance-text:start -->";
export const TEXT_END = "<!-- performance-text:end -->";
export const START = "<!-- performance-table:start -->";
export const END = "<!-- performance-table:end -->";
export const NETWORK_START = "<!-- network:start -->";
export const NETWORK_END = "<!-- network:end -->";
export const WAN_START = "<!-- wan:start -->";
export const WAN_END = "<!-- wan:end -->";
export const NETWORK_MULTI_START = "<!-- network-multi:start -->";
export const NETWORK_MULTI_END = "<!-- network-multi:end -->";
export const WAN_MULTI_START = "<!-- wan-multi:start -->";
export const WAN_MULTI_END = "<!-- wan-multi:end -->";
export const SUMMARY_START = "<!-- performance-summary:start -->";
export const SUMMARY_END = "<!-- performance-summary:end -->";
// The full blocks live in docs/results.md, so their links are relative to docs/.
const ADDENDUM_9 =
  "[addendum 9](benchmarks.md#addendum-9-the-two-sizes-one-generator-machine-could-not-drive-with-the-clients-on-three-machines)";
const DEFAULT_RESULTS = "apps/collab/bench/results";
const DEFAULT_PAGE = "docs/results.md";

/**
 * The runs with the server on another machine, by protocol addendum: each set is a folder of
 * the results folder and a generated block of its own. The wording of the place is the
 * protocol's; every number comes from the files.
 */
export const SETTINGS = {
  network: {
    dir: "network",
    start: NETWORK_START,
    end: NETWORK_END,
    heading: "Across a real network.",
    place: "on two machines in one data center, talking over its private network",
    addendum: "[addendum 7](benchmarks.md#addendum-7-the-runs-repeated-across-a-real-network)",
  },
  wan: {
    dir: "wan",
    start: WAN_START,
    end: WAN_END,
    heading: "Coast to coast, over the public internet.",
    place:
      "on two machines in data centers on opposite coasts of the United States, talking over the public internet",
    addendum:
      "[addendum 8](benchmarks.md#addendum-8-the-runs-repeated-coast-to-coast-over-the-public-internet)",
  },
  networkMulti: {
    dir: "network-multi",
    start: NETWORK_MULTI_START,
    end: NETWORK_MULTI_END,
    heading: "With the clients on several machines, in one data center.",
    place: "on separate machines in one data center, talking over its private network",
    addendum: ADDENDUM_9,
    multi: true,
  },
  wanMulti: {
    dir: "wan-multi",
    start: WAN_MULTI_START,
    end: WAN_MULTI_END,
    heading: "With the clients on several machines, coast to coast.",
    place:
      "in data centers on opposite coasts of the United States, talking over the public internet",
    addendum: ADDENDUM_9,
    multi: true,
  },
};
const DEFAULT_DOCS = "docs/benchmarks.md";
export const CLAIM = { editors: 50, p95Ms: 100, minRuns: 3 };
/** Goal 2: how many editors at once on one document. A threshold of its own: it is not the latency claim's size. */
export const GOAL_TWO_MIN_EDITORS = 50;

const SPELLED =
  /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|fifty|hundred|thousand|first|second|third|fourth|fifth|half|twice|thrice|dozen)\b/i;

export const scenarioOf = (r) => (r.parameters.writerShare === 1 ? "all-write" : "one-in-five");
/** The middle value; with an even number of values, the mean of the middle two. */
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const fixed = (value, decimals) => value.toFixed(decimals);

export function loadResults(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json") && !name.startsWith("_"))
    .map((name) => ({ file: name, ...JSON.parse(readFileSync(path.join(dir, name), "utf8")) }))
    .sort(
      (a, b) =>
        (scenarioOf(a) === "all-write") - (scenarioOf(b) === "all-write") ||
        a.parameters.editors - b.parameters.editors ||
        String(a.startedAt).localeCompare(String(b.startedAt)) ||
        a.label.localeCompare(b.label),
    );
}

const counted = (results, scenario, editors) =>
  results.filter(
    (r) =>
      scenarioOf(r) === scenario &&
      (editors === undefined || r.parameters.editors === editors) &&
      r.verdict.status !== "invalid",
  );

function claimSentence(results) {
  const runs = counted(results, "one-in-five", CLAIM.editors);
  if (runs.length < CLAIM.minRuns) {
    return `**Not determined:** ${runs.length} runs at ${CLAIM.editors} editors, ${CLAIM.minRuns} are needed.`;
  }
  const worst = Math.max(...runs.map((r) => r.latencyMs.p95));
  if (runs.some((r) => r.verdict.status === "failed")) {
    return `**Not supported as measured:** a run at ${CLAIM.editors} editors failed (highest p95 ${fixed(worst, 1)} ms).`;
  }
  if (worst < CLAIM.p95Ms) {
    return `**The claim holds as defined:** the p95 of every one of the ${runs.length} valid runs at ${CLAIM.editors} editors is below ${CLAIM.p95Ms} ms (highest ${fixed(worst, 1)} ms).`;
  }
  return `**The claim does not hold as defined:** the highest p95 of the ${runs.length} runs at ${CLAIM.editors} editors is ${fixed(worst, 1)} ms, not below ${CLAIM.p95Ms} ms.`;
}

/** The table of every run, with its status, and the one-line verdict on the claim. */
export function renderTable(results) {
  const rows = results.map((r) => {
    const lag = Math.max(0, ...r.generator.map((g) => g.eventLoopDelayMs.p99));
    return `| \`${r.file ?? `${r.label}.json`}\` | ${scenarioOf(r)} | ${r.parameters.editors} (${r.parameters.writers} typing) | ${fixed(r.latencyMs.p50, 1)} | ${fixed(r.latencyMs.p95, 1)} | ${fixed(r.latencyMs.p99, 1)} | ${fixed(r.latencyMs.max, 1)} | ${fixed(r.server.rssMiB.windowMax, 0)} | ${fixed(r.server.cpuPercentOfOneCore.windowMean, 0)} | ${fixed(lag, 1)} | ${r.verdict.status} |`;
  });
  return [
    "| Results file | Scenario | Editors | p50 (ms) | p95 (ms) | p99 (ms) | Slowest delivery, max (ms) | Server RSS, highest (MiB) | Server CPU, mean (% of a core) | Generator lag p99, worst process (ms, includes about a millisecond of timer slop) | Status |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    claimSentence(results),
    "",
    instrumentsLine(results),
  ].join("\n");
}

/** Whether a run's generator lag came from the timer meter (it records when the worst delay was) or from Node's histogram. */
const usedMeter = (r) => r.generator.every((g) => g.eventLoopDelayMs.maxAtMs !== undefined);

const plural = (n) => `${n} run${n === 1 ? "" : "s"}`;

/** Says which instrument measured the generator lag column, per run: the runs differ. */
function instrumentsLine(results) {
  const meter = results.filter(usedMeter).length;
  const histogram = results.length - meter;
  const meterName = "the timer meter of `apps/collab/bench/lag.ts`";
  const histogramName = "Node's event-loop histogram";
  const see = "see addendum 3 of [benchmarks.md](benchmarks.md)";
  if (meter > 0 && histogram > 0) {
    return `The generator lag column mixes two instruments: ${histogramName} for ${plural(histogram)} and ${meterName} for ${plural(meter)} (${see}).`;
  }
  return `The generator lag column comes from ${meter > 0 ? meterName : histogramName} for all ${plural(results.length)} (${see}).`;
}

const sizes = (results, scenario) =>
  [
    ...new Set(results.filter((r) => scenarioOf(r) === scenario).map((r) => r.parameters.editors)),
  ].sort((a, b) => a - b);

function integrityLine(results) {
  const runs = results.filter((r) => r.verdict.status !== "invalid");
  const bad = runs.filter(
    (r) =>
      r.verdict.status !== "valid" ||
      r.integrity.disconnects + r.integrity.rejections + r.integrity.refusedHandshakes > 0,
  );
  if (bad.length === 0) {
    return `In every one of the ${runs.length} counted runs nobody was disconnected, refused or sent a \`rejected\` notice, the server logged no warning, every delivery arrived exactly once, and every editor and the database ended with the same document; the default limits did not throttle these loads.`;
  }
  const names = bad
    .map(
      (r) =>
        `\`${r.file ?? r.label}\` (${[...r.verdict.invalid, ...r.verdict.failed].join("; ") || r.verdict.status})`,
    )
    .join(", ");
  return `Not every counted run was clean: ${names}.`;
}

function goalTwoLine(results) {
  const parts = [];
  for (const scenario of ["all-write", "one-in-five"]) {
    for (const editors of sizes(results, scenario)) {
      const runs = counted(results, scenario, editors);
      const typing = results.find(
        (r) => scenarioOf(r) === scenario && r.parameters.editors === editors,
      ).parameters.writers;
      const clean = runs.filter((r) => r.verdict.status === "valid").length;
      parts.push(
        `${editors} editors with ${typing} typing (${scenario}): ${clean} of ${runs.length} counted runs clean`,
      );
    }
  }
  const all = sizes(results, "all-write");
  const supported = all
    .filter((n) => n >= GOAL_TWO_MIN_EDITORS)
    .filter((n) => {
      const runs = counted(results, "all-write", n);
      return runs.length >= CLAIM.minRuns && runs.every((r) => r.verdict.status === "valid");
    });
  const head =
    supported.length > 0
      ? `**Goal 2 (${GOAL_TWO_MIN_EDITORS} or more editors on one document at once, with live cursors and presence), as measured:** supported with every editor typing, up to ${Math.max(...supported)} editors.`
      : `**Goal 2 (${GOAL_TWO_MIN_EDITORS} or more editors on one document at once, with live cursors and presence), as measured:** not supported with every editor typing by these runs.`;
  const mostOne = Math.max(0, ...sizes(results, "one-in-five"));
  const mostAll = Math.max(0, ...all);
  const gap =
    mostAll > 0 && mostOne > mostAll
      ? ` Every editor typing was not measured above ${mostAll} editors: the one-in-five runs go up to ${mostOne} editors, of whom ${
          results.find((r) => scenarioOf(r) === "one-in-five" && r.parameters.editors === mostOne)
            .parameters.writers
        } typed.`
      : "";
  return `${head} By run: ${parts.join("; ")}.${gap}`;
}

function mediansLine(results) {
  const out = [];
  for (const scenario of ["one-in-five", "all-write"]) {
    const parts = sizes(results, scenario).map((editors) => {
      const runs = counted(results, scenario, editors);
      if (runs.length === 0) return `${editors} editors: no counted run`;
      return `${editors} editors ${fixed(median(runs.map((r) => r.latencyMs.p95)), 1)} ms and ${fixed(median(runs.map((r) => r.server.cpuPercentOfOneCore.windowMean)), 0)}%`;
    });
    if (parts.length > 0) out.push(`${scenario}: ${parts.join(", ")}`);
  }
  return `Median over the counted runs of each size, p95 latency and mean server CPU as a percentage of one core: ${out.join("; ")}.`;
}

/** The slowest single delivery of any counted run, with that run's p99 and its generators' worst delay. */
function tailLine(results) {
  const runs = results.filter((r) => r.verdict.status !== "invalid");
  if (runs.length === 0) return null;
  const worst = runs.reduce((a, b) => (b.latencyMs.max > a.latencyMs.max ? b : a));
  const stall = Math.max(0, ...worst.generator.map((g) => g.eventLoopDelayMs.max));
  return `**The tail.** The slowest single delivery in a counted run took ${fixed(worst.latencyMs.max, 1)} ms (\`${worst.file ?? worst.label}\`, ${scenarioOf(worst)}, ${worst.parameters.editors} editors); that run's p99 was ${fixed(worst.latencyMs.p99, 1)} ms and the worst event-loop delay of its generator processes was ${fixed(stall, 1)} ms. The table shows the maximum of every run. The claim is judged on p95 and goal 2 on clean runs, not on the maximum.`;
}

/** The generated prose: claim, setup, scenarios, integrity, goal 2, medians, tail. */
export function renderText(results) {
  const first = results[0];
  const p = first.parameters;
  const same = (pick) => new Set(results.map((r) => JSON.stringify(pick(r)))).size === 1;
  const notes = [];
  if (!same((r) => [r.machine, r.nodeVersion, r.services])) {
    notes.push(
      "The runs were not all made on the same machine and software; see the results files.",
    );
  }
  if (
    !same((r) => [
      r.parameters.warmupSeconds,
      r.parameters.durationSeconds,
      r.parameters.drainSeconds,
      r.parameters.editsPerSecondPerWriter,
      r.parameters.readerCursorIntervalMs,
      r.parameters.server,
    ])
  ) {
    notes.push(
      "The runs did not all use the same timing, typing rate or server configuration; see the results files.",
    );
  }
  const on = (flag) => (flag ? "on" : "off");
  const k = Math.round(
    1 / (results.find((r) => scenarioOf(r) === "one-in-five")?.parameters.writerShare ?? 0.2),
  );
  const processes = (scenario) =>
    sizes(results, scenario)
      .map((n) => {
        const used = new Set(
          results
            .filter((r) => scenarioOf(r) === scenario && r.parameters.editors === n)
            .map((r) => r.parameters.generatorProcesses),
        );
        return `${n} editors on ${[...used].join(" or ")}`;
      })
      .join(", ");
  const hasAll = sizes(results, "all-write").length > 0;
  const lines = [
    `**The claim, as defined.** "Sync latency under ${CLAIM.p95Ms} ms" means: with ${CLAIM.editors} editors on one document on local loopback, the 95th percentile of the time from a client applying and sending its own edit to another client having received and applied it, over every (edit, receiving editor) pair of a run, is below ${CLAIM.p95Ms} ms in each of at least ${CLAIM.minRuns} runs.`,
    "",
    `**Setup.** One ${first.machine.cpu} machine with ${first.machine.cores} cores and ${first.machine.ramGiB} GB of RAM; the clients and the server on the loopback interface; Node ${first.nodeVersion}, PostgreSQL ${first.services.postgres.split(" ")[0]} and Redis ${first.services.redis}, all local. The server is the real collab server in ${p.server.nodeEnv} mode: ${p.server.instances} instance, Redis ${on(p.server.redisAdapter)}${p.server.redisAdapter ? " (relay, connection counters, membership channel)" : ""}, PostgreSQL persistence ${on(p.server.postgresPersistence)} (update log compacted into snapshots), and ${p.server.limits === "defaults" ? "default" : p.server.limits} limits, none raised. Every editor is its own user with one socket on the same document, with cursors and presence on. A typing editor makes ${p.editsPerSecondPerWriter} edits per second on average, one character per edit, and moves its cursor with every character; an editor that does not type moves its cursor about every ${p.readerCursorIntervalMs / 1000} seconds. Each run has ${p.warmupSeconds} seconds of warm-up, a window of ${p.durationSeconds} seconds that is measured, and ${p.drainSeconds} seconds for what is still in flight to arrive. The editors are headless (\`yjs\` and \`socket.io-client\`, speaking the real sync and awareness protocol).`,
    "",
    `**Two scenarios.** In the _one-in-five_ scenario one editor in ${k} types and the others only read: ${sizes(
      results,
      "one-in-five",
    )
      .map(
        (n) =>
          `${n} editors, ${results.find((r) => scenarioOf(r) === "one-in-five" && r.parameters.editors === n).parameters.writers} of them typing`,
      )
      .join("; ")}; generator processes: ${processes("one-in-five")}.${
      hasAll
        ? ` In the _all-write_ scenario every editor types, at the same rate and with the same cursor behaviour: ${sizes(
            results,
            "all-write",
          )
            .map((n) => `${n} editors, ${n} of them typing`)
            .join("; ")}; generator processes: ${processes("all-write")}. It was added after the ${
            results.filter((r) => scenarioOf(r) === "one-in-five").length
          } one-in-five runs, because in them only one editor in ${k} wrote; see [benchmarks.md](benchmarks.md).`
        : ""
    }`,
    "",
    integrityLine(results),
    "",
    goalTwoLine(results),
    "",
    mediansLine(results),
    ...(tailLine(results) ? ["", tailLine(results)] : []),
    ...(notes.length ? ["", ...notes] : []),
  ];
  return lines.join("\n");
}

const machineText = (m) => `${m.cpu}, ${m.cores} cores and ${m.ramGiB} GB of RAM`;

/**
 * The round trip a block reports for a set of runs: the median of the runs' mean pings, or with
 * the clients on several machines, of every generator machine's. Measured before each run, so
 * every run has one, counted or not.
 */
const medianPing = (runs, multi) =>
  multi
    ? median(runs.flatMap((r) => r.generatorMachines.map((g) => g.pingBeforeRun.avgMs)))
    : median(runs.map((r) => r.network.pingBeforeRun.avgMs));

/**
 * The network runs (Addendum 7), next to the loopback runs: the two machines, the round
 * trip between them, each size's median p95 beside loopback's, integrity, the CPU stolen by
 * the hypervisor, and one table row per run.
 */
export function renderNetwork(network, loopback, setting = SETTINGS.network) {
  const first = network[0];
  // With the clients on several machines (Addendum 9), each generator machine has its own
  // round trip and CPU share.
  const multi = Boolean(setting.multi);
  const generatorShares = (r) => r.network.cpuInWindow?.generatorMachines ?? [];
  const busiest = (r) => Math.max(...generatorShares(r).map((c) => c.busyPercent));
  const countedRuns = network.filter((r) => r.verdict.status !== "invalid");
  const same = (pick) => new Set(network.map((r) => JSON.stringify(pick(r)))).size === 1;
  const notes = [];
  if (
    !same((r) => [
      r.machine,
      r.serverMachine.machine,
      r.nodeVersion,
      r.serverMachine.nodeVersion,
      r.services,
    ])
  ) {
    notes.push(
      "The network runs were not all made on the same machines and software; see the results files.",
    );
  }
  const ping = medianPing(network, multi);
  const cpuOf = (runs) => median(runs.map((r) => r.server.cpuPercentOfOneCore.windowMean));
  const cpus = [];
  for (const scenario of ["one-in-five", "all-write"]) {
    const parts = sizes(network, scenario).flatMap((editors) => {
      const runs = counted(network, scenario, editors);
      if (runs.length === 0) return [];
      const there = counted(loopback, scenario, editors);
      return [
        `${editors} editors ${fixed(cpuOf(runs), 0)}%${there.length ? ` (loopback ${fixed(cpuOf(there), 0)}%)` : ""}`,
      ];
    });
    if (parts.length > 0) cpus.push(`${scenario}: ${parts.join(", ")}`);
  }
  const medians = [];
  for (const scenario of ["one-in-five", "all-write"]) {
    const parts = sizes(network, scenario).map((editors) => {
      const runs = counted(network, scenario, editors);
      const here = runs.length
        ? `${fixed(median(runs.map((r) => r.latencyMs.p95)), 1)} ms`
        : "no counted run";
      const there = counted(loopback, scenario, editors);
      const ref = there.length
        ? `loopback ${fixed(median(there.map((r) => r.latencyMs.p95)), 1)} ms`
        : "not measured on loopback";
      return `${editors} editors ${here} (${ref})`;
    });
    if (parts.length > 0) medians.push(`${scenario}: ${parts.join(", ")}`);
  }
  // A size without a counted run: why, from its files.
  const unmeasured = [];
  for (const scenario of ["one-in-five", "all-write"]) {
    for (const editors of sizes(network, scenario)) {
      if (counted(network, scenario, editors).length > 0) continue;
      const runs = network.filter(
        (r) => scenarioOf(r) === scenario && r.parameters.editors === editors,
      );
      const lagged = runs.every((r) =>
        r.verdict.invalid.some((reason) => reason.includes("generator event-loop")),
      );
      const processes = runs.map((r) => r.parameters.generatorProcesses);
      const [fewest, most] = [Math.min(...processes), Math.max(...processes)];
      const busy = runs
        .map((r) => (multi ? busiest(r) : r.network.cpuInWindow?.machine?.busyPercent))
        .filter((b) => Number.isFinite(b));
      const which = multi ? "the busiest generator machine" : "the generator machine";
      unmeasured.push(
        `At ${editors} editors (${scenario}) no run counted: all ${runs.length} were invalid${lagged ? " because the generator lagged" : ""}, with ${fewest === most ? fewest : `${fewest} to ${most}`} generator processes${busy.length ? `, and ${which} was up to ${fixed(Math.max(...busy), 1)}% busy in their windows` : ""}.`,
      );
      // An invalid run says nothing about the server, but what else it recorded is named.
      const failing = runs.filter((r) => r.verdict.failed.length > 0);
      if (failing.length > 0) {
        unmeasured.push(
          `Of these, ${failing.length} also recorded failures: ${failing
            .map((r) => `\`${r.file ?? `${r.label}.json`}\` (${r.verdict.failed.join("; ")})`)
            .join(", ")}.`,
        );
      }
    }
  }
  const highest = countedRuns.length
    ? countedRuns.reduce((a, b) => (b.latencyMs.p95 > a.latencyMs.p95 ? b : a))
    : null;
  const steals = countedRuns.flatMap((r) =>
    [r.network.cpuInWindow?.machine, r.network.cpuInWindow?.serverMachine, ...generatorShares(r)]
      .filter(Boolean)
      .map((s) => s.stealPercent),
  );
  const rows = network.map((r) => {
    const lag = Math.max(0, ...r.generator.map((g) => g.eventLoopDelayMs.p99));
    const roundTrip = multi
      ? r.generatorMachines.map((g) => fixed(g.pingBeforeRun.avgMs, 2)).join(" / ")
      : fixed(r.network.pingBeforeRun.avgMs, 2);
    return `| \`${r.file ?? `${r.label}.json`}\` | ${scenarioOf(r)} | ${r.parameters.editors} (${r.parameters.writers} typing) | ${fixed(r.latencyMs.p50, 1)} | ${fixed(r.latencyMs.p95, 1)} | ${fixed(r.latencyMs.p99, 1)} | ${fixed(r.latencyMs.max, 1)} | ${fixed(r.server.cpuPercentOfOneCore.windowMean, 0)} | ${roundTrip} | ${fixed(lag, 1)} |${multi ? ` ${fixed(busiest(r), 1)} |` : ""} ${r.verdict.status} |`;
  });
  const software = `${first.machine.platform}; Node ${first.nodeVersion}, PostgreSQL ${first.services.postgres.split(" ")[0]} and Redis ${first.services.redis}`;
  const kinds = [
    ...new Set(
      network.flatMap((r) => (r.generatorMachines ?? []).map((g) => machineText(g.machine))),
    ),
  ];
  const generatorMachines =
    kinds.length === 1 ? `each ${kinds[0]}` : `of these kinds: ${kinds.join("; ")}`;
  const intro = multi
    ? `**${setting.heading}** The scenarios were run again with the server and the clients ${setting.place}, the clients spread over ${first.parameters.generatorMachines} machines (${generatorMachines}) (${setting.addendum}): the server, PostgreSQL and Redis on one machine (${machineText(first.serverMachine.machine)}); ${software}. Every sample crosses the network twice, from the writer to the server and from the server to the receiver; only the pairs whose writer and receiver are on the same machine are timed, so that both timestamps of a sample come from one clock, and every delivery is counted, across machines too. The round trip from the clients' machines to the server, the median of the generator machines' mean pings, was ${fixed(ping, 2)} ms.`
    : `**${setting.heading}** The same scenarios were run again with the server and the clients ${setting.place} (${setting.addendum}): the server, PostgreSQL and Redis on one (${machineText(first.serverMachine.machine)}), the clients on the other (${machineText(first.machine)}); ${software}. Every sample crosses the network twice, from the writer to the server and from the server to the receiver, and both of its timestamps come from the clients' machine; the round trip between the machines, the median of the runs' mean ping, was ${fixed(ping, 2)} ms.`;
  return [
    intro,
    "",
    `Median p95 latency over the counted runs of each size, across the network and on loopback: ${medians.join("; ")}.${
      highest
        ? ` The highest p95 of any counted run across the network was ${fixed(highest.latencyMs.p95, 1)} ms (\`${highest.file ?? highest.label}\`).`
        : ""
    }${cpus.length ? ` Median server CPU over the counted runs, as a percentage of one core, across the network and on loopback: ${cpus.join("; ")}.` : ""}`,
    ...(unmeasured.length ? ["", unmeasured.join(" ")] : []),
    "",
    integrityLine(network),
    ...(steals.length
      ? [
          "",
          `The hypervisor took at most ${fixed(Math.max(...steals), 2)}% of ${multi ? "any" : "either"} machine's CPU time in the measured window of any counted run.`,
        ]
      : []),
    "",
    multi
      ? "| Results file | Scenario | Editors | p50 (ms) | p95 (ms) | p99 (ms) | Slowest delivery, max (ms) | Server CPU, mean (% of a core) | Round trip, mean ping of each generator machine (ms) | Generator lag p99, worst process (ms) | Busiest generator machine (% busy) | Status |"
      : "| Results file | Scenario | Editors | p50 (ms) | p95 (ms) | p99 (ms) | Slowest delivery, max (ms) | Server CPU, mean (% of a core) | Round trip, mean ping (ms) | Generator lag p99, worst process (ms) | Status |",
    `| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |${multi ? " --- |" : ""} --- |`,
    ...rows,
    ...(notes.length ? ["", ...notes] : []),
  ].join("\n");
}

/** One cell of the summary: the median p95 of the counted runs, or why there is none. */
function summaryCell(runs) {
  if (runs.length === 0) return "not run";
  const countedRuns = runs.filter((r) => r.verdict.status !== "invalid");
  if (countedRuns.length === 0) return "no valid run";
  const failed = countedRuns.filter((r) => r.verdict.status === "failed").length;
  if (failed > 0) return `${failed} of ${countedRuns.length} failed`;
  return `${fixed(median(countedRuns.map((r) => r.latencyMs.p95)), 1)} ms`;
}

/** "a ms", or "a to b ms" when the sets' round trips differ. */
function pingRange(sets) {
  const values = sets
    .filter(([runs]) => runs.length > 0)
    .map(([runs, multi]) => medianPing(runs, multi))
    .sort((a, b) => a - b);
  if (values.length === 0) return null;
  const [lo, hi] = [fixed(values[0], 2), fixed(values[values.length - 1], 2)];
  return lo === hi ? `${lo} ms` : `${lo} to ${hi} ms`;
}

/** Each size of the runs, one-in-five first, as "200 editors (40 typing)" or a row label. */
function sizeLabels(runs) {
  const out = [];
  for (const scenario of ["one-in-five", "all-write"]) {
    for (const editors of sizes(runs, scenario)) {
      const { writers } = runs.find(
        (r) => scenarioOf(r) === scenario && r.parameters.editors === editors,
      ).parameters;
      out.push({ scenario, editors, writers });
    }
  }
  return out;
}

/**
 * The README's summary: one row per size, one column per placement (the runs with the clients
 * on several machines join their placement), the machines and round trips, and how busy the
 * server was with the clients on several machines.
 */
export function renderSummary(results, network = [], wan = [], networkMulti = [], wanMulti = []) {
  const placements = [
    ["Loopback", results],
    ["One data center", [...network, ...networkMulti]],
    ["Coast to coast", [...wan, ...wanMulti]],
  ];
  const rows = sizeLabels(placements.flatMap(([, runs]) => runs)).map(
    ({ scenario, editors, writers }) =>
      `| ${editors} (${writers} typing) | ${placements
        .map(([, runs]) =>
          summaryCell(
            runs.filter((r) => scenarioOf(r) === scenario && r.parameters.editors === editors),
          ),
        )
        .join(" | ")} |`,
  );
  const loop = results[0].machine;
  const lines = [
    `| Editors | ${placements.map(([name]) => name).join(" | ")} |`,
    `| --- |${placements.map(() => " --- |").join("")}`,
    ...rows,
    "",
    `Each cell is the median, over the counted runs of that size, of a run's p95 sync latency. A run fails when the server is the reason it is not clean: a disconnect, a server warning, a missing delivery or a diverging document. A run is invalid, and not counted, when the load generator lagged or a machine was not quiet. Loopback: one ${loop.cpu} machine with ${loop.cores} cores and ${loop.ramGiB} GB of RAM.`,
  ];
  const remote = [...network, ...wan, ...networkMulti, ...wanMulti];
  if (remote.length > 0) {
    const size = (m) => `${m.cores} cores and ${m.ramGiB} GB of RAM`;
    const servers = [...new Set(remote.map((r) => size(r.serverMachine.machine)))];
    const clients = [...new Set(remote.map((r) => r.parameters.generatorMachines ?? 1))].sort(
      (a, b) => a - b,
    );
    const trips = [
      [pingRange([[network], [networkMulti, true]]), "in one data center"],
      [pingRange([[wan], [wanMulti, true]]), "coast to coast"],
    ].filter(([range]) => range !== null);
    lines[lines.length - 1] +=
      ` Across a network, the server, PostgreSQL and Redis run on a machine with ${servers.join(" or ")} and the clients on ${clients.join(" or ")} other machines; the round trip is ${trips
        .map(([range, where]) => `${range} ${where}`)
        .join(" and ")}.`;
  }
  const several = [...networkMulti, ...wanMulti];
  if (several.length > 0) {
    const machines = [...new Set(several.map((r) => r.parameters.generatorMachines))].join(" or ");
    const cpu = several.map((r) => r.server.cpuPercentOfOneCore.windowMean);
    const [lo, hi] = [fixed(Math.min(...cpu), 0), fixed(Math.max(...cpu), 0)];
    const at = sizeLabels(several)
      .map(({ editors, writers }) => `${editors} editors (${writers} typing)`)
      .join(" and ");
    const countedRuns = several.filter((r) => r.verdict.status !== "invalid");
    const clean = countedRuns.filter((r) => r.verdict.status === "valid").length;
    const verdict =
      countedRuns.length === 0
        ? "and no run was valid"
        : clean === 0
          ? `and none of the ${countedRuns.length} counted runs was clean`
          : `and ${clean} of the ${countedRuns.length} counted runs were clean`;
    lines.push(
      "",
      `With the clients on ${machines} machines, the server process used ${lo === hi ? `${lo}%` : `${lo}% to ${hi}%`} of one core in every run at ${at}, ${verdict}.`,
    );
  }
  return lines.join("\n");
}

const summaryBlock = (...sets) => `${SUMMARY_START}\n${renderSummary(...sets)}\n${SUMMARY_END}`;

/** The README with its summary block (re)written. */
export function withSummary(
  readme,
  results,
  network = [],
  wan = [],
  networkMulti = [],
  wanMulti = [],
) {
  return replaceBlock(
    readme,
    SUMMARY_START,
    SUMMARY_END,
    summaryBlock(results, network, wan, networkMulti, wanMulti),
    /^## Performance\n/m,
  );
}

/** The problems of the README: the summary block missing or stale, a number in the hand-written text. */
export function checkSummary(
  readme,
  results,
  network = [],
  wan = [],
  networkMulti = [],
  wanMulti = [],
) {
  if (results.length === 0) return ["there are no results files"];
  const problems = [];
  let prose = performanceSection(readme);
  const a = prose.indexOf(SUMMARY_START);
  const b = prose.indexOf(SUMMARY_END);
  if (a < 0 || b < a) {
    problems.push(`it has no ${SUMMARY_START} ... ${SUMMARY_END} block in its Performance section`);
  } else {
    const expected = summaryBlock(results, network, wan, networkMulti, wanMulti);
    if (normalizeTable(prose.slice(a, b + SUMMARY_END.length)) !== normalizeTable(expected)) {
      problems.push(
        `the block ${SUMMARY_START} is not what the results files produce; run: node scripts/benchmarks/readme-numbers.mjs --write`,
      );
    }
    prose = prose.slice(0, a) + prose.slice(b + SUMMARY_END.length);
  }
  problems.push(...proseProblems(prose));
  return problems;
}

/** A table without its padding: Prettier aligns columns and puts blank lines around blocks. */
export function normalizeTable(text) {
  return text
    .split("\n")
    .map((line) =>
      line.startsWith("|")
        ? line
            .split("|")
            .map((cell) => (/^\s*:?-+:?\s*$/.test(cell) ? "---" : cell.trim()))
            .join("|")
        : line.trimEnd(),
    )
    .filter((line) => line !== "")
    .join("\n");
}

const textBlock = (results) => `${TEXT_START}\n${renderText(results)}\n${TEXT_END}`;
const tableBlock = (results) => `${START}\n${renderTable(results)}\n${END}`;
const settingBlock = (setting, runs, results) =>
  `${setting.start}\n${renderNetwork(runs, results, setting)}\n${setting.end}`;

function replaceBlock(readme, start, end, block, anchor) {
  const a = readme.indexOf(start);
  const b = readme.indexOf(end);
  if (a >= 0 && b > a) return readme.slice(0, a) + block + readme.slice(b + end.length);
  return readme.replace(anchor, (m) => `${m}\n${block}\n`);
}

/**
 * The README with the generated blocks (re)written; the network and WAN blocks only with
 * their results. A new block goes after the one before it.
 */
export function withBlocks(
  readme,
  results,
  network = [],
  wan = [],
  networkMulti = [],
  wanMulti = [],
) {
  const withText = replaceBlock(
    readme,
    TEXT_START,
    TEXT_END,
    textBlock(results),
    /^## Performance\n/m,
  );
  const withTable = replaceBlock(
    withText,
    START,
    END,
    tableBlock(results),
    new RegExp(`${TEXT_END}\\n`),
  );
  let out = withTable;
  let previousEnd = END;
  for (const [setting, runs] of [
    [SETTINGS.network, network],
    [SETTINGS.wan, wan],
    [SETTINGS.networkMulti, networkMulti],
    [SETTINGS.wanMulti, wanMulti],
  ]) {
    if (runs.length > 0) {
      out = replaceBlock(
        out,
        setting.start,
        setting.end,
        settingBlock(setting, runs, results),
        new RegExp(`${previousEnd}\\n`),
      );
    }
    if (out.includes(setting.end)) previousEnd = setting.end;
  }
  return out;
}

/** A problem for every digit and spelled-out number in hand-written text. */
function proseProblems(prose) {
  const problems = [];
  for (const line of prose.split("\n")) {
    const digit = /\d+(?:[.,]\d+)*/.exec(line);
    if (digit)
      problems.push(`hand-written text has a number (${digit[0]}): "${line.trim().slice(0, 60)}"`);
    const word = SPELLED.exec(line);
    if (word)
      problems.push(
        `hand-written text has a spelled-out number (${word[0]}): "${line.trim().slice(0, 60)}"`,
      );
  }
  return problems;
}

/** The text of the Performance section: from its heading to the next second-level heading. */
export function performanceSection(readme) {
  const match = /^## Performance\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(readme);
  return match ? match[1] : "";
}

/**
 * The problems of the page with the full blocks (docs/results.md): a block missing, stale or
 * without its results, a number in the hand-written text, a claim constant missing from the
 * protocol.
 */
export function checkReadme(
  readme,
  results,
  docs = null,
  network = [],
  wan = [],
  networkMulti = [],
  wanMulti = [],
) {
  if (results.length === 0) return ["there are no results files"];
  const problems = [];
  const blocks = [
    [TEXT_START, TEXT_END, textBlock(results)],
    [START, END, tableBlock(results)],
  ];
  for (const [setting, runs] of [
    [SETTINGS.network, network],
    [SETTINGS.wan, wan],
    [SETTINGS.networkMulti, networkMulti],
    [SETTINGS.wanMulti, wanMulti],
  ]) {
    if (runs.length > 0) {
      blocks.push([setting.start, setting.end, settingBlock(setting, runs, results)]);
    } else if (readme.includes(setting.start)) {
      problems.push(
        `it has a ${setting.start} block but there are no results files in ${setting.dir}/`,
      );
    }
  }
  let prose = performanceSection(readme);
  for (const [start, end, expected] of blocks) {
    const a = readme.indexOf(start);
    const b = readme.indexOf(end);
    if (a < 0 || b < a) {
      problems.push(`it has no ${start} ... ${end} block in its Performance section`);
      continue;
    }
    if (normalizeTable(readme.slice(a, b + end.length)) !== normalizeTable(expected)) {
      problems.push(
        `the block ${start} is not what the results files produce; run: node scripts/benchmarks/readme-numbers.mjs --write`,
      );
    }
    const a2 = prose.indexOf(start);
    const b2 = prose.indexOf(end);
    if (a2 >= 0 && b2 > a2) prose = prose.slice(0, a2) + prose.slice(b2 + end.length);
  }
  problems.push(...proseProblems(prose));
  if (docs !== null) {
    for (const constant of [`${CLAIM.p95Ms} ms`, `at ${CLAIM.editors} editors`]) {
      if (!docs.includes(constant))
        problems.push(`the protocol does not contain the claim constant "${constant}"`);
    }
  }
  return problems;
}

function main() {
  const arg = (name, fallback) => {
    const index = process.argv.indexOf(`--${name}`);
    return index >= 0 ? process.argv[index + 1] : fallback;
  };
  const readmePath = arg("readme", "README.md");
  const pagePath = arg("page", DEFAULT_PAGE);
  const resultsDir = arg("results", DEFAULT_RESULTS);
  const results = loadResults(resultsDir);
  const setOf = (setting) => {
    const dir = path.join(resultsDir, setting.dir);
    return existsSync(dir) ? loadResults(dir) : [];
  };
  const network = setOf(SETTINGS.network);
  const wan = setOf(SETTINGS.wan);
  const networkMulti = setOf(SETTINGS.networkMulti);
  const wanMulti = setOf(SETTINGS.wanMulti);
  const readme = readFileSync(readmePath, "utf8");
  const page = readFileSync(pagePath, "utf8");
  const sets = [results, network, wan, networkMulti, wanMulti];
  const count = `${results.length} results files, ${network.length} network, ${wan.length} WAN, ${networkMulti.length} several-machine network and ${wanMulti.length} several-machine WAN results files`;
  if (process.argv.includes("--write")) {
    writeFileSync(pagePath, withBlocks(page, ...sets));
    writeFileSync(readmePath, withSummary(readme, ...sets));
    console.log(`readme-numbers: wrote the blocks of ${pagePath} and ${readmePath} for ${count}`);
    return;
  }
  const problems = [
    ...checkReadme(
      page,
      results,
      readFileSync(arg("docs", DEFAULT_DOCS), "utf8"),
      network,
      wan,
      networkMulti,
      wanMulti,
    ).map((p) => `${pagePath}: ${p}`),
    ...checkSummary(readme, ...sets).map((p) => `${readmePath}: ${p}`),
  ];
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    console.error(`readme-numbers: ${problems.length} problem(s)`);
    process.exit(1);
  }
  console.log(`readme-numbers: ok (${count})`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
