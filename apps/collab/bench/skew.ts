import { nowMs } from "./client";
import { hasExited, type WorkerChannel } from "./remote-worker";

export interface Exchange {
  /** Our clock when we sent the question. */
  sent: number;
  /** The other process's clock when it answered. */
  remote: number;
  /** Our clock when the answer arrived. */
  received: number;
}

/**
 * The offset of another process's clock from ours (positive: theirs is ahead), from
 * ping-pong exchanges as NTP does it: the exchange with the shortest round trip is the
 * least disturbed, the answer is taken to have been made at its midpoint, and half the round
 * trip bounds the error.
 */
export function estimateOffset(exchanges: Exchange[]): { offsetMs: number; uncertaintyMs: number } {
  if (exchanges.length === 0) throw new Error("no exchange to estimate from");
  let best = exchanges[0]!;
  for (const e of exchanges) {
    if (e.received - e.sent < best.received - best.sent) best = e;
  }
  return {
    offsetMs: best.remote - (best.sent + best.received) / 2,
    uncertaintyMs: (best.received - best.sent) / 2,
  };
}

/**
 * Pings a generator process (forked, or on another machine through a shell) that answers
 * `ping` with `pong` carrying its own `nowMs()`.
 */
export async function measureSkew(
  child: WorkerChannel,
  rounds = 200,
  timeoutMs = 5000,
): Promise<{ offsetMs: number; uncertaintyMs: number }> {
  const exchanges: Exchange[] = [];
  for (let id = 0; id < rounds; id += 1) {
    const sent = nowMs();
    const remote = await new Promise<number>((resolve, reject) => {
      if (hasExited(child)) {
        reject(new Error("the generator process exited before its clock was measured"));
        return;
      }
      const done = () => {
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", onExit);
      };
      const onMessage = (m: { type?: string; id?: number; t?: number }) => {
        if (m.type === "pong" && m.id === id) {
          done();
          resolve(m.t!);
        }
      };
      const onExit = (code: number | null) => {
        done();
        reject(new Error(`the generator process exited with ${code} while its clock was measured`));
      };
      const timer = setTimeout(() => {
        done();
        reject(new Error(`no answer to a clock ping within ${timeoutMs} ms`));
      }, timeoutMs);
      child.on("message", onMessage);
      child.on("exit", onExit);
      child.send({ type: "ping", id });
    });
    exchanges.push({ sent, remote, received: nowMs() });
  }
  return estimateOffset(exchanges);
}
