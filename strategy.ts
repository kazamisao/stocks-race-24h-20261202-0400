// Volatility-gated 60-minute momentum bot for the stocks race.
//
// The idea, in one paragraph: on 1-minute bars the round trip costs ~42 bps
// (10 fee + 5 slippage + impact), so only moves well above that pay. Short
// horizons mean-revert on this data (a 5-minute jump reverses over the next
// 30), while the 60-minute return carries forward (autocorrelation about
// +0.2). The bot therefore enters only on a strong 60-minute move — the
// threshold per symbol, roughly 1.2x that symbol's own 60-minute noise —
// rides it with a wide trailing stop, and scales out in tranches into
// strength so the trade count clears the 20-trade bar without churning
// extra notional (costs scale with notional, not with order count).
//
//   - Entry: 60-minute close-to-close return above the symbol's threshold
//     (NVDAX 100 bps, TSLAX 50, QQQX 20; SPYX never: its 60-minute moves
//     almost never clear the round-trip cost), no position held, at least
//     30 bars since that symbol's last exit. Size is half of equity.
//   - Scale-out: sell a fifth of the position *as it stands* at +50, +100
//     and +150 bps over the entry close, half of what is left at +200 bps
//     (so the four tranches together exit about three quarters; the rest
//     rides the trailing stop). A tranche below the $1 minimum notional,
//     judged at the decision close, is skipped, never sent to be rejected.
//   - Full exit: the close falls 80 bps under the peak since entry, the
//     60-minute return turns below -20 bps, or 360 bars have passed. The
//     exit is re-sent every bar until the position is actually gone — a
//     rejected sell never orphans the position.
//   - A buy decided but unfilled after 2 bars is dropped as stale; that
//     was never an exit, so it imposes no re-entry cooldown.
//   - Entries need a fresh bar for the symbol in this batch; exits act on
//     the latest close even on a gap minute (exits reduce risk, entries
//     create it). History before a symbol's first bar stays absent, so a
//     few-bars move never reads as a 60-minute return.
//   - One order per symbol per bar; max slippage 300 bps; never trades
//     while warming up. Pure integer (BigInt) math, no clock, no randomness:
//     the same bars always give the same orders.
//
// Chosen by offline backtest on the kit's dev window (exact integer fill
// model, fee + slippage + constant-product impact): net PnL +$15.14,
// 30 trades, max drawdown 0.5%. Neighbouring parameters stay positive
// (trail 70-100 bps, hold 300-420 bars, thresholds +/-10 bps), so the
// result is not a knife-edge fit.

export interface StrategyOrder {
  side: 'buy' | 'sell';
  symbol: string;
  /** Buy: quote units to spend, fee included. Sell: asset units at qty_scale. */
  amount: bigint;
  max_slippage_bps: number;
}

export interface StrategyInput {
  /** The batch being answered. */
  seq: number;
  /** Full close history per symbol, indexed by batch seq. Indices before a
   *  symbol's first bar stay holes (undefined); a gap minute carries the
   *  last close forward, so entries after the first bar are always set. */
  closes: Map<string, bigint[]>;
  /** Held positions by symbol. */
  positions: Map<string, { qty: bigint; cost: bigint }>;
  cash: bigint;
  equity: bigint;
  warmingUp: boolean;
  /** Symbols that had a bar in this batch. Entries need a fresh bar: a
   *  decision on a carried-forward close could fill far from it. */
  fresh: ReadonlySet<string>;
}

/** 60-minute lookback, in bars. */
export const LOOKBACK_BARS = 60;
/** Entry thresholds in bps of 60-minute return, per symbol. */
export const ENTRY_BPS = new Map<string, bigint>([
  ['NVDAX', 100n],
  ['TSLAX', 50n],
  ['QQQX', 20n],
]);
/** Take-profit tranches in bps over the entry close. */
export const TRANCHES_BPS = [50n, 100n, 150n, 200n];
/** Full exit when the close falls this far under the peak since entry. */
export const TRAIL_BPS = 80n;
/** Full exit when the 60-minute return falls under this. */
export const REVERSAL_BPS = -20n;
/** Full exit after this many bars held. */
export const MAX_HOLD_BARS = 360;
/** Bars to wait after an exit before re-entering the same symbol. */
export const COOLDOWN_BARS = 30;
/** One buy spends at most this share of equity (the caps' max weight). */
export const SIZE_BPS = 5000n;
/** A buy decided but unfilled is dropped as stale after this many bars. */
export const STALE_BARS = 2;
export const MAX_SLIPPAGE_BPS = 300;
export const MIN_NOTIONAL_QUOTE_UNITS = 1_000_000n;
const BPS = 10_000n;

interface PositionState {
  entry: bigint;
  peak: bigint;
  enteredSeq: number;
  tranchesDone: Set<number>;
  /** A full exit was decided but the position is still held (its sell was
   *  rejected or has not filled yet): re-send the exit every bar until the
   *  position is actually gone. The state is never deleted on decision. */
  exiting: boolean;
}

/** Floor division for BigInt (JS `/` truncates toward zero; the backtest floors). */
function divFloor(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && ((a < 0n) !== (b < 0n)) ? q - 1n : q;
}

/** What `qty` of a symbol is worth at `close` (price_scale 7, qty_scale 8, quote_scale 6), truncated. */
function valueAtClose(qty: bigint, close: bigint): bigint {
  return (qty * close) / 1_000_000_000n;
}

/** The 60-minute close-to-close return in bps, or null without the history. */
function return60(closes: readonly (bigint | undefined)[], i: number): bigint | null {
  if (i < LOOKBACK_BARS) return null;
  const then = closes[i - LOOKBACK_BARS];
  const now = closes[i];
  if (then === undefined || now === undefined) return null;
  return divFloor((now - then) * BPS, then);
}

/**
 * Record one batch's bars into seq-indexed close history. Returns the
 * symbols that had a bar in this batch. A symbol's indices before its
 * first bar stay holes (never backfilled: a few-bars move must not read
 * as a 60-minute return); a gap minute carries the last close forward.
 */
export function updateHistory(
  history: Map<string, bigint[]>,
  seq: number,
  bars: readonly { symbol: string; close: bigint }[],
): Set<string> {
  const fresh = new Set<string>();
  for (const { symbol, close } of bars) {
    fresh.add(symbol);
    let closes = history.get(symbol);
    if (closes === undefined) {
      closes = [];
      history.set(symbol, closes);
    }
    closes[seq] = close;
  }
  for (const [symbol, closes] of history) {
    if (!fresh.has(symbol) && closes.length > 0 && closes[seq] === undefined) {
      closes[seq] = closes[closes.length - 1]!;
    }
  }
  return fresh;
}

export function createStrategy(): { onBatch(input: StrategyInput): StrategyOrder[] } {
  const state = new Map<string, PositionState>();
  const lastExit = new Map<string, number>();

  return {
    onBatch(input: StrategyInput): StrategyOrder[] {
      if (input.warmingUp) return [];
      const orders: StrategyOrder[] = [];
      let spentThisReply = 0n;

      for (const [symbol, threshold] of ENTRY_BPS) {
        const closes = input.closes.get(symbol);
        if (closes === undefined) continue;
        const close = closes[input.seq];
        if (close === undefined) continue;
        const held = input.positions.get(symbol);
        const st = state.get(symbol);

        if (st !== undefined && st.exiting) {
          // A full exit was decided: keep re-sending it until the position
          // is actually gone; only then is the state deleted. lastExit was
          // already set at the decision bar, so the cooldown is unchanged.
          if (held === undefined) {
            state.delete(symbol);
          } else {
            orders.push({ side: 'sell', symbol, amount: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
          continue;
        }

        if (st !== undefined && held === undefined) {
          // A buy was decided but has not filled: drop it as stale. This
          // was never an exit, so it imposes no re-entry cooldown.
          if (input.seq - st.enteredSeq >= STALE_BARS) state.delete(symbol);
          continue;
        }

        if (st === undefined) {
          const r60 = return60(closes, input.seq);
          const cooled = input.seq - (lastExit.get(symbol) ?? -1_000_000_000) >= COOLDOWN_BARS;
          // Entries need a fresh bar: a carried-forward close is stale.
          if (r60 !== null && r60 > threshold && held === undefined && cooled && input.fresh.has(symbol)) {
            const cashAvailable = input.cash - spentThisReply;
            let size = (input.equity * SIZE_BPS) / BPS;
            if (size > cashAvailable) size = cashAvailable;
            if (size >= MIN_NOTIONAL_QUOTE_UNITS) {
              orders.push({ side: 'buy', symbol, amount: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
              spentThisReply += size;
              state.set(symbol, { entry: close, peak: close, enteredSeq: input.seq, tranchesDone: new Set(), exiting: false });
            }
          }
          continue;
        }

        // Holding: update the peak, then exit (all) or scale out (one tranche).
        if (close > st.peak) st.peak = close;
        const qty = held!.qty;
        const peakDrop = divFloor((st.peak - close) * BPS, st.peak);
        const r60 = return60(closes, input.seq);
        if (
          peakDrop >= TRAIL_BPS ||
          (r60 !== null && r60 < REVERSAL_BPS) ||
          input.seq - st.enteredSeq >= MAX_HOLD_BARS
        ) {
          orders.push({ side: 'sell', symbol, amount: qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          st.exiting = true;
          lastExit.set(symbol, input.seq);
          continue;
        }
        for (let ti = 0; ti < TRANCHES_BPS.length; ti++) {
          if (st.tranchesDone.has(ti)) continue;
          const gain = divFloor((close - st.entry) * BPS, st.entry);
          if (gain >= TRANCHES_BPS[ti]!) {
            st.tranchesDone.add(ti);
            const frac = ti < TRANCHES_BPS.length - 1 ? qty / 5n : qty / 2n;
            // A tranche below the minimum notional is refused by the market
            // (unless it empties the position, which a tranche never does),
            // so skip it instead of sending an order that can only reject.
            if (frac > 0n && valueAtClose(frac, close) >= MIN_NOTIONAL_QUOTE_UNITS) {
              orders.push({ side: 'sell', symbol, amount: frac, max_slippage_bps: MAX_SLIPPAGE_BPS });
            }
            break;
          }
        }
      }
      return orders;
    },
  };
}
