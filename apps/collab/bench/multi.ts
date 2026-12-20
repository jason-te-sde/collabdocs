/**
 * The generator spread over several machines (Addendum 9 of docs/benchmarks.md): which
 * editors each process gets and on which machine it runs, and the clock offset of each
 * machine from the orchestrator's.
 */

export interface WorkerPlan {
  worker: number;
  /** 0 is the orchestrator's machine. */
  machine: number;
  /** Editors [from, to) by their index in the run. */
  from: number;
  to: number;
}

/**
 * Contiguous editor ranges of `ceil(editors / workers)`, as in the runs on one machine, and the
 * processes in equal blocks, one block per machine, the first on the orchestrator's machine.
 */
export function planWorkers(editors: number, workers: number, machines: number): WorkerPlan[] {
  if (workers < machines) {
    throw new Error(
      `${workers} processes on ${machines} machines: at least one generator process per machine`,
    );
  }
  const perWorker = Math.ceil(editors / workers);
  const plan: WorkerPlan[] = [];
  for (let w = 0; w < workers; w += 1) {
    plan.push({
      worker: w,
      machine: Math.floor((w * machines) / workers),
      from: Math.min(editors, w * perWorker),
      to: Math.min(editors, (w + 1) * perWorker),
    });
  }
  return plan;
}

export interface ClockOffset {
  /** The machine's clock minus the orchestrator's, in milliseconds. */
  offsetMs: number;
  /** Half the shortest round trip of the exchange it was measured with. */
  uncertaintyMs: number;
}

/**
 * One offset per machine: that of its process measured with the smallest uncertainty. The
 * orchestrator's machine is exactly zero, so that a run on one machine is computed as before.
 */
export function machineOffsets(
  skews: Array<{ process: number; offsetMs: number; uncertaintyMs: number }>,
  machineOfWorker: number[],
  machines: number,
): ClockOffset[] {
  const out: ClockOffset[] = [{ offsetMs: 0, uncertaintyMs: 0 }];
  for (let m = 1; m < machines; m += 1) {
    const mine = skews.filter((s) => machineOfWorker[s.process] === m);
    if (mine.length === 0) throw new Error(`no clock offset was measured on machine ${m}`);
    const best = mine.reduce((a, b) => (b.uncertaintyMs < a.uncertaintyMs ? b : a));
    out.push({ offsetMs: best.offsetMs, uncertaintyMs: best.uncertaintyMs });
  }
  return out;
}

/** A copy of `rows` (each `width` numbers wide) with `delta` added to one column. */
export function shiftColumn(
  rows: Float64Array,
  width: number,
  column: number,
  delta: number,
): Float64Array {
  const out = Float64Array.from(rows);
  if (delta === 0) return out;
  for (let i = column; i < out.length; i += width) out[i]! += delta;
  return out;
}
