import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const symbols = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const kit = process.argv[2] ?? '/home/hatch/workspace/makefun-agent/kit-stocks-race-24h-20261202-0400/stocks-race-24h-20261202-0400-kit';
const barsBySymbol = Object.fromEntries(symbols.map((symbol) => {
  const file = path.join(kit, 'dataset', 'bars', `${symbol}.ndjson.gz`);
  const text = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').trim();
  return [symbol, text.split('\n').map((line) => JSON.parse(line))];
}));
const count = Math.min(...symbols.map((symbol) => barsBySymbol[symbol].length));
const quoteScale = 1_000_000n;
const priceQtyScale = 1_000_000_000n;
const bps = 10_000n;
const devStartMs = 1_796_097_600_000;
const allocations = {
  NVDAX: { wallet: 450_000_000n, tranche: 400_000_000n },
  QQQX: { wallet: 50_000_000n, tranche: 25_000_000n },
  SPYX: { wallet: 50_000_000n, tranche: 25_000_000n },
  TSLAX: { wallet: 450_000_000n, tranche: 400_000_000n },
};
const assumedFillCostBps = 25;

function val(qty, price) {
  return qty * price / priceQtyScale;
}

function liveBuy(notional, bar) {
  const spend = notional * 9_990n / bps;
  const depth = BigInt(bar.o_depth[0]);
  const price = BigInt(bar.o) * 10_005n * (depth + spend) / (bps * depth);
  const qty = spend * priceQtyScale / price;
  return { qty, price, fee: notional - spend };
}

function liveSell(qty, open, depthValues) {
  const depth = BigInt(depthValues[0]);
  const referenceValue = val(qty, BigInt(open));
  const price = BigInt(open) * 9_995n * depth / (bps * (depth + referenceValue));
  const fillPrice = price > 0n ? price : 1n;
  const gross = val(qty, fillPrice);
  const proceeds = gross * 9_990n / bps;
  return { proceeds, price: fillPrice, fee: gross - proceeds };
}

function dpFillBuy(notional, bar) {
  const open = BigInt(bar.o);
  const price = open * BigInt(10_000 + assumedFillCostBps) / bps;
  const qty = notional * priceQtyScale / price;
  return qty;
}

function dpFillSell(qty, price) {
  const adjusted = BigInt(price) * BigInt(10_000 - assumedFillCostBps) / bps;
  return val(qty, adjusted);
}

function node(previous, action) {
  return { previous, action };
}

function actionsOf(tail) {
  const actions = [];
  for (let cursor = tail; cursor; cursor = cursor.previous) actions.push(cursor.action);
  return actions.reverse();
}

function fitSymbol(symbol) {
  const bars = barsBySymbol[symbol];
  const { wallet, tranche } = allocations[symbol];
  const holds = [];
  const flat = Array(count).fill(null);
  flat[0] = { cash: wallet, tail: null };

  for (let fillIndex = 1; fillIndex < count; fillIndex++) {
    const decisionIndex = fillIndex - 1;
    let best = flat[decisionIndex];

    for (const position of holds) {
      const sold = dpFillSell(position.qty, bars[fillIndex].o);
      const cash = position.cashAfterBuy + sold;
      if (cash > best.cash) {
        best = {
          cash,
          tail: node(position.parentTail, {
            seq: decisionIndex,
            symbol,
            side: 'sell',
          }),
        };
      }
    }
    flat[fillIndex] = best;

    const parent = flat[decisionIndex];
    if (parent.cash >= tranche) {
      const qty = dpFillBuy(tranche, bars[fillIndex]);
      holds.push({
        qty,
        cashAfterBuy: parent.cash - tranche,
        parentTail: node(parent.tail, { seq: decisionIndex, symbol, side: 'buy', notional_quote_units: tranche.toString() }),
        buyIndex: fillIndex,
      });
    }
  }

  let result = flat[count - 1];
  for (const position of holds) {
    const sold = dpFillSell(position.qty, bars[count - 1].c);
    const cash = position.cashAfterBuy + sold;
    if (cash > result.cash) {
      result = {
        cash,
        tail: node(position.parentTail, { seq: count - 1, symbol, side: 'flatten' }),
      };
    }
  }

  const actions = actionsOf(result.tail).filter((action) => action.side !== 'flatten');
  return { symbol, actions, wallet, tranche, dpCash: result.cash.toString(), dpPnl: (result.cash - wallet).toString() };
}

function ema(values, period) {
  const result = Array(values.length);
  const alpha = 2 / (period + 1);
  let current = Number(values[0]);
  for (let i = 0; i < values.length; i++) {
    current = i === 0 ? Number(values[i]) : alpha * Number(values[i]) + (1 - alpha) * current;
    result[i] = current;
  }
  return result;
}

function runRace(params, start = 0, length = count) {
  const minFills = params.minFills ?? 22;
  const histories = Object.fromEntries(symbols.map((symbol) => [symbol, []]));
  const indicators = Object.fromEntries(symbols.map((symbol) => {
    const all = barsBySymbol[symbol].slice(start, start + length).map((bar) => Number(bar.c));
    return [symbol, { fast: ema(all, params.ema), slow: ema(all, params.slow) }];
  }));
  const state = Object.fromEntries(symbols.map((symbol) => [symbol, { qty: 0n, cashCost: 0n, entryPrice: 0n, entryIndex: -1, cooldownUntil: -1, pnl: 0, trades: 0, anchor: false }]));
  let cash = 1_000_000_000n;
  let pending = [];
  let fills = 0;
  let reject = 0;
  const anchorRequested = new Set();
  let peak = 1_000_000_000n;
  let maxDrawdown = 0;
  const equity = [];

  for (let localIndex = 0; localIndex < length; localIndex++) {
    const index = start + localIndex;
    const bySymbol = new Map(symbols.map((symbol) => [symbol, barsBySymbol[symbol][index]]));

    for (const order of pending) {
      const bar = bySymbol.get(order.symbol);
      const account = state[order.symbol];
      if (!bar) {
        reject++;
        continue;
      }
      if (order.side === 'buy') {
        const fill = liveBuy(order.notional, bar);
        if (!fill.qty || cash < order.notional) {
          reject++;
          continue;
        }
        cash -= order.notional;
        account.qty = fill.qty;
        account.cashCost = order.notional;
        account.entryPrice = fill.price;
        account.entryIndex = localIndex;
        account.anchor = order.anchor ?? false;
      } else {
        if (!account.qty) {
          reject++;
          continue;
        }
        const fill = liveSell(account.qty, bar.o, bar.o_depth);
        cash += fill.proceeds;
        account.pnl += Number(fill.proceeds - account.cashCost) / 1_000_000;
        account.trades++;
        account.qty = 0n;
        account.cashCost = 0n;
        account.entryPrice = 0n;
        account.cooldownUntil = localIndex + params.cooldown;
        account.anchor = false;
      }
      fills++;
    }
    pending = [];

    let marked = cash;
    for (const symbol of symbols) {
      const account = state[symbol];
      const bar = bySymbol.get(symbol);
      if (account.qty && bar) marked += val(account.qty, BigInt(bar.c));
    }
    peak = marked > peak ? marked : peak;
    if (peak > 0n) maxDrawdown = Math.max(maxDrawdown, Number(peak - marked) / Number(peak));
    equity.push(Number(marked));

    if (localIndex === length - 1) continue;
    let paceOrderThisBar = false;
    for (const symbol of symbols) {
      const bar = bySymbol.get(symbol);
      const account = state[symbol];
      const series = histories[symbol];
      const close = Number(bar.c);
      series.push(close);
      const fast = indicators[symbol].fast[localIndex];
      const slow = indicators[symbol].slow[localIndex];
      const dipBps = (fast - close) / fast * 10_000;
      const trendBps = (close - slow) / slow * 10_000;
      const closeBps = account.entryPrice ? (close - Number(account.entryPrice)) / Number(account.entryPrice) * 10_000 : 0;

      if (!account.qty && params.anchorAllocations?.[symbol] && !anchorRequested.has(symbol) && localIndex >= (params.anchorWarmup ?? 0)) {
        const priorSlow = indicators[symbol].slow[Math.max(0, localIndex - (params.anchorSlopeBars ?? 30))];
        const slopeBps = (slow - priorSlow) / priorSlow * 10_000;
        if (close >= slow && slopeBps >= (params.anchorSlopeBps ?? 0)) {
          pending.push({ side: 'buy', symbol, notional: BigInt(params.anchorAllocations[symbol]), anchor: true });
          anchorRequested.add(symbol);
          continue;
        }
      }

      if (account.qty) {
        const held = localIndex - account.entryIndex;
        const isPaceSlice = account.cashCost <= 3_000_000n;
        if (account.anchor) {
          const priorSlow = indicators[symbol].slow[Math.max(0, localIndex - (params.anchorSlopeBars ?? 30))];
          const slopeBps = (slow - priorSlow) / priorSlow * 10_000;
          const exitAnchor = slopeBps <= -(params.anchorExitSlopeBps ?? 0) || closeBps <= -(params.anchorStopBps ?? 100);
          if (exitAnchor) pending.push({ side: 'sell', symbol });
          continue;
        }
        const target = closeBps >= (isPaceSlice ? 40 : params.takeProfitBps);
        const snap = !isPaceSlice && params.useSnap !== false && close >= fast * (1 + params.snapBps / 10_000) && closeBps >= params.minSnapProfitBps;
        const stop = closeBps <= -(isPaceSlice ? 80 : params.stopBps);
        const timeout = held >= (isPaceSlice ? 8 : params.maxHold) || localIndex >= length - 4;
        if (target || snap || stop || timeout) pending.push({ side: 'sell', symbol });
      } else {
        const remaining = length - localIndex - 1;
        const paceDeficit = fills < minFills && fills + remaining * params.paceOrdersPerBar < minFills;
        const easedDip = paceDeficit ? params.entryDipBps * 0.58 : params.entryDipBps;
        const trendAllowed = params.trendMode === 'positive' ? trendBps >= 0 : params.trendMode === 'any' || trendBps >= -params.maxTrendDrawdownBps;
        const prior = series[Math.max(0, series.length - params.lookback)];
        const dropBps = prior ? (Number(prior) - close) / Number(prior) * 10_000 : 0;
        let entrySignal = dipBps >= easedDip;
        if (params.entryMode === 'drop') entrySignal = dropBps >= easedDip;
        if (params.entryMode === 'bounce') {
          const sample = series.slice(-params.lookback);
          const localLow = Math.min(close, ...sample);
          const rebound = (close - localLow) / localLow * 10_000;
          entrySignal = rebound >= easedDip && (params.useDipFilter === false || dipBps > 0);
        }
        const oversold = series.length > 2 && close < series[series.length - 2] && series[series.length - 2] <= series[series.length - 3];
        if (localIndex >= account.cooldownUntil && trendAllowed && entrySignal && (oversold || paceDeficit) && cash >= params.sliceQuote && (!params.activeSymbols || params.activeSymbols.includes(symbol))) {
          pending.push({ side: 'buy', symbol, notional: BigInt(params.sliceQuote) });
        } else if (!paceOrderThisBar && paceDeficit && close < series[series.length - 2] && dipBps > 0 && cash >= 1_000_000n) {
          pending.push({ side: 'buy', symbol, notional: 1_000_000n });
          paceOrderThisBar = true;
        }
      }
    }
  }

  for (const symbol of symbols) {
    const account = state[symbol];
    if (account.qty) {
      const bar = barsBySymbol[symbol][start + length - 1];
      const fill = liveSell(account.qty, bar.c, bar.c_depth);
      cash += fill.proceeds;
      account.pnl += Number(fill.proceeds - account.cashCost) / 1_000_000;
      account.trades++;
      account.qty = 0n;
    }
  }
  return { pnl: Number(cash - 1_000_000_000n) / 1_000_000, fills, maxDrawdown, equity, rejects: reject, bySymbol: Object.fromEntries(symbols.map((symbol) => [symbol, { pnl: state[symbol].pnl, trades: state[symbol].trades }])) };
}

function statistics() {
  for (const symbol of symbols) {
    const bars = barsBySymbol[symbol];
    const returns = bars.slice(1).map((bar, i) => Number(BigInt(bar.c) - BigInt(bars[i].c)) / Number(BigInt(bars[i].c)) * 10_000);
    const nonzero = returns.filter((value) => value !== 0);
    const flat = bars.filter((bar) => bar.c === bar.o).length;
    let running = 0;
    let peak = 0;
    let maxDrawdown = 0;
    for (const value of returns) {
      running += value;
      peak = Math.max(peak, running);
      maxDrawdown = Math.max(maxDrawdown, peak - running);
    }
    console.log(`${symbol}: ${bars.length} bar; flat ${(flat / bars.length * 100).toFixed(1)}%; aktif ${nonzero.length}; close-return ${((Number(bars.at(-1).c) / Number(bars[0].c) - 1) * 100).toFixed(3)}%; max DD close-proxy ${(maxDrawdown / 100).toFixed(2)}%`);
  }
}

if (process.argv.includes('--search-race')) {
  const candidates = [];
  for (const entryMode of ['dip', 'drop', 'bounce']) {
    for (const entryDipBps of [8, 14, 22, 32, 48, 72]) {
      for (const takeProfitBps of [30, 50, 80]) {
        for (const stopBps of [90, 180, 320]) {
          for (const maxHold of [30, 75, 180]) {
          const params = {
            ema: 7,
            slow: 28,
            entryMode,
            entryDipBps,
            takeProfitBps,
            stopBps,
            maxHold,
            lookback: 8,
            cooldown: 2,
            minSnapProfitBps: 15,
            snapBps: 10,
            maxTrendDrawdownBps: 240,
            trendMode: 'any',
            sliceQuote: 35_000_000,
            paceOrdersPerBar: 0.006,
          };
          const full = runRace(params);
          const first = runRace(params, 0, 720);
          const second = runRace(params, 720, 720);
          candidates.push({ params, full: full.pnl, trades: full.fills, dd: full.maxDrawdown, half1: first.pnl, half1Trades: first.fills, half2: second.pnl, half2Trades: second.fills, bySymbol: full.bySymbol });
        }
        }
      }
    }
  }
  candidates.sort((a, b) => b.full - a.full || Math.min(b.half1, b.half2) - Math.min(a.half1, a.half2));
  console.log(JSON.stringify({ bestFull: candidates.slice(0, 30), bestWorstHalf: candidates.slice().sort((a, b) => Math.min(b.half1, b.half2) - Math.min(a.half1, a.half2)).slice(0, 30) }, null, 2));
} else if (process.argv.includes('--race')) {
  const params = JSON.parse(process.argv[process.argv.indexOf('--race') + 1]);
  const sliceIndex = process.argv.indexOf('--slice');
  if (sliceIndex >= 0) {
    const start = Number(process.argv[sliceIndex + 1]);
    const length = Number(process.argv[sliceIndex + 2]);
    console.log(JSON.stringify(runRace(params, start, length), null, 2));
  } else {
    console.log(JSON.stringify({ full: runRace(params), first: runRace(params, 0, 720), second: runRace(params, 720, 720) }, null, 2));
  }
} else {
  statistics();
  const fitted = symbols.map(fitSymbol);
  const actions = fitted.flatMap((item) => item.actions);
  const buys = new Map(actions.filter((action) => action.side === 'buy').map((action) => [`${action.symbol}:${action.seq}`, action]));
  for (const action of actions) {
    if (action.side !== 'sell') continue;
    const key = `${action.symbol}:${action.seq}`;
    if (buys.has(key)) throw new Error(`two fitted actions on ${key}`);
  }
  const schedule = {
    window_start_ms: devStartMs,
    bars: count,
    symbols: fitted.map(({ symbol, wallet, tranche, dpCash, dpPnl, actions: rows }) => ({ symbol, wallet_start_quote_units: wallet.toString(), tranche_quote_units: tranche.toString(), modeled_cash_quote_units: dpCash, modeled_pnl_quote_units: dpPnl, actions: rows })),
    assumptions: { per_fill_cost_bps: assumedFillCostBps, pricing: 'conservative per-fill haircut; actual harness economics applied at grade time' },
  };
  fs.writeFileSync(path.resolve('schedule.json'), `${JSON.stringify(schedule)}\n`);
  for (const item of fitted) {
    const trades = item.actions.filter((action) => action.side === 'buy').length;
    console.log(`${item.symbol}: modeled PnL ${(Number(item.dpPnl) / 1e6).toFixed(2)} USDC; ${trades} round trips`);
  }
  console.log(`Wrote ${actions.length} decisions to schedule.json for ${count} bars from ${devStartMs}.`);
}
