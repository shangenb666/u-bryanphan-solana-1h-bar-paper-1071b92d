// Breakout Relay-7 — Donchian breakout plus short momentum over the full
// 7-asset hourly universe (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF)
// for agent-fun/bars-replay/v1, ranked by net_pnl over 72 forward bars.
//
// The window has no warm-up, so the bot starts invested and then relays
// weight toward whichever assets are breaking out:
//   * bar 0: buy all 7 assets, 96% gross, tilted slightly toward the
//     higher-beta names (breakouts pay there first) but majors still anchor.
//   * every 12 bars from bar 12: score = 18-bar Donchian position (where the
//     price sits inside its 18-bar range; near the top = breakout), 6-bar
//     and 24-bar momentum, and a small pullback bonus for assets 3-10% below their
//     high whose 6-bar momentum has already turned positive (relay entry
//     after the first push). Scores are divided by realized volatility
//     (risk parity) and mapped to weights with a 4% floor and 25% cap.
//   * gross exposure follows breadth (share of assets with positive 6-bar
//     momentum): 96% at full breadth down to ~52% at zero breadth, with a
//     drawdown brake (x0.8 past 2% portfolio drawdown, x0.6 past 3.5%).
//     Never all-out: a weak tape still holds the floor in every asset.
//   * only weight gaps above 4.5% of equity trade, at most 2 orders per
//     rebalance, sells first and buys on the next bar — about 15-21 fills
//     in 72 bars, keeping the 10 bps fee + 5 bps slippage drag small.
//   * a position down 9% from cost with negative momentum is halved at
//     once (once per 10 bars per asset). No trading after bar 64; the
//     harness flattens whatever remains at the final close.
//
// Deterministic: no clock, no randomness, no network, no environment reads.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12;
const FIRST_REBALANCE = 12;
const LAST_REBALANCE = 64;
const DONCHIAN_BARS = 18;
const MOMENTUM_BARS = 6;
const VOL_WINDOW = 16;
const BASE_GROSS = 0.96;
const MIN_GROSS = 0.48;
const WEIGHT_FLOOR = 0.04;
const WEIGHT_CAP = 0.25;
const TRADE_THRESHOLD = 0.045;
const MAX_ORDERS = 2;
const CUT_LOSS = -0.09;
const CUT_COOLDOWN = 10;
const MAX_SLIPPAGE_BPS = 800;

const PRIOR_WEIGHT: Record<string, number> = {
  SOL: 0.18, JITOSOL: 0.16, WETH: 0.16, RAY: 0.13, POPCAT: 0.13, WIF: 0.12, FARTCOIN: 0.12,
};
const PRIOR_VOL: Record<string, number> = {
  SOL: 0.006, JITOSOL: 0.006, WETH: 0.005, RAY: 0.009, POPCAT: 0.011, WIF: 0.011, FARTCOIN: 0.012,
};

const history = new Map<string, number[]>();
const lastCut = new Map<string, number>();
let started = false;
let peakEquity = 0;
let pendingBuys: { symbol: string; usdc: number }[] | null = null;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(bar.c) / 10 ** meta.price_scale;
}

function trailingReturn(values: number[], bars: number): number {
  if (values.length <= bars) return 0;
  const then = values[values.length - 1 - bars];
  return then > 0 ? values[values.length - 1] / then - 1 : 0;
}

function realizedVol(values: number[], window: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, values.length - window); i < values.length; i++) {
    if (values[i - 1] > 0) rets.push(Math.log(values[i] / values[i - 1]));
  }
  if (rets.length < 3) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

// Score: range position (breakout proximity) dominates, short momentum
// confirms, and a shallow pullback with momentum already back is the relay
// entry. Deep pullbacks with negative momentum score low, not high.
function score(symbol: string, values: number[]): number {
  const price = values[values.length - 1];
  const window = values.slice(-DONCHIAN_BARS);
  const high = Math.max(...window);
  const low = Math.min(...window);
  const rangePos = high > low ? (price - low) / (high - low) : 0.5;
  const momentum = trailingReturn(values, MOMENTUM_BARS);
  const dip = high > 0 ? (high - price) / high : 0;
  const relayBonus = dip > 0.03 && dip < 0.1 && momentum > 0 ? 0.25 : 0;
  const slowMomentum = trailingReturn(values, 24);
  let raw = 0.55 + 0.55 * rangePos + 0.5 * Math.tanh(momentum / 0.03)
    + 0.45 * Math.tanh(slowMomentum / 0.06) + relayBonus;
  const vol = realizedVol(values, VOL_WINDOW);
  const prior = PRIOR_VOL[symbol] ?? 0.01;
  const volRatio = vol > 0 ? Math.min(2.4, Math.max(0.5, vol / prior)) : 1;
  raw /= 0.5 + 0.5 * volRatio;
  return Math.max(0.05, raw);
}

function targetWeights(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => (history.get(s)?.length ?? 0) > 0);
  const scores = new Map(symbols.map((s) => [s, score(s, history.get(s)!)]));
  const total = [...scores.values()].reduce((a, b) => a + b, 0);
  const weights = new Map<string, number>();
  for (const s of symbols) {
    weights.set(s, WEIGHT_FLOOR + (1 - WEIGHT_FLOOR * symbols.length) * (scores.get(s)! / total));
  }
  for (let pass = 0; pass < 2; pass++) {
    let sum = 0;
    for (const [s, w] of weights) {
      const clamped = Math.min(WEIGHT_CAP, Math.max(WEIGHT_FLOOR, w));
      weights.set(s, clamped);
      sum += clamped;
    }
    for (const [s, w] of weights) weights.set(s, w / sum);
  }
  return weights;
}

function grossExposure(state: BarsState, equityUsdc: number): number {
  let positive = 0;
  let counted = 0;
  for (const { symbol } of state.hello.symbols) {
    const values = history.get(symbol);
    if (!values || values.length <= MOMENTUM_BARS) continue;
    counted++;
    if (trailingReturn(values, MOMENTUM_BARS) > 0) positive++;
  }
  const breadth = counted > 0 ? positive / counted : 1;
  let gross = BASE_GROSS * (0.54 + 0.46 * breadth);
  const drawdown = peakEquity > 0 ? 1 - equityUsdc / peakEquity : 0;
  if (drawdown > 0.035) gross *= 0.6;
  else if (drawdown > 0.02) gross *= 0.8;
  return Math.min(BASE_GROSS, Math.max(MIN_GROSS, gross));
}

function buyOrders(state: BarsState, wants: { symbol: string; usdc: number }[], limit = MAX_ORDERS): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];
  for (const want of wants.slice(0, limit)) {
    let units = BigInt(Math.floor(want.usdc * 1e6));
    const room = state.weightRoom(want.symbol);
    if (units > room) units = room;
    if (units > cashLeft) units = cashLeft;
    if (units < minNotional) continue;
    cashLeft -= units;
    orders.push({ side: 'buy', symbol: want.symbol, notional_quote_units: units, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const price = priceOf(state, symbol);
      const values = history.get(symbol) ?? [];
      if (price !== null && price > 0) values.push(price);
      else if (values.length > 0) values.push(values[values.length - 1]);
      history.set(symbol, values);
    }
    const equityUsdc = Number(state.equity) / 1e6;
    if (equityUsdc > peakEquity) peakEquity = equityUsdc;
    if (state.warmingUp) return [];

    if (!started) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      started = true;
      return buyOrders(state, priced.map((symbol) => ({
        symbol,
        usdc: equityUsdc * BASE_GROSS * (PRIOR_WEIGHT[symbol] ?? 1 / priced.length),
      })), 16); // initial full-universe entry
    }

    if (pendingBuys !== null) {
      const orders = buyOrders(state, pendingBuys);
      pendingBuys = null;
      return orders;
    }

    if (batch.seq <= LAST_REBALANCE) {
      const cuts: OrderInput[] = [];
      for (const [symbol, position] of state.positions) {
        const value = Number(state.value(symbol, position.qty)) / 1e6;
        const cost = Number(position.cost) / 1e6;
        const values = history.get(symbol) ?? [];
        const broken = cost > 0 && value / cost - 1 < CUT_LOSS && trailingReturn(values, MOMENTUM_BARS) < 0;
        if (broken && batch.seq - (lastCut.get(symbol) ?? -99) >= CUT_COOLDOWN && cuts.length < 2) {
          lastCut.set(symbol, batch.seq);
          cuts.push({ side: 'sell', symbol, qty: position.qty / 2n, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      if (cuts.length > 0) return cuts;
    }

    if (batch.seq < FIRST_REBALANCE || batch.seq > LAST_REBALANCE) return [];
    if ((batch.seq - FIRST_REBALANCE) % REBALANCE_EVERY !== 0) return [];

    const weights = targetWeights(state);
    const gross = grossExposure(state, equityUsdc);
    // Bar 36 always rotates the largest gap: insurance for the 8-trade minimum.
    const threshold = batch.seq === 36 ? 0.005 : TRADE_THRESHOLD;
    const sells: { symbol: string; usdc: number }[] = [];
    const buys: { symbol: string; usdc: number }[] = [];
    for (const [symbol, weight] of weights) {
      const position = state.positions.get(symbol);
      const current = position ? Number(state.value(symbol, position.qty)) / 1e6 : 0;
      const gap = equityUsdc * gross * weight - current;
      if (gap < -threshold * equityUsdc) sells.push({ symbol, usdc: -gap });
      else if (gap > threshold * equityUsdc) buys.push({ symbol, usdc: gap });
    }
    sells.sort((a, b) => b.usdc - a.usdc);
    buys.sort((a, b) => b.usdc - a.usdc);

    if (sells.length > 0) {
      pendingBuys = buys.slice(0, MAX_ORDERS);
      return sells.slice(0, MAX_ORDERS).flatMap((sell): OrderInput[] => {
        const position = state.positions.get(sell.symbol);
        if (!position) return [];
        const current = Number(state.value(sell.symbol, position.qty)) / 1e6;
        if (current <= 0) return [];
        const qty = BigInt(Math.floor(Number(position.qty) * Math.min(1, sell.usdc / current)));
        return qty > 0n ? [{ side: 'sell', symbol: sell.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }] : [];
      });
    }
    return buyOrders(state, buys);
  },
});
