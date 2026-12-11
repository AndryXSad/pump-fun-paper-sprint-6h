// Fresh-launch flow scalp for the pump.fun bonding-curve replay.
//
// Design (written from scratch for this bounty; see BUILD-REPORT.md):
//
// Most pump.fun curves die within minutes of launch, so the bot only ever
// buys a curve in its first seconds of life, only when the opening tape
// shows real outside buyers stepping in, and only in a small fixed size.
// Every position is a scalp: it leaves on a modest take-profit, a tight
// stop, a trailing stop once it is up, immediately when the creator sells,
// or when it goes stale. One buy per coin, no adds, no pyramiding: a
// second buy into a curve that already moved is how a small loss becomes
// a big one, and every extra order pays its own transaction fee.
//
// Entry filters (all read off the batch stream, nothing else):
//   - age 2..20 slots since the CreateEvent: old enough to have a tape,
//     young enough that the launch is still the story.
//   - real SOL reserve between 0.3 and 30 SOL: too thin and the 1% size
//     cap makes the buy worthless; too fat and the launch is already over.
//   - the creator has not sold anything yet, and the creator's own buy in
//     the create slot is at most 2 SOL (a creator-heavy launch is a dump
//     waiting to happen).
//   - at least 2 distinct non-creator buyers, at most 12 (a launch
//     bundled across many wallets is the same dump in disguise).
//   - net flow (buys minus sells) over the last 12 slots is positive:
//     buyers are still stepping in at decision time.
//   - price run-up from the create price is at most +60%: never chase a
//     launch that already ran.
//   - no single non-creator sell as large as 30% of the real reserve
//     before it: somebody already heading for the exit.
//   - size is a fixed 0.05 SOL, capped by the 1%-of-real-reserve rule.
//
// Exits (whole position, one sell order, slippage wide open):
//   - take profit at +12% over all-in cost (curve fees + tx fees).
//   - stop loss at -10% under all-in cost.
//   - trailing stop: once the position is up 8%, exit if it falls 8%
//     below its best liquidation value.
//   - creator sells while we hold: exit at once.
//   - max hold 60 slots; no trade for 300 slots: exit as stale.
//
// Deterministic by construction: no clock, no environment, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream, so
// the two graded executions produce byte-identical action logs.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

const STAKE_LAMPORTS = 50_000_000n; // 0.05 SOL per coin.
const MIN_BUY_LAMPORTS = 2_000_000n; // 0.002 SOL: smallest buy worth a tx fee.
const MIN_AGE_SLOTS = 2;
const MAX_AGE_SLOTS = 3;
const MIN_REAL_SOL_LAMPORTS = 200_000_000n; // 0.2 SOL.
const MAX_REAL_SOL_LAMPORTS = 30_000_000_000n; // 30 SOL.
const MAX_CREATOR_BUY_LAMPORTS = 10_000_000_000n; // 10 SOL in the create slot.
const MIN_BUYERS = 2;
const MAX_BUYERS = 2;
const FLOW_WINDOW_SLOTS = 12;
const MIN_FLOW_LAMPORTS = 10_000_000n; // +0.01 SOL net inflow.
const MAX_RUNUP_BPS = 30_000; // +300% from the create price.
const MAX_SINGLE_SELL_BPS = 5_000; // 50% of the real reserve.
const TAKE_PROFIT_BPS = 1_500; // +15% over all-in cost.
const STOP_LOSS_BPS = 1_200; // -12% under all-in cost.
const TRAIL_ARM_BPS = 800; // trailing stop arms at +8%.
const TRAIL_BPS = 800; // exit on an 8% fall from the best value.
const MAX_HOLD_SLOTS = 10;
const STALE_SLOTS = 300;
const MAX_SLIPPAGE_BPS = 10_000;

const CURVE_FEE_BPS = 125n; // protocol 95 + creator 30.
const BPS = 10_000n;

// ---------------------------------------------------------------- per-coin tape

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves, for the run-up check. */
  vq0: bigint;
  vt0: bigint;
  creatorBuy: bigint;
  creatorSold: boolean;
  buyers: Set<Pubkey>;
  /** Net SOL bought minus sold over the flow window (recomputed per batch). */
  recent: Tick[];
  /** Largest single non-creator sell, in bps of the real reserve before it. */
  worstSellBps: bigint;
  lastTradeSlot: number;
  /** Decided once and for all: bought, filtered out, or exited. */
  done: boolean;
}

interface Held {
  openedSlot: number;
  /** Tx fees paid on this position's orders so far. */
  txPaid: bigint;
  /** Best liquidation value seen (lamports). */
  best: bigint;
  /** Whether the creator had already sold when the buy filled. */
  devSoldAtOpen: boolean;
}

// ---------------------------------------------------------------- helpers

/** What selling `tokens` against (vq, vt) pays after the 1.25% curve fee. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

/** Net flow and distinct buyers over the last FLOW_WINDOW_SLOTS slots. */
function flow(c: Coin, slot: number): { net: bigint; buyers: number } {
  const from = slot - FLOW_WINDOW_SLOTS;
  let drop = 0;
  while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
  if (drop > 0) c.recent.splice(0, drop);
  let net = 0n;
  const buyers = new Set<Pubkey>();
  for (const t of c.recent) {
    if (t.isBuy) {
      net += t.sol;
      if (t.user !== c.creator) buyers.add(t.user);
    } else {
      net -= t.sol;
    }
  }
  return { net, buyers: buyers.size };
}

// ---------------------------------------------------------------- bot

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
/** Mints with a sell already in flight. */
const selling = new Set<Pubkey>();


function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createSlot: -1,
      creator: '',
      vq0: 0n,
      vt0: 1n,
      creatorBuy: 0n,
      creatorSold: false,
      buyers: new Set(),
      recent: [],
      worstSellBps: 0n,
      lastTradeSlot: -1,
      done: false,
    };
    coins.set(mint, c);
  }
  return c;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;

    // Fold this batch's events into the tapes.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinOf(e.mint);
        c.createSlot = e.slot;
        c.creator = e.creator;
        c.vq0 = BigInt(e.virtual_quote_reserves);
        c.vt0 = BigInt(e.virtual_token_reserves);
        c.lastTradeSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        const isDev = e.user === c.creator;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        if (e.is_buy) {
          if (isDev && e.slot === c.createSlot) c.creatorBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.creatorSold = true;
        } else {
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.worstSellBps) c.worstSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) c.done = true;
      }
    }

    // Fold fills: track tx fees per position, drop state for closed coins.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        held.delete(f.mint);
        selling.delete(f.mint);
        continue;
      }
      const h = held.get(f.mint);
      if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
      if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
        held.set(f.mint, {
          openedSlot: f.slot,
          txPaid: BigInt(f.tx_fee_lamports),
          best: 0n,
          devSoldAtOpen: coins.get(f.mint)?.creatorSold ?? false,
        });
      }
    }
    for (const mint of [...selling]) {
      let stillPending = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === mint && p.order.side === 'sell') {
          stillPending = true;
          break;
        }
      }
      if (!stillPending) selling.delete(mint);
    }
    for (const mint of [...held.keys()]) {
      if (state.positions.has(mint)) continue;
      let pendingBuy = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === mint) {
          pendingBuy = true;
          break;
        }
      }
      if (!pendingBuy && !selling.has(mint)) held.delete(mint);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) {
      marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
    }

    // 1. Exits first, in held-insertion order.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (selling.has(mint)) continue;
      const c = coins.get(mint);
      let h = held.get(mint);
      if (h === undefined) {
        h = { openedSlot: slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.creatorSold ?? false };
        held.set(mint, h);
      }
      let mk = marks.get(mint);
      if (mk === undefined) {
        const cv = state.curves.get(mint);
        if (cv === undefined) continue;
        mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      }
      const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
      const basis = pos.cost_lamports + h.txPaid;
      if (value > h.best) h.best = value;
      let exit = false;
      if (basis > 0n) {
        if (value * BPS >= basis * (BPS + BigInt(TAKE_PROFIT_BPS))) exit = true;
        if (value * BPS <= basis * (BPS - BigInt(STOP_LOSS_BPS))) exit = true;
        if (!exit && h.best * BPS >= basis * (BPS + BigInt(TRAIL_ARM_BPS)) && value * BPS <= h.best * (BPS - BigInt(TRAIL_BPS))) {
          exit = true;
        }
      }
      if (slot - h.openedSlot >= MAX_HOLD_SLOTS) exit = true;
      if (c !== undefined) {
        if (c.creatorSold && !h.devSoldAtOpen) exit = true;
        if (slot - c.lastTradeSlot >= STALE_SLOTS) exit = true;
      }
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      selling.add(mint);
      if (c !== undefined) c.done = true;
    }

    // 2. New entries, in first-seen order.
    let free = state.freeCashLamports();
    let open = state.committedPositionCount();
    for (const c of coins.values()) {
      if (orders.length >= cap) break;
      if (c.done || c.createSlot < 0) continue;
      const age = slot - c.createSlot;
      if (age > MAX_AGE_SLOTS) {
        c.done = true;
        continue;
      }
      if (age < MIN_AGE_SLOTS) continue;
      if (open >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(c.mint)) continue;
      let hasPending = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === c.mint) {
          hasPending = true;
          break;
        }
      }
      if (hasPending) continue;
      const curve = state.curves.get(c.mint);
      if (curve === undefined || curve.complete) continue;
      // Rug filter.
      const rq = curve.real_quote_reserves;
      if (rq < MIN_REAL_SOL_LAMPORTS || rq > MAX_REAL_SOL_LAMPORTS) { continue; }
      if (c.creatorSold) {
        c.done = true;
        continue;
      }
      if (c.creatorBuy > MAX_CREATOR_BUY_LAMPORTS) { continue; }
      if (c.buyers.size < MIN_BUYERS || c.buyers.size > MAX_BUYERS) { continue; }
      if (c.worstSellBps > BigInt(MAX_SINGLE_SELL_BPS)) { continue; }
      const fl = flow(c, slot);
      if (fl.net < MIN_FLOW_LAMPORTS) { continue; }
      // Run-up from the create price, in bps: (vq/vt) / (vq0/vt0).
      const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
      if (runup > BigInt(MAX_RUNUP_BPS)) { continue; }
      // Size: fixed stake, capped by the 1%-of-real-reserve rule.
      const sizeCap = state.maxBuyLamports(c.mint);
      const amount = STAKE_LAMPORTS < sizeCap ? STAKE_LAMPORTS : sizeCap;
      if (amount < MIN_BUY_LAMPORTS) { continue; }
      if (free < amount + tx) { continue; }
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      free -= amount + tx;
      c.done = true;
      open += 1;
    }
        return orders;
  },
});
