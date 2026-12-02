// Unit tests for the volatility-gated 60-minute momentum strategy (strategy.ts).
// Pure BigInt logic, no wire: feed synthetic closes, assert the orders decided.
// Run: node --test tests/strategy.test.ts  (Node 22 type stripping)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createStrategy, updateHistory, type StrategyOrder as Order } from '../strategy.ts';

const START = 1_000_000_000n; // $1000 in micro-USDC
const MIN_NOTIONAL = 1_000_000n;

interface FeedState {
  closes: Map<string, bigint[]>;
  positions: Map<string, { qty: bigint; cost: bigint }>;
  cash: bigint;
  equity: bigint;
}

/** A driver that feeds closes bar by bar and applies fills at the NEXT bar's open
 *  with fee 10bps + slippage 5bps and no impact (impact is ~0 at test sizes). */
function drive(
  closesBySymbol: Map<string, bigint[]>,
  opts: { opens?: Map<string, bigint[]>; startCash?: bigint; dropFill?: (fillBar: number, o: Order) => boolean } = {},
): { orders: { seq: number; orders: Order[] }[]; fills: { seq: number; side: string; symbol: string; qty: bigint }[]; final: FeedState } {
  const strat = createStrategy();
  const syms = [...closesBySymbol.keys()];
  const n = closesBySymbol.get(syms[0]!)!.length;
  const opens = opts.opens ?? closesBySymbol;
  const positions = new Map<string, { qty: bigint; cost: bigint }>();
  let cash = opts.startCash ?? START;
  const allOrders: { seq: number; orders: Order[] }[] = [];
  const fills: { seq: number; side: string; symbol: string; qty: bigint }[] = [];
  let pending: { seq: number; orders: Order[] } = { seq: -1, orders: [] };
  for (let i = 0; i < n; i++) {
    // fills for orders decided at i-1, at open[i]
    for (const o of pending.orders) {
      if (opts.dropFill?.(i, o)) continue; // simulated rejection: fill never lands
      const open = opens.get(o.symbol)![i];
      if (o.side === 'buy') {
        const notional = o.amount;
        const spend = (notional * 9990n) / 10000n;
        const price = (open * 10005n) / 10000n;
        const qty = (spend * 10n ** 15n) / (price * 10n ** 6n);
        cash -= notional;
        const p = positions.get(o.symbol) ?? { qty: 0n, cost: 0n };
        positions.set(o.symbol, { qty: p.qty + qty, cost: p.cost + spend });
        fills.push({ seq: i, side: 'buy', symbol: o.symbol, qty });
      } else {
        const p = positions.get(o.symbol)!;
        const qty = o.amount < p.qty ? o.amount : p.qty;
        const price = (open * 9995n) / 10000n;
        const gross = (qty * price * 10n ** 6n) / 10n ** 15n;
        const proceeds = (gross * 9990n) / 10000n;
        cash += proceeds;
        const nq = p.qty - qty;
        if (nq === 0n) positions.delete(o.symbol);
        else positions.set(o.symbol, { qty: nq, cost: (p.cost * nq) / p.qty });
        fills.push({ seq: i, side: 'sell', symbol: o.symbol, qty });
      }
    }
    pending = { seq: -1, orders: [] };
    // equity at close[i]
    let equity = cash;
    for (const [s, p] of positions) equity += (p.qty * closesBySymbol.get(s)![i] * 10n ** 6n) / 10n ** 15n;
    const closes = new Map<string, bigint[]>();
    for (const s of syms) closes.set(s, closesBySymbol.get(s)!.slice(0, i + 1));
    const fresh = new Set(syms);
    const orders = strat.onBatch({
      seq: i,
      closes,
      positions: new Map(positions),
      cash,
      equity,
      warmingUp: false,
      fresh,
    });
    allOrders.push({ seq: i, orders });
    pending = { seq: i, orders };
  }
  // final equity: cash plus any positions still held at the last close
  let finalEquity = cash;
  for (const [s, p] of positions) {
    const last = closesBySymbol.get(s)!;
    finalEquity += (p.qty * last[last.length - 1]! * 10n ** 6n) / 10n ** 15n;
  }
  return { orders: allOrders, fills, final: { closes: closesBySymbol, positions, cash, equity: finalEquity } };
}

/** Flat series at price p, then a linear ramp of `totalBps` over `bars` bars. */
function ramp(start: bigint, totalBps: number, bars: number, flatBefore = 61): bigint[] {
  const out: bigint[] = [];
  for (let i = 0; i < flatBefore; i++) out.push(start);
  for (let k = 1; k <= bars; k++) out.push((start * BigInt(10000 + Math.round((totalBps * k) / bars))) / 10000n);
  return out;
}
function flat(price: bigint, n: number): bigint[] {
  return Array.from({ length: n }, () => price);
}

const NVDA = 154_000_0000n; // ~$154 at price_scale 7
const TSLA = 413_000_0000n;
const QQQ = 663_000_0000n;

describe('momentum entry', () => {
  it('sends no order with fewer than 60 bars of history', () => {
    const closes = new Map([['NVDAX', flat(NVDA, 30)]]);
    const { orders } = drive(closes);
    assert.equal(orders.flatMap((o) => o.orders).length, 0);
  });

  it('buys NVDAX when its 60-minute return exceeds 100 bps', () => {
    const closes = new Map([['NVDAX', ramp(NVDA, 120, 60)]]);
    const { orders } = drive(closes);
    const buys = orders.flatMap((o) => o.orders).filter((o) => o.side === 'buy');
    assert.equal(buys.length, 1);
    assert.equal(buys[0]!.symbol, 'NVDAX');
    // size is 50% of equity ($500) minus nothing: cash is $1000
    assert.equal(buys[0]!.amount, 500_000_000n);
    assert.equal(buys[0]!.max_slippage_bps, 300);
  });

  it('does not buy NVDAX when its 60-minute return is only 50 bps', () => {
    const closes = new Map([['NVDAX', ramp(NVDA, 50, 60)]]);
    const { orders } = drive(closes);
    assert.equal(orders.flatMap((o) => o.orders).length, 0);
  });

  it('buys TSLAX at a 60 bps 60-minute return (threshold 50)', () => {
    const closes = new Map([['TSLAX', ramp(TSLA, 60, 60)]]);
    const { orders } = drive(closes);
    const buys = orders.flatMap((o) => o.orders).filter((o) => o.side === 'buy');
    assert.equal(buys.length, 1);
    assert.equal(buys[0]!.symbol, 'TSLAX');
  });

  it('buys QQQX at a 30 bps 60-minute return (threshold 20)', () => {
    const closes = new Map([['QQQX', ramp(QQQ, 30, 60)]]);
    const { orders } = drive(closes);
    const buys = orders.flatMap((o) => o.orders).filter((o) => o.side === 'buy');
    assert.equal(buys.length, 1);
  });

  it('never trades SPYX (no threshold: too illiquid to pay the round trip)', () => {
    const closes = new Map([['SPYX', ramp(741_000_0000n, 200, 60)]]);
    const { orders } = drive(closes);
    assert.equal(orders.flatMap((o) => o.orders).length, 0);
  });

  it('caps the buy at the cash actually available', () => {
    // Three symbols fire on the same bar: the first two take $500 each, the
    // third finds no cash left and is skipped (never a stale pending entry).
    const closes = new Map([
      ['NVDAX', ramp(NVDA, 120, 60)],
      ['TSLAX', ramp(TSLA, 60, 60)],
      ['QQQX', ramp(QQQ, 30, 60)],
    ]);
    const { orders } = drive(closes);
    const buys = orders.flatMap((o) => o.orders).filter((o) => o.side === 'buy');
    assert.equal(buys.length, 2);
    // each buy is half of equity at its bar; the second is capped by the
    // equity left after the first fill's fee + slippage, so the total is
    // just under the $1000 start and never over it.
    const total = buys.reduce((a, b) => a + b.amount, 0n);
    assert.ok(total <= START);
    assert.ok(total > 990_000_000n);
  });
});

describe('exits', () => {
  it('sells a fifth tranche when the price is 50 bps over entry', () => {
    // NVDAX ramps +120 over 60 bars (entry), then keeps rising slowly.
    const series = [...ramp(NVDA, 120, 60), ...ramp((NVDA * 11200n) / 10000n, 60, 60, 0)];
    const closes = new Map([['NVDAX', series]]);
    const { orders, fills } = drive(closes);
    const sells = orders.flatMap((o) => o.orders).filter((o) => o.side === 'sell');
    assert.ok(sells.length >= 1, 'expected at least one tranche sell');
    // the first tranche is exactly a fifth of the bought quantity
    const buyQty = fills.find((f) => f.side === 'buy')!.qty;
    assert.equal(sells[0]!.amount, buyQty / 5n);
    const buys = orders.flatMap((o) => o.orders).filter((o) => o.side === 'buy');
    assert.equal(buys.length, 1);
  });

  it('sells everything on a trailing stop 80 bps under the peak', () => {
    const up = ramp(NVDA, 120, 60);
    const peak = up[up.length - 1]!;
    const down: bigint[] = [];
    for (let k = 1; k <= 10; k++) down.push((peak * BigInt(10000 - 9 * k)) / 10000n);
    const closes = new Map([['NVDAX', [...up, ...down, ...flat(down[down.length - 1]!, 400)]]]);
    const { orders } = drive(closes);
    const sells = orders.flatMap((o) => o.orders).filter((o) => o.side === 'sell');
    assert.ok(sells.length >= 1);
    // after the full exit there is no position left: no further sells
    const lastSellSeq = Math.max(...orders.filter((o) => o.orders.some((x) => x.side === 'sell')).map((o) => o.seq));
    const laterSells = orders.filter((o) => o.seq > lastSellSeq).flatMap((o) => o.orders).filter((o) => o.side === 'sell');
    assert.equal(laterSells.length, 0);
  });

  it('sells everything when the 60-minute return turns below -20 bps', () => {
    const up = ramp(NVDA, 120, 60);
    const top = up[up.length - 1]!;
    const down = ramp(top, -60, 60, 0);
    const closes = new Map([['NVDAX', [...up, ...down, ...flat(down[down.length - 1]!, 300)]]]);
    const { orders } = drive(closes);
    const sells = orders.flatMap((o) => o.orders).filter((o) => o.side === 'sell');
    assert.ok(sells.length >= 1, 'expected a reversal exit');
  });

  it('sells everything at the 360-bar max hold', () => {
    const up = ramp(NVDA, 120, 60);
    const top = up[up.length - 1]!;
    const closes = new Map([['NVDAX', [...up, ...flat(top, 400)]]]);
    const { orders } = drive(closes);
    const sells = orders.filter((o) => o.orders.some((x) => x.side === 'sell'));
    assert.ok(sells.length >= 1);
    // entry fires ~bar 111 (60m return crosses 100 bps), max hold is 360 bars
    assert.ok(sells[0]!.seq <= 111 + 360 + 2, `max-hold exit too late: seq ${sells[0]!.seq}`);
  });
});

describe('cooldown and determinism', () => {
  it('does not re-enter the same symbol within 30 bars of an exit', () => {
    const up = ramp(NVDA, 120, 60);
    const peak = up[up.length - 1]!;
    const down: bigint[] = [];
    for (let k = 1; k <= 10; k++) down.push((peak * BigInt(10000 - 9 * k)) / 10000n);
    // steep +160 bps rise over 15 bars right after the stop-out: the 60m
    // signal fires again well inside the 30-bar cooldown.
    const base = down[down.length - 1]!;
    const up2: bigint[] = [];
    for (let k = 1; k <= 15; k++) up2.push((base * BigInt(10000 + Math.round((160 * k) / 15))) / 10000n);
    const closes = new Map([['NVDAX', [...up, ...down, ...up2, ...flat(up2[up2.length - 1]!, 200)]]]);
    const { orders } = drive(closes);
    const firstSell = orders.find((o) => o.orders.some((x) => x.side === 'sell'));
    assert.ok(firstSell, 'expected an exit sell');
    const exitSeq = firstSell!.seq;
    const buysInCooldown = orders
      .filter((o) => o.seq > exitSeq && o.seq < exitSeq + 30)
      .flatMap((o) => o.orders)
      .filter((o) => o.side === 'buy');
    assert.equal(buysInCooldown.length, 0, `re-entered ${buysInCooldown.length} times inside cooldown`);
  });

  it('is deterministic: two identical runs decide identical orders', () => {
    const series = [...ramp(NVDA, 120, 60), ...ramp((NVDA * 11200n) / 10000n, 60, 120, 0)];
    const closes = new Map([['NVDAX', series]]);
    const a = drive(closes);
    const b = drive(closes);
    assert.deepEqual(a.orders, b.orders);
  });

  it('never sends a tranche sell below the $1 minimum notional', () => {
    // $3 of capital: the buy is $1.50, so every tranche (~$0.30) is below
    // the $1 minimum and must be skipped, not sent to be rejected; the
    // full exit (which empties the position) still goes out.
    const top = (NVDA * 11200n) / 10000n;
    const end = (top * 10600n) / 10000n;
    const series = [
      ...ramp(NVDA, 120, 60),
      ...ramp(top, 60, 120, 0),
      ...ramp(end, -100, 10, 0),
      ...flat((end * 9900n) / 10000n, 10), // ends before any post-cooldown re-entry
    ];
    const closes = new Map([['NVDAX', series]]);
    const { orders, final } = drive(closes, { startCash: 3_000_000n });
    const sells = orders.flatMap((o) => o.orders).filter((o) => o.side === 'sell');
    assert.equal(sells.length, 1, `expected only the full exit, got ${sells.length} sells`);
    // the single sell empties the position
    assert.equal(final.positions.size, 0);
    const buys = orders.flatMap((o) => o.orders).filter((o) => o.side === 'buy');
    assert.equal(buys.length, 1);
  });

  it('sends no orders while warming up', () => {
    const strat = createStrategy();
    const closes = new Map([['NVDAX', flat(NVDA, 61)]]);
    const orders = strat.onBatch({
      seq: 0,
      closes,
      positions: new Map(),
      cash: START,
      equity: START,
      warmingUp: true,
      fresh: new Set(['NVDAX']),
    });
    assert.equal(orders.length, 0);
  });
});

describe('rejected fills, gaps and history (review findings)', () => {
  it('re-sends the full exit when the exit sell is rejected (I1)', () => {
    // Ramp up, enter, then drop 90 bps: the trailing-stop exit is decided,
    // its fill is dropped once (simulated rejection), so the next bar must
    // re-send the full sell instead of orphaning the position.
    const up = ramp(NVDA, 120, 60);
    const peak = up[up.length - 1]!;
    const down: bigint[] = [];
    for (let k = 1; k <= 10; k++) down.push((peak * BigInt(10000 - 9 * k)) / 10000n);
    const closes = new Map([['NVDAX', [...up, ...down, ...flat(down[down.length - 1]!, 100)]]]);
    let dropped = false;
    const { orders } = drive(closes, {
      dropFill: (fillBar, o) => {
        if (!dropped && o.side === 'sell') {
          dropped = true;
          return true;
        }
        return false;
      },
    });
    assert.ok(dropped, 'expected the exit sell to be dropped once');
    const sellSeqs = orders.filter((o) => o.orders.some((x) => x.side === 'sell')).map((o) => o.seq);
    assert.ok(sellSeqs.length >= 2, `expected the exit to be re-sent, got sells at ${sellSeqs}`);
    // after the re-sent sell fills, no further sells for that symbol
    const lastSell = Math.max(...sellSeqs);
    const later = orders.filter((o) => o.seq > lastSell).flatMap((o) => o.orders).filter((o) => o.side === 'sell');
    assert.equal(later.length, 0);
  });

  it('a stale buy imposes no re-entry cooldown (I2)', () => {
    // Direct onBatch driving: the buy is decided but its fill never lands.
    const strat = createStrategy();
    const series = [...ramp(NVDA, 120, 60), ...flat((NVDA * 11200n) / 10000n, 20)];
    const closesFor = (i: number) => new Map([['NVDAX', series.slice(0, i + 1)]]);
    const input = (i: number) => ({
      seq: i,
      closes: closesFor(i),
      positions: new Map<string, { qty: bigint; cost: bigint }>(),
      cash: START,
      equity: START,
      warmingUp: false,
      fresh: new Set(['NVDAX']),
    });
    const first = strat.onBatch(input(111)).filter((o) => o.side === 'buy');
    assert.equal(first.length, 1, 'expected the entry buy at bar 111');
    assert.equal(strat.onBatch(input(112)).length, 0, 'waiting for the fill: no orders');
    assert.equal(strat.onBatch(input(113)).length, 0, 'stale state dropped at bar 113: no orders');
    // signal still firing at bar 114: re-entry must be immediate, no cooldown
    const retry = strat.onBatch(input(114)).filter((o) => o.side === 'buy');
    assert.equal(retry.length, 1, 'expected an immediate re-entry buy at bar 114');
  });

  it('never enters on a gap bar with no fresh bar for the symbol (I3)', () => {
    const strat = createStrategy();
    const series = ramp(NVDA, 120, 60);
    const closes = new Map([['NVDAX', series]]);
    const base = {
      closes,
      positions: new Map<string, { qty: bigint; cost: bigint }>(),
      cash: START,
      equity: START,
      warmingUp: false,
    };
    // bar 111 carries a strong 60-minute return but no fresh bar: no entry
    const gap = strat.onBatch({ ...base, seq: 111, fresh: new Set<string>() });
    assert.equal(gap.length, 0);
    // next bar the symbol has a bar again: entry fires
    const live = strat.onBatch({ ...base, seq: 112, fresh: new Set(['NVDAX']) });
    assert.equal(live.filter((o) => o.side === 'buy').length, 1);
  });

  it('history before a symbol\'s first bar stays absent, never backfilled (I3)', () => {
    const history = new Map<string, bigint[]>();
    const fresh1 = updateHistory(history, 100, [{ symbol: 'NVDAX', close: 154_000_0000n }]);
    assert.deepEqual([...fresh1], ['NVDAX']);
    const closes = history.get('NVDAX')!;
    assert.equal(closes[100], 154_000_0000n);
    assert.equal(closes[40], undefined, 'pre-first-bar indices must stay holes');
    // a gap minute carries the last close forward and is not fresh
    const fresh2 = updateHistory(history, 101, []);
    assert.deepEqual([...fresh2], []);
    assert.equal(closes[101], 154_000_0000n);
    // with only one real bar, the 60-minute return is null: no entry
    const strat = createStrategy();
    const orders = strat.onBatch({
      seq: 101,
      closes: history,
      positions: new Map(),
      cash: START,
      equity: START,
      warmingUp: false,
      fresh: fresh2,
    });
    assert.equal(orders.length, 0);
  });
});
