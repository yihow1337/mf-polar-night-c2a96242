// Trend-gated basket for agent-fun/bars-replay/v1 (hourly Solana bars, long only, 25% weight cap).
//
// Pure decision logic: no I/O, no clock, no randomness, so the same hello and batches always give
// the same orders. main.ts feeds it the wire messages and prints what it returns.
//
// The idea, measured against the house buy-and-hold (an equal slice of every symbol, bought once):
//   - Open as the same equal-weight basket, so with no information the bot simply tracks the
//     baseline: 90% of each slice on the first bar, the rest on the next. Each bar's pool starts from
//     its own depth, so the split pays less price impact than one order, and the second tranche
//     takes the run past the 8-trade minimum without a trade made for its own sake.
//   - A drawdown brake: once equity closes 15% under its peak, every position is sold and the bot
//     stays in cash. The basket alone reached 25% drawdowns on resampled falling windows, over the
//     guardrail; the brake keeps the worst case near 16%.
//   - Trend switches (a closing channel, a volatility-scaled z-score with a bounce re-entry, per
//     symbol or on the equal-weight index) are implemented and were measured on dev sub-windows,
//     their price-inverted copies and block-resampled mixes. Each behaved like a put bought against
//     the baseline: a gain in a sustained slide, a small loss in every other window, and a worse
//     worst case. So the default leaves them off (signal 'none'); Params keeps them one field away.
//   - Targets are weights of equity; nothing trades while a holding sits inside a band around its
//     target, so drift alone never costs a fee, and a winner is never trimmed.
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
  /** Which switch: none (every symbol stays on), the closing channel, or the volatility-scaled return. */
  signal: 'none' | 'channel' | 'zscore';
  /** Sell an overweight holding back to its target (a rally fade); off, a winner is left to run. */
  trim: boolean;
  /** z-score switch: bars of return, and the thresholds to go off and to come back on. */
  zLook: number;
  zOut: number;
  zIn: number;
  /** Bounce re-entry: sigmas (over bounceSpan bars) above the low since the switch went off; 0 disables it. */
  bounceK: number;
  bounceSpan: number;
  /** Share of the opening basket bought on the first bar; the rest follows on the next. */
  firstFrac: number;
  /** Drawdown brake: once equity is this far (bps) under its peak, sell everything and stay out. 0 disables it. */
  ddStopBps: number;
  /** What a switch reads: each symbol's own closes, the equal-weight index for all, or both agreeing. */
  scope: 'asset' | 'market' | 'both';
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
  signal: 'none',
  trim: false,
  zLook: 24,
  zOut: 2.5,
  zIn: 1.0,
  bounceK: 1.0,
  bounceSpan: 12,
  firstFrac: 0.9,
  ddStopBps: 1500,
  scope: 'asset',
  realloc: false,
  minDiv: 4,
  mktGate: true,
  capBps: 2450,
  bandBps: 300,
  maxImpactBps: 12,
  buySlipBps: 1000,
  sellSlipBps: 1000,
};

interface Sym {
  meta: WireSymbol;
  closes: number[];
  last: bigint | null;
  /** 1/D1 (+ 1/D2) of the latest close's pool, per quote unit; 0 before the first bar. */
  invDepth: number;
  /** The symbol's own switch, and what the bot acts on once the scope is applied. */
  own: Switch;
  on: boolean;
}

/**
 * The z-score switch: the return over the last zLook closes (as many as there are, early on) in units
 * of what a driftless walk with the symbol's own hourly volatility would move over that many bars.
 * Off under -zOut, on above +zIn, unchanged between them: only a move the noise does not explain flips it.
 */
export function zScore(closes: readonly number[], look: number): number {
  const n = closes.length;
  const sigma = sigmaOf(closes);
  if (!(sigma > 0)) return 0;
  const span = Math.min(look, n - 1);
  const ret = closes[n - 1]! / closes[n - 1 - span]! - 1;
  return ret / (sigma * Math.sqrt(span));
}

/** Root mean square of the bar-to-bar returns seen so far (0 with fewer than 3 closes). */
export function sigmaOf(closes: readonly number[]): number {
  const n = closes.length;
  if (n < 3) return 0;
  let sq = 0;
  for (let i = 1; i < n; i++) {
    const r = closes[i]! / closes[i - 1]! - 1;
    sq += r * r;
  }
  return Math.sqrt(sq / (n - 1));
}

/** A switch and, while it is off, the lowest close since it went off. */
export interface Switch { on: boolean; low: number }

/**
 * One switch step under the configured signal. With bounceK > 0 an off switch also comes back on
 * once the close has recovered bounceK x sigma x sqrt(bounceSpan) from the low since it went off, so
 * a sharp reversal is rejoined a bounded distance above its low instead of waiting for the z-score.
 */
export function switchState(closes: readonly number[], sw: Switch, p: Params): void {
  const n = closes.length;
  if (n === 0 || p.signal === 'none') return;
  const c = closes[n - 1]!;
  if (p.signal === 'channel') {
    sw.on = channelState(closes, sw.on, p);
    return;
  }
  if (n - 1 < p.minHist) return;
  const z = zScore(closes, p.zLook);
  if (sw.on) {
    if (z < -p.zOut) {
      sw.on = false;
      sw.low = c;
    }
    return;
  }
  if (c < sw.low || !(sw.low > 0)) sw.low = c;
  const bounce = p.bounceK > 0 && c > sw.low * (1 + p.bounceK * sigmaOf(closes) * Math.sqrt(p.bounceSpan));
  if (bounce || z > p.zIn) sw.on = true;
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
  private readonly mkt: Switch = { on: true, low: 0 };
  /** Highest equity seen on a scored batch, and whether the drawdown brake has fired. */
  private peak = 0;
  private halted = false;

  constructor(hello: WireHello, params: Partial<Params> = {}) {
    this.hello = hello;
    this.p = { ...DEFAULTS, ...params };
    this.warm = hello.warmup_bars ?? 0;
    this.quotePow = 10n ** BigInt(hello.capital.quote_scale);
    this.mkt.on = this.p.startOn;
    this.syms = hello.symbols.map((meta) => ({ meta, closes: [], last: null, invDepth: 0, own: { on: this.p.startOn, low: 0 }, on: this.p.startOn }));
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
      switchState(s.closes, s.own, this.p);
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
      switchState(this.index, this.mkt, this.p);
    }
    const scope = this.p.scope;
    const mktOn = this.mkt.on;
    for (const s of this.syms) s.on = !this.halted && (scope === 'asset' ? s.own.on : scope === 'market' ? mktOn : s.own.on && mktOn);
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

    // The drawdown brake: far enough under the peak, everything is sold and nothing is bought again.
    if (eq > this.peak) this.peak = eq;
    if (!this.halted && P.ddStopBps > 0 && eq < this.peak * (1 - P.ddStopBps / 10_000)) {
      this.halted = true;
      for (const s of this.syms) s.on = false;
    }

    const priced = this.syms.filter((s) => s.last !== null);
    const nOn = priced.filter((s) => s.on).length;
    const spread = P.realloc && (!P.mktGate || this.mkt.on);
    const slots = spread ? Math.max(nOn, P.minDiv) : this.syms.length;
    // The opening basket: firstFrac of it on the first bar, all of it from the next (the band waived).
    const opening = P.startOn && k < P.entryBars;
    const ramp = P.startOn && k === 0 && P.entryBars > 1 ? P.firstFrac : 1;
    const weight = Math.min(P.capBps / 10_000, 1 / slots) * ramp;
    const band = opening ? 0.002 * eq : (P.bandBps / 10_000) * eq;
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
      if (P.trim && over > band && val > 0) {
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
    let budget = Number(cash) - 0.0005 * eq;
    const capUnits = (BigInt(this.hello.caps.max_weight_bps) * equity) / 10_000n;
    for (const x of wants) {
      if (orders.length >= maxOrders) break;
      let amt = Math.min(x.gap, budget);
      if (x.s.invDepth > 0) amt = Math.min(amt, P.maxImpactBps / 10_000 / x.s.invDepth);
      const room = Number(capUnits - x.val) - 1;
      amt = Math.min(amt, room);
      if (!(amt >= 0.5 * band)) continue;
      const notional = BigInt(Math.floor(amt));
      if (notional < minNotional) continue;
      orders.push({ side: 'buy', client_id: id(), symbol: x.s.meta.symbol, notional_quote_units: notional.toString(), max_slippage_bps: P.buySlipBps });
      budget -= Number(notional);
    }
    return orders;
  }
}
