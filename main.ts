// Counter-trend basket with a slow trend guard — hourly Solana bars.
//
// Idea: at hourly horizons these assets mean-revert more than they trend, so
// the bot starts as an equal-weight basket (like buy-and-hold), then, every
// 4 bars, trims a symbol that has just rallied hard over 6 hours and tops up
// one that has just dropped hard, harvesting the oscillation instead of
// chasing it. A slow 24-hour trend guard shifts both targets: in a strong
// uptrend it trims less and buys dips bigger; in a strong downtrend it
// trims to cash and only nibbles at dips, so a persistent move is not fought
// at full size. Between the bands it does nothing, and a 2%-of-equity
// hysteresis keeps turnover (and the 10 bps fee) low.
//
// Deterministic: no clock, no randomness, no network, no environment reads.
// Orders decided on bar k fill at bar k+1's open (harness latency); a sell's
// proceeds cannot fund a buy in the same reply, so buys are scaled to the
// cash on hand.

import { BPS, runBars, type OrderInput } from './vendor/makefun-bars.ts';

/** Bars between rebalancing checks. */
const CHECK_EVERY = 4;
/** Fast signal horizon (bars) for the counter-trend move. */
const FAST_BARS = 6;
/** Slow trend-guard horizon (bars). */
const SLOW_BARS = 24;
/** 6-bar log move beyond which a symbol is trimmed / topped up. */
const BAND = 0.02;
/** Target exposure multiple (of the equal-weight slice) after a rally. */
const RALLY_TARGET = 0.0;
/** Target exposure multiple after a drop. */
const DIP_TARGET = 1.15;
/** How far the 24-bar trend can shift either target, in slice multiples. */
const TREND_SHIFT = 0.4;
/** 24-bar log move that saturates the trend guard. */
const TREND_SATURATION = 0.04;
/** Hard ceiling on a target, in slice multiples (weight cap also applies). */
const MAX_MULTIPLE = 1.75;
/** Ignore target changes smaller than this fraction of equity. */
const HYSTERESIS = 0.02;
/** Generous slippage bound: fills are next-open, impact is tiny at our size. */
const MAX_SLIPPAGE_BPS = 500;

/** Close history per symbol, one entry per batch (null before its first bar). */
const history = new Map<string, (number | null)[]>();
let started = false;

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

function logMove(closes: (number | null)[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - bars];
  if (now === null || now === undefined || then === null || then === undefined || now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const symbol of symbols) {
      const closes = history.get(symbol) ?? [];
      const close = state.close(symbol);
      const scale = state.symbols.get(symbol);
      closes.push(close === null || scale === undefined ? null : Number(close) / 10 ** scale.price_scale);
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const slice = 1 / symbols.length;
    const weightCap = caps.max_weight_bps / Number(BPS);

    // Opening basket: equal weight in everything priced, fully invested.
    if (!started) {
      const priced = symbols.filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      started = true;
      const weight = Math.min(slice, weightCap);
      const orders: OrderInput[] = [];
      for (const symbol of priced.slice(0, caps.max_orders_per_bar)) {
        const notional = BigInt(Math.floor(equity * weight));
        if (notional >= minNotional && notional > 0n) {
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      return orders;
    }

    if (batch.seq % CHECK_EVERY !== 0) return [];

    const sells: OrderInput[] = [];
    const buys: { symbol: string; notional: number }[] = [];

    for (const symbol of symbols) {
      const closes = history.get(symbol) ?? [];
      const fast = logMove(closes, FAST_BARS);
      if (fast === null) continue;
      let base: number;
      if (fast > BAND) base = RALLY_TARGET;
      else if (fast < -BAND) base = DIP_TARGET;
      else continue; // inside the band: hold whatever we have

      const slow = logMove(closes, SLOW_BARS) ?? 0;
      const guard = TREND_SHIFT * clamp(slow / TREND_SATURATION, -1, 1);
      const targetWeight = Math.min(clamp(base + guard, 0, MAX_MULTIPLE) * slice, weightCap);

      const position = state.positions.get(symbol);
      const currentValue = position === undefined ? 0 : Number(state.value(symbol, position.qty));
      const diff = targetWeight * equity - currentValue;
      if (diff < -HYSTERESIS * equity && position !== undefined && position.qty > 0n) {
        const fraction = Math.min(1, -diff / currentValue);
        const qty = BigInt(Math.floor(Number(position.qty) * fraction));
        if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (diff > HYSTERESIS * equity && state.close(symbol) !== null) {
        buys.push({ symbol, notional: diff });
      }
    }

    // Buys must be funded from cash on hand (sell proceeds land next bar).
    const cash = Number(state.cash);
    const totalBuy = buys.reduce((sum, b) => sum + b.notional, 0);
    const buyOrders: OrderInput[] = [];
    for (const buy of buys) {
      const scaled = totalBuy > cash && totalBuy > 0 ? (buy.notional * cash) / totalBuy : buy.notional;
      const notional = BigInt(Math.floor(scaled));
      if (notional >= minNotional && notional > 0n) {
        buyOrders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    return [...sells, ...buyOrders].slice(0, caps.max_orders_per_bar);
  },
});
