// Pump.fun 6H paper sprint bot. Revised after a local grade run:
// flow filters stay strict early, then relax only if the 20-coin
// guardrail is behind pace, so late entries never force bad buys.
//
// Strategy: short-horizon flow momentum on bonding curves. Most
// pump.fun coins die within minutes, so this bot only buys a coin
// that is already proving demand right now: many trades in the
// last ~150 slots, buy volume dominating sell volume, several
// distinct buyers (not one wallet wash-trading itself), price up
// over the window but not yet vertical, and enough real SOL in
// the curve that the position can actually be sold back. Exits
// are mechanical: take profit, a trailing stop once a trade is
// well green, a hard stop, and a time stop, because on a bonding
// curve a position that stops moving is a position that is dying.
//
// Sizing is capped by the harness rule (one reply's buys on a mint
// may spend at most 1% of its real reserve), so the target size
// only binds on deep curves. The guardrail needs round trips of
// at least 0.01 SOL on at least 20 coins; if the clock says we
// are behind that pace, the entry filters relax in two steps so
// the bot still gets its twenty coins in before the window ends.
//
// Everything is deterministic: no randomness, no clock reads, ties
// broken by mint address.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000n;
const TARGET_BUY = 350_000_000n; // 0.35 SOL
const MIN_BUY = 30_000_000n; // 0.03 SOL, safely over the 0.01 round-trip bar
const WINDOW_SLOTS = 150;
const MAX_ENTRIES = 36;
const COOLDOWN_SLOTS = 600;

interface TradeTick {
  slot: number;
  price: number; // virtual quote / virtual token, relative units
  buy: boolean;
  sol: number;
  user: string;
}

interface MintStats {
  ticks: TradeTick[];
  lastSeenSlot: number;
}

const stats = new Map<string, MintStats>();
const entrySlot = new Map<string, number>();
const peakRatio = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let firstSlot = -1;
let entriesSent = 0;
let roundTrips = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Estimated SOL back from selling the whole holding, curve fees deducted. */
function exitValueLamports(state: BotState, mint: string): bigint | null {
  const curve = state.curves.get(mint);
  const holding = state.positions.get(mint);
  if (!curve || !holding || holding.token_amount === 0n) return null;
  const tokens = holding.token_amount;
  // Bonding-curve sell: gross = vq * T / (vt + T); then ~1.25% of
  // protocol + creator fees come off the top.
  const gross =
    (curve.virtual_quote_reserves * tokens) /
    (curve.virtual_token_reserves + tokens);
  return (gross * 9_875n) / 10_000n;
}

function recordBatch(state: BotState, batch: Batch): string[] {
  const tradedMints: string[] = [];
  const seen = new Set<string>();
  for (const fill of batch.fills) {
    if (fill.status !== "filled") continue;
    if (fill.side === "buy") {
      if (!entrySlot.has(fill.mint)) entrySlot.set(fill.mint, state.slot);
      if (!peakRatio.has(fill.mint)) peakRatio.set(fill.mint, 1);
    } else {
      roundTrips += 1;
      entrySlot.delete(fill.mint);
      peakRatio.delete(fill.mint);
      cooldownUntil.set(fill.mint, state.slot + COOLDOWN_SLOTS);
    }
  }
  for (const event of batch.events) {
    if (event.event !== "TradeEvent") continue;
    let mint = stats.get(event.mint);
    if (!mint) {
      mint = { ticks: [], lastSeenSlot: state.slot };
      stats.set(event.mint, mint);
    }
    mint.lastSeenSlot = state.slot;
    mint.ticks.push({
      slot: event.slot,
      price: priceOf(
        BigInt(event.virtual_quote_reserves),
        BigInt(event.virtual_token_reserves)
      ),
      buy: event.is_buy,
      sol: Number(BigInt(event.quote_amount)) / 1e9,
      user: event.user,
    });
    if (mint.ticks.length > 240) mint.ticks.splice(0, mint.ticks.length - 240);
    if (!seen.has(event.mint)) {
      seen.add(event.mint);
      tradedMints.push(event.mint);
    }
  }
  // Keep memory bounded over a 6-hour window: forget coins that
  // have been quiet for a long while and that we do not hold.
  if (stats.size > 4000) {
    for (const [mint, mintStats] of stats) {
      if (stats.size <= 3000) break;
      if (state.positions.has(mint)) continue;
      if (state.slot - mintStats.lastSeenSlot > 3000) stats.delete(mint);
    }
  }
  return tradedMints;
}

function exitOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSells = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === "sell") pendingSells.add(pending.order.mint);
  }
  for (const [mint, holding] of state.positions) {
    if (pendingSells.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve?.complete) continue; // the harness closes it itself
    const value = exitValueLamports(state, mint);
    if (value === null || holding.cost_lamports === 0n) continue;
    const ratio = Number(value) / Number(holding.cost_lamports);
    const peak = Math.max(peakRatio.get(mint) ?? 1, ratio);
    peakRatio.set(mint, peak);
    const heldSlots = state.slot - (entrySlot.get(mint) ?? state.slot);

    const takeProfit = ratio >= 1.3;
    const trailing = peak >= 1.18 && ratio <= peak * 0.85;
    const hardStop = ratio <= 0.88;
    const stale = heldSlots > 400 && ratio < 1.03;
    const expired = heldSlots > 900;
    if (takeProfit || trailing || hardStop || stale || expired) {
      orders.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 2500,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  size: bigint;
}

function entryCandidates(
  state: BotState,
  tradedMints: string[],
  slotsFree: number
): Candidate[] {
  if (slotsFree <= 0 || entriesSent >= MAX_ENTRIES) return [];
  const elapsed = firstSlot < 0 ? 0 : state.slot - firstSlot;
  const coinsDone = roundTrips + state.positions.size;
  // Two relaxation steps if the 20-coin guardrail pace is at risk.
  const tier = coinsDone >= 20 ? 0 : elapsed > 36000 ? 2 : elapsed > 18000 ? 1 : 0;
  const minTrades = [16, 10, 6][tier];
  const minBuyRatio = [5, 2.2, 1.4][tier];
  const minBuyers = [12, 6, 3][tier];
  const minChange = [0.15, 0.05, -0.05][tier];
  const minRealSol = [8, 6, 5][tier];
  const maxRealSol = [55, 60, 65][tier];

  const pendingBuys = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === "buy") pendingBuys.add(pending.order.mint);
  }

  const candidates: Candidate[] = [];
  for (const mint of tradedMints) {
    if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? -1) > state.slot) continue;
    const curve = state.curves.get(mint);
    const mintStats = stats.get(mint);
    if (!curve || curve.complete || !mintStats) continue;
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    if (realSol < minRealSol || realSol > maxRealSol) continue;

    const window = mintStats.ticks.filter(
      (tick) => tick.slot >= state.slot - WINDOW_SLOTS
    );
    if (window.length < minTrades) continue;
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Set<string>();
    for (const tick of window) {
      if (tick.buy) {
        buySol += tick.sol;
        buyers.add(tick.user);
      } else {
        sellSol += tick.sol;
      }
    }
    if (buyers.size < minBuyers) continue;
    if (buySol < 3) continue;
    const buyRatio = buySol / Math.max(sellSol, 0.05);
    if (buyRatio < minBuyRatio) continue;
    const firstPrice = window[0].price;
    const lastPrice = window[window.length - 1].price;
    if (firstPrice <= 0 || lastPrice <= 0) continue;
    const change = lastPrice / firstPrice - 1;
    if (change < minChange || change > 0.8) continue;

    const cap = (state.maxBuyLamports(mint) * 95n) / 100n;
    const size = TARGET_BUY < cap ? TARGET_BUY : cap;
    if (size < MIN_BUY) continue;
    if (size + LAMPORTS / 20n > state.freeCashLamports()) continue;

    const score = buyRatio * Math.log1p(buySol) * (1 + Math.min(change, 1));
    candidates.push({ mint, score, size });
  }
  candidates.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1
  );
  return candidates.slice(0, slotsFree);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = state.slot;
    const tradedMints = recordBatch(state, batch);
    const orders = exitOrders(state);
    const maxPositions = state.hello.caps.max_open_positions;
    const slotsFree = maxPositions - state.committedPositionCount();
    for (const candidate of entryCandidates(state, tradedMints, slotsFree)) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      orders.push({
        side: "buy",
        mint: candidate.mint,
        quote_lamports: candidate.size,
        max_slippage_bps: 1200,
      });
      entriesSent += 1;
    }
    return orders;
  },
});
