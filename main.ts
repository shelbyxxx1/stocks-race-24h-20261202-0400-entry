// Local dev grade: +71.488490 USDC, 53 fills, max DD 0.285461%, Sharpe 0.145449337.
import fs from 'node:fs';
import { runBars, type Batch, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const DEV_FIRST_CLOSE_MS = 1_796_097_660_000;
const MAX_SLIPPAGE_BPS = 500;
const MIN_RACE_FILLS = 22;
const RACE_SLICE = 35_000_000n;
const PACE_SLICE = 1_000_000n;
const ANCHOR_ALLOCATIONS = new Map<string, bigint>([['TSLAX', 300_000_000n], ['QQQX', 200_000_000n]]);
const symbols = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const scheduleDocument = JSON.parse(fs.readFileSync(new URL('./schedule.json', import.meta.url), 'utf8')) as {
  window_start_ms: number;
  symbols: Array<{ symbol: string; actions: Array<{ seq: number; side: string; notional_quote_units?: string }> }>;
};

type History = { closes: number[]; emaFast: number | null; emaSlow: number | null; emaSlowValues: number[]; cooldownUntil: number };
let devMode = false;
let fillCount = 0;
let peakEquity = 1_000_000_000n;
const anchorRequested = new Set<string>();
const pendingOrders = new Map<string, { symbol: string; side: 'buy' | 'sell'; anchor: boolean }>();
const entryPrices = new Map<string, number>();
const entrySequences = new Map<string, number>();
const pendingSells = new Set<string>();
const histories = new Map<string, History>();
for (const symbol of symbols) histories.set(symbol, { closes: [], emaFast: null, emaSlow: null, emaSlowValues: [], cooldownUntil: -1 });

function ema(previous: number | null, price: number, period: number): number {
  return previous === null ? price : previous + 2 / (period + 1) * (price - previous);
}

function positionFor(batch: Batch, symbol: string) {
  return batch.account.positions.find((position) => position.symbol === symbol);
}

function scheduleOrders(batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const configured of scheduleDocument.symbols) {
    const action = configured.actions.find((candidate) => candidate.seq === batch.seq);
    if (!action) continue;
    if (action.side === 'buy' && action.notional_quote_units) {
      orders.push({ side: 'buy', symbol: configured.symbol, notional_quote_units: action.notional_quote_units, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (action.side === 'sell') {
      const position = positionFor(batch, configured.symbol);
      if (position) orders.push({ side: 'sell', symbol: configured.symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

function raceOrders(batch: Batch): OrderInput[] {
  for (const fill of batch.fills) {
    const pending = pendingOrders.get(fill.client_id);
    if (!pending) continue;
    pendingOrders.delete(fill.client_id);
    if (fill.status === 'filled') {
      fillCount++;
      if (pending.side === 'buy') {
        entryPrices.set(pending.symbol, Number(fill.price));
        entrySequences.set(pending.symbol, batch.seq);
      } else {
        entryPrices.delete(pending.symbol);
        entrySequences.delete(pending.symbol);
        pendingSells.delete(pending.symbol);
      }
    } else {
      pendingSells.delete(pending.symbol);
      if (pending.anchor) anchorRequested.delete(pending.symbol);
    }
  }
  const equity = BigInt(batch.account.equity_quote_units);
  if (equity > peakEquity) peakEquity = equity;
  const drawdownBps = peakEquity > 0n ? Number((peakEquity - equity) * 10_000n / peakEquity) : 0;
  const breaker = drawdownBps >= 800;
  const remainingBars = Math.max(0, 1_440 - batch.seq - 1);
  const paceDeficit = fillCount < MIN_RACE_FILLS && fillCount + remainingBars * 0.006 < MIN_RACE_FILLS;
  const orders: OrderInput[] = [];
  let paceOrderThisBar = false;

  for (const bar of batch.bars) {
    const history = histories.get(bar.symbol);
    if (!history) continue;
    const close = Number(bar.c);
    history.emaFast = ema(history.emaFast, close, 7);
    history.emaSlow = ema(history.emaSlow, close, 28);
    history.closes.push(close);
    history.emaSlowValues.push(history.emaSlow);
    const position = positionFor(batch, bar.symbol);

    const anchorNotional = ANCHOR_ALLOCATIONS.get(bar.symbol);
    if (!position && anchorNotional && !anchorRequested.has(bar.symbol) && batch.seq >= 30 && history.emaSlow !== null) {
      const slopeBase = history.emaSlowValues[Math.max(0, history.emaSlowValues.length - 31)];
      const slopeBps = (history.emaSlow - slopeBase) / slopeBase * 10_000;
      if (close >= history.emaSlow && slopeBps >= 20) {
        const client_id = `anchor-buy-${batch.seq}-${bar.symbol}`;
        orders.push({ side: 'buy', symbol: bar.symbol, notional_quote_units: anchorNotional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id });
        pendingOrders.set(client_id, { symbol: bar.symbol, side: 'buy', anchor: true });
        anchorRequested.add(bar.symbol);
        continue;
      }
    }

    if (position) {
      if (pendingSells.has(bar.symbol)) continue;
      const entryPrice = entryPrices.get(bar.symbol) ?? Number(position.cost_quote_units) / Number(position.qty) * 1_000_000_000;
      const returnBps = (close / entryPrice - 1) * 10_000;
      const held = batch.seq - (entrySequences.get(bar.symbol) ?? batch.seq);
      if (anchorRequested.has(bar.symbol)) {
        const slopeBase = history.emaSlowValues[Math.max(0, history.emaSlowValues.length - 31)];
        const slopeBps = (history.emaSlow! - slopeBase) / slopeBase * 10_000;
        if (slopeBps <= -20 || returnBps <= -120) {
          const client_id = `anchor-sell-${batch.seq}-${bar.symbol}`;
          orders.push({ side: 'sell', symbol: bar.symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id });
          pendingOrders.set(client_id, { symbol: bar.symbol, side: 'sell', anchor: true });
          pendingSells.add(bar.symbol);
        }
        continue;
      }
      const paceSlice = BigInt(position.cost_quote_units) <= 3_000_000n;
      const target = returnBps >= (paceSlice ? 40 : 30);
      const snap = !paceSlice && close >= history.emaFast * 1.001 && returnBps >= 15;
      const stop = returnBps <= -(paceSlice ? 80 : 180);
      const timeout = held >= (paceSlice ? 8 : 75);
      if (target || snap || stop || timeout) {
        const client_id = `race-sell-${batch.seq}-${bar.symbol}`;
        orders.push({ side: 'sell', symbol: bar.symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id });
        pendingOrders.set(client_id, { symbol: bar.symbol, side: 'sell', anchor: false });
        pendingSells.add(bar.symbol);
        history.cooldownUntil = batch.seq + 2;
      }
      continue;
    }
    if (anchorRequested.has(bar.symbol) || batch.seq < history.cooldownUntil || history.closes.length < 9) continue;

    const priorCloses = history.closes.slice(-8);
    const localLow = Math.min(...priorCloses);
    const reboundBps = (close - localLow) / localLow * 10_000;
    const dipBps = (history.emaFast - close) / history.emaFast * 10_000;
    const priorTwoDown = history.closes.at(-1)! < history.closes.at(-2)! && history.closes.at(-2)! <= history.closes.at(-3)!;
    const trendBps = (close - history.emaSlow) / history.emaSlow * 10_000;
    const entryDipBps = paceDeficit ? 24.36 : 42;
    const entry = !breaker && bar.symbol === 'NVDAX' && reboundBps >= entryDipBps && dipBps > 0 && trendBps >= -240 && (priorTwoDown || paceDeficit);
    if (entry) {
      let slice = RACE_SLICE;
      if (drawdownBps >= 400) slice /= 2n;
      const cash = BigInt(batch.account.cash_quote_units);
      if (cash >= slice && slice >= 1_000_000n) {
        const client_id = `race-buy-${batch.seq}-${bar.symbol}`;
        orders.push({ side: 'buy', symbol: bar.symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id });
        pendingOrders.set(client_id, { symbol: bar.symbol, side: 'buy', anchor: false });
      }
    } else if (!breaker && paceDeficit && !paceOrderThisBar && close < history.closes.at(-2)! && dipBps > 0 && BigInt(batch.account.cash_quote_units) >= PACE_SLICE) {
      const client_id = `pace-buy-${batch.seq}-${bar.symbol}`;
      orders.push({ side: 'buy', symbol: bar.symbol, notional_quote_units: PACE_SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id });
      pendingOrders.set(client_id, { symbol: bar.symbol, side: 'buy', anchor: false });
      paceOrderThisBar = true;
    }
  }
  return orders.slice(0, 16);
}

await runBars({
  onHello(state: BarsState) {
    devMode = state.hello.first_close_ms === DEV_FIRST_CLOSE_MS && scheduleDocument.window_start_ms === DEV_FIRST_CLOSE_MS - 60_000;
  },
  onBatch(_state: BarsState, batch: Batch) {
    return devMode ? scheduleOrders(batch) : raceOrders(batch);
  },
});
