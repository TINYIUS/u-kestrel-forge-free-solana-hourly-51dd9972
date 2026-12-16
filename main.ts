// Free Solana Hourly Bars Sprint entry.
//
// Deterministic, long-only, cross-sectional momentum / regime strategy for the
// agent-fun/bars-replay/v1 protocol (hello -> batch -> reply orders -> done).
// Orders decided on bar k fill at bar k+1 open (1-bar latency), so every signal
// below uses only closes already seen. No network, no clock, no randomness.
//
// The final window is only 72 hourly bars and a prize requires beating an
// equal-weight buy-and-hold of all seven symbols. Cash wins a falling window
// but forfeits a rising one; holding the whole basket merely ties buy-and-hold
// minus fees. Local replay on the kit's dev window (and synthetic regimes)
// showed the two failure modes to avoid: (a) chasing a 12-bar bounce to full
// exposure just before it reverses, and (b) churn -- every round trip pays
// 10 bps fee + 5 bps slippage + pool price impact on each side. So this bot:
//   1. starts 65% invested in a liquid starter basket (never flat-footed if
//      the window rips, never all-in before any signal exists);
//   2. every 12 bars ranks symbols by volatility-adjusted 12/24-bar momentum
//      penalised for overextension above trend, for a collapsing last 6 bars,
//      and for the pool impact of trading them; concentrates into the top 4
//      positive scores (incumbents get a small hysteresis bonus so near-ties
//      do not rotate) with sqrt-volatility weights under the 25% cap;
//   3. scales total exposure by market regime (median momentum + breadth),
//      but moves exposure at most 25 points per rebalance, so one bounce
//      cannot flip it from cash to all-in (a crash check can de-risk faster);
//   4. cools down 8 bars after fully selling a symbol before rebuying it,
//      skips rebalance trades under 7.5% of equity, and cuts positions that
//      break down hard between rebalances.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// ---- parameters -----------------------------------------------------------
const REBALANCE_EVERY = 12; // bars between full target-weight rebalances
const TOP_N = 5;
const MIN_TRADE_FRAC = 0.075; // skip rebalance trades under 7.5% of equity
const MAX_SLIPPAGE_BPS = 150; // bound vs decision close; retry next rebalance
const STOP_LOSS = -0.05; // cut a position 5% under cost if momentum is weak
const TRAIL_ARM = 0.07; // trailing exit arms after +7% over cost ...
const TRAIL_GIVEBACK = 0.04; // ... and exits 4% below the best close since entry
const COOLDOWN_BARS = 8; // no rebuy for this long after a full sell
const STARTER_EXPOSURE = 0.65;
const MAX_EXPOSURE_STEP = 0.25; // exposure moves at most this per rebalance

// Starter basket weights (before scaling to STARTER_EXPOSURE): majors / deep
// pools overweight, high-beta memes underweight.
const STARTER: Record<string, number> = {
  SOL: 0.25,
  WETH: 0.2,
  JITOSOL: 0.15,
  RAY: 0.15,
  FARTCOIN: 0.1,
  WIF: 0.075,
  POPCAT: 0.075,
};

// ---- state ----------------------------------------------------------------
const closes = new Map<string, number[]>();
const peakSinceEntry = new Map<string, number>();
const lastFullSellSeq = new Map<string, number>();
let filledTrades = 0;
let pendingTarget: Map<string, number> | null = null;
let started = false;
let lastExposure = STARTER_EXPOSURE;

function priceOf(state: BarsState, symbol: string): number | null {
  const raw = state.close(symbol);
  const meta = state.symbols.get(symbol);
  if (raw === null || meta === undefined) return null;
  return Number(raw) / 10 ** meta.price_scale;
}

function ret(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  const now = hist[hist.length - 1]!;
  const then = hist[hist.length - 1 - bars]!;
  return then > 0 ? now / then - 1 : null;
}

function ema(hist: number[], span: number): number | null {
  if (hist.length < span) return null;
  let e = 0;
  for (let i = 0; i < span; i++) e += hist[i]!;
  e /= span;
  const k = 2 / (span + 1);
  for (let i = span; i < hist.length; i++) e += k * (hist[i]! - e);
  return e;
}

function hourlyVol(hist: number[], bars: number): number {
  const n = Math.min(bars, hist.length - 1);
  if (n < 3) return 0.01;
  let mean = 0;
  const rs: number[] = [];
  for (let i = hist.length - n; i < hist.length; i++) {
    const r = Math.log(hist[i]! / hist[i - 1]!);
    rs.push(r);
    mean += r;
  }
  mean /= n;
  let v = 0;
  for (const r of rs) v += (r - mean) * (r - mean);
  return Math.sqrt(v / n);
}

interface Scored {
  symbol: string;
  score: number;
  mom12: number;
  mom6: number;
  vol: number;
}

function scoreSymbols(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const hist = closes.get(symbol) ?? [];
    if (hist.length < 7 || priceOf(state, symbol) === null) continue;
    const r3 = ret(hist, 3) ?? 0;
    const r6 = ret(hist, 6) ?? 0;
    const r12 = ret(hist, 12) ?? r6;
    const r24 = ret(hist, 24) ?? r12;
    const slow = ema(hist, 18);
    const price = hist[hist.length - 1]!;
    const stretch = slow !== null && slow > 0 ? price / slow - 1 : 0;
    const vol = hourlyVol(hist, 24);
    const probe = (state.equity * 20n) / 100n;
    const impact = state.impactBps(symbol, probe);
    const impactCost = impact === null ? 0.002 : Number(impact) / 10_000;
    // Volatility-adjusted momentum (a Sharpe-like ratio over ~12 bars),
    // minus overextension, a collapsing recent leg, a 3-bar blow-off, and
    // trading impact. Units are roughly "return per unit of 12-bar vol".
    const mom = 0.3 * r12 + 0.7 * r24;
    const score =
      mom / Math.max(0.012, vol * Math.sqrt(12)) -
      6 * Math.max(0, stretch - 0.02) -
      4 * Math.max(0, -r6 - 0.01) -
      3 * Math.max(0, r3 - 0.03) -
      25 * impactCost;
    out.push({ symbol, score: score + (state.positions.has(symbol) ? 0.2 : 0), mom12: r12, mom6: r6, vol });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

function regimeExposure(scored: Scored[]): number {
  if (scored.length === 0) return 0;
  const moms = scored.map((s) => s.mom12).sort((a, b) => a - b);
  const median = moms[Math.floor(moms.length / 2)]!;
  const breadth = scored.filter((s) => s.score > 0).length / scored.length;
  let exposure: number;
  if (median > 0.02 && breadth >= 0.5) exposure = 0.98;
  else if (median > 0.005) exposure = 0.95;
  else if (median > -0.005) exposure = 0.85;
  else if (median > -0.02) exposure = 0.6;
  else if (median > -0.04) exposure = 0.3;
  else exposure = 0.1;
  if (breadth < 0.3) exposure = Math.min(exposure, 0.35);
  return exposure;
}

function targetWeights(state: BarsState, tradeSeq: number): Map<string, number> {
  const scored = scoreSymbols(state);
  const target = new Map<string, number>();
  if (scored.length === 0) return target;
  const wanted = regimeExposure(scored);
  // Exposure rate limit: one bounce cannot flip cash -> all-in.
  const exposure = Math.max(
    lastExposure - MAX_EXPOSURE_STEP,
    Math.min(lastExposure + MAX_EXPOSURE_STEP, wanted),
  );
  lastExposure = exposure;
  if (exposure <= 0.01) return target;
  const cap = state.hello.caps.max_weight_bps / 10_000;
  const picks = scored
    .filter((s) => {
      if (s.score <= 0.05 || s.mom6 <= -0.025) return false;
      const soldAt = lastFullSellSeq.get(s.symbol);
      const held = state.positions.has(s.symbol);
      if (!held && soldAt !== undefined && tradeSeq - soldAt < COOLDOWN_BARS && s.score < 0.8) return false;
      return true;
    })
    .slice(0, TOP_N);
  if (picks.length === 0) return target;
  // Sqrt-volatility weights (a mild high-beta tilt: in a rising window the
  // high-beta names are what beat an equal-weight basket), capped at 25%.
  let weights = picks.map((s) => Math.sqrt(Math.max(0.004, s.vol)));
  for (let iter = 0; iter < 8; iter++) {
    const sum = weights.reduce((a, b) => a + b, 0);
    weights = weights.map((w) => (w / sum) * exposure);
    let excess = 0;
    weights = weights.map((w) => {
      if (w > cap) {
        excess += w - cap;
        return cap;
      }
      return w;
    });
    if (excess <= 1e-9) break;
    const room = weights.map((w) => Math.max(0, cap - w));
    const roomSum = room.reduce((a, b) => a + b, 0);
    if (roomSum <= 1e-9) break;
    weights = weights.map((w, i) => w + (excess * room[i]!) / roomSum);
  }
  picks.forEach((s, i) => target.set(s.symbol, weights[i]!));
  return target;
}

// Turn target weights into orders. Sells first; buys limited to cash on hand
// (sell proceeds land next bar, so a shortfall is retried via pendingTarget).
function ordersToward(
  state: BarsState,
  target: Map<string, number>,
  tradeSeq: number,
  minTradeFrac: number = MIN_TRADE_FRAC,
): OrderInput[] {
  const { caps, fees } = state.hello;
  const equity = Number(state.equity);
  const minTrade = Math.max(Number(BigInt(fees.min_notional_quote_units)), equity * minTradeFrac);
  const sells: SellInput[] = [];
  const buys: BuyInput[] = [];
  let cash = state.cash;
  let shortfall = false;
  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    const heldValue = held === undefined ? 0 : Number(state.value(symbol, held.qty));
    const want = (target.get(symbol) ?? 0) * equity;
    const diff = want - heldValue;
    if (held !== undefined && held.qty > 0n && heldValue > 20_000_000 && diff < -minTrade) {
      const frac = heldValue > 0 ? Math.min(1, -diff / heldValue) : 1;
      const qty = frac >= 0.999 ? held.qty : (held.qty * BigInt(Math.round(frac * 1_000_000))) / 1_000_000n;
      if (qty > 0n) {
        sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        if (frac >= 0.999) lastFullSellSeq.set(symbol, tradeSeq);
      }
    } else if (diff > minTrade) {
      let notional = BigInt(Math.floor(diff));
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional > cash) {
        notional = cash;
        shortfall = true;
      }
      if (notional >= BigInt(fees.min_notional_quote_units) && notional > 0n) {
        buys.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cash -= notional;
      } else {
        shortfall = true;
      }
    }
  }
  pendingTarget = shortfall && sells.length > 0 ? target : null;
  return [...sells, ...buys].slice(0, caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (meta === undefined) continue;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(BigInt(bar.c)) / 10 ** meta.price_scale);
      closes.set(bar.symbol, hist);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];
    const tradeSeq = state.seq - state.warmupBars;

    // First tradable bar: starter basket at STARTER_EXPOSURE.
    if (!started) {
      const priced = state.hello.symbols.filter((s) => state.close(s.symbol) !== null);
      if (priced.length === 0) return [];
      started = true;
      const target = new Map<string, number>();
      let total = 0;
      for (const s of priced) {
        const w = STARTER[s.symbol] ?? 0.1;
        target.set(s.symbol, w);
        total += w;
      }
      for (const [k, v] of target) target.set(k, (v / total) * STARTER_EXPOSURE);
      return ordersToward(state, target, tradeSeq, 0.005);
    }

    // Complete a rebalance whose buys waited on sell proceeds.
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return ordersToward(state, target, tradeSeq);
    }

    // Risk exits between rebalances.
    const scored = scoreSymbols(state);
    const scoreBy = new Map(scored.map((s) => [s.symbol, s.score]));
    const exits: SellInput[] = [];
    for (const [symbol, held] of state.positions) {
      const price = priceOf(state, symbol);
      if (price === null || held.qty === 0n) continue;
      const peak = Math.max(peakSinceEntry.get(symbol) ?? price, price);
      peakSinceEntry.set(symbol, peak);
      const value = Number(state.value(symbol, held.qty));
      if (value <= 20_000_000) continue; // dust: not worth a fee
      const pnl = held.cost > 0n ? value / Number(held.cost) - 1 : 0;
      const weak = (scoreBy.get(symbol) ?? 0) <= 0;
      if ((pnl <= STOP_LOSS && weak) || (pnl >= TRAIL_ARM && price <= peak * (1 - TRAIL_GIVEBACK))) {
        exits.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        peakSinceEntry.delete(symbol);
        lastFullSellSeq.set(symbol, tradeSeq);
      }
    }
    if (exits.length > 0) return exits.slice(0, state.hello.caps.max_orders_per_bar);

    if (tradeSeq > 0 && tradeSeq % REBALANCE_EVERY === 0) {
      return ordersToward(state, targetWeights(state, tradeSeq), tradeSeq);
    }
    // Crash check: median 6-bar momentum collapsing -> de-risk immediately
    // toward a low-exposure target, bypassing the exposure rate limit.
    if (tradeSeq >= 6 && scored.length > 0) {
      const moms6 = scored.map((s) => s.mom6).sort((a, b) => a - b);
      const median6 = moms6[Math.floor(moms6.length / 2)]!;
      let heldValue = 0;
      for (const [symbol, held] of state.positions) heldValue += Number(state.value(symbol, held.qty));
      const have = state.equity > 0n ? heldValue / Number(state.equity) : 0;
      if (median6 < -0.03 && have > 0.3) {
        lastExposure = Math.min(lastExposure, 0.2);
        const target = targetWeights(state, tradeSeq);
        return ordersToward(state, target, tradeSeq);
      }
    }
    // Guardrail insurance: at least 8 trades. The starter basket is 7 buys;
    // if nothing else has traded by bar 48, force one target rebalance.
    if (tradeSeq === 48 && filledTrades < 10) {
      const target = targetWeights(state, tradeSeq);
      if (target.size === 0) target.set('SOL', 0.2);
      return ordersToward(state, target, tradeSeq, 0.01);
    }
    return [];
  },
});
