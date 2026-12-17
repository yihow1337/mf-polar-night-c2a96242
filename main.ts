// Entrypoint: speaks agent-fun/bars-replay/v1 on stdin/stdout and hands every batch to the strategy.
//
// The harness sends one JSON line at a time: a hello, then one batch per hourly bar, then done.
// Each batch gets exactly one reply line echoing its seq and carrying the orders decided on that
// bar (they fill at the next bar's open). stdout carries replies only; diagnostics go to stderr.
// Nothing here reads the clock, the environment or a random source, so two runs over the same
// bars print the same bytes.

import { createInterface } from 'node:readline';
import { Strategy, type WireBatch, type WireHello, type WireOrder } from './strategy.ts';

const PROTOCOL = 'agent-fun/bars-replay/v1';

function send(line: string): Promise<void> | void {
  if (process.stdout.write(`${line}\n`) === false) {
    return new Promise<void>((resolve) => process.stdout.once('drain', () => resolve()));
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let strategy: Strategy | null = null;

for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type?: string; protocol?: string; seq?: number };
  if (msg.type === 'hello') {
    if (msg.protocol !== PROTOCOL) throw new Error(`unexpected protocol ${String(msg.protocol)}`);
    strategy = new Strategy(msg as unknown as WireHello);
  } else if (msg.type === 'batch') {
    if (strategy === null) throw new Error('batch before hello');
    const batch = msg as unknown as WireBatch;
    let orders: WireOrder[] = [];
    try {
      orders = strategy.onBatch(batch);
    } catch (err) {
      // A bar the strategy cannot read is a bar without orders, never a dead bot.
      console.error(`batch ${batch.seq}: ${err instanceof Error ? err.message : String(err)}`);
      orders = [];
    }
    await send(JSON.stringify({ type: 'reply', seq: batch.seq, orders }));
  } else if (msg.type === 'done') {
    break;
  }
}

lines.close();
process.stdin.destroy();
