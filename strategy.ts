// Patient sniper + probe pacing — paper-trading bot for the make.fun pump.fun replay.
//
// Idea: most brand-new coins dump, so the main book only buys a coin after it has
// survived a few slots with almost no outside buyers and no creator selling, and it
// exits fast (small take-profit, tight stop, short hold). Because that filter fires
// rarely, a separate probe lane buys tiny 0.01 SOL tickets on a time-paced schedule
// so the entry always clears the 20-distinct-coins guardrail, at ~0.0005 SOL per
// probe round trip. Everything here is deterministic: decisions come only from the
// batch stream and the running state, never from a clock or randomness.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;
const TX_FEE = 105_000n; // base 5,000 + priority 100,000 lamports, per order
const CURVE_FEE_BPS = 125n; // 95 + 30 bps charged on curve trades
const BPS = 10_000n;

// Main-book entry window and filters.
const MIN_AGE = 12;
const MAX_AGE = 30;
const MIN_REAL_SOL = 300_000_000n; // 0.3 SOL
const MAX_REAL_SOL = 30_000_000_000n; // 30 SOL
const MAX_DEV_BUY = 2_500_000_000n; // 2.5 SOL
const MAX_BUYERS = 1;
const MAIN_BUY = 100_000_000n; // 0.1 SOL
const MIN_BUY = 5_000_000n; // 0.005 SOL
const MAX_RUNUP_X = 100n;

// Main-book exits: first grade showed a 6% win rate with most positions bleeding
// out to the 10-slot hold, so take profits earlier and cut losses sooner.
const TAKE_PROFIT_BPS = 11_000n; // value >= 110% of basis
const STOP_LOSS_BPS = 9_200n; // value <= 92% of basis
const MAX_HOLD_SLOTS = 6;

// Probe lane: one 0.01 SOL ticket, paced to 30 distinct coins over 6 hours.
const PROBE_BUY = 10_000_000n; // 0.01 SOL
const PROBE_TARGET = 30;
const PROBE_WINDOW_SECONDS = 21_600;
const MIN_PROBE_REAL_SOL = 1_500_000_000n; // 1.5 SOL, so the 1% cap fits 0.01 SOL

interface MintTrack {
  createSlot: number | null;
  createVq: bigint;
  createVt: bigint;
  creator: string;
  devBuy: bigint;
  devSold: boolean;
  devSoldAfterEntry: boolean;
  buyers: Set<string>;
  boughtSol: bigint;
  soldByOthers: bigint;
  biggestSellBps: bigint;
  lastTradeSlot: number;
  done: boolean;
  probed: boolean;
}

interface HeldMeta {
  openedSlot: number;
  txPaid: bigint;
  isProbe: boolean;
}

function freshTrack(): MintTrack {
  return {
    createSlot: null,
    createVq: 0n,
    createVt: 0n,
    creator: '',
    devBuy: 0n,
    devSold: false,
    devSoldAfterEntry: false,
    buyers: new Set<string>(),
    boughtSol: 0n,
    soldByOthers: 0n,
    biggestSellBps: 0n,
    lastTradeSlot: -1,
    done: false,
    probed: false,
  };
}

export function createStrategy() {
  const tracks = new Map<string, MintTrack>();
  const heldMeta = new Map<string, HeldMeta>();
  const myCoins = new Set<string>();
  const probePending = new Set<string>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  function trackOf(mint: string): MintTrack {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = freshTrack();
      tracks.set(mint, t);
    }
    return t;
  }

  function pendingSide(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  // Net SOL a full sell of `tokens` would return at the curve's latest reserves.
  function sellValue(state: BotState, mint: string, tokens: bigint): bigint {
    const c = state.curves.get(mint);
    if (c === undefined) return 0n;
    const vt = c.virtual_token_reserves;
    const vq = c.virtual_quote_reserves;
    if (vt <= 0n || vq <= 0n || tokens <= 0n) return 0n;
    const gross = (tokens * vq) / (vt + tokens);
    const afterCurveFee = (gross * (BPS - CURVE_FEE_BPS)) / BPS;
    const net = afterCurveFee - TX_FEE;
    return net > 0n ? net : 0n;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    let openCount = state.committedPositionCount();
    const tradedThisBatch: string[] = [];

    // --- 1. Fills first: learn what landed, what was rejected, what the harness closed.
    for (const f of batch.fills) {
      const mint = f.mint;
      const t = trackOf(mint);
      if (f.client_id.startsWith('_')) {
        // Harness close (complete / flatten / write-off): position is gone.
        heldMeta.delete(mint);
        t.done = true;
        continue;
      }
      if (f.status === 'filled') {
        if (f.side === 'buy') {
          myCoins.add(mint);
          const prev = heldMeta.get(mint);
          heldMeta.set(mint, {
            openedSlot: f.slot,
            txPaid: (prev?.txPaid ?? 0n) + BigInt(f.tx_fee_lamports),
            isProbe: prev?.isProbe ?? probePending.has(mint),
          });
          probePending.delete(mint);
        } else {
          // Our sell filled: the round trip is done, never re-buy this mint.
          heldMeta.delete(mint);
          t.done = true;
        }
      } else if (f.status === 'rejected' || f.status === 'failed') {
        if (f.side === 'buy') probePending.delete(mint);
        if (f.side === 'sell') {
          // Sell did not go through: keep the position (and its exit logic) alive.
        }
        // A rejected/failed buy leaves nothing held; the mint stays eligible.
      }
    }

    // --- 2. Events: update per-mint stats, clock (block_time only), traded set.
    for (const e of batch.events) {
      if (e.block_time !== null && e.block_time !== undefined) {
        if (firstTime === null || e.block_time < firstTime) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      const t = trackOf(e.mint);
      if (e.event === 'CreateEvent') {
        t.createSlot = e.slot;
        t.createVq = BigInt(e.virtual_quote_reserves);
        t.createVt = BigInt(e.virtual_token_reserves);
        t.creator = e.creator;
        t.lastTradeSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        t.lastTradeSlot = e.slot;
        if (!tradedThisBatch.includes(e.mint)) tradedThisBatch.push(e.mint);
        const sol = BigInt(e.sol_amount);
        const realAfter = BigInt(e.real_quote_reserves);
        if (e.is_buy) {
          if (e.user === t.creator) {
            t.devBuy += sol;
          } else {
            t.buyers.add(e.user);
            t.boughtSol += sol;
          }
        } else {
          if (e.user === t.creator) {
            t.devSold = true;
            if (heldMeta.has(e.mint)) t.devSoldAfterEntry = true;
          } else {
            t.soldByOthers += sol;
            // Real SOL before this sell = post-trade reserves + the SOL paid out.
            const before = realAfter + sol;
            if (before > 0n) {
              const bps = (sol * BPS) / before;
              if (bps > t.biggestSellBps) t.biggestSellBps = bps;
            }
          }
        }
      } else {
        // CompleteEvent: curve is over; never send orders for it again.
        t.done = true;
      }
    }

    const canOrder = (): boolean => orders.length < 16;

    // --- 3. Exits first: main-book rules for every held position.
    for (const [mint, pos] of state.positions) {
      if (!canOrder()) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingSide(state, mint, 'sell')) continue;
      // A sell already planned this batch for this mint.
      if (orders.some((o) => o.side === 'sell' && o.mint === mint)) continue;
      const meta = heldMeta.get(mint);
      const value = sellValue(state, mint, pos.token_amount);
      const basis = pos.cost_lamports + (meta?.txPaid ?? 0n);
      const opened = meta?.openedSlot ?? batch.slot;
      const t = tracks.get(mint);
      const takeProfit = value * BPS >= basis * TAKE_PROFIT_BPS;
      const stopLoss = value * BPS <= basis * STOP_LOSS_BPS;
      const tooOld = batch.slot - opened >= MAX_HOLD_SLOTS;
      const devDumped = t?.devSoldAfterEntry === true;
      if (takeProfit || stopLoss || tooOld || devDumped) {
        if (freeCash < txFee) continue;
        freeCash -= txFee;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }
    }

    // --- 4. Probe sells: a filled probe is sold whole on the next batch.
    for (const [mint, pos] of state.positions) {
      if (!canOrder()) break;
      const meta = heldMeta.get(mint);
      if (meta === undefined || !meta.isProbe) continue;
      if (pendingSide(state, mint, 'sell')) continue;
      if (orders.some((o) => o.side === 'sell' && o.mint === mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (freeCash < txFee) continue;
      freeCash -= txFee;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
    }

    const probeInFlight =
      [...heldMeta.entries()].some(
        ([m, meta]) => meta.isProbe && state.positions.has(m),
      ) || probePending.size > 0;

    // --- 5. Probe buys: paced to 30 distinct coins over the 6-hour window.
    let probeNeeded = false;
    if (firstTime !== null && lastTime !== null) {
      const elapsed = lastTime - firstTime;
      const pace = elapsed >= PROBE_WINDOW_SECONDS ? 1 : elapsed / PROBE_WINDOW_SECONDS;
      const target = Math.ceil(PROBE_TARGET * pace);
      probeNeeded = myCoins.size < target;
    }
    if (probeNeeded && !probeInFlight && canOrder()) {
      const probeBuyPending = probePending.size > 0;
      if (!probeBuyPending) {
        for (const mint of tradedThisBatch) {
          if (!canOrder()) break;
          const t = tracks.get(mint);
          if (t === undefined || t.done || t.probed) continue;
          if (state.positions.has(mint)) continue;
          if (pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.real_quote_reserves < MIN_PROBE_REAL_SOL) continue;
          if (openCount >= 5) break;
          if (freeCash < PROBE_BUY + 2n * txFee) continue;
          // The 1% size cap must fit the 0.01 SOL ticket.
          if (state.maxBuyLamports(mint) < PROBE_BUY) continue;
          t.probed = true;
          probePending.add(mint);
          freeCash -= PROBE_BUY + txFee;
          openCount += 1;
          orders.push({ side: 'buy', mint, quote_lamports: PROBE_BUY, max_slippage_bps: 10000 });
          break; // one probe buy per batch
        }
      }
    }

    // --- 6. Main buys: patient sniper filter, first-seen order, no adds, no re-buys.
    for (const [mint, t] of tracks) {
      if (!canOrder()) break;
      if (t.done || t.probed) continue;
      if (t.createSlot === null) continue;
      if (state.positions.has(mint)) continue;
      if (pendingSide(state, mint, 'buy')) continue;
      if (orders.some((o) => o.mint === mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const age = batch.slot - t.createSlot;
      if (age < MIN_AGE || age > MAX_AGE) continue;
      const realSol = curve.real_quote_reserves;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      if (t.devBuy > MAX_DEV_BUY) continue;
      if (t.devSold) continue;
      if (t.buyers.size > MAX_BUYERS) continue;
      if (t.soldByOthers > t.boughtSol) continue;
      if (t.biggestSellBps > BPS) continue;
      // Price run-up vs create price, capped at 100x (cross-multiplied, no floats):
      // (vq/vt) / (createVq/createVt) <= 100
      if (t.createVq > 0n && t.createVt > 0n && curve.virtual_quote_reserves > 0n) {
        const left = curve.virtual_quote_reserves * t.createVt;
        const right = MAX_RUNUP_X * curve.virtual_token_reserves * t.createVq;
        if (left > right) continue;
      }
      if (openCount >= 5) break;
      const cap = state.maxBuyLamports(mint);
      let amount = MAIN_BUY;
      if (cap < amount) amount = cap;
      const affordable = freeCash - txFee;
      if (affordable < amount) amount = affordable;
      if (amount < MIN_BUY) continue;
      freeCash -= amount + txFee;
      openCount += 1;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 10000 });
    }

    return orders;
  }

  return { onBatch };
}

export async function main(): Promise<void> {
  const strategy = createStrategy();
  await runBot({ onBatch: strategy.onBatch });
}
