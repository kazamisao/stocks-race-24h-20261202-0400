// Entry point: volatility-gated 60-minute momentum bot (see strategy.ts).
// Wiring only: the shim owns the wire, the strategy owns the decisions.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';
import { createStrategy, updateHistory, type StrategyOrder } from './strategy.ts';

const strategy = createStrategy();
/** Each symbol's closes by batch seq; see updateHistory for gap handling. */
const history = new Map<string, bigint[]>();

function toOrderInput(o: StrategyOrder): OrderInput {
  return o.side === 'buy'
    ? { side: 'buy', symbol: o.symbol, notional_quote_units: o.amount, max_slippage_bps: o.max_slippage_bps }
    : { side: 'sell', symbol: o.symbol, qty: o.amount, max_slippage_bps: o.max_slippage_bps };
}

await runBars({
  onBatch(state: BarsState, batch) {
    const fresh = updateHistory(
      history,
      batch.seq,
      batch.bars.map((b) => ({ symbol: b.symbol, close: BigInt(b.c) })),
    );
    const orders = strategy.onBatch({
      seq: batch.seq,
      closes: history,
      positions: state.positions,
      cash: state.cash,
      equity: state.equity,
      warmingUp: state.warmingUp,
      fresh,
    });
    return orders.map(toOrderInput);
  },
});
