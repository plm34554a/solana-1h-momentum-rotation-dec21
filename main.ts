// Solana 1H paper-trading bot: concentrated, risk-scaled momentum rotation.
//
// Design (72 hourly bars, long-only, 25% max weight, ~15 bps round-trip cost,
// must beat an equal-weight buy-and-hold of 7 symbols, >= 8 trades, DD <= 25%):
//
// - Start equal-weight across the universe (like the baseline) so the first
//   hours are not spent in cash while history builds.
// - Every 6 bars, rank symbols by volatility-normalised momentum (6h and 12h
//   log returns divided by realised hourly vol), with a penalty for trading
//   below the 12-bar EMA. Hold only the top 3.
// - Size by signal strength: strong positive scores get the full 25% weight
//   cap, weak/negative scores a small probe slice, so a falling market
//   leaves most capital in cash instead of riding buy-and-hold down, while a
//   rising market is held concentrated in the leaders (which is how it can
//   beat the equal-weight baseline). If the median score is deeply negative
//   (broad risk-off), all slices are halved.
// - Hourly risk exits between rebalances: a 3.5% stop from the entry
//   reference close, and a trailing exit once a position is up >6% and falls
//   2.5% from its peak close. Stopped symbols cool down until after the next
//   rebalance so they are not immediately re-bought.
// - Sells settle before buys: when a rebalance sells anything, the buys are
//   sent on the next bar with the proceeds in cash.
//
// Everything is deterministic: no clock, no environment, no randomness.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TOP_K = 3;
const REBALANCE_EVERY = 6;
const MAX_SLIPPAGE_BPS = 300;
const STOP_LOSS = 0.035;
const TRAIL_ARM = 0.06;
const TRAIL_DROP = 0.025;

const closes = new Map<string, number[]>(); // symbol -> closes (as numbers; ratios only)
const entryRef = new Map<string, number>(); // symbol -> close when first seen held
const peakRef = new Map<string, number>(); // symbol -> highest close since entry
const cooldownUntil = new Map<string, number>(); // symbol -> seq before which no re-buy
let pendingBuys: Map<string, number> | null = null; // targets to buy next bar, after sells fill
let fillsSeen = 0;

/** Volatility-normalised 6h/12h momentum with an EMA trend penalty. */
function score(symbol: string): number | null {
  const series = closes.get(symbol) ?? [];
  if (series.length < 7) return null;
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - 24); i < series.length; i++) {
    rets.push(Math.log(series[i] / series[i - 1]));
  }
  let vol = 0.01;
  if (rets.length > 3) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  }
  vol = Math.max(vol, 0.0015);
  let total = 0;
  let weight = 0;
  for (const [lookback, w] of [[6, 1], [12, 2]] as const) {
    if (series.length > lookback) {
      total += (w * Math.log(series[series.length - 1] / series[series.length - 1 - lookback]))
        / (vol * Math.sqrt(lookback));
      weight += w;
    }
  }
  if (weight === 0) return null;
  let value = total / weight;
  if (series.length >= 12) {
    let ema = series[0];
    for (const c of series.slice(1)) ema += (2 / 13) * (c - ema);
    if (series[series.length - 1] < ema) value -= 0.5;
  }
  return value;
}

/** Desired fraction of equity per symbol at this rebalance. */
function targetWeights(state: BarsState, seq: number): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const scored: { value: number; symbol: string }[] = [];
  for (const symbol of symbols) {
    if (state.close(symbol) === null) continue;
    const value = score(symbol);
    if (value !== null && seq >= (cooldownUntil.get(symbol) ?? -1)) {
      scored.push({ value, symbol });
    }
  }
  if (scored.length === 0) {
    // No history yet: mirror the equal-weight baseline.
    const priced = symbols.filter((s) => state.close(s) !== null);
    return new Map(priced.map((s) => [s, Math.min(0.25, 1 / priced.length)]));
  }
  scored.sort((a, b) => b.value - a.value || (a.symbol < b.symbol ? -1 : 1));
  const sortedValues = scored.map((x) => x.value).sort((a, b) => a - b);
  const median = sortedValues[Math.floor(sortedValues.length / 2)];
  const riskOff = median < -0.5 ? 0.5 : 1;
  const targets = new Map<string, number>();
  for (const { value, symbol } of scored.slice(0, TOP_K)) {
    const frac = value > 0.3 ? 0.25 : value > 0 ? 0.15 : 0.06;
    targets.set(symbol, Math.max(0.04, frac * riskOff));
  }
  return targets;
}

function buyOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let budget = (state.cash * 99n) / 100n;
  const orders: OrderInput[] = [];
  const ordered = [...targets.entries()].sort((a, b) => b[1] - a[1]);
  for (const [symbol, frac] of ordered) {
    const held = state.positions.get(symbol);
    const current = held ? state.value(symbol, held.qty) : 0n;
    let need = BigInt(Math.floor(frac * equity)) - current;
    const room = state.weightRoom(symbol);
    if (need > room) need = room;
    if (need > budget) need = budget;
    // 5% of equity floor: smaller top-ups cost more in fees than they earn.
    const floor = minNotional > BigInt(Math.floor(0.05 * equity))
      ? minNotional
      : BigInt(Math.floor(0.05 * equity));
    if (need >= floor) {
      orders.push({
        side: 'buy', symbol, notional_quote_units: need,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      budget -= need;
    }
  }
  return orders;
}

/** Hourly stop-loss / trailing-profit exits for held positions. */
function riskExits(state: BarsState, seq: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, holding] of state.positions) {
    const closeBig = state.close(symbol);
    if (closeBig === null) continue;
    const close = Number(closeBig);
    if (!entryRef.has(symbol)) {
      entryRef.set(symbol, close);
      peakRef.set(symbol, close);
    }
    peakRef.set(symbol, Math.max(peakRef.get(symbol)!, close));
    const entry = entryRef.get(symbol)!;
    const stopped = close < entry * (1 - STOP_LOSS);
    const trailing = peakRef.get(symbol)! > entry * (1 + TRAIL_ARM)
      && close < peakRef.get(symbol)! * (1 - TRAIL_DROP);
    if (stopped || trailing) {
      orders.push({
        side: 'sell', symbol, qty: holding.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cooldownUntil.set(symbol, seq + REBALANCE_EVERY + 1);
      entryRef.delete(symbol);
      peakRef.delete(symbol);
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    for (const fill of batch.fills) {
      if (fill.status === 'filled') fillsSeen++;
    }
    for (const bar of batch.bars) {
      const series = closes.get(bar.symbol) ?? [];
      series.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, series);
    }
    for (const symbol of [...entryRef.keys()]) {
      if (!state.positions.has(symbol)) {
        entryRef.delete(symbol);
        peakRef.delete(symbol);
      }
    }
    if (state.warmingUp) return [];
    const rel = seq - state.warmupBars;

    if (pendingBuys !== null) {
      const targets = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, targets);
    }

    const exits = riskExits(state, seq);
    if (exits.length > 0) return exits;

    if (rel % REBALANCE_EVERY !== 0) return [];

    const targets = targetWeights(state, seq);
    const equity = Number(state.equity);
    const sells: OrderInput[] = [];
    for (const [symbol, holding] of state.positions) {
      const current = state.value(symbol, holding.qty);
      const wanted = BigInt(Math.floor((targets.get(symbol) ?? 0) * equity));
      if (wanted === 0n) {
        sells.push({
          side: 'sell', symbol, qty: holding.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        entryRef.delete(symbol);
        peakRef.delete(symbol);
      } else if (current - wanted > BigInt(Math.floor(0.12 * equity))) {
        const excessQty = (holding.qty * (current - wanted)) / (current > 0n ? current : 1n);
        if (excessQty > 0n) {
          sells.push({
            side: 'sell', symbol, qty: excessQty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      }
    }
    if (sells.length > 0) {
      pendingBuys = targets;
      return sells;
    }
    return buyOrders(state, targets);
  },
});
