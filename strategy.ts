// Trend-gated basket for agent-fun/bars-replay/v1 (hourly Solana bars, long only, 25% weight cap).
//
// Pure decision logic: no I/O, no clock, no randomness, so the same hello and batches always give
// the same orders. main.ts feeds it the wire messages and prints what it returns.
//
// The idea, measured against the house buy-and-hold (an equal slice of every symbol, bought once):
//   - Open as the same equal-weight basket, so with no information the bot simply tracks the
//     baseline. The basket is bought in tranches over the first bars: each bar's pool starts from
//     its own depth, so two half-size buys pay half the price impact of one.
//   - Every symbol carries a trend switch driven by a closing-price channel. A close under the lowest
//     of its previous closes switches it off (the whole position is sold); a close above the highest
//     of its previous closes switches it back on. The channel has its own hysteresis, so a symbol
//     chopping sideways does nothing.
//   - Targets are weights of equity; nothing trades while a holding sits inside a band around its
//     target, so drift alone never costs a fee.
//
// Float64 is used on + - * / and comparisons only (each correctly rounded), money stays in BigInt.

export interface WireSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
export interface WireHello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: WireSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  warmup_bars?: number;
}
export interface WireBar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
export interface WirePosition { symbol: string; qty: string; cost_quote_units: string }
export interface WireAccount { cash_quote_units: string; positions: WirePosition[]; equity_quote_units: string }
export interface WireBatch { type: 'batch'; seq: number; t: number; bars: WireBar[]; fills: unknown[]; account: WireAccount }
export interface WireBuy { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
export interface WireSell { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number }
export type WireOrder = WireBuy | WireSell;

export interface Params {
  /** Open holding the whole basket (true) or flat, waiting for a breakout (false). */
  startOn: boolean;
  /** Bars the opening basket is bought over. */
  entryBars: number;
  /** Closes a symbol needs before its channel may switch it. */
  minHist: number;
  /** Exit channel: the previous lookOut closes. */
  lookOut: number;
  /** Re-entry channel: the previous lookIn closes. */
  lookIn: number;
  /** Extra margin a break needs, in bps of the channel edge. */
  bufBps: number;
  /** Spread the capital of switched-off symbols over the ones still on. */
  realloc: boolean;
  /** When reallocating, never size for fewer slots than this. */
  minDiv: number;
  /** Reallocate only while the equal-weight index is itself on. */
  mktGate: boolean;
  /** Per-symbol target ceiling, bps of equity (under the harness's 2500). */
  capBps: number;
  /** No-trade band around a target, bps of equity. */
  bandBps: number;
  /** Largest price impact one buy may pay, bps; a bigger buy is sliced over bars. */
  maxImpactBps: number;
  buySlipBps: number;
  sellSlipBps: number;
}

export const DEFAULTS: Params = {
  startOn: true,
  entryBars: 2,
  minHist: 6,
  lookOut: 12,
  lookIn: 12,
  bufBps: 0,
  realloc: false,
  minDiv: 4,
  mktGate: true,
  capBps: 2450,
  bandBps: 300,
  maxImpactBps: 12,
  buySlipBps: 150,
  sellSlipBps: 1000,
};

interface Sym {
  meta: WireSymbol;
  closes: number[];
  last: bigint | null;
  /** 1/D1 (+ 1/D2) of the latest close's pool, per quote unit; 0 before the first bar. */
  invDepth: number;
  on: boolean;
}

/** The channel switch: off on a new closing low, on on a new closing high; unchanged otherwise. */
export function channelState(closes: readonly number[], on: boolean, p: Pick<Params, 'minHist' | 'lookOut' | 'lookIn' | 'bufBps'>): boolean {
  const n = closes.length;
  if (n - 1 < p.minHist) return on;
  const c = closes[n - 1]!;
  const look = on ? p.lookOut : p.lookIn;
  let edge = closes[n - 2]!;
  for (let i = n - 2; i >= 0 && i >= n - 1 - look; i--) {
    const x = closes[i]!;
    if (on ? x < edge : x > edge) edge = x;
  }
  const buf = p.bufBps / 10_000;
  if (on) return !(c < edge * (1 - buf));
  return c > edge * (1 + buf);
}

export class Strategy {
  readonly hello: WireHello;
  readonly p: Params;
  private readonly syms: Sym[];
  private readonly bySymbol = new Map<string, Sym>();
  private readonly warm: number;
  private readonly quotePow: bigint;
  /** The equal-weight index (mean of close / first close) and its own switch. */
  private readonly index: number[] = [];
  private mktOn = true;

  constructor(hello: WireHello, params: Partial<Params> = {}) {
    this.hello = hello;
    this.p = { ...DEFAULTS, ...params };
    this.warm = hello.warmup_bars ?? 0;
    this.quotePow = 10n ** BigInt(hello.capital.quote_scale);
    this.syms = hello.symbols.map((meta) => ({ meta, closes: [], last: null, invDepth: 0, on: this.p.startOn }));
    for (const s of this.syms) this.bySymbol.set(s.meta.symbol, s);
  }

  private value(s: Sym, qty: bigint): bigint {
    if (s.last === null) return 0n;
    return (qty * s.last * this.quotePow) / 10n ** BigInt(s.meta.qty_scale + s.meta.price_scale);
  }

  /** Fold one batch's bars in and move every switch. */
  private observe(batch: WireBatch): void {
    for (const bar of batch.bars) {
      const s = this.bySymbol.get(bar.symbol);
      if (s === undefined) continue;
      s.last = BigInt(bar.c);
      s.closes.push(Number(bar.c));
      let inv = 0;
      for (const d of bar.c_depth) inv += 1 / Number(d);
      s.invDepth = inv;
      s.on = channelState(s.closes, s.on, this.p);
    }
    let sum = 0;
    let n = 0;
    for (const s of this.syms) {
      if (s.closes.length === 0) continue;
      sum += s.closes[s.closes.length - 1]! / s.closes[0]!;
      n++;
    }
    if (n > 0) {
      this.index.push(sum / n);
      this.mktOn = channelState(this.index, this.mktOn, this.p);
    }
  }

  /** Trailing return over up to `bars` closes: ranks which symbol gets cash first. */
  private momentum(s: Sym, bars: number): number {
    const n = s.closes.length;
    if (n < 2) return 0;
    const from = Math.max(0, n - 1 - bars);
    return s.closes[n - 1]! / s.closes[from]! - 1;
  }

  onBatch(batch: WireBatch): WireOrder[] {
    this.observe(batch);
    const k = batch.seq - this.warm;
    if (k < 0) return [];

    const P = this.p;
    const equity = BigInt(batch.account.equity_quote_units);
    const cash = BigInt(batch.account.cash_quote_units);
    const eq = Number(equity);
    if (eq <= 0) return [];
    const held = new Map<string, bigint>();
    for (const pos of batch.account.positions) held.set(pos.symbol, BigInt(pos.qty));

    const priced = this.syms.filter((s) => s.last !== null);
    const nOn = priced.filter((s) => s.on).length;
    const spread = P.realloc && (!P.mktGate || this.mktOn);
    const slots = spread ? Math.max(nOn, P.minDiv) : this.syms.length;
    const ramp = P.startOn ? Math.min(1, (k + 1) / P.entryBars) : 1;
    const weight = Math.min(P.capBps / 10_000, 1 / slots) * ramp;
    const band = (P.bandBps / 10_000) * eq;
    const minNotional = BigInt(this.hello.fees.min_notional_quote_units);
    const maxOrders = this.hello.caps.max_orders_per_bar;

    const orders: WireOrder[] = [];
    const id = () => `b${batch.seq}x${orders.length}`;

    // Sells first: a switched-off symbol goes whole, an overweight one is trimmed back to target.
    for (const s of priced) {
      const qty = held.get(s.meta.symbol) ?? 0n;
      if (qty === 0n || orders.length >= maxOrders) continue;
      if (!s.on) {
        orders.push({ side: 'sell', client_id: id(), symbol: s.meta.symbol, qty: qty.toString(), max_slippage_bps: P.sellSlipBps });
        continue;
      }
      const val = Number(this.value(s, qty));
      const over = val - weight * eq;
      if (over > band && val > 0) {
        const part = BigInt(Math.floor(Number(qty) * (over / val)));
        if (part > 0n && part < qty && this.value(s, part) >= minNotional) {
          orders.push({ side: 'sell', client_id: id(), symbol: s.meta.symbol, qty: part.toString(), max_slippage_bps: P.sellSlipBps });
        }
      }
    }

    // Buys: symbols under target, strongest first, from the cash already in the account.
    const wants = priced
      .filter((s) => s.on)
      .map((s) => {
        const val = this.value(s, held.get(s.meta.symbol) ?? 0n);
        return { s, val, gap: weight * eq - Number(val), mom: this.momentum(s, 12) };
      })
      .filter((x) => x.gap > band)
      .sort((a, b) => (b.mom !== a.mom ? b.mom - a.mom : a.s.meta.symbol < b.s.meta.symbol ? -1 : 1));
    let budget = Number(cash) - 0.002 * eq;
    const capUnits = (BigInt(this.hello.caps.max_weight_bps) * equity) / 10_000n;
    for (const x of wants) {
      if (orders.length >= maxOrders) break;
      let amt = Math.min(x.gap, budget);
      if (x.s.invDepth > 0) amt = Math.min(amt, P.maxImpactBps / 10_000 / x.s.invDepth);
      const room = Number(capUnits - x.val) - 1;
      amt = Math.min(amt, room);
      if (!(amt >= 0.005 * eq)) continue;
      const notional = BigInt(Math.floor(amt));
      if (notional < minNotional) continue;
      orders.push({ side: 'buy', client_id: id(), symbol: x.s.meta.symbol, notional_quote_units: notional.toString(), max_slippage_bps: P.buySlipBps });
      budget -= Number(notional);
    }
    return orders;
  }
}
