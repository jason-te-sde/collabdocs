import assert from "node:assert/strict";
import { test } from "node:test";
import {
  END,
  GOAL_TWO_MIN_EDITORS,
  NETWORK_MULTI_START,
  NETWORK_START,
  SETTINGS,
  START,
  SUMMARY_END,
  SUMMARY_START,
  TEXT_END,
  TEXT_START,
  WAN_MULTI_START,
  WAN_START,
  checkReadme,
  checkSummary,
  normalizeTable,
  renderNetwork,
  renderSummary,
  renderTable,
  renderText,
  withBlocks,
  withSummary,
} from "./readme-numbers.mjs";

const run = (
  label,
  editors,
  p95,
  status = "valid",
  { share = 0.2, extra = {}, max = 55.5, meter = false } = {},
) => ({
  label,
  commit: "a".repeat(40),
  dirty: false,
  nodeVersion: "v25.6.1",
  machine: { cpu: "Apple M2", cores: 8, ramGiB: 16 },
  services: { postgres: "17.10 (Homebrew)", redis: "8.10.3" },
  parameters: {
    editors,
    writers: Math.round(editors * share),
    writerShare: share,
    generatorProcesses: 2,
    editsPerSecondPerWriter: 3,
    readerCursorIntervalMs: 5000,
    warmupSeconds: 10,
    durationSeconds: 60,
    drainSeconds: 5,
    server: {
      nodeEnv: "production",
      redisAdapter: true,
      postgresPersistence: true,
      limits: "defaults",
      instances: 1,
    },
  },
  latencyMs: { p50: 2.04, p95, p99: 20.456, max },
  server: { rssMiB: { windowMax: 311.7 }, cpuPercentOfOneCore: { windowMean: 48.2 } },
  generator: [
    { eventLoopDelayMs: { p99: 0.4, max: 3.2, ...(meter ? { maxAtMs: 1000 } : {}) } },
    { eventLoopDelayMs: { p99: 0.9, max: 7.77, ...(meter ? { maxAtMs: 2000 } : {}) } },
  ],
  integrity: { disconnects: 0, rejections: 0, refusedHandshakes: 0 },
  verdict: { status, invalid: [], failed: [] },
  ...extra,
});

const DOCS = "p95 is below 100 ms at 50 editors";
const base = [
  run("50-run1", 50, 7.4),
  run("50-run2", 50, 8.1),
  run("50-run3", 50, 9.9),
  run("100-run1", 100, 30),
  run("allwrite-50-run1", 50, 11, "valid", { share: 1 }),
  run("allwrite-50-run2", 50, 12, "valid", { share: 1 }),
  run("allwrite-50-run3", 50, 13, "valid", { share: 1 }),
];
const readme = (results = base) =>
  withBlocks("# T\n\n## Performance\n\nSee the protocol.\n\n## Layout\n\nx 42\n", results);

test("a README made from the results passes, and numbers outside the section are not looked at", () => {
  assert.deepEqual(checkReadme(readme(), base, DOCS), []);
});

test("mutation: a parameter changed in the generated text fails (warm-up, rate, editors, versions)", () => {
  const good = readme();
  for (const [from, to] of [
    ["10 seconds of warm-up", "60 seconds of warm-up"],
    ["3 edits per second", "30 edits per second"],
    ["with 50 editors on one document", "with 200 editors on one document"],
    ["Redis 8.10.3", "Redis 8.10.4"],
    ["8 cores", "16 cores"],
    ["one editor in 5 types", "one editor in 2 types"],
    ["at least 3 runs", "at least 5 runs"],
  ]) {
    assert.ok(good.includes(from), from);
    const problems = checkReadme(good.replace(from, to), base, DOCS);
    assert.ok(problems.length > 0, `${from} -> ${to} was not caught`);
  }
});

test("mutation: a table cell or the verdict sentence changed fails", () => {
  const good = readme();
  assert.ok(checkReadme(good.replace("| 7.4 ", "| 6.1 "), base, DOCS).length > 0);
  assert.ok(
    checkReadme(good.replace("(highest 9.9 ms)", "(highest 5.2 ms)"), base, DOCS).length > 0,
  );
});

test("a number or a spelled-out number in the hand-written text fails", () => {
  const good = readme();
  assert.ok(
    checkReadme(good.replace("See the protocol.", "See the protocol, 3 runs."), base, DOCS).length >
      0,
  );
  assert.ok(
    checkReadme(good.replace("See the protocol.", "Three runs were made."), base, DOCS).length > 0,
  );
  assert.ok(
    checkReadme(good.replace("See the protocol.", "Every fifth editor types."), base, DOCS).length >
      0,
  );
});

test("the results files decide: a changed file makes an unchanged README fail", () => {
  const changed = base.map((r) =>
    r.label === "50-run1" ? { ...r, latencyMs: { ...r.latencyMs, p95: 7.5 } } : r,
  );
  assert.ok(checkReadme(readme(), changed, DOCS).length > 0);
});

test("the blocks must exist", () => {
  const problems = checkReadme("## Performance\n\ntext\n", base, DOCS);
  assert.ok(problems.some((p) => p.includes(TEXT_START)));
  assert.ok(problems.some((p) => p.includes(START)));
});

test("no results files is a problem, not a pass", () => {
  assert.ok(checkReadme(`## Performance\n${START}\n${END}\n`, [], DOCS).length > 0);
});

test("the protocol must contain the claim constants", () => {
  assert.ok(checkReadme(readme(), base, "nothing here").length > 0);
});

test("column padding added by a formatter is not a difference", () => {
  const padded = readme()
    .split("\n")
    .map((line) =>
      line.startsWith("|")
        ? line.replaceAll(" | ", "     |   ").replace(/-{3,}/g, "----------")
        : line,
    )
    .join("\n");
  assert.notEqual(padded, readme());
  assert.deepEqual(checkReadme(padded, base, DOCS), []);
  assert.equal(normalizeTable(padded), normalizeTable(readme()));
});

test("the text says how many editors type, in each scenario", () => {
  const text = renderText(base);
  assert.match(text, /50 editors, 10 of them typing/);
  assert.match(text, /50 editors, 50 of them typing/);
  assert.match(renderTable(base), /50 \(10 typing\)/);
  assert.match(renderTable(base), /50 \(50 typing\)/);
});

/** The one-line verdict on the claim, which follows the table. */
const verdictOf = (runs) =>
  renderTable(runs)
    .split("\n")
    .find((line) => line.startsWith("**"));

test("the claim does not hold with fewer than three runs, a slow run or a failed run", () => {
  const verdict = verdictOf;
  assert.match(verdict([run("50-run1", 50, 7), run("50-run2", 50, 8)]), /Not determined/);
  assert.match(verdict([run("a", 50, 7), run("b", 50, 8), run("c", 50, 101)]), /does not hold/);
  assert.match(
    verdict([run("a", 50, 7), run("b", 50, 8), run("c", 50, 9, "failed")]),
    /Not supported/,
  );
  assert.match(verdict([run("a", 50, 7), run("b", 50, 8), run("c", 50, 9)]), /holds as defined/);
});

test("an invalid run is shown but does not count; all-write runs do not count towards the claim", () => {
  const runs = [
    run("a", 50, 7),
    run("b", 50, 8),
    run("c", 50, 9),
    run("d", 50, 400, "invalid"),
    run("e", 50, 900, "valid", { share: 1 }),
  ];
  const last = verdictOf(runs);
  assert.match(last, /holds as defined/);
  assert.match(renderTable(runs), /\| invalid \|/);
});

test("goal 2 is supported only by clean all-write runs of at least 50 editors", () => {
  const without = base.filter((r) => r.parameters.writerShare !== 1);
  assert.match(renderText(without), /not supported with every editor typing/);
  assert.match(renderText(base), /supported with every editor typing, up to 50 editors/);
  const failing = base.map((r) =>
    r.label === "allwrite-50-run3"
      ? { ...r, verdict: { status: "failed", invalid: [], failed: ["x"] } }
      : r,
  );
  assert.match(renderText(failing), /not supported with every editor typing/);
});

test("an unclean run is named in the text", () => {
  const failing = base.map((r) =>
    r.label === "50-run1"
      ? { ...r, verdict: { status: "failed", invalid: [], failed: ["2 disconnects"] } }
      : r,
  );
  assert.match(renderText(failing), /Not every counted run was clean/);
});

test("the table shows the slowest delivery of every run, and the text names the slowest of all", () => {
  const runs = [
    run("50-run1", 50, 7, "valid", { max: 12.34 }),
    run("50-run2", 50, 8, "valid", { max: 99.96 }),
    run("50-run3", 50, 9, "valid", { max: 40 }),
    run("allwrite-50-run1", 50, 11, "valid", { share: 1, max: 141.49 }),
    run("50-run9", 50, 9, "invalid", { max: 900 }),
  ];
  const table = renderTable(runs);
  assert.match(table, /Slowest delivery, max \(ms\)/);
  for (const shown of ["12.3", "100.0", "40.0", "141.5", "900.0"]) {
    assert.ok(table.includes(`| ${shown} |`), shown);
  }
  const tail = renderText(runs)
    .split("\n")
    .find((line) => line.startsWith("**The tail.**"));
  assert.ok(tail, "the text has a tail paragraph");
  // The slowest of the counted runs; the invalid run is shown in the table but not counted.
  assert.match(tail, /took 141\.5 ms \(`allwrite-50-run1`, all-write, 50 editors\)/);
  assert.match(tail, /p99 was 20\.5 ms/);
  assert.match(tail, /generator processes was 7\.8 ms/);
  // A changed maximum in a results file makes an unchanged README fail.
  const changed = runs.map((r) =>
    r.label === "50-run2" ? { ...r, latencyMs: { ...r.latencyMs, max: 98 } } : r,
  );
  const good = withBlocks("# T\n\n## Performance\n\nSee the protocol.\n", runs);
  assert.deepEqual(checkReadme(good, runs, DOCS), []);
  assert.ok(checkReadme(good, changed, DOCS).length > 0);
});

test("the text derives how many runs preceded the all-write scenario instead of naming a number", () => {
  const four = [
    run("50-run1", 50, 7),
    run("50-run2", 50, 8),
    run("50-run3", 50, 9),
    run("100-run1", 100, 9),
    run("allwrite-50-run1", 50, 11, "valid", { share: 1 }),
  ];
  assert.match(
    renderText(four),
    /added after the 4 one-in-five runs, because in them only one editor in 5 wrote/,
  );
  assert.match(renderText(base), /added after the 4 one-in-five runs/);
  const text = renderText([...four, run("200-run1", 200, 12)]);
  assert.match(text, /added after the 5 one-in-five runs/);
  assert.doesNotMatch(text, /nine|review/i);
});

test("it says plainly that every editor typing was not measured above the all-write sizes", () => {
  const withLarger = [...base, run("200-run1", 200, 12)];
  assert.match(
    renderText(withLarger),
    /Every editor typing was not measured above 50 editors: the one-in-five runs go up to 200 editors, of whom 40 typed\./,
  );
  // With nothing larger than the all-write runs, there is nothing to say.
  assert.doesNotMatch(
    renderText(base.filter((r) => r.parameters.editors <= 50)),
    /was not measured above/,
  );
});

test("it says which instrument measured the generator lag, run by run", () => {
  const mixed = [
    run("50-run1", 50, 7),
    run("50-run2", 50, 8),
    run("50-run3", 50, 9),
    run("allwrite-50-run1", 50, 11, "valid", { share: 1, meter: true }),
  ];
  assert.match(
    renderTable(mixed),
    /mixes two instruments: Node's event-loop histogram for 3 runs and the timer meter of `apps\/collab\/bench\/lag\.ts` for 1 run \(/,
  );
  assert.match(renderTable(base), /comes from Node's event-loop histogram for all 7 runs/);
  assert.match(
    renderTable(base.map((r) => run(r.label, r.parameters.editors, 7, "valid", { meter: true }))),
    /comes from the timer meter of `apps\/collab\/bench\/lag\.ts` for all 7 runs/,
  );
});

test("goal 2's minimum size is a constant of its own, and the text is built from it", () => {
  assert.equal(typeof GOAL_TWO_MIN_EDITORS, "number");
  assert.match(
    renderText(base),
    new RegExp(`Goal 2 \\(${GOAL_TWO_MIN_EDITORS} or more editors on one document at once`),
  );
});

/** A network run: a loopback run with the fields Addendum 7 adds. */
const net = (label, editors, p95, status = "valid", { share = 0.2, ping = 0.5, steal = 0 } = {}) =>
  run(label, editors, p95, status, {
    share,
    meter: true,
    extra: {
      machine: { cpu: "Xeon 8168", cores: 4, ramGiB: 8, platform: "Linux 6.8.0 x64" },
      services: { postgres: "17.12 (Ubuntu 17.12-1.pgdg24.04+1)", redis: "8.12.0" },
      serverMachine: {
        commit: "a".repeat(40),
        dirty: false,
        nodeVersion: "v25.6.1",
        machine: { cpu: "Xeon 8358", cores: 4, ramGiB: 8, platform: "Linux 6.8.0 x64" },
      },
      network: {
        pingBeforeRun: {
          transmitted: 20,
          received: 20,
          minMs: 0.3,
          avgMs: ping,
          maxMs: 2,
          mdevMs: 0.1,
        },
        cpuInWindow: {
          machine: { busyPercent: 40, stealPercent: steal },
          serverMachine: { busyPercent: 20, stealPercent: 0 },
        },
      },
    },
  });
const networkRuns = [
  net("net-50-run1", 50, 8.25),
  net("net-50-run2", 50, 8.5, "valid", { ping: 0.61 }),
  net("net-50-run3", 50, 9.75, "valid", { ping: 0.7, steal: 0.25 }),
  net("net-allwrite-50-run1", 50, 14, "valid", { share: 1 }),
];
const readmeWithNetwork = () =>
  withBlocks("# T\n\n## Performance\n\nSee the protocol.\n", base, networkRuns);

test("a README made from the loopback and the network results passes", () => {
  assert.deepEqual(checkReadme(readmeWithNetwork(), base, DOCS, networkRuns), []);
});

test("without network results no network block is needed; with them it is", () => {
  assert.deepEqual(checkReadme(readme(), base, DOCS, []), []);
  const problems = checkReadme(readme(), base, DOCS, networkRuns);
  assert.ok(problems.some((p) => p.includes(NETWORK_START)));
});

test("the network text puts each size's median p95 next to loopback's", () => {
  const text = renderNetwork(networkRuns, base);
  assert.match(text, /one-in-five: 50 editors 8\.5 ms \(loopback 8\.1 ms\)/);
  assert.match(text, /all-write: 50 editors 14\.0 ms \(loopback 12\.0 ms\)/);
  assert.match(
    text,
    // Four pings: the median is the mean of the middle two, 0.50 and 0.61.
    /round trip between the machines, the median of the runs' mean ping, was 0\.55 ms/,
  );
  assert.match(text, /Xeon 8358, 4 cores and 8 GB of RAM/);
  assert.match(text, /Xeon 8168, 4 cores and 8 GB of RAM/);
  assert.match(text, /PostgreSQL 17\.12 and Redis 8\.12\.0/);
  assert.match(text, /highest p95 of any counted run across the network was 14\.0 ms/);
  assert.match(text, /at most 0\.25% of either machine's CPU time/);
  assert.match(
    text,
    /\| `net-50-run2\.json` \| one-in-five \| 50 \(10 typing\) \| 2\.0 \| 8\.5 \|/,
  );
  assert.match(text, /\| 0\.61 \|/);
});

test("mutation: a changed network cell, median or ping fails; so does a changed network file", () => {
  const good = readmeWithNetwork();
  for (const [from, to] of [
    ["| 8.5 ", "| 8.4 "],
    ["50 editors 8.5 ms (loopback", "50 editors 8.6 ms (loopback"],
    ["was 0.55 ms", "was 0.16 ms"],
    ["(loopback 8.1 ms)", "(loopback 8.2 ms)"],
  ]) {
    assert.ok(good.includes(from), from);
    assert.ok(checkReadme(good.replace(from, to), base, DOCS, networkRuns).length > 0, from);
  }
  const changed = networkRuns.map((r) =>
    // 8.25 prints as 8.3 at one decimal; 8.4 prints differently.
    r.label === "net-50-run1" ? { ...r, latencyMs: { ...r.latencyMs, p95: 8.4 } } : r,
  );
  assert.ok(checkReadme(good, base, DOCS, changed).length > 0);
});

test("the network text puts the server's CPU next to loopback's, size by size", () => {
  const busier = networkRuns.map((r) =>
    r.parameters.writerShare === 1
      ? r
      : { ...r, server: { ...r.server, cpuPercentOfOneCore: { windowMean: 61.4 } } },
  );
  assert.match(
    renderNetwork(busier, base),
    /Median server CPU over the counted runs, as a percentage of one core, across the network and on loopback: one-in-five: 50 editors 61% \(loopback 48%\); all-write: 50 editors 48% \(loopback 48%\)\./,
  );
});

test("with no counted network run the text still renders, and says so", () => {
  const invalid = [net("net-50-run1", 50, 300, "invalid"), net("net-50-run2", 50, 300, "invalid")];
  const text = renderNetwork(invalid, base);
  assert.match(text, /50 editors no counted run/);
  assert.match(text, /the median of the runs' mean ping, was 0\.50 ms/);
});

test("a size with no counted run says why: every run invalid, the processes tried, the generator machine", () => {
  const lagged = (label, processes, busy) => {
    const r = net(label, 200, 3000, "invalid");
    return {
      ...r,
      parameters: { ...r.parameters, generatorProcesses: processes },
      network: {
        ...r.network,
        cpuInWindow: { ...r.network.cpuInWindow, machine: { busyPercent: busy, stealPercent: 0 } },
      },
      verdict: {
        status: "invalid",
        invalid: ["generator event-loop delay p99 204.19 ms is above 10.00 ms"],
        failed: [],
      },
    };
  };
  const failing = lagged("net-200-run3", 8, 94);
  failing.verdict.failed = ["20 server warnings or errors", "7 deliveries missing after the drain"];
  const runs = [
    ...networkRuns,
    lagged("net-200-run1", 5, 93.2),
    lagged("net-200-run2", 6, 95.71),
    failing,
  ];
  const text = renderNetwork(runs, base);
  assert.match(text, /200 editors no counted run/);
  assert.match(
    text,
    /At 200 editors \(one-in-five\) no run counted: all 3 were invalid because the generator lagged, with 5 to 8 generator processes, and the generator machine was up to 95\.7% busy in their windows\./,
  );
  // Failure reasons recorded in invalid runs are named, not hidden.
  assert.match(
    text,
    /Of these, 1 also recorded failures: `net-200-run3\.json` \(20 server warnings or errors; 7 deliveries missing after the drain\)\./,
  );
  assert.doesNotMatch(text, /At 50 editors/);
  // Without failures in the invalid runs, nothing is added.
  assert.doesNotMatch(
    renderNetwork([...networkRuns, lagged("net-200-run1", 5, 90)], base),
    /Of these/,
  );
});

test("an unclean network run is named, and an invalid one does not count", () => {
  const runs = [
    ...networkRuns,
    net("net-50-run4", 50, 300, "invalid"),
    {
      ...net("net-100-run1", 100, 9),
      verdict: { status: "failed", invalid: [], failed: ["1 disconnects during the run"] },
    },
  ];
  const text = renderNetwork(runs, base);
  assert.match(
    text,
    /Not every counted run was clean: `net-100-run1` \(1 disconnects during the run\)/,
  );
  assert.match(text, /highest p95 of any counted run across the network was 14\.0 ms/);
  assert.match(text, /\| `net-50-run4\.json` \|.*\| invalid \|/);
});

test("the setup names what Redis does, not an adapter", () => {
  const text = renderText(base);
  assert.match(text, /Redis on \(relay, connection counters, membership channel\)/);
  assert.doesNotMatch(text, /adapter/i);
});

/** WAN runs (addendum 8): network runs with a cross-region round trip. */
const wanRuns = [
  net("wan-50-run1", 50, 78.25, "valid", { ping: 66.4 }),
  net("wan-50-run2", 50, 79.5, "valid", { ping: 66.7 }),
  net("wan-50-run3", 50, 80.75, "valid", { ping: 66.5 }),
];
const readmeWithAll = () =>
  withBlocks("# T\n\n## Performance\n\nSee the protocol.\n", base, networkRuns, wanRuns);

test("a README made from the loopback, network and WAN results passes", () => {
  assert.deepEqual(checkReadme(readmeWithAll(), base, DOCS, networkRuns, wanRuns), []);
});

test("without WAN results no WAN block is needed; with them it is, and a stale one fails", () => {
  assert.deepEqual(checkReadme(readmeWithNetwork(), base, DOCS, networkRuns, []), []);
  const missing = checkReadme(readmeWithNetwork(), base, DOCS, networkRuns, wanRuns);
  assert.ok(missing.some((p) => p.includes(WAN_START)));
  const stale = checkReadme(readmeWithAll(), base, DOCS, networkRuns, []);
  assert.ok(stale.some((p) => p.includes(WAN_START)));
});

test("the WAN block names its own setting and addendum, and the round trip next to the latencies", () => {
  const text = renderNetwork(wanRuns, base, SETTINGS.wan);
  assert.match(text, /^\*\*Coast to coast, over the public internet\.\*\*/);
  assert.match(text, /\[addendum 8\]\(benchmarks\.md#addendum-8-/);
  assert.doesNotMatch(text, /one data center/);
  assert.match(text, /the median of the runs' mean ping, was 66\.50 ms/);
  assert.match(text, /one-in-five: 50 editors 79\.5 ms \(loopback 8\.1 ms\)/);
  assert.match(
    text,
    /\| `wan-50-run2\.json` \| one-in-five \| 50 \(10 typing\) \| 2\.0 \| 79\.5 \| 20\.5 \|.*\| 66\.70 \|/,
  );
  // The network block keeps its own wording.
  assert.match(
    renderNetwork(networkRuns, base),
    /^\*\*Across a real network\.\*\*.*one data center/,
  );
});

test("mutation: a changed WAN cell or WAN file fails, and the network block is checked apart", () => {
  const good = readmeWithAll();
  assert.ok(good.includes("| 79.5 "));
  assert.ok(
    checkReadme(good.replace("| 79.5 ", "| 79.4 "), base, DOCS, networkRuns, wanRuns).length > 0,
  );
  const changed = wanRuns.map((r) =>
    r.label === "wan-50-run1"
      ? {
          ...r,
          network: { ...r.network, pingBeforeRun: { ...r.network.pingBeforeRun, avgMs: 70 } },
        }
      : r,
  );
  assert.ok(checkReadme(good, base, DOCS, networkRuns, changed).length > 0);
  // Swapping the two sets is caught: each block is generated from its own folder.
  assert.ok(checkReadme(good, base, DOCS, wanRuns, networkRuns).length > 0);
});

/** Runs with the clients on several machines (addendum 9). */
const multi = (
  label,
  editors,
  p95,
  status = "valid",
  {
    share = 0.2,
    busy = [21.2, 16, 20.5],
    pings = [0.47, 0.31, 0.48],
    processes = 9,
    failed = [],
  } = {},
) => {
  const r = net(label, editors, p95, status, { share });
  return {
    ...r,
    parameters: { ...r.parameters, generatorProcesses: processes, generatorMachines: pings.length },
    generatorMachines: pings.map((avgMs, m) => ({
      shell: m === 0 ? "this machine" : "ssh",
      machine: { cpu: "Xeon 8168", cores: 4, ramGiB: 8, platform: "Linux 6.8.0 x64" },
      pingBeforeRun: { ...r.network.pingBeforeRun, avgMs },
    })),
    network: {
      ...r.network,
      cpuInWindow: {
        ...r.network.cpuInWindow,
        generatorMachines: busy.map((busyPercent) => ({ busyPercent, stealPercent: 0.02 })),
      },
    },
    verdict: {
      status,
      invalid:
        status === "invalid" ? ["generator event-loop delay p99 36.59 ms is above 10.00 ms"] : [],
      failed,
    },
  };
};
const multiRuns = [
  multi("mnet-200-run1", 200, 14971.4, "failed", { failed: ["2091 server warnings or errors"] }),
  multi("mnet-200-run2", 200, 14084.1, "invalid", { busy: [24.1, 17.5, 23] }),
  multi("mnet-allwrite-100-run1", 100, 17534.1, "invalid", { share: 1, busy: [31.9, 21.7, 26.9] }),
  multi("mnet-allwrite-100-run2", 100, 17280.3, "invalid", { share: 1, processes: 24 }),
];
const readmeWithMulti = () =>
  withBlocks("# T\n\n## Performance\n\nSee the protocol.\n", base, networkRuns, wanRuns, multiRuns);

test("a README made from every set, the runs on several generator machines included, passes", () => {
  assert.deepEqual(
    checkReadme(readmeWithMulti(), base, DOCS, networkRuns, wanRuns, multiRuns, []),
    [],
  );
  const missing = checkReadme(readmeWithAll(), base, DOCS, networkRuns, wanRuns, multiRuns, []);
  assert.ok(missing.some((p) => p.includes(NETWORK_MULTI_START)));
  const stale = checkReadme(readmeWithMulti(), base, DOCS, networkRuns, wanRuns, [], []);
  assert.ok(stale.some((p) => p.includes(NETWORK_MULTI_START)));
  assert.ok(!readmeWithMulti().includes(WAN_MULTI_START));
});

test("the several-machine text names the generator machines, the one-clock sample and every machine's round trip", () => {
  const text = renderNetwork(multiRuns, base, SETTINGS.networkMulti);
  assert.match(text, /\[addendum 9\]\(benchmarks\.md#addendum-9-/);
  assert.match(
    text,
    /the clients spread over 3 machines \(each Xeon 8168, 4 cores and 8 GB of RAM\)/,
  );
  assert.match(text, /only the pairs whose writer and receiver are on the same machine are timed/);
  assert.match(text, /median of the generator machines' mean pings, was 0\.47 ms/);
  assert.match(
    text,
    /\| `mnet-200-run1\.json` \| one-in-five \| 200 \(40 typing\) \|.*\| 0\.47 \/ 0\.31 \/ 0\.48 \| 0\.9 \| 21\.2 \| failed \|/,
  );
  // A size whose runs all lagged names the busiest generator machine, not the first one.
  assert.match(
    text,
    /At 100 editors \(all-write\) no run counted: all 2 were invalid because the generator lagged, with 9 to 24 generator processes, and the busiest generator machine was up to 31\.9% busy in their windows\./,
  );
  // The counted runs, failed ones included, give the median and the highest p95.
  assert.match(text, /one-in-five: 200 editors 14971\.4 ms \(not measured on loopback\)/);
  assert.match(
    text,
    /Not every counted run was clean: `mnet-200-run1` \(2091 server warnings or errors\)/,
  );
  assert.match(text, /of any machine's CPU time/);
});

test("mutation: a changed busiest-machine cell or ping in the several-machine block fails", () => {
  const good = readmeWithMulti();
  for (const [from, to] of [
    ["| 21.2 | failed |", "| 12.2 | failed |"],
    ["0.47 / 0.31 / 0.48", "0.47 / 0.13 / 0.48"],
  ]) {
    assert.ok(good.includes(from), from);
    assert.ok(
      checkReadme(good.replace(from, to), base, DOCS, networkRuns, wanRuns, multiRuns, []).length >
        0,
      from,
    );
  }
});

test("the median of an even number of counted runs is the mean of the middle two", () => {
  const runs = [
    multi("mnet-200-run1", 200, 14000.5, "failed"),
    multi("mnet-200-run8", 200, 10000.5, "failed"),
  ];
  const text = renderNetwork(runs, base, SETTINGS.networkMulti);
  assert.match(text, /one-in-five: 200 editors 12000\.5 ms/);
  assert.match(text, /highest p95 of any counted run across the network was 14000\.5 ms/);
  // An odd number keeps the middle value.
  assert.match(renderNetwork(networkRuns, base), /one-in-five: 50 editors 8\.5 ms/);
});

test("generator machines of different processors are named as kinds, not as machines", () => {
  const mixed = multiRuns.map((r, i) =>
    i === 0
      ? {
          ...r,
          generatorMachines: r.generatorMachines.map((g, m) =>
            m === 1 ? { ...g, machine: { ...g.machine, cpu: "Xeon 8358" } } : g,
          ),
        }
      : r,
  );
  assert.match(
    renderNetwork(mixed, base, SETTINGS.networkMulti),
    /the clients spread over 3 machines \(of these kinds: Xeon 8168, 4 cores and 8 GB of RAM; Xeon 8358, 4 cores and 8 GB of RAM\)/,
  );
});

test("the full blocks link to the protocol relative to docs/, where they live", () => {
  const page = readmeWithMulti();
  assert.ok(!page.includes("](docs/"), "a link still starts with docs/");
  assert.match(page, /\[benchmarks\.md\]\(benchmarks\.md\)/);
  assert.match(page, /\[addendum 7\]\(benchmarks\.md#addendum-7-/);
});

/** The README's summary: one row per size, one column per placement. */
test("the summary gives each size's median p95 by placement, with the several-machine runs merged in", () => {
  const text = renderSummary(base, networkRuns, wanRuns, multiRuns, []);
  assert.match(text, /\| Editors \| Loopback \| One data center \| Coast to coast \|/);
  assert.match(text, /\| 50 \(10 typing\) \| 8\.1 ms \| 8\.5 ms \| 79\.5 ms \|/);
  assert.match(text, /\| 100 \(20 typing\) \| 30\.0 ms \| not run \| not run \|/);
  assert.match(text, /\| 200 \(40 typing\) \| not run \| 1 of 1 failed \| not run \|/);
  assert.match(text, /\| 50 \(50 typing\) \| 12\.0 ms \| 14\.0 ms \| not run \|/);
  assert.match(text, /\| 100 \(100 typing\) \| not run \| no valid run \| not run \|/);
  // One-in-five rows come before all-write rows, each by size.
  assert.ok(text.indexOf("| 200 (40 typing)") < text.indexOf("| 50 (50 typing)"));
});

test("the summary names the machines and the round trips, as ranges when the sets differ", () => {
  const text = renderSummary(base, networkRuns, wanRuns, multiRuns, []);
  assert.match(text, /Loopback: one Apple M2 machine with 8 cores and 16 GB of RAM\./);
  assert.match(
    text,
    /the server, PostgreSQL and Redis run on a machine with 4 cores and 8 GB of RAM and the clients on 1 or 3 other machines/,
  );
  // Each set's median ping, as its own block gives it: network 0.55 (0.5, 0.5, 0.61, 0.7),
  // network-multi 0.47 (0.31, 0.47 and 0.48 from each run).
  assert.match(renderNetwork(networkRuns, base), /mean ping, was 0\.55 ms/);
  assert.match(
    text,
    /the round trip is 0\.47 to 0\.55 ms in one data center and 66\.50 ms coast to coast\./,
  );
});

test("the summary says how busy the server was with the clients on several machines", () => {
  const busy = multiRuns.map((r, i) => ({
    ...r,
    server: { ...r.server, cpuPercentOfOneCore: { windowMean: 104.2 + i } },
  }));
  const text = renderSummary(base, networkRuns, wanRuns, busy, []);
  assert.match(
    text,
    /With the clients on 3 machines, the server process used 104% to 107% of one core in every run at 200 editors \(40 typing\) and 100 editors \(100 typing\), and none of the 1 counted runs was clean\./,
  );
  assert.doesNotMatch(renderSummary(base, networkRuns, wanRuns, [], []), /With the clients on/);
});

const readmeWithSummary = () =>
  withSummary(
    "# T\n\n## Performance\n\nSync latency, by placement.\n\n## License\n\nMIT 2026\n",
    base,
    networkRuns,
    wanRuns,
    multiRuns,
    [],
  );

test("a README with the summary made from the results passes; a changed cell or file fails", () => {
  const good = readmeWithSummary();
  assert.ok(good.includes(SUMMARY_START) && good.includes(SUMMARY_END));
  assert.deepEqual(checkSummary(good, base, networkRuns, wanRuns, multiRuns, []), []);
  assert.ok(good.includes("| 8.5 ms |"));
  assert.ok(
    checkSummary(
      good.replace("| 8.5 ms |", "| 7.5 ms |"),
      base,
      networkRuns,
      wanRuns,
      multiRuns,
      [],
    ).length > 0,
  );
  const changed = networkRuns.map((r) =>
    r.label === "net-50-run2" ? { ...r, latencyMs: { ...r.latencyMs, p95: 9 } } : r,
  );
  assert.ok(checkSummary(good, base, changed, wanRuns, multiRuns, []).length > 0);
});

test("the README needs the summary block, and its hand-written text has no number", () => {
  const missing = checkSummary("# T\n\n## Performance\n\ntext\n", base, networkRuns, wanRuns);
  assert.ok(missing.some((p) => p.includes(SUMMARY_START)));
  const good = readmeWithSummary();
  for (const line of ["Sync latency, 3 runs.", "Sync latency, by three placements."]) {
    const bad = good.replace("Sync latency, by placement.", line);
    assert.ok(checkSummary(bad, base, networkRuns, wanRuns, multiRuns, []).length > 0, line);
  }
});
