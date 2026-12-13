// Launch rider for pump.fun bonding-curve replay.
//
// Idea: the cheapest seat on a pump.fun coin is the first handful of slots
// after its CreateEvent, before a crowd has repriced the curve. Buying into
// an already-crowded curve means buying somebody else's exit, so this bot
// only enters while the price is still close to the create price and only a
// few distinct non-creator wallets have bought. A strict rug filter (small
// creator buy, creator has never sold) is what separates a small, fee-sized
// loss from a catastrophic one.
//
// The harness caps one batch's buys on a mint at 1% of its real SOL reserve,
// and a fresh curve has almost no real reserve, so a single early order is
// necessarily tiny. The bot therefore accumulates toward a target stake over
// consecutive batches while the coin still passes the entry filter, then adds
// further only to positions that are already winning. Exits are fast and
// mechanical: take-profit, trailing give-back from the peak, stop-loss,
// creator-sell, stale-curve and maximum holding age. Selling back into the
// curve is always possible before completion, so a coin that does nothing
// costs roughly the round-trip fees instead of the whole stake.
//
// Everything is deterministic: decisions depend only on batch slots, events
// and account state. No clock, no randomness, no network.

import type {
  Batch,
  BotState,
  OrderInput,
} from './vendor/makefun-bot.ts';

export interface RiderParams {
  /** Latest slot age (since create) at which a first entry is allowed. */
  entryAgeMax: number;
  /** Distinct non-creator buyers required before entering. */
  minBuyers: number;
  /** Distinct non-creator buyers above which a first entry is too crowded. */
  maxBuyersEntry: number;
  /** Creator's total buy, in SOL, above which the coin is rejected. */
  creatorBuyMaxSol: number;
  /** Price relative to create price: acceptable entry band. */
  priceRatioMin: number;
  priceRatioMax: number;
  /** Real SOL reserve needed before the first order (cap must clear the floor). */
  realReserveMinSol: number;
  /** Smallest single buy order, in SOL. */
  minBuySol: number;
  /** Stake the bot accumulates toward while the entry filter still passes. */
  targetStakeSol: number;
  /** Latest slot age for accumulation buys. */
  accumulateAgeMax: number;
  /** Price-ratio ceiling for accumulation buys. */
  accumulatePriceRatioMax: number;
  /** Buyer-count ceiling for accumulation buys. */
  accumulateBuyersMax: number;
  /** Unrealised return at which a winner may be added to. */
  winnerAddReturn: number;
  /** Total stake ceiling for a position that keeps winning. */
  winnerStakeMaxSol: number;
  /** Maximum number of winner add-on orders per position. */
  winnerAddsMax: number;
  /** Sell everything at this unrealised return. */
  takeProfit: number;
  /** Once the peak return reaches this, arm the trailing exit. */
  trailArmReturn: number;
  /** Exit when the return falls this many points below the peak. */
  trailGiveback: number;
  /** Sell everything at this unrealised return (negative). */
  stopLoss: number;
  /** Maximum holding age in slots, from the first buy order. */
  holdAgeMax: number;
  /** Exit a flat position whose curve has not traded for this many slots. */
  staleSlots: number;
  /** Slippage tolerance on buys, bps. Tight: a price that ran away is skipped. */
  buySlippageBps: number;
  /** Slippage tolerance on sells, bps. Wide: exits must not be refused. */
  sellSlippageBps: number;
}

export const PARAMS: RiderParams = {
  entryAgeMax: 20,
  minBuyers: 2,
  maxBuyersEntry: 5,
  creatorBuyMaxSol: 1.25,
  priceRatioMin: 1.0,
  priceRatioMax: 1.27,
  realReserveMinSol: 2.35,
  minBuySol: 0.011,
  targetStakeSol: 0.21,
  accumulateAgeMax: 60,
  accumulatePriceRatioMax: 1.8,
  accumulateBuyersMax: 14,
  winnerAddReturn: 0.1,
  winnerStakeMaxSol: 0.3,
  winnerAddsMax: 0,
  takeProfit: 0.18,
  trailArmReturn: 0.12,
  trailGiveback: 0.08,
  stopLoss: -0.12,
  holdAgeMax: 50,
  staleSlots: 25,
  buySlippageBps: 1200,
  sellSlippageBps: 10000,
};

const LAMPORTS = 1_000_000_000;

interface MintInfo {
  creator: string;
  createdSlot: number;
  createPrice: number;
  buyers: Set<string>;
  creatorBuySol: number;
  creatorSold: boolean;
  buyTrades: number;
  sellTrades: number;
  lastTradeSlot: number;
  complete: boolean;
}

interface PositionMeta {
  firstBuySlot: number;
  intendedSol: number;
  winnerAdds: number;
  peakReturn: number;
  exited: boolean;
}

interface SentOrder {
  mint: string;
  side: 'buy' | 'sell';
  sol: number;
  winnerAdd: boolean;
}

function solOf(lamports: string): number {
  return Number(BigInt(lamports)) / LAMPORTS;
}

export class LaunchRider {
  private readonly p: RiderParams;
  private readonly info = new Map<string, MintInfo>();
  private readonly meta = new Map<string, PositionMeta>();
  private readonly sent = new Map<string, SentOrder>();
  private readonly done = new Set<string>();
  private counter = 0;

  constructor(params: RiderParams = PARAMS) {
    this.p = params;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.ingest(state, batch);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;

    // 1) Exits first: a position that should be sold frees its slot and its
    //    cash before any new entry is considered in the same batch.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= cap) break;
      const m = this.meta.get(mint);
      if (m === undefined || m.exited) continue;
      if (this.sellPending(state, mint)) continue;
      const ret = this.estimatedReturn(state, mint, holding.token_amount, holding.cost_lamports);
      if (ret !== null && ret > m.peakReturn) m.peakReturn = ret;
      if (!this.shouldExit(state, batch.slot, mint, m, ret)) continue;
      m.exited = true;
      orders.push(this.sellOrder(mint, holding.token_amount));
    }

    // 2) Accumulation and winner adds for positions already committed.
    for (const [mint, m] of this.meta) {
      if (orders.length >= cap) break;
      if (m.exited || this.done.has(mint)) continue;
      const add = this.addOnAmount(state, batch.slot, mint, m);
      if (add === null) continue;
      if (freeSol < add + txSol) continue;
      orders.push(this.buyOrder(mint, add, m.intendedSol >= this.p.targetStakeSol));
      m.intendedSol += add;
      if (m.intendedSol > this.p.targetStakeSol) m.winnerAdds += 1;
      freeSol -= add + txSol;
    }

    // 3) Fresh entries, best-looking first, while position slots remain.
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0 && orders.length < cap) {
      const candidates: { mint: string; score: number }[] = [];
      for (const [mint, inf] of this.info) {
        if (this.meta.has(mint) || this.done.has(mint)) continue;
        if (!this.passesEntry(state, batch.slot, mint, inf)) continue;
        const ratio = this.priceRatio(state, mint, inf);
        if (ratio === null) continue;
        // Prefer a price still near create and a thin crowd; both mean the
        // curve has not been repriced by other people's buying yet.
        candidates.push({ mint, score: ratio + 0.03 * inf.buyers.size });
      }
      candidates.sort((a, b) => a.score - b.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= cap) break;
        const amount = this.buySize(state, c.mint, this.p.targetStakeSol);
        if (amount === null || freeSol < amount + txSol) continue;
        this.meta.set(c.mint, {
          firstBuySlot: batch.slot,
          intendedSol: amount,
          winnerAdds: 0,
          peakReturn: -Infinity,
          exited: false,
        });
        orders.push(this.buyOrder(c.mint, amount, false));
        freeSol -= amount + txSol;
        slotsFree -= 1;
      }
    }

    this.prune(batch.slot, state);
    return orders;
  }

  private ingest(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      const sent = this.sent.get(fill.client_id);
      if (sent !== undefined) {
        this.sent.delete(fill.client_id);
        if (fill.status !== 'filled' && sent.side === 'buy') {
          const m = this.meta.get(sent.mint);
          if (m !== undefined) {
            m.intendedSol = Math.max(0, m.intendedSol - sent.sol);
            if (sent.winnerAdd && m.winnerAdds > 0) m.winnerAdds -= 1;
          }
        }
        if (fill.status !== 'filled' && sent.side === 'sell') {
          const m = this.meta.get(sent.mint);
          if (m !== undefined) m.exited = false;
        }
      }
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        this.info.set(e.mint, {
          creator: e.creator,
          createdSlot: e.slot,
          createPrice: vt > 0 ? vq / vt : 0,
          buyers: new Set<string>(),
          creatorBuySol: 0,
          creatorSold: false,
          buyTrades: 0,
          sellTrades: 0,
          lastTradeSlot: e.slot,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        let inf = this.info.get(e.mint);
        if (inf === undefined) {
          // First seen through a trade: the create slot is unknown, so this
          // mint can never pass the launch-age filter. Track it only so a
          // held position still gets creator-sell protection.
          inf = {
            creator: e.creator,
            createdSlot: e.slot,
            createPrice: 0,
            buyers: new Set<string>(),
            creatorBuySol: 0,
            creatorSold: false,
            buyTrades: 0,
            sellTrades: 0,
            lastTradeSlot: e.slot,
            complete: false,
          };
          this.info.set(e.mint, inf);
          this.done.add(e.mint);
        }
        inf.lastTradeSlot = e.slot;
        const quoteSol = solOf(e.quote_amount !== '0' ? e.quote_amount : e.sol_amount);
        if (e.is_buy) {
          inf.buyTrades += 1;
          if (e.user === inf.creator) inf.creatorBuySol += quoteSol;
          else inf.buyers.add(e.user);
        } else {
          inf.sellTrades += 1;
          if (e.user === inf.creator) inf.creatorSold = true;
        }
      } else {
        const inf = this.info.get(e.mint);
        if (inf !== undefined) inf.complete = true;
      }
    }
    // A meta whose position is gone and which has nothing in flight is over:
    // never re-enter that mint.
    for (const [mint, m] of this.meta) {
      if (state.positions.has(mint)) continue;
      let inFlight = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === mint) {
          inFlight = true;
          break;
        }
      }
      if (!inFlight && (m.exited || m.intendedSol <= 0)) {
        this.meta.delete(mint);
        this.done.add(mint);
      }
    }
  }

  private priceRatio(state: BotState, mint: string, inf: MintInfo): number | null {
    const curve = state.curves.get(mint);
    if (curve === undefined || inf.createPrice <= 0) return null;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (vt <= 0 || vq <= 0) return null;
    return vq / vt / inf.createPrice;
  }

  private passesEntry(state: BotState, slot: number, mint: string, inf: MintInfo): boolean {
    const p = this.p;
    if (inf.complete || inf.creatorSold) return false;
    const age = slot - inf.createdSlot;
    if (age < 0 || age > p.entryAgeMax) return false;
    if (inf.buyers.size < p.minBuyers || inf.buyers.size > p.maxBuyersEntry) return false;
    if (inf.creatorBuySol > p.creatorBuyMaxSol) return false;
    const curve = state.curves.get(mint);
    if (curve === undefined) return false;
    if (Number(curve.real_quote_reserves) / LAMPORTS < p.realReserveMinSol) return false;
    const ratio = this.priceRatio(state, mint, inf);
    if (ratio === null || ratio < p.priceRatioMin || ratio > p.priceRatioMax) return false;
    return true;
  }

  /** Buy size for this batch: the harness cap, the remaining stake, the floor. */
  private buySize(state: BotState, mint: string, remainingSol: number): number | null {
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const amount = Math.min(capSol, remainingSol);
    if (amount < this.p.minBuySol) return null;
    return amount;
  }

  private addOnAmount(state: BotState, slot: number, mint: string, m: PositionMeta): number | null {
    const p = this.p;
    const inf = this.info.get(mint);
    if (inf === undefined || inf.complete || inf.creatorSold) return null;
    const ratio = this.priceRatio(state, mint, inf);
    if (ratio === null) return null;

    if (m.intendedSol < p.targetStakeSol) {
      // Still building the initial stake: the launch filter, loosened a
      // little, must keep passing or accumulation stops where it is.
      if (slot - inf.createdSlot > p.accumulateAgeMax) return null;
      if (ratio > p.accumulatePriceRatioMax) return null;
      if (inf.buyers.size > p.accumulateBuyersMax) return null;
      if (inf.creatorBuySol > p.creatorBuyMaxSol) return null;
      return this.buySize(state, mint, p.targetStakeSol - m.intendedSol);
    }

    // Past the initial stake, only winners get more capital.
    if (m.winnerAdds >= p.winnerAddsMax) return null;
    if (slot - m.firstBuySlot > p.holdAgeMax) return null;
    const holding = state.positions.get(mint);
    if (holding === undefined) return null;
    const ret = this.estimatedReturn(state, mint, holding.token_amount, holding.cost_lamports);
    if (ret === null || ret < p.winnerAddReturn) return null;
    return this.buySize(state, mint, p.winnerStakeMaxSol - m.intendedSol);
  }

  /**
   * Estimated return if the whole position were sold into the curve now:
   * constant-product proceeds, less the protocol+creator fee share, over the
   * recorded cost (which already includes buy-side fees).
   */
  private estimatedReturn(
    state: BotState,
    mint: string,
    tokens: bigint,
    costLamports: bigint,
  ): number | null {
    const curve = state.curves.get(mint);
    if (curve === undefined || tokens <= 0n || costLamports <= 0n) return null;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    const t = Number(tokens);
    if (vt <= 0 || vq <= 0 || t <= 0) return null;
    const feeBps =
      state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
    const gross = (vq * t) / (vt + t);
    const net = gross * (1 - feeBps / 10_000);
    return net / Number(costLamports) - 1;
  }

  private shouldExit(
    state: BotState,
    slot: number,
    mint: string,
    m: PositionMeta,
    ret: number | null,
  ): boolean {
    const p = this.p;
    const inf = this.info.get(mint);
    if (inf !== undefined && inf.creatorSold) return true;
    if (inf !== undefined && inf.complete) return false; // harness closes it
    if (ret !== null) {
      if (ret >= p.takeProfit) return true;
      if (ret <= p.stopLoss) return true;
      if (m.peakReturn >= p.trailArmReturn && ret <= m.peakReturn - p.trailGiveback) return true;
    }
    if (slot - m.firstBuySlot >= p.holdAgeMax) return true;
    if (
      inf !== undefined &&
      slot - inf.lastTradeSlot >= p.staleSlots &&
      (ret === null || ret < 0.1)
    ) {
      return true;
    }
    return false;
  }

  private sellPending(state: BotState, mint: string): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  private buyOrder(mint: string, sol: number, winnerAdd: boolean): OrderInput {
    this.counter += 1;
    const id = `r${this.counter}`;
    this.sent.set(id, { mint, side: 'buy', sol, winnerAdd });
    return {
      side: 'buy',
      client_id: id,
      mint,
      quote_lamports: BigInt(Math.floor(sol * LAMPORTS)),
      max_slippage_bps: this.p.buySlippageBps,
    };
  }

  private sellOrder(mint: string, tokens: bigint): OrderInput {
    this.counter += 1;
    const id = `r${this.counter}`;
    this.sent.set(id, { mint, side: 'sell', sol: 0, winnerAdd: false });
    return {
      side: 'sell',
      client_id: id,
      mint,
      token_amount: tokens,
      max_slippage_bps: this.p.sellSlippageBps,
    };
  }

  /** Drop launch records that can no longer matter, keeping memory bounded. */
  private prune(slot: number, state: BotState): void {
    if (this.info.size < 4000) return;
    for (const [mint, inf] of this.info) {
      if (this.meta.has(mint) || state.positions.has(mint)) continue;
      if (slot - inf.createdSlot > this.p.accumulateAgeMax + 10) {
        this.info.delete(mint);
        this.done.delete(mint);
      }
    }
  }
}
