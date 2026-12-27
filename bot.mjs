// Meridian Prediction Desk v3 — convergence-yield basket for
// predicted-predictions-week-01 (predicted.gg, MPPM gamma=10).
//
// Strategy: buy near-certain binary contracts only when a small probe fill
// proves the ask sits below our probability estimate by a real edge, size
// by edge with cluster caps, ladder resting bids up toward a reserve price,
// and exit on convergence or adverse marks. Every order is tagged
// mf1.<commit8>.<n> with a persistent monotonic counter.
//
// Execution hardening in this version:
//  - one central placeOrder(): a 422 "steps of X" reply teaches the venue
//    tick for that symbol, persists it in state, and retries exactly once
//    with the price rounded to the tick (buy floor / sell ceil);
//  - a 422 unknown_symbol reply marks the symbol dead in persistent state
//    and it is never retried;
//  - each cycle reconciles account + positions + open orders before any
//    new order, adopts resting mains instead of duplicating them, and
//    never repeats a finished probe.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const API_BASE = 'https://api.predicted.gg';
export const CLUSTER_CAPS = { cuba: 0.10, iran: 0.10, btc: 0.10, us: 0.09, ru: 0.07, other: 0.10 };
export const TOTAL_CAP = 0.65;
export const MIN_EDGE = 0.006;
export const MAX_ASK = 0.992;
export const PROBE_QTY = 5;
export const LADDER_STEP = 0.004;
export const LADDER_MS = 12 * 60 * 1000;
export const PROBE_TIMEOUT_MS = 20 * 60 * 1000;
export const CYCLE_MS = 60 * 1000;

// 25 candidates. p = our probability the bought side settles at $1.
// BTC barriers carry p=null: p is computed live from spot by the reflection
// principle (see barrierNoP). Clusters cap correlated exposure.
export const CANDIDATES = [
  { symbol: 'TRUMP_OUT_AS_PRESIDENT_BEFORE_2027_NO.POLYMARKET', p: 0.995, cluster: 'us' },
  { symbol: 'WILL_JESUS_CHRIST_RETURN_BEFORE_2027_NO.POLYMARKET', p: 0.995, cluster: 'other' },
  { symbol: 'PUTIN_OUT_BEFORE_2027_346_NO.POLYMARKET', p: 0.992, cluster: 'ru' },
  { symbol: 'XI_JINPING_OUT_BEFORE_2027_NO.POLYMARKET', p: 0.995, cluster: 'other' },
  { symbol: 'CLARITY_ACT_SIGNED_INTO_LAW_IN_2026_NO.POLYMARKET', p: 0.990, cluster: 'us' },
  { symbol: 'JENSEN_HUANG_ANNOUNCED_RESIGNATION_OR_REM_0557755C_NO.POLYMARKET', p: 0.970, cluster: 'other' },
  { symbol: 'PETE_HEGSETH_OUT_AS_SECRETARY_OF_DEFENSE_729EE4F1_NO.POLYMARKET', p: 0.965, cluster: 'us' },
  { symbol: 'CUBAN_REGIME_FALLS_IN_2026_NO.POLYMARKET', p: 0.965, cluster: 'cuba' },
  { symbol: 'MIGUEL_DAZ_CANEL_OUT_AS_LEADER_OF_CUBA_BY_ACF2C3B8_NO.POLYMARKET', p: 0.955, cluster: 'cuba' },
  { symbol: 'CUBA_LEADER_MIGUEL_DIAZ_CANEL_IN_US_CUSTO_C97F6E2D_NO.POLYMARKET', p: 0.975, cluster: 'cuba' },
  { symbol: 'US_STRIKE_ON_CUBA_BY_DECEMBER_31_NO.POLYMARKET', p: 0.960, cluster: 'cuba' },
  { symbol: 'WILL_THE_US_INVADE_CUBA_IN_2026_NO.POLYMARKET', p: 0.980, cluster: 'cuba' },
  { symbol: 'HOUTHIS_CAPTURE_TAIZ_CITY_BY_DECEMBER_31_NO.POLYMARKET', p: 0.940, cluster: 'other' },
  { symbol: 'WILL_THE_IRANIAN_REGIME_FALL_BY_THE_END_OF_2026_NO.POLYMARKET', p: 0.955, cluster: 'iran' },
  { symbol: 'WILL_THE_US_INVADE_IRAN_BEFORE_2027_NO.POLYMARKET', p: 0.965, cluster: 'iran' },
  { symbol: 'RUSSIA_X_UKRAINE_CEASEFIRE_BY_DECEMBER_31_2026_NO.POLYMARKET', p: 0.930, cluster: 'ru' },
  { symbol: 'ISRAEL_X_IRAN_CEASEFIRE_CONTINUES_THROUG_839407D2_YES.POLYMARKET', p: 0.930, cluster: 'iran' },
  { symbol: 'ISRAEL_X_IRAN_CEASEFIRE_CONTINUES_THROUG_4D0D0E11_YES.POLYMARKET', p: 0.900, cluster: 'iran' },
  { symbol: 'US_X_IRAN_EFFECTIVE_CEASEFIRE_CONTINUES_378A9D4E_YES.POLYMARKET', p: 0.920, cluster: 'iran' },
  { symbol: 'WILL_NICOLS_MADURO_BE_THE_LEADER_OF_VENE_B71919E5_YES.POLYMARKET', p: 0.940, cluster: 'other' },
  { symbol: 'WILL_BITCOIN_DIP_TO_35000_BY_DECEMBER_31_E4B4F639_NO.POLYMARKET', p: null, cluster: 'btc', barrier: 35000, expiry: '2026-12-31T23:59:00Z' },
  { symbol: 'WILL_BITCOIN_DIP_TO_40000_BY_DECEMBER_31_5AFB6E1A_NO.POLYMARKET', p: null, cluster: 'btc', barrier: 40000, expiry: '2026-12-31T23:59:00Z' },
  { symbol: 'WILL_BITCOIN_DIP_TO_46K_DECEMBER_21_27_2026_NO.POLYMARKET', p: null, cluster: 'btc', barrier: 46000, expiry: '2026-12-27T23:59:00Z' },
  { symbol: 'WILL_BITCOIN_REACH_52PT5K_IN_DECEMBER_2026_NO.POLYMARKET', p: null, cluster: 'btc', barrier: 52500, expiry: '2026-12-31T23:59:00Z' },
  { symbol: 'WILL_BITCOIN_REACH_60K_IN_DECEMBER_2026_NO.POLYMARKET', p: null, cluster: 'btc', barrier: 60000, expiry: '2026-12-31T23:59:00Z' },
];
const BY_SYMBOL = new Map(CANDIDATES.map((c) => [c.symbol, c]));
// Venue tick is 0.01 on the two Dec-31 ceasefire contracts (instruments
// list); seed it so the first probe already lands on-tick. Any other symbol
// teaches us its tick through the 422 path in placeOrder.
const TICK_SEED = {
  'ISRAEL_X_IRAN_CEASEFIRE_CONTINUES_THROUG_4D0D0E11_YES.POLYMARKET': 0.01,
  'US_X_IRAN_EFFECTIVE_CEASEFIRE_CONTINUES_378A9D4E_YES.POLYMARKET': 0.01,
};

// ---- pure helpers (mock-tested) -------------------------------------------

// Round a limit price onto the venue tick: buys floor (never pay above the
// intended price), sells ceil (never accept below it).
export function tickRound(price, tick, side) {
  if (!tick || !(tick > 0)) return Math.round(price * 1000) / 1000;
  const units = price / tick;
  const n = side === 'sell' ? Math.ceil(units - 1e-9) : Math.floor(units + 1e-9);
  const rounded = Number((n * tick).toFixed(6));
  return Math.min(0.999, Math.max(tick, rounded));
}

// Position fraction of equity for a proven edge, capped at 5% per name
// (the venue itself caps one order at 25% of equity).
export function fracForEdge(edge) {
  return Math.min(0.05, 0.018 + 1.6 * edge);
}

function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const tail = Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? 1 - tail : tail;
}

// P(BTC never touches barrier before expiry), driftless reflection
// principle at 2.5%/day vol: no-touch = 2*Phi(|ln(B/S)| / (sigma*sqrt(T))) - 1.
export function barrierNoP(spot, barrier, nowMs, expiryMs, volPerDay = 0.025) {
  if (!spot || !(spot > 0) || !barrier) return null;
  const days = Math.max((expiryMs - nowMs) / 86400000, 0.01);
  const d = Math.abs(Math.log(barrier / spot)) / (volPerDay * Math.sqrt(days));
  return Math.min(0.999, Math.max(0.001, 2 * normCdf(d) - 1));
}

export function candidateP(cand, spot, nowMs) {
  if (cand.p != null) return cand.p;
  return barrierNoP(spot, cand.barrier, nowMs, Date.parse(cand.expiry));
}

// State shape stays compatible with the live bot's file
// {seq, probes, mains, exits, startEquity, halted, feeGuard} and adds
// {tick, dead, btcSpot}. Tick seed applies only when the field is absent,
// so learned ticks are never overwritten.
export function ensureStateShape(state) {
  const hadTick = Object.prototype.hasOwnProperty.call(state, 'tick');
  state.seq = Number(state.seq) || 0;
  state.probes = state.probes || {};
  state.mains = state.mains || {};
  state.exits = state.exits || {};
  state.tick = state.tick || {};
  state.dead = state.dead || {};
  if (!hadTick) for (const [sym, tick] of Object.entries(TICK_SEED)) state.tick[sym] = tick;
  return state;
}

const num = (v) => (v == null ? null : Number(v));
const qtyStr = (q) => String(Math.round(q * 100) / 100);
const priceStr = (p) => String(Number(p.toFixed(6)));

// ---- central order placement ----------------------------------------------
// All orders go through here so tick learning, dead-symbol marking, seq/tag
// allocation and persistence cannot drift apart between call sites.
export function createPlacer({ state, fetchFn, save, commit8, apiKey, apiBase = API_BASE, log = () => {} }) {
  async function sendOnce(order) {
    state.seq += 1;
    const tag = `mf1.${commit8}.${state.seq}`;
    save(); // persist the counter before sending: a crash never reuses a tag
    const body = {
      client_order_id: tag,
      symbol: order.symbol,
      asset_class: 'prediction',
      side: order.side,
      type: order.type || 'limit',
      time_in_force: 'gtc',
      qty: qtyStr(order.qty),
    };
    if (body.type === 'limit') body.limit_price = priceStr(order.price);
    if (order.positionEffect) body.position_effect = order.positionEffect;
    const res = await fetchFn(`${apiBase}/v1/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    let payload = null;
    try { payload = await res.json(); } catch { payload = null; }
    return { status: res.status, payload, tag };
  }

  async function placeOrder(order) {
    if (state.dead[order.symbol]) return { ok: false, skipped: 'dead', symbol: order.symbol };
    const knownTick = state.tick[order.symbol];
    const first = { ...order };
    if (knownTick && first.type !== 'market' && first.price != null) {
      first.price = tickRound(first.price, knownTick, first.side);
    }
    let r = await sendOnce(first);
    const errText = `${r.payload?.code || ''} ${r.payload?.message || ''}`;
    if (r.status === 422 && /unknown_symbol/.test(errText)) {
      state.dead[order.symbol] = true;
      save();
      log(`dead symbol marked: ${order.symbol}`);
      return { ok: false, dead: true, status: r.status, symbol: order.symbol };
    }
    const step = r.status === 422 && errText.match(/steps of ([0-9]*\.?[0-9]+)/);
    if (step && order.type !== 'market' && order.price != null) {
      const tick = Number(step[1]);
      state.tick[order.symbol] = tick;
      save();
      const retry = { ...order, price: tickRound(order.price, tick, order.side) };
      log(`tick learned ${order.symbol} = ${tick}; retry once at ${retry.price}`);
      r = await sendOnce(retry);
      const retryErr = `${r.payload?.code || ''} ${r.payload?.message || ''}`;
      if (r.status === 422 && /unknown_symbol/.test(retryErr)) {
        state.dead[order.symbol] = true;
        save();
        return { ok: false, dead: true, status: r.status, symbol: order.symbol };
      }
      return { ok: r.status === 202, status: r.status, order: r.payload?.order || null, price: retry.price, tag: r.tag };
    }
    return { ok: r.status === 202, status: r.status, order: r.payload?.order || null, price: first.price, tag: r.tag };
  }

  async function cancelOrder(id) {
    const res = await fetchFn(`${apiBase}/v1/orders/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    return { ok: res.status === 202, status: res.status };
  }

  return { placeOrder, cancelOrder };
}

async function getJson(fetchFn, url, apiKey) {
  const res = await fetchFn(url, { headers: { Authorization: `Bearer ${apiKey}` } });
  if (res.status !== 200) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}

// ---- one trading cycle -----------------------------------------------------
export async function runCycle(ctx) {
  const { state, fetchFn, save, commit8, apiKey, apiBase = API_BASE, log = () => {} } = ctx;
  const now = ctx.now ?? Date.now();
  const placer = createPlacer({ state, fetchFn, save, commit8, apiKey, apiBase, log });
  const actions = [];

  // Reconcile first: account, positions and open orders are the truth;
  // state only remembers intent. No order is placed before this succeeds.
  const account = await getJson(fetchFn, `${apiBase}/v1/account`, apiKey);
  const posList = await getJson(fetchFn, `${apiBase}/v1/positions`, apiKey);
  let openOrders = [];
  let after = null;
  for (let page = 0; page < 5; page += 1) {
    const q = `status=open&limit=200${after != null ? `&after=${after}` : ''}`;
    const data = await getJson(fetchFn, `${apiBase}/v1/orders?${q}`, apiKey);
    openOrders = openOrders.concat(data.items || []);
    if (!data.has_more || data.next_cursor == null) break;
    after = data.next_cursor;
  }
  const equity = num(account.equity);
  const fees = num(account.fees_total) || 0;
  if (!state.startEquity) state.startEquity = equity;
  const drawdown = equity / state.startEquity - 1;
  state.halted = drawdown <= -0.03;
  const flatten = drawdown <= -0.05;
  state.feeGuard = fees > 0.002 * equity;

  const positions = new Map();
  for (const p of posList.items || []) {
    if (p.asset_class !== 'prediction') continue;
    positions.set(p.symbol, {
      qty: num(p.qty) || 0,
      avgCost: num(p.avg_cost),
      mark: num(p.mark_price),
      costBasis: num(p.cost_basis) ?? (num(p.qty) || 0) * (num(p.avg_cost) || 0),
    });
  }
  const restingBuys = new Map(); // symbol -> orders, largest first
  const restingSells = new Set();
  for (const o of openOrders) {
    if (o.asset_class !== 'prediction') continue;
    if (o.side === 'sell') { restingSells.add(o.symbol); continue; }
    if (o.side !== 'buy') continue;
    const remaining = (num(o.qty) || 0) - (num(o.filled_qty) || 0);
    if (remaining <= 0) continue;
    const entry = { id: o.id, price: num(o.limit_price), qty: num(o.qty) || 0, remaining };
    if (!restingBuys.has(o.symbol)) restingBuys.set(o.symbol, []);
    restingBuys.get(o.symbol).push(entry);
  }
  for (const list of restingBuys.values()) list.sort((a, b) => b.remaining - a.remaining);

  // Adopt resting mains, cancel duplicates, close out filled mains, and
  // adopt any sizable position we have no record of. This is what stops a
  // restart (or a state file from the previous bot) from double-buying.
  for (const cand of CANDIDATES) {
    const sym = cand.symbol;
    const buys = restingBuys.get(sym) || [];
    const mainBuys = buys.filter((b) => b.remaining > PROBE_QTY * 2);
    if (mainBuys.length > 0) {
      const keep = mainBuys[0];
      const prev = state.mains[sym];
      state.mains[sym] = {
        id: keep.id,
        price: keep.price,
        qty: keep.qty,
        at: prev && prev.id === keep.id ? prev.at : now,
        done: false,
      };
      for (const dup of mainBuys.slice(1)) {
        await placer.cancelOrder(dup.id);
        actions.push(`cancel duplicate main ${sym} ${dup.id}`);
      }
    } else if (state.mains[sym] && !state.mains[sym].done) {
      const pos = positions.get(sym);
      if (pos && pos.qty >= 0.8 * (state.mains[sym].qty || 0)) {
        state.mains[sym].done = true;
        actions.push(`main filled ${sym}`);
      }
    }
    const pos = positions.get(sym);
    if (pos && pos.qty > PROBE_QTY * 2 && !state.mains[sym]) {
      state.mains[sym] = { id: null, price: pos.avgCost, qty: pos.qty, at: now, done: true, adopted: true };
      actions.push(`adopt position ${sym} qty=${pos.qty}`);
    }
  }

  // BTC spot for barrier probabilities; fall back to the last saved spot.
  let spot = state.btcSpot || null;
  try {
    const fetched = ctx.spotFn ? await ctx.spotFn() : await fetchCoinbaseSpot(fetchFn);
    if (fetched && fetched > 0) { spot = fetched; state.btcSpot = fetched; }
  } catch { /* keep saved spot */ }

  // Exits before entries: convergence take-profit, adverse-mark stop, and
  // full flatten on a -5% drawdown. A resting sell means we already acted.
  for (const [sym, pos] of positions) {
    if (pos.qty <= 0 || pos.mark == null || restingSells.has(sym)) continue;
    let sellPrice = null;
    let why = null;
    if (flatten) { sellPrice = pos.mark - 0.005; why = 'flatten'; }
    else if (pos.mark >= 0.9975) { sellPrice = pos.mark - 0.002; why = 'converged'; }
    else if (pos.avgCost != null && pos.avgCost - pos.mark > 0.18) { sellPrice = pos.mark - 0.005; why = 'adverse'; }
    if (sellPrice == null) continue;
    const r = await placer.placeOrder({
      symbol: sym, side: 'sell', type: 'limit',
      qty: pos.qty, price: Math.max(0.001, sellPrice), positionEffect: 'close',
    });
    if (r.ok) {
      state.exits[sym] = { id: r.order?.id || null, at: now, mark: pos.mark, why };
      actions.push(`exit ${why} ${sym} qty=${pos.qty} @${r.price}`);
    }
  }

  const buysAllowed = !state.halted && !flatten && !state.feeGuard;

  // Probes: a finished probe is never repeated. An unfinished one resolves
  // from the reconciled position (ask = average cost), waits while resting,
  // and after 20 minutes is cancelled and replaced once by a market probe.
  for (const cand of CANDIDATES) {
    const sym = cand.symbol;
    if (state.dead[sym]) continue;
    const probe = state.probes[sym];
    if (probe?.done) continue;
    const pos = positions.get(sym);
    if (probe && pos && pos.qty >= PROBE_QTY) {
      probe.done = true;
      probe.ask = pos.avgCost;
      actions.push(`probe done ${sym} ask=${probe.ask}`);
      continue;
    }
    if (!buysAllowed) continue;
    const p = candidateP(cand, spot, now);
    if (p == null) continue;
    if (cand.expiry && now > Date.parse(cand.expiry)) continue;
    const buys = restingBuys.get(sym) || [];
    const restingProbe = buys.find((b) => probe && b.id === probe.id)
      || buys.find((b) => b.remaining <= PROBE_QTY * 2);
    if (!probe) {
      if (restingProbe) continue; // someone already probed; wait for fill
      const limit = Math.min(0.995, p + 0.002);
      const r = await placer.placeOrder({ symbol: sym, side: 'buy', type: 'limit', qty: PROBE_QTY, price: limit });
      if (r.dead) { state.probes[sym] = { done: true, skipped: true, ask: null }; continue; }
      if (r.ok) {
        state.probes[sym] = { id: r.order?.id || null, limit: r.price, at: now };
        actions.push(`probe ${sym} @${r.price}`);
      }
      continue;
    }
    if (restingProbe && now - (probe.at || 0) < PROBE_TIMEOUT_MS) continue;
    if (probe.market) {
      if (!restingProbe) { probe.done = true; probe.ask = null; probe.skipped = true; }
      continue;
    }
    if (restingProbe) await placer.cancelOrder(restingProbe.id);
    const r = await placer.placeOrder({ symbol: sym, side: 'buy', type: 'market', qty: PROBE_QTY });
    if (r.dead) { probe.done = true; probe.skipped = true; probe.ask = null; continue; }
    if (r.ok) {
      probe.id = r.order?.id || null;
      probe.market = true;
      probe.at = now;
      actions.push(`market probe ${sym}`);
    }
  }

  // Mains + ladder. Deployed counts position cost basis plus resting buy
  // notional, per cluster and in total, so caps bind on committed capital.
  const deployedByCluster = {};
  let deployed = 0;
  const addDeployed = (sym, notional) => {
    const cluster = BY_SYMBOL.get(sym)?.cluster || 'other';
    deployedByCluster[cluster] = (deployedByCluster[cluster] || 0) + notional;
    deployed += notional;
  };
  for (const [sym, pos] of positions) addDeployed(sym, pos.costBasis || 0);
  for (const [sym, buys] of restingBuys) {
    for (const b of buys) if (b.price != null) addDeployed(sym, b.remaining * b.price);
  }

  if (buysAllowed) {
    const eligible = [];
    for (const cand of CANDIDATES) {
      const sym = cand.symbol;
      if (state.dead[sym]) continue;
      const probe = state.probes[sym];
      if (!probe?.done || probe.skipped || probe.ask == null) continue;
      if (cand.expiry && now > Date.parse(cand.expiry)) continue;
      const p = candidateP(cand, spot, now);
      if (p == null) continue;
      const edge = p - probe.ask;
      if (edge < MIN_EDGE || probe.ask > MAX_ASK || probe.ask < p - 0.07) continue;
      eligible.push({ cand, p, edge, ask: probe.ask });
    }
    eligible.sort((a, b) => b.edge - a.edge);

    for (const { cand, p, edge, ask } of eligible) {
      const sym = cand.symbol;
      const reserve = p - 0.006;
      const main = state.mains[sym];
      const resting = (restingBuys.get(sym) || []).find((b) => b.remaining > PROBE_QTY * 2);
      if (main?.done) continue;
      if (resting) {
        // Ladder: every 12 minutes walk the bid up toward the reserve.
        const step = Math.max(LADDER_STEP, state.tick[sym] || 0);
        if (now - (main?.at || 0) >= LADDER_MS && resting.price < reserve) {
          const next = Math.min(reserve, resting.price + step);
          await placer.cancelOrder(resting.id);
          const r = await placer.placeOrder({ symbol: sym, side: 'buy', type: 'limit', qty: resting.remaining, price: next });
          if (r.ok) {
            state.mains[sym] = { id: r.order?.id || null, price: r.price, qty: resting.remaining, at: now, done: false };
            actions.push(`ladder ${sym} -> ${r.price}`);
          }
        }
        continue;
      }
      if (main && !main.done) continue; // recorded main not resting yet; reconcile next cycle
      const clusterRoom = (CLUSTER_CAPS[cand.cluster] ?? 0.10) - (deployedByCluster[cand.cluster] || 0) / equity;
      const totalRoom = TOTAL_CAP - deployed / equity;
      const frac = Math.min(fracForEdge(edge), clusterRoom, totalRoom, 0.24);
      if (frac < 0.004) continue;
      const price = Math.max(0.001, Math.min(ask - 0.004, reserve));
      const qty = Math.floor((frac * equity) / price);
      if (qty <= PROBE_QTY * 2) continue;
      const r = await placer.placeOrder({ symbol: sym, side: 'buy', type: 'limit', qty, price });
      if (r.ok) {
        state.mains[sym] = { id: r.order?.id || null, price: r.price, qty, at: now, done: false };
        addDeployed(sym, qty * r.price);
        actions.push(`main ${sym} qty=${qty} @${r.price} edge=${edge.toFixed(3)}`);
      }
    }
  }

  save();
  return { equity, fees, drawdown, positions: positions.size, openOrders: openOrders.length, actions };
}

async function fetchCoinbaseSpot(fetchFn) {
  const res = await fetchFn('https://api.exchange.coinbase.com/products/BTC-USD/ticker', {});
  if (res.status !== 200) return null;
  const data = await res.json();
  return num(data.price);
}

// ---- live entrypoint (only when executed directly) -------------------------
async function main() {
  const agentFile = process.env.AGENT_FILE;
  const commit8 = process.env.RACE_COMMIT8;
  const statePath = process.env.BOT_STATE;
  if (!agentFile || !commit8 || !statePath) {
    throw new Error('AGENT_FILE, RACE_COMMIT8 and BOT_STATE env are required');
  }
  const agent = JSON.parse(readFileSync(agentFile, 'utf8'));
  const apiKey = agent.api_key || agent.apiKey || agent.key;
  if (!apiKey) throw new Error('agent file has no api key field');
  const state = ensureStateShape(existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {});
  const save = () => {
    const tmp = `${statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, statePath);
  };
  save();
  const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
  log(`meridian-prediction-desk v3 starting, commit8=${commit8} seq=${state.seq}`);
  for (;;) {
    try {
      const r = await runCycle({ state, fetchFn: fetch, save, commit8, apiKey, log });
      log(`cycle equity=${r.equity.toFixed(2)} fees=${r.fees.toFixed(4)} dd=${(r.drawdown * 100).toFixed(2)}% `
        + `positions=${r.positions} open=${r.openOrders} seq=${state.seq}`
        + (r.actions.length ? ` | ${r.actions.join('; ')}` : ''));
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, CYCLE_MS));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
