#!/usr/bin/env node
import * as readline from "node:readline";

interface Hello {
  type: "hello";
  protocol?: string;
  seed?: string;
  symbols: Array<{ symbol: string; mint: string; price_scale: number; qty_scale: number }>;
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string;
  o_depth: string;
  c_depth: string;
}

interface Fill {
  client_id: string;
  symbol: string;
  side: string;
  qty: string;
  notional_quote_units: string;
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

interface Batch {
  type: "batch";
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}

interface SymbolState {
  closes: number[];
  lastPrice: number;
  valid: boolean;
  lastBarSeq: number;
  missingStreak: number;
}

interface PendingBuy {
  clientId: string;
  symbol: string;
  notional: number;
  placedSeq: number;
}

interface PendingSell {
  clientId: string;
  symbol: string;
  placedSeq: number;
}

interface Signal {
  symbol: string;
  score: number;
  vol: number;
  r12: number;
  r24: number;
  hasData: boolean;
}

interface PositionInfo {
  symbol: string;
  qtyRaw: string;
  qtyTokens: number;
  costQuote: number;
  value: number;
  costPerToken: number;
}

interface Order {
  side: "buy" | "sell";
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

const state = {
  hello: null as Hello | null,
  symbols: [] as string[],
  priceScales: new Map<string, number>(),
  qtyScales: new Map<string, number>(),
  symbolStates: new Map<string, SymbolState>(),
  equityPeak: 0,
  barIndex: 0,
  pendingBuys: new Map<string, PendingBuy>(),
  pendingSells: new Map<string, PendingSell>(),
  exitsPlaced: 0,
  orderCounter: 0,
  brakeCooldown: -1,
  brakeExposure: 1,
};

function num(value: string | number | undefined | null): number {
  if (value === undefined || value === null) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function initSymbols(hello: Hello): void {
  state.hello = hello;
  state.symbols = hello.symbols.map((s) => s.symbol).slice().sort(cmp);
  for (const s of hello.symbols) {
    state.priceScales.set(s.symbol, s.price_scale);
    state.qtyScales.set(s.symbol, s.qty_scale);
    if (!state.symbolStates.has(s.symbol)) {
      state.symbolStates.set(s.symbol, { closes: [], lastPrice: 0, valid: false, lastBarSeq: -1, missingStreak: 0 });
    }
  }
}

function updateBars(bars: Bar[]): void {
  const latest = new Map<string, Bar>();
  for (const bar of bars) {
    if (!bar || typeof bar.c !== "string") continue;
    if (!(num(bar.c) > 0)) continue;
    const prev = latest.get(bar.symbol);
    if (!prev || num(bar.t) >= num(prev.t)) latest.set(bar.symbol, bar);
  }
  for (const [symbol, bar] of latest) {
    const st = state.symbolStates.get(symbol);
    if (!st) continue;
    const scale = state.priceScales.get(symbol) ?? 6;
    const price = num(bar.c) / Math.pow(10, scale);
    if (!(price > 0) || !Number.isFinite(price)) continue;
    st.lastPrice = price;
    st.valid = true;
    st.lastBarSeq = state.barIndex;
    st.missingStreak = 0;
    st.closes.push(price);
    if (st.closes.length > 96) st.closes.shift();
  }
  for (const symbol of state.symbols) {
    const st = state.symbolStates.get(symbol);
    if (!st) continue;
    if (st.lastBarSeq !== state.barIndex) st.missingStreak++;
  }
}

function logReturn(closes: number[], k: number): number | null {
  if (closes.length <= k) return null;
  const a = closes[closes.length - 1 - k];
  const b = closes[closes.length - 1];
  if (!(a > 0 && b > 0)) return null;
  return Math.log(b / a);
}

function computeSignals(): Signal[] {
  const out: Signal[] = [];
  for (const symbol of state.symbols) {
    const st = state.symbolStates.get(symbol);
    if (!st || st.closes.length < 2 || !(st.lastPrice > 0)) {
      out.push({ symbol, score: 0, vol: 0.01, r12: 0, r24: 0, hasData: false });
      continue;
    }
    const r8 = logReturn(st.closes, 8);
    const r24 = logReturn(st.closes, 24);
    const r12 = logReturn(st.closes, 12);
    const long = Math.log(st.closes[st.closes.length - 1] / st.closes[0]);
    let blended: number;
    if (r8 !== null && r24 !== null) blended = (r8 + r24) / 2;
    else if (r8 !== null) blended = r8;
    else if (r24 !== null) blended = r24;
    else blended = long;

    const window = st.closes.slice(-25);
    const rets: number[] = [];
    for (let i = 1; i < window.length; i++) {
      const a = window[i - 1];
      const b = window[i];
      if (a > 0 && b > 0) rets.push(Math.log(b / a));
    }
    let vol = 0.01;
    if (rets.length > 0) {
      const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
      const variance = rets.reduce((acc, r) => acc + (r - mean) * (r - mean), 0) / rets.length;
      vol = Math.sqrt(variance);
    }
    vol = Math.max(vol, 0.002);

    let score = blended / vol;
    if (!Number.isFinite(score)) score = 0;
    score = Math.max(-20, Math.min(20, score));

    out.push({
      symbol,
      score,
      vol,
      r12: r12 !== null ? r12 : long,
      r24: r24 !== null ? r24 : long,
      hasData: true,
    });
  }
  return out;
}

function getPositions(account: Account): Map<string, PositionInfo> {
  const map = new Map<string, PositionInfo>();
  if (!account || !Array.isArray(account.positions)) return map;
  for (const p of account.positions) {
    if (!p || typeof p.symbol !== "string") continue;
    const qtyScaled = num(p.qty);
    if (!(qtyScaled > 0)) continue;
    const qtyScale = state.qtyScales.get(p.symbol) ?? 6;
    const qtyTokens = qtyScaled / Math.pow(10, qtyScale);
    if (!(qtyTokens > 0)) continue;
    const st = state.symbolStates.get(p.symbol);
    if (!st || !(st.lastPrice > 0)) continue;
    const costQuote = num(p.cost_quote_units);
    const value = qtyTokens * st.lastPrice;
    map.set(p.symbol, {
      symbol: p.symbol,
      qtyRaw: p.qty,
      qtyTokens,
      costQuote,
      value,
      costPerToken: costQuote / qtyTokens,
    });
  }
  return map;
}

function getEquity(account: Account, positions: Map<string, PositionInfo>): number {
  const reported = num(account?.equity_quote_units);
  if (reported > 0) return reported;
  let mv = 0;
  for (const p of positions.values()) mv += p.value;
  return num(account?.cash_quote_units) + mv;
}

function computeWeights(targets: Signal[], exposure: number, cap: number): Map<string, number> {
  const weights = new Map<string, number>();
  if (targets.length === 0 || exposure <= 0) return weights;
  const inv = targets.map((t) => 1 / Math.max(t.vol, 0.002));
  const sumInv = inv.reduce((a, b) => a + b, 0) || 1;
  let w = inv.map((x) => (x / sumInv) * exposure);
  for (let iter = 0; iter < 100; iter++) {
    const over = w.map((x, i) => (x > cap ? i : -1)).filter((i) => i >= 0);
    if (over.length === 0) break;
    const freeIdx = w.map((x, i) => (x < cap ? i : -1)).filter((i) => i >= 0);
    if (freeIdx.length === 0) {
      for (const i of over) w[i] = cap;
      break;
    }
    let remaining = exposure - over.reduce((s, i) => s + cap, 0);
    if (remaining <= 0) {
      for (const i of over) w[i] = cap;
      break;
    }
    const freeSum = freeIdx.reduce((s, i) => s + w[i], 0);
    if (freeSum <= 0) break;
    for (const i of over) w[i] = cap;
    for (const i of freeIdx) w[i] += (w[i] / freeSum) * remaining;
  }
  for (let i = 0; i < targets.length; i++) weights.set(targets[i].symbol, Math.min(w[i], cap));
  return weights;
}

function decide(
  seq: number,
  account: Account,
  signals: Signal[],
  positionsOverride?: Map<string, PositionInfo>,
  tradeable?: Set<string>,
): Order[] {
  const positions = positionsOverride ?? getPositions(account);
  const equity = getEquity(account, positions);
  if (!(equity > 0)) return [];

  const cash = num(account.cash_quote_units);
  const maxOrders = state.hello?.caps?.max_orders_per_bar ?? 16;
  const maxWeight = 0.24;
  const minNotional = Math.max(1_000_000, num(state.hello?.fees?.min_notional_quote_units ?? "1000000"));

  const scored = signals.filter((s) => s.hasData).slice().sort((a, b) => b.score - a.score || cmp(a.symbol, b.symbol));
  const positive = scored.filter((s) => s.score > 0).slice(0, 4);
  const best = scored.length > 0 ? scored[0] : null;
  const withData = signals.filter((s) => s.hasData);
  const breadth = withData.length === 0 ? 0 : withData.filter((s) => s.r12 > 0).length / withData.length;

  let targets: Signal[];
  let exposure: number;
  if (breadth >= 0.55) {
    targets = positive;
    exposure = 0.96;
  } else if (breadth >= 0.4) {
    targets = positive;
    exposure = 0.6;
  } else if (best && best.score > 1.5 && best.r24 > 0) {
    targets = [best];
    exposure = 0.25;
  } else {
    targets = [];
    exposure = 0;
  }
  if (tradeable) targets = targets.filter((t) => tradeable.has(t.symbol));
  if (targets.length === 0) exposure = 0;
  if (seq <= state.brakeCooldown) exposure = Math.min(exposure, state.brakeExposure);

  const weights = computeWeights(targets, exposure, maxWeight);
  const targetSymbols = new Set(targets.map((t) => t.symbol));
  const pendingSellSymbols = new Set<string>();
  for (const p of state.pendingSells.values()) pendingSellSymbols.add(p.symbol);
  const pendingBuyNotional = new Map<string, number>();
  for (const p of state.pendingBuys.values()) pendingBuyNotional.set(p.symbol, (pendingBuyNotional.get(p.symbol) ?? 0) + p.notional);

  const orders: Order[] = [];
  const sellSymbols = new Set<string>();

  for (const p of positions.values()) {
    if (pendingSellSymbols.has(p.symbol)) continue;
    if (tradeable && !tradeable.has(p.symbol)) continue;
    const st = state.symbolStates.get(p.symbol);
    const inTarget = targetSymbols.has(p.symbol);
    const targetValue = weights.get(p.symbol) ?? 0;
    const overweight = p.value > targetValue + 0.06 * equity;
    const price = st && st.valid ? st.lastPrice : 0;
    const stop = price > 0 && p.costPerToken > 0 && price < p.costPerToken * 0.955;
    if (!inTarget || overweight || stop) sellSymbols.add(p.symbol);
  }

  for (const p of positions.values()) {
    if (!sellSymbols.has(p.symbol)) continue;
    orders.push({
      side: "sell",
      client_id: `b${seq}-${state.orderCounter++}-${p.symbol}`,
      symbol: p.symbol,
      qty: p.qtyRaw,
      max_slippage_bps: 200,
    });
    state.exitsPlaced++;
  }

  let remainingBudget = cash * 0.98 - [...pendingBuyNotional.values()].reduce((a, b) => a + b, 0);
  const orderedTargets = targets.slice().sort((a, b) => b.score - a.score || cmp(a.symbol, b.symbol));
  for (const t of orderedTargets) {
    if (sellSymbols.has(t.symbol)) continue;
    if (pendingBuyNotional.has(t.symbol) || pendingSellSymbols.has(t.symbol)) continue;
    const pos = positions.get(t.symbol);
    const currentValue = pos ? pos.value : 0;
    const targetValue = (weights.get(t.symbol) ?? 0) * equity;
    const desired = targetValue - currentValue;
    if (desired < minNotional) continue;
    if (remainingBudget <= 0) break;
    const notional = Math.floor(Math.min(desired, remainingBudget / 1.02));
    if (notional < minNotional) continue;
    orders.push({
      side: "buy",
      client_id: `b${seq}-${state.orderCounter++}-${t.symbol}`,
      symbol: t.symbol,
      notional_quote_units: String(notional),
      max_slippage_bps: 200,
    });
    remainingBudget -= notional * 1.02;
  }

  if (orders.length > maxOrders) {
    const sells = orders.filter((o) => o.side === "sell");
    const buys = orders.filter((o) => o.side === "buy");
    const trimmed = sells.concat(buys).slice(0, maxOrders);
    orders.length = 0;
    for (const o of trimmed) orders.push(o);
  }

  orders.sort((a, b) => cmp(a.symbol, b.symbol) || (a.side === "sell" ? -1 : 1) || cmp(a.client_id, b.client_id));
  return orders;
}

function updatePending(fills: Fill[], seq: number): void {
  for (const f of fills) {
    if (!f || typeof f.client_id !== "string") continue;
    state.pendingBuys.delete(f.client_id);
    state.pendingSells.delete(f.client_id);
  }
  for (const [id, p] of [...state.pendingBuys]) {
    if (p.placedSeq < seq - 2) state.pendingBuys.delete(id);
  }
  for (const [id, p] of [...state.pendingSells]) {
    if (p.placedSeq < seq - 2) state.pendingSells.delete(id);
  }
}

function registerOrders(orders: Order[], seq: number): void {
  for (const o of orders) {
    if (o.side === "buy") {
      state.pendingBuys.set(o.client_id, {
        clientId: o.client_id,
        symbol: o.symbol,
        notional: num(o.notional_quote_units),
        placedSeq: seq,
      });
    } else {
      state.pendingSells.set(o.client_id, {
        clientId: o.client_id,
        symbol: o.symbol,
        placedSeq: seq,
      });
    }
  }
}

function processBatch(batch: Batch): Order[] {
  if (!batch || batch.type !== "batch") return [];
  state.barIndex++;
  updateBars(batch.bars ?? []);
  updatePending(batch.fills ?? [], batch.seq);

  const account = batch.account;
  if (!account) return [];
  const positions = getPositions(account);
  const equity = getEquity(account, positions);
  if (equity > state.equityPeak) state.equityPeak = equity;
  const drawdown = state.equityPeak > 0 ? 1 - equity / state.equityPeak : 0;

  const signals = computeSignals();
  let orders: Order[] = [];
  let skipBuys = false;

  if (drawdown > 0.08 && state.barIndex > state.brakeCooldown) {
    const ranked = signals.filter((s) => s.hasData).slice().sort((a, b) => b.score - a.score || cmp(a.symbol, b.symbol));
    const keep = ranked.length > 0 ? ranked[0].symbol : null;
    const pendingSellSymbols = new Set([...state.pendingSells.values()].map((p) => p.symbol));
    for (const p of positions.values()) {
      if (p.symbol === keep) continue;
      if (pendingSellSymbols.has(p.symbol)) continue;
      orders.push({
        side: "sell",
        client_id: `b${batch.seq}-${state.orderCounter++}-${p.symbol}`,
        symbol: p.symbol,
        qty: p.qtyRaw,
        max_slippage_bps: 200,
      });
      state.exitsPlaced++;
    }
    state.brakeCooldown = batch.seq + 12;
    state.brakeExposure = 0.35;
    skipBuys = orders.length > 0;
  }

  const tradeable = new Set(
    state.symbols.filter((sym) => {
      const st = state.symbolStates.get(sym);
      return st !== undefined && (st.missingStreak === 0 || st.missingStreak > 3);
    }),
  );

  if (!skipBuys && state.barIndex >= 48 && state.exitsPlaced < 8 && state.barIndex % 6 === 0) {
    const rotationBuys = decide(batch.seq, account, signals, new Map(), tradeable).filter((o) => o.side === "buy");
    const pendingSellSymbols = new Set([...state.pendingSells.values()].map((p) => p.symbol));
    for (const p of positions.values()) {
      if (pendingSellSymbols.has(p.symbol)) continue;
      orders.push({
        side: "sell",
        client_id: `b${batch.seq}-${state.orderCounter++}-${p.symbol}`,
        symbol: p.symbol,
        qty: p.qtyRaw,
        max_slippage_bps: 200,
      });
      state.exitsPlaced++;
    }
    orders.push(...rotationBuys);
  }

  if (orders.length === 0 && state.barIndex >= 4 && (state.barIndex < 8 || state.barIndex % 6 === 0)) {
    orders = decide(batch.seq, account, signals, undefined, tradeable);
  }

  orders.sort((a, b) => cmp(a.symbol, b.symbol) || (a.side === "sell" ? -1 : 1) || cmp(a.client_id, b.client_id));
  const maxOrders = state.hello?.caps?.max_orders_per_bar ?? 16;
  if (orders.length > maxOrders) {
    const sells = orders.filter((o) => o.side === "sell");
    const buys = orders.filter((o) => o.side === "buy");
    orders.length = 0;
    for (const o of sells.concat(buys).slice(0, maxOrders)) orders.push(o);
  }
  registerOrders(orders, batch.seq);
  return orders;
}

function main(): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "hello") {
      initSymbols(msg);
      return;
    }
    if (msg.type === "done") {
      rl.close();
      process.exit(0);
    }
    if (msg.type === "batch") {
      const orders = processBatch(msg);
      const reply = { type: "reply", seq: msg.seq, orders };
      process.stdout.write(JSON.stringify(reply) + "\n");
    }
  });
  rl.on("close", () => {
    process.exit(0);
  });
}

main();
