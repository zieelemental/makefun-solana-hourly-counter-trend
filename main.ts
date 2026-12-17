// Counter-trend basket, hourly Solana bars — revised structure, same rules.
//
// Rationale, in one paragraph: over a handful of hours these tokens tend to
// snap back after a sharp move more often than they keep going, so the bot
// holds an equal-weight basket and leans against extremes instead of chasing
// them. A symbol that has just jumped is trimmed toward cash; a symbol that
// has just fallen is topped up above its slice. Because a genuine trend
// would make that leaning expensive, a slower trend reading bends both
// targets: with the wind behind a symbol, trims stop short and dip-buys go
// larger; against a falling tape, trims go all the way out and dip-buys stay
// small. Anything inside the trigger band is left exactly as it is, which
// keeps the bot quiet — and quiet means few fees.
//
// Mechanics that shape the code below:
//   * Decisions are made on a bar and filled at the next bar's open, so a
//     sell decided now cannot pay for a buy decided now. Buys are therefore
//     funded only from cash already on hand, scaled down pro-rata if the
//     wish list exceeds it.
//   * Small target changes are ignored (a hysteresis band measured against
//     equity), so the bot does not churn for dust-sized adjustments.
//   * Everything is a pure function of the bars seen so far: no clock, no
//     randomness, no network, no environment. Two runs on the same data
//     produce byte-identical orders.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/**
 * Every tunable of the strategy, grouped so the decision code reads as rules
 * rather than numbers. Values are the strategy; the names say what each one
 * governs.
 */
const RULES = {
  /** Rebalancing is only considered every this many bars. */
  checkEveryBars: 4,
  /** Lookback (bars) of the fast counter-trend signal. */
  fastLookback: 6,
  /** Lookback (bars) of the slow trend guard. */
  slowLookback: 24,
  /** Fast log-move beyond which a symbol counts as having rallied/dropped. */
  triggerBand: 0.02,
  /** Target size after a rally, as a multiple of the equal-weight slice. */
  rallyMultiple: 0.0,
  /** Target size after a drop, as a multiple of the slice. */
  dipMultiple: 1.15,
  /** Largest shift the trend guard may apply to a target multiple. */
  guardShift: 0.4,
  /** Slow log-move at which the guard reaches that largest shift. */
  guardSaturation: 0.04,
  /** Ceiling on any target multiple, before the harness weight cap. */
  multipleCeiling: 1.75,
  /** Target changes under this fraction of equity are not worth trading. */
  hysteresisOfEquity: 0.02,
  /** Slippage bound on every order; fills are next-open and size is small. */
  slippageBps: 500,
} as const;

/** One close per batch per symbol; null marks batches before its first bar. */
type CloseSeries = (number | null)[];

/** The per-batch facts every decision helper needs, computed once. */
interface BatchContext {
  symbols: string[];
  equityQuote: number;
  /** Equal-weight share of equity for one symbol (1 / symbol count). */
  sliceWeight: number;
  /** Harness per-symbol weight cap, as a fraction. */
  weightCap: number;
  minNotional: bigint;
  maxOrders: number;
}

/** A buy the strategy wants, before cash funding decides its final size. */
interface WantedBuy {
  symbol: string;
  notionalQuote: number;
}

const closeHistory = new Map<string, CloseSeries>();
let basketOpened = false;

/** Pin `value` inside [low, high]. */
function pin(value: number, low: number, high: number): number {
  if (value < low) return low;
  if (value > high) return high;
  return value;
}

/**
 * Log return over the last `lookback` bars, or null when the series does not
 * reach that far back or either endpoint is missing/non-positive. Log
 * returns keep a +x% rally and the matching -x% drop symmetric around the
 * trigger band.
 */
function logReturnOver(closes: CloseSeries, lookback: number): number | null {
  if (closes.length <= lookback) return null;
  const latest = closes[closes.length - 1];
  const earlier = closes[closes.length - 1 - lookback];
  const usable = (v: number | null | undefined): v is number =>
    v !== null && v !== undefined && v > 0;
  if (!usable(latest) || !usable(earlier)) return null;
  return Math.log(latest / earlier);
}

/**
 * Append this batch's close (rescaled to a plain price) to every symbol's
 * series. Runs even during warm-up, so by the first scored bar the lookbacks
 * already have their history.
 */
function rememberCloses(state: BarsState, symbols: string[]): void {
  for (const symbol of symbols) {
    const series = closeHistory.get(symbol) ?? [];
    const rawClose = state.close(symbol);
    const meta = state.symbols.get(symbol);
    series.push(
      rawClose === null || meta === undefined
        ? null
        : Number(rawClose) / 10 ** meta.price_scale,
    );
    closeHistory.set(symbol, series);
  }
}

/**
 * Turn a desired spend (quote units, as a float) into a buy order, or null
 * when the floored amount falls under the harness minimum notional.
 */
function buyOrderFor(symbol: string, spendQuote: number, minNotional: bigint): OrderInput | null {
  const notional = BigInt(Math.floor(spendQuote));
  if (notional < minNotional || notional <= 0n) return null;
  return {
    side: 'buy',
    symbol,
    notional_quote_units: notional,
    max_slippage_bps: RULES.slippageBps,
  };
}

/**
 * The opening move: buy every priced symbol at its equal-weight slice (or
 * the weight cap, whichever binds), fully invested from the first scored
 * bar. Returns null when nothing is priced yet, signalling the caller to
 * try again next batch instead of marking the basket open.
 */
function openingBasket(state: BarsState, ctx: BatchContext): OrderInput[] | null {
  const priced = ctx.symbols.filter((symbol) => state.close(symbol) !== null);
  if (priced.length === 0) return null;
  const weight = Math.min(ctx.sliceWeight, ctx.weightCap);
  const orders: OrderInput[] = [];
  for (const symbol of priced.slice(0, ctx.maxOrders)) {
    const order = buyOrderFor(symbol, ctx.equityQuote * weight, ctx.minNotional);
    if (order !== null) orders.push(order);
  }
  return orders;
}

/**
 * Classify the fast move: the base target multiple for a rally or a drop,
 * or null when the move sits inside the trigger band and the position
 * should simply be held.
 */
function baseMultipleFor(fastMove: number): number | null {
  if (fastMove > RULES.triggerBand) return RULES.rallyMultiple;
  if (fastMove < -RULES.triggerBand) return RULES.dipMultiple;
  return null;
}

/**
 * Bend a base multiple by the slow trend and express it as a portfolio
 * weight. The guard saturates: however strong the 24-bar trend, it moves
 * the target by at most `guardShift` slices, and the result is floored at
 * zero, capped by the multiple ceiling, then by the harness weight cap.
 */
function guardedTargetWeight(
  baseMultiple: number,
  slowMove: number,
  ctx: BatchContext,
): number {
  const guard = RULES.guardShift * pin(slowMove / RULES.guardSaturation, -1, 1);
  const multiple = pin(baseMultiple + guard, 0, RULES.multipleCeiling);
  return Math.min(multiple * ctx.sliceWeight, ctx.weightCap);
}

/**
 * Walk the basket once and split the symbols that triggered into sells to
 * place now and buys to fund afterwards. A symbol only trades when the gap
 * between its target value and its current value clears the hysteresis
 * band; sells are sized as the fraction of the holding that closes the gap.
 */
function collectIntents(
  state: BarsState,
  ctx: BatchContext,
): { sells: OrderInput[]; wantedBuys: WantedBuy[] } {
  const sells: OrderInput[] = [];
  const wantedBuys: WantedBuy[] = [];
  const deadBandQuote = RULES.hysteresisOfEquity * ctx.equityQuote;

  for (const symbol of ctx.symbols) {
    const closes = closeHistory.get(symbol) ?? [];
    const fastMove = logReturnOver(closes, RULES.fastLookback);
    if (fastMove === null) continue;
    const baseMultiple = baseMultipleFor(fastMove);
    if (baseMultiple === null) continue;

    const slowMove = logReturnOver(closes, RULES.slowLookback) ?? 0;
    const targetWeight = guardedTargetWeight(baseMultiple, slowMove, ctx);

    const holding = state.positions.get(symbol);
    const heldValueQuote =
      holding === undefined ? 0 : Number(state.value(symbol, holding.qty));
    const gapQuote = targetWeight * ctx.equityQuote - heldValueQuote;

    if (gapQuote < -deadBandQuote && holding !== undefined && holding.qty > 0n) {
      const sellFraction = Math.min(1, -gapQuote / heldValueQuote);
      const qty = BigInt(Math.floor(Number(holding.qty) * sellFraction));
      if (qty > 0n) {
        sells.push({ side: 'sell', symbol, qty, max_slippage_bps: RULES.slippageBps });
      }
    } else if (gapQuote > deadBandQuote && state.close(symbol) !== null) {
      wantedBuys.push({ symbol, notionalQuote: gapQuote });
    }
  }
  return { sells, wantedBuys };
}

/**
 * Fund the wanted buys from cash on hand only — proceeds from sells decided
 * in this same reply land a bar later, too late to spend. If the wish list
 * exceeds the cash, every buy shrinks by the same proportion so no symbol
 * is favoured by iteration order.
 */
function fundBuys(state: BarsState, ctx: BatchContext, wantedBuys: WantedBuy[]): OrderInput[] {
  const cashQuote = Number(state.cash);
  const wantedTotal = wantedBuys.reduce((sum, buy) => sum + buy.notionalQuote, 0);
  const mustShrink = wantedTotal > cashQuote && wantedTotal > 0;

  const orders: OrderInput[] = [];
  for (const buy of wantedBuys) {
    const spend = mustShrink ? (buy.notionalQuote * cashQuote) / wantedTotal : buy.notionalQuote;
    const order = buyOrderFor(buy.symbol, spend, ctx.minNotional);
    if (order !== null) orders.push(order);
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((entry) => entry.symbol);
    rememberCloses(state, symbols);
    if (state.warmingUp) return [];

    const equityQuote = Number(state.equity);
    if (equityQuote <= 0) return [];

    const { caps, fees } = state.hello;
    const ctx: BatchContext = {
      symbols,
      equityQuote,
      sliceWeight: 1 / symbols.length,
      weightCap: caps.max_weight_bps / Number(BPS),
      minNotional: BigInt(fees.min_notional_quote_units),
      maxOrders: caps.max_orders_per_bar,
    };

    if (!basketOpened) {
      const opening = openingBasket(state, ctx);
      if (opening === null) return [];
      basketOpened = true;
      return opening;
    }

    // Between checks the basket rides untouched; only the close history
    // (already recorded above) keeps growing.
    if (batch.seq % RULES.checkEveryBars !== 0) return [];

    const { sells, wantedBuys } = collectIntents(state, ctx);
    const buys = fundBuys(state, ctx, wantedBuys);
    return [...sells, ...buys].slice(0, ctx.maxOrders);
  },
});
