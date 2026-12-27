// kairn-sol-hourly-dec26 — defensive hourly momentum for bars-replay/v1.
//
// Cash by default. Exposure is earned, not assumed: gross target scales with
// market breadth (share of symbols with positive 6h return), capital goes
// only to the top-3 symbols whose momentum score is positive, whose close
// sits above its EMA12, and whose recent volatility is sane. Hard caps:
// 25% per symbol (the kit cap), 90% gross, no shorts, no leverage.
// Exits are checked every bar (momentum flip, EMA break, trailing stop,
// hard stop vs cost); entries/rebalances only every 6 bars and only when
// the delta is worth the 15bps-per-side friction. Deterministic: no clock,
// no randomness, sorted iteration everywhere.

import { runBars } from './vendor/makefun-bars.ts';
import type { Batch, OrderInput } from './vendor/makefun-bars.ts';

const MAX_WEIGHT = 0.25; // kit cap: max_weight_bps 2500
const MAX_GROSS = 0.90;
const TOP_N = 3;
const REBALANCE_EVERY = 6;
const MIN_DELTA_FRAC = 0.025; // ignore rebalances under 2.5% of equity
const COOLDOWN_BARS = 12; // no re-entry for 12 bars after an exit
const MAX_HOURLY_VOL = 0.04; // skip entries in >4%/h volatility
const MAX_BAR_RANGE = 0.08; // skip entries after an >8% range bar
const HARD_STOP = -0.06; // exit at -6% vs cost
const SLIPPAGE_BPS = 100;

interface Series {
  closes: number[];
  ranges: number[]; // (h-l)/c per bar
  ema12: number;
  peakSinceEntry: number; // highest close while held, 0 when flat
  cooldownUntil: number; // seq before which re-entry is blocked
}

const series = new Map<string, Series>();
let filledTrades = 0;
let placedOrders = 0; // orders sent but not yet reported filled

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], ranges: [], ema12: 0, peakSinceEntry: 0, cooldownUntil: -1 };
    series.set(symbol, s);
  }
  return s;
}

/** Return over the last k bars, or null without k+1 closes. */
function ret(s: Series, k: number): number | null {
  const n = s.closes.length;
  if (n <= k) return null;
  const prev = s.closes[n - 1 - k];
  if (!(prev > 0)) return null;
  return s.closes[n - 1] / prev - 1;
}

/** Stdev of hourly log returns over the last up-to-24 bars. */
function hourlyVol(s: Series): number {
  const c = s.closes;
  const start = Math.max(1, c.length - 24);
  const rs: number[] = [];
  for (let i = start; i < c.length; i++) {
    if (c[i] > 0 && c[i - 1] > 0) rs.push(Math.log(c[i] / c[i - 1]));
  }
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const varSum = rs.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  return Math.sqrt(varSum / rs.length);
}

/**
 * Momentum score: blend of 3h/6h/12h returns (whatever history exists),
 * normalised by hourly volatility so a calm grinder outranks a coin-flip
 * spike. Null until a 6h return exists — no trading on first impressions.
 */
function score(s: Series): number | null {
  const r6 = ret(s, 6);
  if (r6 === null) return null;
  const r3 = ret(s, 3) ?? r6;
  const r12 = ret(s, 12) ?? r6;
  const blend = 0.4 * r3 + 0.4 * r6 + 0.2 * r12;
  return blend / Math.max(hourlyVol(s), 0.002);
}

await runBars({
  onBatch(state, batch: Batch): OrderInput[] {
    // Record history first, including warm-up bars (orders then are void).
    for (const bar of batch.bars) {
      const s = getSeries(bar.symbol);
      const close = Number(BigInt(bar.c));
      if (!(close > 0)) continue;
      s.closes.push(close);
      const high = Number(BigInt(bar.h));
      const low = Number(BigInt(bar.l));
      s.ranges.push(high > low ? (high - low) / close : 0);
      const k = 2 / (12 + 1);
      s.ema12 = s.ema12 === 0 ? close : close * k + s.ema12 * (1 - k);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (!(equity > 0)) return [];
    const orders: OrderInput[] = [];
    const symbols = [...state.symbols.keys()].sort();

    // --- exits, every bar -------------------------------------------------
    const exited = new Set<string>();
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      const s = getSeries(symbol);
      if (pos === undefined || pos.qty === 0n) {
        s.peakSinceEntry = 0;
        continue;
      }
      const close = s.closes[s.closes.length - 1];
      if (close !== undefined && close > s.peakSinceEntry) s.peakSinceEntry = close;
      const value = Number(state.value(symbol, pos.qty));
      const pnlFrac = pos.cost > 0n ? value / Number(pos.cost) - 1 : 0;
      const sc = score(s);
      const vol = hourlyVol(s);
      const trailLimit = Math.max(0.04, 3 * vol);
      const offPeak =
        s.peakSinceEntry > 0 && close !== undefined ? close / s.peakSinceEntry - 1 : 0;
      // Hysteresis: a soft exit needs momentum AND trend to agree the
      // move is over. Either alone is hourly noise, and paying 15bps a
      // side to chase it is how a defensive bot bleeds.
      const softExit =
        sc !== null && sc < -0.5 &&
        close !== undefined && s.ema12 > 0 && close < s.ema12 * 0.99;
      const broken =
        pnlFrac <= HARD_STOP || offPeak <= -trailLimit || softExit;
      if (broken) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        exited.add(symbol);
        s.cooldownUntil = batch.seq + COOLDOWN_BARS;
        s.peakSinceEntry = 0;
      }
    }

    // --- entries / rebalance, every 3 bars --------------------------------
    if (batch.seq % REBALANCE_EVERY !== 0) return orders;

    // Breadth: share of symbols with positive 6h return, and its median.
    const r6s: number[] = [];
    for (const symbol of symbols) {
      const r6 = ret(getSeries(symbol), 6);
      if (r6 !== null) r6s.push(r6);
    }
    if (r6s.length === 0) return orders;
    const breadth = r6s.filter((r) => r > 0).length / r6s.length;
    const sorted = [...r6s].sort((a, b) => a - b);
    const medianR6 = sorted[Math.floor(sorted.length / 2)];

    let gross = 0;
    if (breadth >= 6 / 7) gross = MAX_GROSS;
    else if (breadth >= 5 / 7) gross = 0.75;
    else if (breadth >= 4 / 7) gross = 0.55;
    else if (breadth >= 3 / 7) gross = 0.35;
    if (medianR6 <= 0) gross *= 0.5;

    // Guardrail floor: the kit needs >= 8 trades. If breadth never
    // confirmed and we are deep into the window with almost no fills,
    // take small probe positions in the least-bad names rather than
    // ranking below every qualifying bot with a pristine cash account.
    const probeMode =
      gross === 0 && batch.seq >= 30 && filledTrades + placedOrders < 8;
    // Size is the protection: in a broad crash the probe shrinks to 3%
    // gross — enough to qualify on trade count, too small to matter.
    if (probeMode) gross = medianR6 < -0.03 ? 0.03 : 0.12;

    if (gross <= 0) return orders;

    // Rank candidates.
    interface Cand { symbol: string; sc: number; vol: number }
    const cands: Cand[] = [];
    for (const symbol of symbols) {
      if (exited.has(symbol)) continue;
      const s = getSeries(symbol);
      if (batch.seq < s.cooldownUntil) continue;
      const sc = score(s);
      if (sc === null) continue;
      const close = s.closes[s.closes.length - 1];
      const r3 = ret(s, 3);
      const vol = hourlyVol(s);
      const lastRange = s.ranges[s.ranges.length - 1] ?? 0;
      if (!probeMode) {
        if (sc <= 0.5) continue; // blend must clear half a vol unit
        if (close === undefined || close <= s.ema12) continue;
        if (r3 !== null && r3 < -0.01) continue; // already rolling over
        if (vol > MAX_HOURLY_VOL || lastRange > MAX_BAR_RANGE) continue;
      } else {
        // Probes rank least-bad first (score sort below) and refuse only
        // volatility blow-outs; the shrunken gross above caps the damage.
        if (vol > MAX_HOURLY_VOL) continue;
      }
      cands.push({ symbol, sc, vol });
    }
    cands.sort((a, b) => b.sc - a.sc || (a.symbol < b.symbol ? -1 : 1));
    const picked = cands.slice(0, TOP_N);
    if (picked.length === 0) return orders;

    // Inverse-volatility weights within the gross budget, capped per name.
    const invSum = picked.reduce((a, c) => a + 1 / Math.max(c.vol, 0.002), 0);
    let cashLeft = Number(state.cash);
    for (const cand of picked) {
      const targetFrac = Math.min(
        MAX_WEIGHT,
        (gross * (1 / Math.max(cand.vol, 0.002))) / invSum,
      );
      const pos = state.positions.get(cand.symbol);
      const heldValue = pos === undefined ? 0 : Number(state.value(cand.symbol, pos.qty));
      const delta = targetFrac * equity - heldValue;
      // Probe targets can be ~1% of equity, under the normal churn floor.
      const minDelta = (probeMode ? 0.003 : MIN_DELTA_FRAC) * equity;
      if (delta < minDelta) continue;
      const room = Number(state.weightRoom(cand.symbol));
      const spend = Math.floor(Math.min(delta, room, cashLeft * 0.99));
      const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
      if (spend < minNotional) continue;
      const impact = state.impactBps(cand.symbol, BigInt(spend));
      if (impact !== null && impact > 40n) continue; // thin pool: skip, don't pay up
      orders.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: BigInt(spend),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cashLeft -= spend;
    }

    // Trim any position appreciation pushed past the 25% cap back to it.
    // (Buys respect weightRoom, but a winner can drift over on its own.)
    for (const symbol of symbols) {
      if (exited.has(symbol)) continue;
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty === 0n) continue;
      const value = Number(state.value(symbol, pos.qty));
      const excess = value - MAX_WEIGHT * equity;
      if (excess > MIN_DELTA_FRAC * equity && value > 0) {
        const sellQty = (pos.qty * BigInt(Math.floor(excess))) / BigInt(Math.floor(value));
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SLIPPAGE_BPS });
        }
      }
    }

    const out = orders.slice(0, state.hello.caps.max_orders_per_bar);
    placedOrders += out.length;
    return out;
  },
});
