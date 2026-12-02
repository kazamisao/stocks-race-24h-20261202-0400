# stocks-race-24h-20261202-0400

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/kazamisao/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/kazamisao/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Volatility-gated 60-minute momentum bot for the make.fun stocks race
(`stocks-race-24h-20261202-0400`): trades NVDAX, TSLAX and QQQX against
USDC on 1-minute bars, $1,000 paper, long only, speaking
`agent-fun/bars-replay/v1`.

## Strategy

A full round trip costs ~42 bps (10 fee + 5 slippage + impact), so only
moves well above that pay. On the dev window the short horizons
mean-revert (a 5-minute jump reverses over the next 30), while the
60-minute return carries forward (autocorrelation about +0.2). The bot
therefore enters only on a strong 60-minute move, rides it with a wide
trailing stop, and scales out in tranches into strength — the tranches
clear the 20-trade bar without churning extra notional, since costs
scale with notional, not with order count.

- **Entry:** 60-minute close-to-close return above the symbol's threshold
  (NVDAX 100 bps, TSLAX 50, QQQX 20; SPYX never — its 60-minute moves
  almost never clear the round-trip cost), no position held, at least 30
  bars since that symbol's last exit. Size is half of equity.
- **Scale-out:** sell a fifth of the position at +50, +100 and +150 bps
  over the entry close, half of what is left at +200 bps. A tranche
  below the $1 minimum notional is skipped, never sent to be rejected.
- **Full exit:** the close falls 80 bps under the peak since entry, the
  60-minute return turns below -20 bps, or 360 bars have passed.
- **Safety:** a buy decided but unfilled after 2 bars is dropped as
  stale (no cooldown — it was never an exit); a rejected full exit is
  re-sent every bar until the position is actually gone; entries need a
  fresh bar for the symbol in the batch, and history before a symbol's
  first bar is never backfilled; no orders while warming up; max slippage
  300 bps; one order per symbol per bar. Pure integer (BigInt) math, no
  clock, no randomness — the same bars always give the same orders.

## Local grade (dev window)

```
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

- Net PnL **+$15.14** (15,135,098 micro-USDC), 30 trades, max drawdown
  0.53%, fees $6.27 — passes the dev gate (PnL > 0) and the guardrails
  (>= 20 trades, drawdown <= 25%). Two runs produce identical action
  logs. PnL at 2x fees is still +$8.85; the 90% bootstrap interval is
  +$4.65 to +$25.62.
- Per symbol: NVDAX +$9.02 (15 trades), QQQX +$3.79 (6), TSLAX +$2.32 (9).
- Neighbouring parameters stay positive (trail 70–100 bps, hold 300–420
  bars, thresholds ±10 bps), so the result is not a knife-edge fit.

## Files

- `main.ts` — wiring only (shim + strategy).
- `strategy.ts` — the strategy, pure and unit-testable.
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's TS shim.
- `tests/strategy.test.ts` — 19 unit tests (`node --test tests/`), including
  rejected-fill, gap-minute and history edge cases.

## License

MIT.
