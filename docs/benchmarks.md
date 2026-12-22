# Benchmarks

This page defines what the README's Performance numbers mean, how they are measured and when a measurement is thrown away. The protocol below was committed before the first measured run. If it has to change after numbers have been seen, the change is recorded in [Changes to the protocol](#changes-to-the-protocol) with its reason, and the earlier results stay in the repository.

Where this page says the README's Performance section, its table or its blocks, they are now in [results.md](results.md#performance); the README keeps a summary generated from the same files.

## The claim

> Sync latency under 100 ms.

means: **with 50 editors on one document on local loopback, the 95th percentile of the sync latency is below 100 ms.**

- **One sample** is one edit as seen by one other editor: the time from the moment the writing client has applied its change to its own `Y.Doc` and is about to send it, to the moment the receiving client has received it and applied it to its own `Y.Doc`. An edit seen by 49 other editors gives 49 samples.
- **The statistic** is the 95th percentile (nearest rank: the value at rank `ceil(0.95 n)` of the sorted samples) of all the samples of a run.
- **The claim holds** if at least three valid runs at 50 editors were made and the p95 of every one of them is below 100 ms. Not the median of the runs: all of them.
- A failed run at 50 editors (see [An invalid run, and a failed one](#an-invalid-run-and-a-failed-one)) counts as one of the three, and a claim with a failed run is not supported as measured.
- The p50 and p99, and the same numbers at 100 and 200 editors, are reported too. They are not part of the claim.
- **Loopback** means the clients and the server run on one machine and talk over `127.0.0.1`. No network latency is included. The number is the cost of the server and the protocol, not of anyone's connection.

The second goal ("50 or more people editing one document at once, with live cursors and presence") is supported by the same runs: they have 50, 100 and 200 editors connected to one document, with cursors and presence on, and the run is valid only if every one of them stayed connected, was never refused and ended with the same document.

## Protocol

### What is under test

- **The real server**, started as a separate process for every run, with a new document and new users: `NODE_ENV=production node --import tsx src/main.ts` in `apps/collab`. This is what `npm run start -w apps/collab` runs, without the wrapper processes, so that the process whose memory and CPU are recorded is the server itself. The collab server has no compile step in this repository (`tsx` runs the TypeScript, and the Lighthouse job in CI starts it the same way), so "production build" here means production mode of the code as it ships.
- **Redis on** (`REDIS_URL` set: the relay between instances, the connection counters and the membership channel are live, with one instance), **PostgreSQL persistence on** (every accepted update is appended to the log and the log is compacted into snapshots, with the default `COLLAB_COMPACT_EVERY_UPDATES` of 200 and `COLLAB_COMPACT_AFTER_MS` of 30 seconds).
- **Default limits.** No `COLLAB_*` variable is passed to the server, so every limit has its default (see the README). If a default limit disconnects or refuses part of the load, that is a finding and is reported as such; no limit is raised silently. The load was designed to fit under the defaults: every editor is a different user (the per-user limits are 8 sockets and 1 handshake per second), and a writer sends about 6 messages and a few hundred bytes per second against 100 messages and 256 KiB per second per socket.
- One server instance, one document, one process for PostgreSQL 17 and one for Redis, all on the same machine, started before the run and left alone.

### The editors

A load-generator editor is a `Y.Doc` and a y-protocols `Awareness`, built from `yjs` and `socket.io-client`, speaking the server's real protocol: a signed collaboration token in the handshake, sync step 1 on connect, sync step 2 in answer to the server's step 1, one `sync` update per local change, and `awareness` updates. It is the same message flow as the browser editor's provider (`apps/web/lib/collab/provider.ts`) and as the test client in `apps/collab/test/support.ts`; it has no editor view.

| Parameter               | Value                                                                                                                                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Editors per run         | 50, 100 and 200, all with the role `editor` (one of them is the owner)                                                                                                                               |
| Writers                 | 20% of the editors (every fifth one): 10, 20 and 40. The others only read                                                                                                                            |
| Typing rate of a writer | 3 edits per second on average, one character per edit. The time to the next edit is uniform between 0.5 and 1.5 times 333 ms. A writer types without pause for the whole run, which is a fast typist |
| Where a writer types    | At its own cursor, which starts at a random place in the text and moves forward with every character                                                                                                 |
| Awareness of a writer   | Its cursor (a Yjs relative position, as the editor sends) is updated with every character                                                                                                            |
| Awareness of a reader   | Its cursor moves to a random place every 5 seconds on average (uniform between 2.5 and 7.5)                                                                                                          |
| Awareness of everyone   | A name and a colour at connect, and the 15-second renewal that `y-protocols` runs by itself                                                                                                          |
| Total edit rate         | 30, 60 and 120 edits per second, each delivered to 49, 99 and 199 other editors                                                                                                                      |
| Warm-up                 | 10 seconds with everything switched on, not sampled                                                                                                                                                  |
| Measured window         | 60 seconds. A sample counts if its edit was sent inside the window                                                                                                                                   |
| Drain                   | 5 seconds after the window, during which the writers have stopped and the editors keep receiving. Whatever has not arrived after the drain is counted as missing                                     |
| Runs per size           | 3 valid runs, made in rounds (50, 100, 200, 50, 100, 200, 50, 100, 200), each with a fresh server, document and users                                                                                |
| Connecting              | 10 editors at a time, 50 ms apart. A run starts when every editor has received the server's state                                                                                                    |

The document starts empty and grows by at most about 8,400 characters in a run (200 editors, warm-up included), so these runs measure a small document. A large document is not measured.

### The load generator

The editors are spread over several processes, at most 40 editors per process (50 editors: 2 processes, 100: 3, 200: 5), with the writers spread evenly. Every process records the delay of its own event loop (`monitorEventLoopDelay`, 5 ms resolution, with the resolution subtracted; about a millisecond of timer slop is left in, so the figure slightly overstates the lag) and its CPU use during the measured window.

**Clocks.** The processes timestamp with `performance.timeOrigin + performance.now()`, which is wall-clock time with sub-millisecond resolution and is the same clock in every process of the machine. A negative latency would show a disagreement and makes the run invalid.

**Matching an edit to its receipt.** Every editor has a fixed Yjs client id. A writer's edit is identified by the writer's client id and its Yjs clock after the edit. A receiver looks at each remote transaction (`afterTransaction`, origin the server) and records, for every client whose clock advanced, the client id, the new clock and the time. The orchestrator joins the two logs after the run. This adds no data to the document and no work to the wire.

### What is recorded

The server's resident memory and cumulative CPU time are read with `ps` once a second. The results give, for the measured window, the highest resident memory, the resident memory at the end, the mean CPU use as a percentage of one core, and the highest one-second CPU use. The load average (1, 5 and 15 minutes) is read when the run starts.

Each run writes one JSON file in `apps/collab/bench/results/` with the commit, whether the working tree was dirty (anything outside the results folder that differs from the commit), the Node version, the machine (`sysctl -n machdep.cpu.brand_string`, core count, RAM), the load average, every parameter above, the latency summary and histogram, the delivery counts, the server's memory and CPU, each generator process's event-loop delay and CPU, the integrity counts and the verdict. Paths in the files are relative to the repository root.

### A quiet machine

Before a measured run the machine must be quiet: the second sample of `top -l 2` shows at least 70% idle CPU and no process busier than 20% of a core. The orchestrator checks this itself, waits and checks again every 15 seconds for up to 20 minutes, and records what it saw; if the machine is not quiet by then the run does not start. Two measured runs never overlap. The check is made after the previous run has been cleaned up, immediately before the new run starts.

### An invalid run, and a failed one

A run is **invalid** when it says nothing about the server. It is kept in the results folder, marked, and made again (it does not count towards the three):

- a generator process's event-loop delay, 99th percentile over the measured window, is above the smaller of 10 ms and the run's own p95 latency ("the generator lags more than the latency it measures");
- the machine was not quiet at the start;
- any latency is negative (the clocks disagree).

If a run is invalid because of the generator's lag, it is repeated with one more generator process (at most 8). This is part of the validity rule and not a tuning of the load: the load and the server are the same. If a size cannot be measured validly with 8 generator processes, the size is reported as not measurable and the numbers of its invalid runs are shown marked invalid.

A run is **failed** when the server is the reason it is not clean. A failed run is a result. It is reported, it counts as one of the three runs of its size, and it is not repeated to find a better one:

- an editor was disconnected during the run, was refused at the handshake or received a `rejected` notice;
- the server logged a warning or an error during the run;
- a delivery is missing after the drain, was delivered twice, or matches no send;
- an editor ended with a different document from the others, or the database does not hold the document the editors ended with (read back from the snapshot and the log).

A run that is both invalid and failed is invalid. Its failure reasons are kept in the file.

### Not measured

- Browsers: no rendering, no TipTap, no ProseMirror. The latency is to the receiving `Y.Doc`, not to the pixel.
- Any network: no WAN, TLS, proxy or load balancer, and no Wi-Fi.
- More than one server instance (the Redis relay between instances), and more than one document at the same time.
- A large or old document: the log is short and the snapshot small.
- Viewers (read-only sockets). All editors are editors.
- Server event-loop lag, and the CPU and memory of Redis and PostgreSQL. Only the server process is sampled.
- Long runs: each is 70 seconds of editing plus the drain.
- Reconnection storms. The editors do not reconnect during a run; a disconnect fails the run.

### How the harness was checked

The statistics (percentile, join of sends and receipts, validity rules, `ps` and `top` parsing) have unit tests (`apps/collab/test/bench-*.test.ts`). The harness was exercised before this page was committed with unmeasured smoke runs of 10 editors (8 seconds) and 50 editors (15 seconds), whose output was thrown away; they found a bug in the event-loop figure (Node reports the timer interval as part of the delay, hence the subtraction above). They were made after the parameters above had been chosen, and none of the parameters was changed because of them.

## Reproducing

```sh
createdb collabdocs_bench
export DATABASE_URL=postgresql://you@localhost:5432/collabdocs_bench
npm run db:deploy
redis-server --port 6397 --save '' --appendonly no &
export REDIS_URL=redis://localhost:6397

cd apps/collab
node --import tsx bench/run.ts --editors 50 --label 50-run1    # writes bench/results/50-run1.json
node --import tsx bench/run.ts --editors 50 --writer-share 1 --label allwrite-50-run1   # every editor types
```

`bench/run.ts` takes `--editors` and `--label`; every protocol value above is its default. It creates the document and the users, starts the server, runs, writes the file and removes what it created. `--skip-quiet-check` exists for trying the harness out; a result written with it is always marked invalid.

### Across a network (Addendum 7)

Two Ubuntu 24.04 machines on one private network, both with a clone of this repository at the same commit in `/root/collabdocs`:

```sh
# server machine, as root: Node, PostgreSQL, Redis, the schema; writes /root/bench-urls.env
bash /root/collabdocs/apps/collab/bench/network/setup-server.sh <server private address>
# generator machine, as root: Node and the dependencies; prints a public key
bash /root/collabdocs/apps/collab/bench/network/setup-generator.sh
```

Put the printed key in the server machine's `/root/.ssh/authorized_keys` and copy `/root/bench-urls.env` from the server machine to the generator machine (it holds the database and Redis passwords; copy it without printing it). Then, on the generator machine:

```sh
cd /root/collabdocs/apps/collab
set -a; . /root/bench-urls.env; set +a
# One SSH connection for the whole series, so that the commands of a run do not each
# open a connection on the generator machine (two of them read the CPU at the window's edges).
ssh -fNM -o ControlPath=/root/.ssh/cm-%C -o ControlPersist=yes root@<server private address>
node --import tsx bench/run.ts --editors 50 --label net-50-run1 \
  --server-shell "ssh -o BatchMode=yes -o ControlMaster=auto -o ControlPath=/root/.ssh/cm-%C root@<server private address>" \
  --server-address <server private address> --server-repo /root/collabdocs
```

The file is written to `apps/collab/bench/results/network/net-50-run1.json`.

### Across the public internet (Addendum 8)

The same two scripts, with the machines in two regions. On the server machine, also open the collab port to the generator machine:

```sh
bash /root/collabdocs/apps/collab/bench/network/open-collab-port.sh <generator public address>
```

Copy the server machine's `/root/bench-urls-loopback.env` to the generator machine's `/root/bench-urls.env`, and open the SSH connection with a tunnel to PostgreSQL and Redis before the runs:

```sh
ssh -fNM -o ControlPath=/root/.ssh/cm-%C -o ControlPersist=yes \
  -L 127.0.0.1:5432:127.0.0.1:5432 -L 127.0.0.1:6379:127.0.0.1:6379 root@<server public address>
node --import tsx bench/run.ts --editors 50 --label wan-50-run1 \
  --server-shell "ssh -o BatchMode=yes -o ControlMaster=auto -o ControlPath=/root/.ssh/cm-%C root@<server public address>" \
  --server-address <server public address> --server-repo /root/collabdocs \
  --out apps/collab/bench/results/wan/wan-50-run1.json
```

### With the clients on several machines (Addendum 9)

Set up every generator machine with `setup-generator.sh`. The first one runs the orchestrator: put the public key its setup printed in `/root/.ssh/authorized_keys` on the server machine and on the other generator machines. On the first generator machine, open one SSH connection to each of the others before the runs, and name each other generator machine with `--generator-shell`; the processes (`--workers`) are split into equal blocks, one per machine, this machine first:

```sh
for host in <server private address> <generator 2 private address> <generator 3 private address>; do
  ssh -fNM -o ControlPath=/root/.ssh/cm-%C -o ControlPersist=yes root@$host
done
ssh_to() { echo "ssh -o BatchMode=yes -o ControlMaster=auto -o ControlPath=/root/.ssh/cm-%C root@$1"; }
node --import tsx bench/run.ts --editors 200 --workers 9 --label mnet-200-run1 \
  --server-shell "$(ssh_to <server private address>)" \
  --server-address <server private address> --server-repo /root/collabdocs \
  --generator-shell "$(ssh_to <generator 2 private address>)" \
  --generator-shell "$(ssh_to <generator 3 private address>)" --generator-repo /root/collabdocs \
  --out apps/collab/bench/results/network-multi/mnet-200-run1.json
```

Coast to coast, the server is reached as in Addendum 8 (its public address, the tunnel on the first generator machine's connection to it, and `open-collab-port.sh` given the three generator machines' public addresses); the generator machines reach each other by their private addresses.

## Convergence test

`apps/collab/test/convergence.test.ts` is a fast-check property test against a real collab server. Three clients make random inserts, deletes and formatting changes (bold, on and off) on one `Y.Text` and insert and delete paragraphs in a `Y.XmlFragment`, hold their updates back and release them late, in random order and sometimes twice, apply what the server relays to them late and in random order, pause for random times, and go offline and come back through a new handshake. At the end they must all hold the same Yjs state as the database, the same text and the same formatting, and every token that was typed and not deleted must be in the text exactly once. It runs with `npm test` in about five seconds. A failure prints the seed and the run count; `FC_SEED=<seed> FC_RUNS=<runs> npx vitest run test/convergence.test.ts` repeats the same operations (the timing is real, so a failure that depends on timing may need a few tries).

## Changes to the protocol

The protocol above is unchanged for the nine runs it was written for (`50-run1` to `200-run3`, made from commit `8d8cecd`), and those results stay as they are. After they were published, two gaps were found, and the measurements below were added. Each entry says what was added, why, and what it applies to. Nothing here was chosen after seeing the numbers of the runs it applies to.

### Addendum 1: a scenario in which every editor writes

**Why.** In the nine runs only one editor in five types; at 50 editors, 10 type and 40 only read and move their cursor now and then. The second goal ("50 or more people editing one document at once, with live cursors and presence") was therefore only covered for 50 connected editors of whom 10 typed. This scenario measures it with everyone typing. It was added after the first results, prompted by that gap, and committed before its first run.

**What.** The same protocol with one difference: every editor is a writer (`--writer-share 1`). Per editor the rate is the same, 3 edits per second on average with the same jitter, and the cursor behaves as it does for the writers above (moves with every character). Sizes: 50 and 100 editors, 3 runs each, in rounds (50, 100, 50, 100, 50, 100), fresh server, document and users per run, default limits, same machine, same quiet-machine rule, same generator rule (at most 40 editors per process: 2 and 3 processes). The total edit rate is 150 and 300 edits per second, each delivered to 49 and 99 other editors. Results files are named `allwrite-<size>-run<k>.json` and carry `parameters.scenario: "all-write"`. Before this addendum was committed, the changed code (writer share, lag meter, clock skew) was exercised with one unmeasured 20-editor all-write smoke run of 8 seconds, whose output was thrown away.

**Validity.** The rules of [An invalid run, and a failed one](#an-invalid-run-and-a-failed-one) apply unchanged, including the repeat with one more generator process when the generator lags. If the default limits throttle or disconnect any editor, that is a failed run and is the result: no limit is raised and the run is not repeated to get a clean one.

**What it supports.** The goal-2 verdict rests on these runs. The latency claim (p95 at 50 editors) stays defined on the one-in-five runs, as written; the all-write runs are reported next to them and do not enter the claim.

### Addendum 2: clock skew between processes

The processes use `performance.timeOrigin + performance.now()`, and each takes its time origin at its own start, so a small constant offset between processes is possible. Before every run starting with the all-write runs, the orchestrator measures the offset of each generator process's clock from its own (200 ping-pong exchanges per process; the exchange with the shortest round trip is used, as NTP does, and half its round trip is the stated uncertainty) and records both in the results file (`clockSkewBetweenGeneratorsAndOrchestrator`). The skew is not subtracted. If it is not small against the p50 latency, the results say so. The nine earlier files carry no such measurement.

### Addendum 3: the event-loop lag meter

The nine earlier files measure the generator's event-loop delay with Node's `monitorEventLoopDelay`, and their `max` values (4 to 69 ms) were reported but not understood; the protocol's rule uses p99, which was followed. An experiment (an idle process, histogram enabled after three seconds) shows no start-up spike, so the first interval after `enable()` is not the cause; the large values are real stalls of the generator process (garbage collection, scheduling) that the p99 does not show. From the all-write runs on, the lag is measured with a timer of our own (`bench/lag.ts`, 5 ms interval, lateness of each tick; it has unit tests including a deliberate 50 ms block) which also records when in the window the largest delay happened (`maxAtMs`). Both p99 and max are recorded; the validity rule stays p99 against the smaller of 10 ms and the run's p95. An idle loop reads about a millisecond on this meter (timer slop), which is not lag.

### Addendum 4: server limits and presence checks added after the runs

After the fifteen runs, the collab server gained three things that touch the traffic the load test produces, and the load generator one change. The earlier fifteen results files are the runs of the code before these changes; Addendum 5 repeats the runs on the code that ships.

- **Presence is checked against the token.** The server refuses an awareness state that does not carry `user.id` equal to the socket's user, and shows the name from the token. The load generator's editors therefore announce `{ user: { id, name, color } }` (the user id they sign in as, and the name in their token) instead of `{ user: { name, color } }`: about 30 bytes more per awareness message. The commit of the earlier code is in every results file.
- **An outbound cap per socket** (`COLLAB_MAX_OUTBOUND_BYTES`, 4 MiB by default). Before every send, a socket with more queued for it than the cap is disconnected. The load cannot reach it. The largest per-socket queue the load can produce, from the delivery rates in the results files: in the all-write run with 100 editors a socket is sent about 300 sync messages and 300 awareness messages per second. At 1 KiB each, several times their real size (a sync message for one character is a few tens of bytes, an awareness message a couple of hundred, plus Socket.IO framing), that is about 600 KiB per second, so a socket that stopped reading for the whole 5-second drain would have 3 MB queued, under the cap; at the real sizes it is well under 1 MB. The worst event-loop stall of a generator process in any run was 69 ms in the earlier runs and 71 ms in the repeated ones, which is about 40 KiB at that rate. The join reply (the document is under 10 KB, the present awareness states under 100 KB) is far below it. This is arithmetic on the recorded rates, not a measurement of the queue.
- **Replies are charged to the byte budgets.** The answer to a sync step 1 counts against the socket's and the user's byte budgets (2 MiB and 4 MiB bursts). Each editor of a run is its own user and receives one reply of under 10 KB.

The checks add a few comparisons per send and, per awareness message, a JSON parse and an encode of one state.

### Addendum 5: the runs repeated on the release candidate

Because of the changes in Addendum 4, which add work to every message, the fifteen runs are repeated on the release-candidate commit: every size and workload of this protocol, the same counts (3 one-in-five runs each at 50, 100 and 200 editors, made in rounds; 3 all-write runs each at 50 and 100 editors, made in rounds), on a clean tree, with the quiet-machine check before each run and one run at a time. The protocol is otherwise unchanged: no parameter, limit or rule is changed, and no limit is raised. If a default limit, including the outbound cap and the reply charge, throttles or disconnects a client, that is the result and is reported as it is.

The earlier results are kept, unchanged, in `apps/collab/bench/results/earlier-before-security-fixes/` (made from commits `8d8cecd` and `2c1c3cb`). The README's Performance section is generated from the new runs only.

### Addendum 6: the runs repeated again, after the per-connection limits changed

The fifteen runs of Addendum 5 were made on commit `f000b55`. After them the collab server's per-connection limits changed again, and the change is on the path of every message, so the fifteen runs are repeated on the new release-candidate commit. What changed:

- The check before a broadcast no longer walks the packets queued for each socket. It reads two counters per socket (a running byte count that is updated when a packet is queued and when the queue is handed to the transport, and the length of the write buffer). The description of the outbound cap in Addendum 4 ("before every send ... under the cap") is the check as it was when the first runs of Addendum 5 were made; the shipped check is the constant-time one.
- Every Engine.IO packet a connection receives is counted against a bucket (`COLLAB_MAX_PACKETS_PER_SECOND`, 250, and `COLLAB_PACKET_BURST`, 500), and the packet is looked at for a CONNECT to a namespace other than `/`.
- The answer to a sync step 1 is charged at most half of a burst (it was a whole burst), to the socket's and the user's byte budgets. Each editor of a run receives one reply of under 10 KB, so no run reaches either cap.
- A timer sweeps every connection every 500 ms for a queue over `COLLAB_MAX_OUTBOUND_BYTES` or the new `COLLAB_MAX_OUTBOUND_PACKETS` (16,384).

The protocol is otherwise unchanged: the same sizes and workloads and the same counts (3 one-in-five runs each at 50, 100 and 200 editors, made in rounds; 3 all-write runs each at 50 and 100 editors, made in rounds), on a clean tree, with the quiet-machine check before each run, one run at a time, a Redis and a database of their own. No parameter or rule is changed and no limit is raised; the three new limits have their defaults. If a default limit throttles or disconnects a client, that is the result and is reported as it is.

Why the defaults should admit this load, before the runs: a socket is sent about 600 messages per second in the all-write run with 100 editors (Addendum 4), which is about 1,200 packets per second (a binary message is two), so a transport that took none of them would reach the 16,384-packet cap after about 13 seconds, and a client of the load test is never that far behind. An editor sends about 3 edits and 3 cursor updates per second, which is about 12 packets per second against a sustained 250; at connect it sends a handful. Whether this holds is what the runs show: any disconnect, close or refusal is in the results file.

The results of Addendum 5 are kept, unchanged, in `apps/collab/bench/results/earlier-before-queue-sweep/` (made from commit `f000b55`), next to `earlier-before-security-fixes/`. The README's Performance section is generated from the new runs only.

The results made on `127e75b` stand for the release. The changes after them (the server accepts the WebSocket transport only, and the sweep closes a connection only when it is over a cap and not draining) do not touch the per-message path, so the runs are not repeated.

### Addendum 7: the runs repeated across a real network

**Why.** Every run above has the clients and the server on one machine, talking over `127.0.0.1`, and the README lists "any real network" under what is not measured. This addendum repeats the fifteen runs with the server on one machine and the clients on another, so that every message crosses a network card, the kernel's network stack on both ends and the wire between them. It was committed before the first measured run across the network.

**The machines.** Two DigitalOcean Droplets of the same size in one region (`sfo2`): CPU-Optimized `c-4`, 4 dedicated vCPUs and 8 GiB of RAM, Ubuntu 24.04 on x86-64, with nothing installed beyond what the setup scripts install and the provider's own agent. They talk over the region's private network (VPC), by private address; no TLS, proxy or load balancer is in the path. Both machines are set up by the scripts in `apps/collab/bench/network/` from a clone at the commit under test: Node v25.6.1 on both (the version of the loopback runs; the official build, checked against its published checksum), PostgreSQL 17 from the PostgreSQL project's packages and Redis 8 from Redis's packages on the server machine, each listening on loopback and the private address only (Redis without persistence, as on loopback, and with a password). The scripts stop the scheduled package updates, which would otherwise run during a measurement.

- **The server machine** runs the collab server, PostgreSQL and Redis.
- **The generator machine** runs the orchestrator (`bench/run.ts`) and the generator processes.

**What is the same.** The sample, the statistic, the sizes and workloads (the nine one-in-five runs at 50, 100 and 200 editors, then the six all-write runs at 50 and 100, each set in rounds), the run counts, one run at a time, a fresh server, document and users per run, the server command and its variables (except the address it listens on), the default limits, the generator rule (at most 40 editors per process, one more process when a run is invalid because the generator lags, at most 8), and the rules for an invalid and a failed run. The README's claim stays defined on loopback; the network runs are reported next to the loopback runs and do not enter it.

**What a sample crosses.** The writer and the receiver of every sample are on the generator machine, so a latency is still the difference of two readings of one clock, and every sample crosses the network twice: from the writer to the server, and from the server to the receiver. The clock of the server machine never enters a latency.

**How the server is driven.** The orchestrator starts the server on the server machine over SSH (`bench/run.ts --server-shell "ssh ..." --server-address <private address> --server-repo <clone>`), with the same command and variables as on loopback, the generated secrets sent over the connection's input rather than on a command line; the server's log comes back over the same connection and is checked for warnings and errors as before. Before the run the orchestrator refuses to start if the server machine is not at the same commit. The server's memory and CPU time are read once a second from `/proc/<pid>/stat` and `/proc/<pid>/status` over one SSH connection (Linux's `ps` gives whole seconds of CPU time only), and each sample is time-stamped by the orchestrator when it arrives; samples that arrive unreadable are counted. The orchestrator creates the fixture in, and reads the final document back from, the server machine's PostgreSQL over the private network.

**A quiet machine, twice.** The quiet-machine rule applies to both machines, with the same thresholds, measured with `top -b -n 2 -d 2` (the second sample): at least 70% idle and no process outside the run at or above 20% of a core. Both checks are recorded, and a run is invalid if either machine was not quiet.

**What is recorded in addition.** `serverMachine`: its commit, whether its tree was dirty, its Node version, processor, cores, RAM and kernel, its load average and its quiet check. `network.pingBeforeRun`: 20 ICMP round trips from the generator machine to the server's address just before the run (minimum, mean, maximum, deviation). `network.cpuInWindow`: the share of the window in which each machine's CPUs were busy and the share stolen by the hypervisor, from `/proc/stat` at the start and end of the window; on dedicated vCPUs the stolen share should be near zero, and it is recorded so that a reader can see it was. `machine` is the generator machine. Results files are in `apps/collab/bench/results/network/`, named `net-<size>-run<k>.json` and `net-allwrite-<size>-run<k>.json`.

**Checked before this addendum.** The network mode has unit tests and an end-to-end test that runs it with `sh -c` in place of SSH (`test/bench-network-smoke.test.ts`, part of `npm test`). On the two machines it was exercised with one unmeasured run of 20 editors and 8 seconds before this addendum was committed; its output was thrown away, and no parameter above was chosen or changed because of it.

**Not measured.** Any path over the Internet: a user's own connection adds its round trip to every delivery, and the data-center round trip here is a fraction of a millisecond. TLS, proxies and load balancers. Machines of another size or another provider.

### Addendum 8: the runs repeated coast to coast, over the public internet

**Why.** Addendum 7 measured across a data center's private network, with a round trip well under a millisecond. Users connect over the public internet, often from far away, and the README listed that path as not measured. This addendum measures the same scenarios with the clients on the east coast of the United States and the server on the west coast. It was committed before the first measured run across the two regions.

**The machines.** Two DigitalOcean CPU-Optimized `c-4` Droplets as in Addendum 7 (4 dedicated vCPUs, 8 GiB, Ubuntu 24.04): the server machine in `sfo2` (San Francisco) and the generator machine in `nyc1` (New York). They are set up by the same scripts from a clone at the commit under test, with the same Node, and PostgreSQL 17 and Redis 8 from the same packages.

**The path.** The editors connect to the server machine's public address (`http://<public address>:4400`), across the public internet between the two regions, with no TLS, proxy or load balancer in the path. A host firewall on the server machine (`apps/collab/bench/network/open-collab-port.sh`) admits SSH, and the collab port from the generator machine only. The orchestrator drives the server over SSH to its public address as in Addendum 7, and reaches PostgreSQL and Redis through an SSH tunnel to their loopback ports (`/root/bench-urls-loopback.env`), so the same URLs serve the server process and the orchestrator and neither service is exposed. The tunnel carries the fixture before a run and the read-back after it, nothing during the window.

**The sizes.** 50 and 100 editors with one in five typing, and 50 with every editor typing: three runs each, in rounds (50, 100, all-write 50, then again twice). 200 editors with one in five typing and 100 with every editor typing are left out: Addendum 7 found them not measurable with one generator machine of this size, because the generator machine ran out of CPU, which a longer path does not change.

**Everything else is as in Addendum 7:** the sample (writer and receiver on the generator machine, both timestamps from its clock, two crossings of the path per sample), the statistic, the quiet-machine rule on both machines, the rules for an invalid and a failed run (including one more generator process when the generator lags, up to 8), the default limits, and the fields recorded. The ping before each run is now the round trip across the continent; the README puts it next to each run's p50, p95 and p99. Results files are in `apps/collab/bench/results/wan/`, named `wan-<size>-run<k>.json` and `wan-allwrite-50-run<k>.json`.

**What it supports.** The README's claim stays defined on loopback. These runs show what a user far from the server sees: the sync latency including the path across the continent, twice. They say nothing about any particular user's own connection (a home or mobile network adds its own delay), and the TLS and proxy of a deployment (`docs/deploy.md`) are not in the path.

**Checked before this addendum.** One unmeasured run of 20 editors and 8 seconds across the two regions, to exercise the firewall and the tunnel; its output was thrown away, and no parameter above was chosen or changed because of it.

### Addendum 9: the two sizes one generator machine could not drive, with the clients on three machines

**Why.** Addendum 7 found two sizes not measurable: 200 editors with one in five typing, and 100 editors with every editor typing. Every one of their runs was invalid because the generator processes lagged, with up to 8 processes on the one generator machine, whose CPUs were busy for most of each window (the busy shares are in `network.cpuInWindow.machine` of `apps/collab/bench/results/network/net-200-run*.json` and `net-allwrite-100-run*.json`). Addendum 8 left both sizes out for that reason. The load generator can now spread its processes over several machines, so this addendum measures those two sizes with three generator machines, in one data center and coast to coast. It was committed before the first measured run with more than one generator machine.

**The machines.** Four DigitalOcean CPU-Optimized `c-4` Droplets (4 dedicated vCPUs, 8 GiB, Ubuntu 24.04 on x86-64), set up by the scripts in `apps/collab/bench/network/` from a clone at the commit under test, with Node v25.6.1, PostgreSQL 17 from the PostgreSQL project's packages and Redis 8 from Redis's packages, as in Addenda 7 and 8: one server machine in `sfo2` (the collab server, PostgreSQL and Redis) and three generator machines. The server machine is the same for both placements.

- **In one data center.** The generator machines in `sfo2`, on the region's private network, the editors dialling the server's private address, as in Addendum 7. Results in `apps/collab/bench/results/network-multi/`, named `mnet-200-run<k>.json` and `mnet-allwrite-100-run<k>.json`.
- **Coast to coast.** The generator machines in `nyc1`, the editors dialling the server's public address across the public internet, as in Addendum 8: the host firewall (`open-collab-port.sh`, now given the three generator addresses) admits SSH, and the collab port from the three generator machines only; the orchestrator reaches PostgreSQL and Redis through the SSH tunnel. Results in `apps/collab/bench/results/wan-multi/`, named `mwan-200-run<k>.json` and `mwan-allwrite-100-run<k>.json`.

**How the generator is spread.** The orchestrator (`bench/run.ts`) runs on the first generator machine and starts the generator processes of the other two over SSH (`--generator-shell`, once per machine). They are the same `bench/worker.ts`, talking over the SSH connection's input and output instead of Node's IPC, and their logs are copied back over the same connection after the drain. The editors are split into contiguous ranges, one per process, as before (`ceil(editors / processes)` each, every fifth editor typing in the one-in-five scenario), and the processes into equal blocks, one per machine, the first block on the orchestrator's machine. Both sizes start with 9 processes, 3 on each machine. This number was chosen from Addendum 7's figures (the processes of each of those runs used between about 3 and 4 cores together, the sum of `generator[].cpuPercentOfOneCore`) so that each generator machine starts about a third busy; it is not part of the load, which is the same whatever the number of processes.

**The sample.** As in Addenda 7 and 8, a latency is the difference of two readings of one clock. With several generator machines, that holds for the pairs whose writer and receiver are on the same machine, so **a sample is an (edit, receiving editor) pair on one generator machine**: about a third of the pairs with three machines, and the same scenario on each machine. The p50, p95 and p99 are those of these samples. The deliveries are counted over every pair, across machines too: an edit not received by an editor on another machine after the drain is missing, and so on, exactly as before. Each pair across two machines is also timed, with the offset between the two machines' clocks subtracted, and recorded separately (`latencyMsAcrossMachines`) as a check on the sample, not as the statistic; a negative one there does not make a run invalid. The offset of each machine's clock from the orchestrator's is measured before the run as in Addendum 2, through the SSH connection, and half the shortest round trip is its stated uncertainty (`generatorMachines[].clockOffset`).

**One window.** The orchestrator sends every process the window in that process's own clock, the start and the end shifted by its machine's offset, and shifts each machine's timestamps back by the same offset before it assigns edits to the window. An edit is therefore inside the window by one rule on every machine, and a pair on one machine is shifted twice by the same amount, so its latency is unchanged. The orchestrator's own machine has an offset of exactly zero.

**Validity.** The rules of [An invalid run, and a failed one](#an-invalid-run-and-a-failed-one) apply unchanged, to every process on every machine: a run is invalid if any generator process's event-loop delay p99 is above the smaller of 10 ms and the run's p95, if any of the four machines was not quiet at the start (each checked as in Addendum 7), or if a timed latency is negative. As before there is no rule on the CPU share; each generator machine's busy and stolen share in the window is recorded (`network.cpuInWindow.generatorMachines`), next to each process's own CPU, and reported. If a run is invalid because the generator lags, its size is made again after the rounds with one more process on each generator machine, up to 8 per machine (the limit of the earlier addenda, now per machine); a size that is invalid with 8 processes per machine is reported as not measurable, with its invalid runs shown marked.

**The runs.** For each placement, 3 runs of each size in rounds (200 one-in-five, 100 all-write, three times), one run at a time, each with a fresh server, document and users, default limits, no parameter changed. The placement in one data center is made first. Before the first measured run of each placement, one unmeasured run of 20 editors and 8 seconds exercises the SSH connections, the firewall and the tunnel; its output is thrown away and no parameter is chosen or changed because of it. Recorded in addition to Addendum 7's fields: `parameters.generatorMachines`; `generatorMachines[]` with each machine's commit, dirty flag, Node, processor, cores, RAM, load average, quiet check, ping to the server before the run, clock offset, processes and editor range; `generator[].machine`; `delivery.timedOnOneMachine` and `delivery.negativeAcrossMachines`; and `latencyMsAcrossMachines`. `machine` and `network.pingBeforeRun` stay those of the orchestrator's machine.

**What is reported.** For each size and placement: the p50, p95 and p99 of every run, the median and the highest p95 over the counted runs, the number of valid, failed and invalid runs, the server's CPU, and the busiest generator machine's share. Every result is committed and reported, whatever it shows, including invalid and failed runs; no run is dropped and the counts are not shortened. The README's claim stays defined on loopback.

**Checked before this addendum.** The several-machine mode has unit tests (the split of the editors and processes, the clock offsets, the join that times only the pairs on one machine and counts every delivery) and an end-to-end test that runs it with `sh -c` in place of SSH for both the server machine and a second generator machine (`test/bench-network-smoke.test.ts`, part of `npm test`). No run was made on the measurement machines before this addendum was committed.

**Not measured.** Several server instances. A server machine of another size. Generator machines in more than one region at once.

**What the runs found.** Written after the runs; every number is a field of the files named, and the README's network-multi and wan-multi blocks are generated from the same files. All 28 runs were made from `0b7e310` on clean trees, with every machine quiet at the start.

- _200 editors, one in five typing, in one data center_ (`network-multi/mnet-200-run1.json` to `run9`): 9 runs. `mnet-200-run1` (9 processes) and `mnet-200-run8` (24 processes) **failed**; their p95 were 14971.4 ms and 10884.9 ms. The other 7 were invalid because a generator process lagged (worst p99 12.1 to 17.9 ms). After `mnet-200-run9`, invalid with 8 processes per machine, the rule allowed no further step, so the size ends with 2 counted runs, both failed, and no valid run. Read with the protocol's last clause, it is not measurable with 8 processes per machine; its 2 counted runs are reported as they are, and the README's median of the two is their mean, 12928.2 ms.
- _100 editors, all typing, in one data center_ (`network-multi/mnet-allwrite-100-run1.json` to `run8`): 8 runs, all invalid because a generator process lagged (worst p99 15.0 to 36.6 ms), with 3 to 8 processes per machine; not measurable by the rule.
- _200 editors, one in five typing, coast to coast_ (`wan-multi/mwan-200-run1.json` to `run3`): 3 runs, all **failed**, all counted (worst generator lag p99 8.2 ms); p95 15791.4, 15578.2 and 18387.8 ms: median 15791.4 ms, highest 18387.8 ms (`mwan-200-run3`).
- _100 editors, all typing, coast to coast_ (`wan-multi/mwan-allwrite-100-run1.json` to `run8`): 8 runs, all invalid because a generator process lagged (worst p99 13.4 to 35.9 ms), with 3 to 8 processes per machine; not measurable by the rule.

Every counted run failed for the same reasons: 1466 to 3650 server warnings or errors, 42196 to 226686 deliveries still missing after the 5-second drain, 84 to 104 of the 200 editors ending with a different document from the rest, and a database that did not hold the document most editors ended with. No editor was disconnected, refused or sent a `rejected` notice in any of the 28 runs, and no timed latency was negative. In every run the server process used 104% to 107% of one core over the window (`server.cpuPercentOfOneCore.windowMean`), and the p50 was above 4 seconds (lowest 4464.4 ms, `mnet-200-run8`).

The generator machines were not short of CPU: each was between 16.0% and 46.8% busy in the window in all 28 runs (`network.cpuInWindow.generatorMachines`), against 78.2% to 99.8% for the one generator machine of Addendum 7 at these sizes (`network.cpuInWindow.machine` of `net-200-run*` and `net-allwrite-100-run*`). What limited every run was the server: its one process was saturated, deliveries queued for seconds, and the runs either failed or were made invalid by generator lag that the generator machines' CPU does not explain. Why the generator processes lagged while their machines were mostly idle was not measured; deliveries arriving in bursts from a saturated server is a possible cause, not a finding. On loopback the same sizes used about half a core of the server (the README's table); across a network the server spends more per message, and at these loads it reaches a whole core.

As a check on the sample, the p95 of the pairs across machines (`latencyMsAcrossMachines`, offset subtracted) was within 0.4% of the p95 of the timed pairs in every run, with no negative pair; the timed pairs were 32.8% to 35.3% of the delivered ones (`delivery.timedOnOneMachine` over `delivery.observed`).

### Notes that do not change any measurement

- **The generator rule in the runs with several generator machines (Addendum 9).** The rounds were made as written, with 3 processes per machine. Each size with a run invalid because the generator lagged was then made again after the rounds, one run at a time, with one more process per machine after each run invalid for that reason and the same number after a counted one: in one data center, `mnet-200-run4` to `run9` (4 to 8 per machine; `run8` failed and counted, `run9` at 8 per machine did not) and `mnet-allwrite-100-run4` to `run8`; coast to coast, `mwan-allwrite-100-run4` to `run8`. The 200-editor size coast to coast had its 3 counted runs in the rounds. Every command and its output are in `runs.log` in each folder.
- **The clocks of the generator machines (Addendum 9).** The measured offsets from the orchestrator's machine ranged from 2.15 to 11.77 ms in one data center and from -10.58 to -0.19 ms coast to coast, each with an uncertainty below 0.22 ms (`generatorMachines[].clockOffset`): enough to make latencies across machines meaningless without the offset, which is why only pairs on one machine are timed.
- **Redis's signing key (Addendum 9).** Redis replaced the signing key of its package repository on 2026-12-16 and the old key's address stopped answering, so `setup-server.sh` now fetches the new key and checks its fingerprint. The runs of Addenda 8 and 9 used Redis 8.12.2, those of Addendum 7 Redis 8.12.0.
- **Shifted timestamps (Addendum 9).** A pair on one machine has both of its timestamps shifted by the same offset, so its latency is unchanged up to the rounding of floating-point arithmetic, which at these magnitudes is under a microsecond.
- **One server machine for both placements (Addendum 9).** The server machine served the runs in one data center first; its host firewall was turned on (`open-collab-port.sh` with the three generator machines in `nyc1`) only before the runs coast to coast. The generator machines in `sfo2` were removed before those in `nyc1` were made.

- **The generator rule in the runs across the public internet (Addendum 8).** The rounds were made as written, every size with its starting number of generator processes (`run1` to `run3`). The three runs at 50 editors with every editor typing were invalid because the generator lagged (event-loop p99 12 to 16 ms against the 10 ms limit), so that size was made again after the rounds with one more process, 3 instead of 2: `wan-allwrite-50-run4` to `run6`, all three valid. The invalid runs stay in the folder and the README's table, marked.
- **The round trip of Addendum 8 is ICMP's.** The ping before every run gave 74.4 ms at least and 74.7 ms on average, but the fastest delivery of every run took 61.9 to 62.8 ms, and a delivery crosses the path twice: the TCP path the editors use was about 12 ms faster than the ICMP round trip. The README reports the ping as measured; it is a reference for the distance, not the transport's own round trip.
- **What crosses the continent during the window in Addendum 8.** The tunnel to PostgreSQL and Redis carries nothing then, but the SSH connection that holds it also carries, as in Addendum 7, the server's once-a-second samples and its log, and the two reads of each machine's CPU at the window's edges.

- **The generator rule in the network runs (Addendum 7).** The rounds were made as written, every size with its starting number of generator processes (`run1` to `run3`). Each size whose runs were invalid because the generator lagged was then made again after the rounds, with one more process at a time up to 8: `net-200-run4` to `net-200-run6` with 6 to 8 processes, `net-allwrite-100-run4` to `net-allwrite-100-run8` with 4 to 8. All of them were invalid too, so those two sizes are not measurable with one generator machine. That machine has 4 vCPUs, so beyond four the processes share the same cores; the rule was applied as written all the same.
- **The server start across the network, after the runs.** The network runs were made with the first version of `bench/remote.ts`, in which the server's variables (the generated secrets and the database and Redis URLs) were briefly arguments of `env` on the server machine. The review of the branch found it, and the start now hands them to a shell that exports them, so they are on no command line; it also stops the server when the orchestrator's connection closes, which the first version did only when the orchestrator ended normally. Neither change touches what is measured.

- The load test edits a `Y.Text`, as in the nine runs, so that its numbers are comparable. The collab server relays Yjs updates without interpreting them, so the type of the shared structure does not change what it does. The editor's own structure is a `Y.XmlFragment` of paragraphs; the convergence test covers it.
- The convergence test now also holds, shuffles and delays what the server relays to each client (not only what clients send), and has an operation family on paragraphs in a `Y.XmlFragment`. A mutation that makes the relay drop an update to some clients fails it; a mutation that only delays or reorders relayed updates does not, because Yjs applies updates in any order.
