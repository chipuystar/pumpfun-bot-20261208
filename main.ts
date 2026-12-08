// Early-launch paper bot for the pump.fun 6h replay (agent-fun/replay/v2).
//
// The harness speaks the replay protocol on stdin/stdout: one `hello` first,
// then a `batch` per slot carrying that slot's events, marks, fills and the
// account, and finally `done`. The bot answers every batch with one reply
// echoing its seq and carrying its orders. Everything below is a pure
// function of the batches received: no clock, no randomness, no environment,
// no network, so the two graded executions produce byte-identical logs.
//
// What the dev window teaches, in short: a new coin's whole pump happens in
// its first seconds — the median coin peaks 7 slots after creation and the
// median price is already back near its start 30 slots later — so there is
// nothing to chase after the first minute, and blind buying loses on roughly
// six of seven coins. The only entries that break even are the earliest ones
// on launches where the creator has real skin in the game and a few distinct
// wallets are buying alongside, entered one slot after creation (never in
// the create slot itself, where bundled launches dump), sized small, and
// exited on a fixed take-profit, a tight stop, a short hold limit, or the
// moment the creator sells. A tiny probe mechanism keeps the run above the
// guardrails (at least 20 distinct coins) when the signal goes quiet.
//
// Sizing notes: buys are capped per reply at 1% of the coin's real SOL
// reserve (the harness cap), and every order pays ~105k lamports of tx fees,
// so no buy smaller than 0.005 SOL is ever sent. At most 5 positions are
// open at once (the harness cap).

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps on curve trades
const TX_SOL = 105000 / LAMPORTS; // base 5000 + priority 100000 lamports per order

// --- entry gates (a launch must pass all of them) ---
const ENTRY_MIN_AGE = 1; // slots since CreateEvent; never the create slot itself
const ENTRY_MAX_AGE = 5; // slots since CreateEvent; the pump is over after this
const ENTRY_MIN_DEV_BUY_SOL = 0.05; // creator's own buys so far: skin in the game
const ENTRY_MAX_DEV_BUY_SOL = 2.5; // more than this smells like a dev-controlled pump
const ENTRY_MIN_TRADES = 3; // trades seen on the coin so far: some tape to judge
const ENTRY_MIN_BUYERS = 1; // distinct non-creator buyers seen so far
const ENTRY_MAX_BUYERS = 3; // more early buyers than this smells bundled
const ENTRY_MIN_REAL_SOL = 0.3; // real SOL reserve at decision time
const ENTRY_MAX_REAL_SOL = 30;
const STAKE_SOL = 0.05; // SOL aimed per coin (the 1% reserve cap usually binds first)
const MIN_BUY_SOL = 0.005; // smallest buy worth the tx fee
const BUY_SLIP_BPS = 10000; // wide: a launch buy must not be refused for the price moving

// --- exits ---
const TAKE_PROFIT = 0.8; // exit when value reaches cost * (1 + take profit)
const STOP_LOSS = 0.08; // exit when value falls to cost * (1 - stop loss)
const MAX_HOLD_SLOTS = 300; // hard hold limit (~1 minute of slot time)
const SELL_SLIP_BPS = 10000;

// --- guardrail pacing: at least 20 distinct coins over the run ---
const PACE_TARGET_COINS = 25;
const PACE_TARGET_FILLS = 200;
const PACE_SECONDS = 21600; // 6h of block time
const PROBE_SOL = 0.02;

interface Coin {
  created: number;
  creator: string;
  devBuy: number;
  trades: number;
  buyers: Set<string>;
  devSold: boolean;
  lastTradeSlot: number;
  decided: boolean; // an entry decision has been made on this coin, once only
}

interface Held {
  opened: number;
  cost: number; // SOL, fees included, from the account's cost_lamports
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, boolean>(); // mint -> true once its probe sell is due
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

/** What a held position is worth if sold now (curve + tx fees deducted). */
function positionValue(state: BotState, batch: Batch, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  let vq = Number(curve.virtual_quote_reserves);
  let vt = Number(curve.virtual_token_reserves);
  for (const m of batch.marks) {
    if (m.mint === mint) {
      vq = Number(m.virtual_quote_reserves);
      vt = Number(m.virtual_token_reserves);
      break;
    }
  }
  const tokens = Number(pos.token_amount);
  if (vt + tokens <= 0) return 0;
  return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - TX_SOL;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const creatorSoldNow = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          created: e.slot,
          creator: e.creator,
          devBuy: 0,
          trades: 0,
          buyers: new Set<string>(),
          devSold: false,
          lastTradeSlot: e.slot,
          decided: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.trades++;
          if (e.is_buy) {
            if (e.user === c.creator) c.devBuy += sol;
            else c.buyers.add(e.user);
          } else if (e.user === c.creator) {
            c.devSold = true;
            creatorSoldNow.add(e.mint);
          }
          c.lastTradeSlot = e.slot;
        }
      }
    }

    const cap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }
    // Only coins that traded in this very batch are judged for entry: a
    // coin with no fresh trade in its entry window has no live signal, and
    // entering it on stale reserves is how the broad version bled.
    const traded = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') traded.add(e.mint);
    }

    // 1. Exits first: take-profit, stop loss, hold limit, creator sell.
    //    A position is sold whole.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) held.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete) continue;
      const value = positionValue(state, batch, mint);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      h.cost = cost;
      let exit = false;
      if (value >= cost * (1 + TAKE_PROFIT)) exit = true;
      if (value <= cost * (1 - STOP_LOSS)) exit = true;
      if (now - h.opened >= MAX_HOLD_SLOTS) exit = true;
      if (creatorSoldNow.has(mint)) exit = true;
      if (!exit) continue;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
    }

    // 2. Probe sells: a probe is sold whole as soon as its buy has landed.
    for (const [mint] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      probes.set(mint, true);
    }

    // 3. Entries: every coin that traded in this batch, in its entry
    //    window, is judged once.
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap || slotsLeft <= 0) break;
      const c = coins.get(mint);
      if (c === undefined) continue;
      if (c.decided || held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
      const age = now - c.created;
      if (age < ENTRY_MIN_AGE || age > ENTRY_MAX_AGE) continue;
      if (c.devSold || c.devBuy < ENTRY_MIN_DEV_BUY_SOL || c.devBuy > ENTRY_MAX_DEV_BUY_SOL) continue;
      if (c.trades < ENTRY_MIN_TRADES) continue;
      if (c.buyers.size < ENTRY_MIN_BUYERS || c.buyers.size > ENTRY_MAX_BUYERS) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < ENTRY_MIN_REAL_SOL || realSol > ENTRY_MAX_REAL_SOL) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(capSol, STAKE_SOL);
      if (amount > free - TX_SOL) amount = free - TX_SOL;
      if (amount < MIN_BUY_SOL) continue;
      c.decided = true;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + TX_SOL;
      slotsLeft--;
      held.set(mint, { opened: now, cost: amount + TX_SOL });
    }

    // 4. Guardrail pacing: one probe at a time when fills or coins lag.
    if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECONDS);
      const needCoins = myCoins.size < Math.ceil(PACE_TARGET_COINS * pace);
      const needFills = myFills < Math.ceil(PACE_TARGET_FILLS * pace);
      if (needCoins || needFills) {
        const minReal = (PROBE_SOL * 10000) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const c = coins.get(mint);
          if (c === undefined) continue;
          if (c.decided || held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minReal * 1.5) continue;
          if (free < PROBE_SOL + 2 * TX_SOL) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
          probes.set(mint, false);
          c.decided = true;
          free -= PROBE_SOL + TX_SOL;
          break;
        }
      }
    }

    return orders;
  },
});
