/**
 * Exit watch: the trailing stop measures from the CURRENT holding's high.
 *
 * The case that matters most is a stock owned before: sold to zero at a high,
 * bought back later. The old high must not carry into the new holding, or the
 * alert fires on a stock that has done nothing wrong since it was rebought.
 * That is the NVDA case from December 2026.
 */
import { describe, expect, it } from 'vitest';
import { Decimal } from '../src/lib/decimal';
import { computePositions } from '../src/lib/engine/positions';
import { exitWatch, isSingleStock, splitAdjust } from '../src/lib/engine/exit-watch';
import type { EngineCorporateAction, EngineTrade } from '../src/lib/types';

const D = (v: number | string) => new Decimal(v);

let nextId = 1;
const trade = (date: string, side: 'buy' | 'sell', qty: number, price: number): EngineTrade => ({
  id: nextId++,
  accountId: 1,
  instrumentId: 7,
  tradeDate: date,
  side,
  quantity: D(qty),
  price: D(price),
  tradeCurrency: 'USD',
  fxRate: D('0.8'),
  commission: D(0),
  stampDuty: D(0),
  fxFee: D(0),
  otherFees: D(0),
  source: 'manual',
});

const closes = (pairs: Array<[string, number]>) => pairs.map(([date, close]) => ({ date, close: D(close) }));

// A first holding that peaked at 200, closed, then a new holding from 130.
const history = closes([
  ['2025-09-01', 170],
  ['2025-10-29', 200], // the old high
  ['2025-11-18', 180], // sold to zero here
  ['2026-12-09', 130], // bought back
  ['2026-12-12', 140], // the new holding's high
  ['2026-12-18', 136],
]);

describe('exit watch — the high belongs to the current holding', () => {
  const ledger = [
    trade('2025-09-01', 'buy', 2, 170),
    trade('2025-11-03', 'sell', 0.5, 208),
    trade('2025-11-18', 'sell', 1.5, 180),
    trade('2026-12-09', 'buy', 3, 130),
  ];
  const position = computePositions(ledger, [], [], { asOf: '2026-12-18' }).open[0]!;

  it('the engine restarts the holding on a buy after a full close', () => {
    expect(position.openedOn).toBe('2026-12-09');
    expect(position.quantity.toNumber()).toBe(3);
  });

  it('ignores the previous holding’s high', () => {
    const w = exitWatch({
      since: position.openedOn!,
      closes: history,
      splits: [],
      livePrice: null,
      avgUnitCost: position.avgUnitCostLocal,
    })!;
    expect(w.high.toNumber()).toBe(140);
    expect(w.highDate).toBe('2026-12-12');
    expect(w.stopLine.toNumber()).toBe(105);
    expect(w.status).toBe('clear');
    // Measured against the old 200 high it would read −32%, past the line.
    expect(w.fromHigh.toNumber()).toBeCloseTo(136 / 140 - 1, 10);
  });

  it('weekly auto-invest top-ups do not restart the holding or its high', () => {
    // A pie buying a little every Monday into a stock already held.
    const weekly = [
      trade('2026-03-30', 'buy', 1, 100),
      trade('2026-04-06', 'buy', 0.05, 120),
      trade('2026-04-13', 'buy', 0.05, 150),
      trade('2026-04-20', 'buy', 0.05, 110),
    ];
    const p = computePositions(weekly, [], [], { asOf: '2026-04-20' }).open[0]!;
    expect(p.openedOn).toBe('2026-03-30');
    const w = exitWatch({
      since: p.openedOn!,
      closes: closes([['2026-03-30', 100], ['2026-04-13', 150], ['2026-04-20', 110]]),
      splits: [],
      livePrice: null,
      avgUnitCost: p.avgUnitCostLocal,
    })!;
    expect(w.high.toNumber()).toBe(150);
    expect(w.status).toBe('past'); // 110 is below the 112.50 line
  });

  it('a partial sell keeps the same holding and the same high', () => {
    const p = computePositions(
      [trade('2025-09-01', 'buy', 2, 170), trade('2025-11-03', 'sell', 1, 208)],
      [],
      [],
      { asOf: '2025-11-18' },
    ).open[0]!;
    expect(p.openedOn).toBe('2025-09-01');
    const w = exitWatch({ since: p.openedOn!, closes: history.slice(0, 3), splits: [], livePrice: null, avgUnitCost: p.avgUnitCostLocal })!;
    expect(w.high.toNumber()).toBe(200);
  });
});

describe('exit watch — statuses', () => {
  const base = { since: '2026-01-01', splits: [], avgUnitCost: D(100) };
  const run = (last: number, live: number | null = null) =>
    exitWatch({ ...base, closes: closes([['2026-01-02', 100], ['2026-02-02', 200], ['2026-03-02', last]]), livePrice: live === null ? null : D(live) })!;

  it('past the line at or below 25% under the high', () => {
    expect(run(150).status).toBe('past'); // exactly on the line
    expect(run(140).aboveLine.toNumber()).toBeCloseTo(140 / 150 - 1, 10);
  });

  it('near the line within 5% above it', () => {
    expect(run(157).status).toBe('near');
    expect(run(158).status).not.toBe('near');
  });

  it('giving back when half of a 15%+ best gain is gone, while still above the line', () => {
    // high 200 on cost 100 is +100%; at 158 the gain is +58%: not yet half gone.
    expect(run(158).status).toBe('clear');
    // Cost 150, high 200 (+33%), now 160 (+6.7%): over half given back, above the line.
    const w = exitWatch({ ...base, avgUnitCost: D(150), closes: closes([['2026-02-02', 200], ['2026-03-02', 160]]), livePrice: null })!;
    expect(w.status).toBe('giving-back');
  });

  it('a live price above every close becomes the high', () => {
    const w = run(190, 210);
    expect(w.high.toNumber()).toBe(210);
    expect(w.price.toNumber()).toBe(210);
  });

  it('no gain figures when cost is in another currency', () => {
    const w = exitWatch({ ...base, avgUnitCost: null, closes: closes([['2026-02-02', 200]]), livePrice: null })!;
    expect(w.gain).toBeNull();
    expect(w.givingBack).toBe(false);
  });

  it('nothing to say without a price', () => {
    expect(exitWatch({ ...base, closes: [], livePrice: null })).toBeNull();
  });
});

describe('exit watch — splits and eligibility', () => {
  it('a 4:1 split does not look like a 75% fall', () => {
    const split: EngineCorporateAction = {
      id: 1, instrumentId: 7, actionDate: '2026-06-10', kind: 'split', ratio: D(4), amount: null, currency: null, detail: null,
    };
    const adj = splitAdjust(closes([['2026-06-09', 400], ['2026-06-10', 101]]), [split]);
    expect(adj.map((c) => c.close.toNumber())).toEqual([100, 101]);
    const w = exitWatch({ since: '2026-06-01', closes: closes([['2026-06-09', 400], ['2026-06-10', 101]]), splits: [split], livePrice: null, avgUnitCost: D(90) })!;
    expect(w.status).toBe('clear');
  });

  it('watches single stocks only', () => {
    expect(isSingleStock('equity', 'Technology')).toBe(true);
    expect(isSingleStock('equity', null)).toBe(false); // SGLN.L, a gold ETC filed as equity
    expect(isSingleStock('etf', 'Healthcare')).toBe(false);
    expect(isSingleStock('bond', 'Fixed Income')).toBe(false);
  });
});
