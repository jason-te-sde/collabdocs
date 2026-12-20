import { describe, expect, it } from "vitest";
import { machineOffsets, planWorkers, shiftColumn } from "../bench/multi";

describe("planWorkers", () => {
  const covered = (plan: ReturnType<typeof planWorkers>, editors: number) => {
    const seen = new Array<number>(editors).fill(0);
    for (const worker of plan) for (let i = worker.from; i < worker.to; i += 1) seen[i]! += 1;
    return seen;
  };

  it("gives every editor to exactly one process and three processes to each of three machines", () => {
    for (const editors of [200, 100]) {
      const plan = planWorkers(editors, 9, 3);
      expect(plan).toHaveLength(9);
      expect(covered(plan, editors).every((n) => n === 1)).toBe(true);
      expect(plan.map((w) => w.machine)).toEqual([0, 0, 0, 1, 1, 1, 2, 2, 2]);
    }
  });

  it("splits the editors as the single-machine runs do: contiguous, ceil(editors / processes) each", () => {
    const plan = planWorkers(200, 9, 3);
    expect(plan[0]).toEqual({ worker: 0, machine: 0, from: 0, to: 23 });
    expect(plan[8]).toEqual({ worker: 8, machine: 2, from: 184, to: 200 });
  });

  it("puts every process on this machine when there is one machine", () => {
    const plan = planWorkers(50, 2, 1);
    expect(plan).toEqual([
      { worker: 0, machine: 0, from: 0, to: 25 },
      { worker: 1, machine: 0, from: 25, to: 50 },
    ]);
  });

  it("refuses fewer processes than machines", () => {
    expect(() => planWorkers(100, 2, 3)).toThrow(/at least one generator process per machine/);
  });
});

describe("machineOffsets", () => {
  it("takes, per machine, the offset measured with the smallest uncertainty", () => {
    const skews = [
      { process: 0, offsetMs: 0.01, uncertaintyMs: 0.02 },
      { process: 1, offsetMs: 3.4, uncertaintyMs: 0.6 },
      { process: 2, offsetMs: 3.1, uncertaintyMs: 0.2 },
      { process: 3, offsetMs: -1.5, uncertaintyMs: 0.3 },
    ];
    expect(machineOffsets(skews, [0, 1, 1, 2], 3)).toEqual([
      { offsetMs: 0, uncertaintyMs: 0 },
      { offsetMs: 3.1, uncertaintyMs: 0.2 },
      { offsetMs: -1.5, uncertaintyMs: 0.3 },
    ]);
  });

  it("leaves this machine's clock exactly as it is, whatever its processes measured", () => {
    const skews = [{ process: 0, offsetMs: 0.04, uncertaintyMs: 0.01 }];
    expect(machineOffsets(skews, [0], 1)).toEqual([{ offsetMs: 0, uncertaintyMs: 0 }]);
  });

  it("refuses a machine without a measured process", () => {
    expect(() => machineOffsets([{ process: 0, offsetMs: 0, uncertaintyMs: 0 }], [0], 2)).toThrow(
      /machine 1/,
    );
  });
});

describe("shiftColumn", () => {
  it("moves one column of every row and copies the rest", () => {
    const rows = Float64Array.from([0, 100, 1, 1000, 1, 100, 1, 1010]);
    const shifted = shiftColumn(rows, 4, 3, -2.5);
    expect(Array.from(shifted)).toEqual([0, 100, 1, 997.5, 1, 100, 1, 1007.5]);
    expect(Array.from(rows)).toEqual([0, 100, 1, 1000, 1, 100, 1, 1010]);
  });

  it("returns the same values when the shift is zero", () => {
    const rows = Float64Array.from([100, 1, 1000.123]);
    expect(Array.from(shiftColumn(rows, 3, 2, 0))).toEqual([100, 1, 1000.123]);
  });
});
