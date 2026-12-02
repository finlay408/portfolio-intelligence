/**
 * Loader regression test: a window must carry in the last value before it.
 *
 * On 30 November 2026 an export upload rebuilt the cache from 30 November.
 * The newest stored USD/GBP rate was 23 November (FRED publishes about a week
 * late), and `loadFx` only read rates from the window's start, so the lookup
 * had nothing to carry forward. Every dollar holding was reported unvalued,
 * dropped out of the total, and the overview showed a −15% day that never
 * happened. A rebuild from inception would have valued the same day fine.
 *
 * This runs the real loader SQL against an in-process Postgres (PGlite), so it
 * exercises the query rather than a re-statement of it. It never touches the
 * database in `.env`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, db } from '../src/db';
import { loadFx, loadPrices } from '../src/lib/engine/load';

const dir = mkdtempSync(join(tmpdir(), 'pi-load-'));

beforeAll(async () => {
  // `db` connects lazily on first query, so this decides where it points.
  await closeDb();
  process.env.DATABASE_URL = `pglite://${dir}`;

  await db.execute(sql`
    create table fx_rates_daily (
      pair text not null, rate_date date not null, rate numeric not null,
      provider text not null, primary key (pair, rate_date))`);
  await db.execute(sql`
    create table prices_daily (
      instrument_id int not null, price_date date not null,
      open numeric, high numeric, low numeric, close numeric not null,
      adj_close numeric, volume bigint, provider text not null,
      ingested_at timestamptz not null default now(),
      primary key (instrument_id, price_date))`);

  await db.execute(sql`
    insert into fx_rates_daily values
      ('USDGBP', '2026-11-20', 0.7631, 'fred'),
      ('USDGBP', '2026-11-23', 0.7679, 'fred'),
      ('EURGBP', '2026-11-27', 0.8369, 'yahoo'),
      ('EURGBP', '2026-11-30', 0.8348, 'yahoo')`);
  await db.execute(sql`
    insert into prices_daily (instrument_id, price_date, close, provider) values
      (1, '2026-11-20', 100, 'yahoo'),
      (1, '2026-11-24', 101, 'yahoo'),
      (2, '2026-11-30', 50, 'yahoo')`);
});

afterAll(async () => {
  await closeDb();
  rmSync(dir, { recursive: true, force: true });
});

describe('loadFx', () => {
  it('carries the last rate before the window into it', async () => {
    const fx = await loadFx('2026-11-30', '2026-12-01');
    // The 23 November rate is the latest on or before 30 November.
    expect(fx.rateOn('USD', 'GBP', '2026-11-30')?.toString()).toBe('0.7679');
    expect(fx.rateOn('USD', 'GBP', '2026-12-01')?.toString()).toBe('0.7679');
    // A pair with rates inside the window still uses them.
    expect(fx.rateOn('EUR', 'GBP', '2026-11-30')?.toString()).toBe('0.8348');
  });

  it('loads one anchor, not the whole history before the window', async () => {
    const fx = await loadFx('2026-11-30', '2026-12-01');
    // 20 November is superseded by 23 November and is not needed.
    expect(fx.rateOn('USD', 'GBP', '2026-11-21')).toBeNull();
  });

  it('still has no rate before a pair begins', async () => {
    const fx = await loadFx('2026-11-01', '2026-11-10');
    expect(fx.rateOn('USD', 'GBP', '2026-11-10')).toBeNull();
  });
});

describe('loadPrices', () => {
  it('carries each instrument’s last close before the window into it', async () => {
    const prices = await loadPrices([1, 2], '2026-11-30', '2026-12-01');
    expect(prices.priceOn(1, '2026-11-30')).toMatchObject({ date: '2026-11-24' });
    expect(prices.priceOn(1, '2026-11-30')?.price.toString()).toBe('101');
    expect(prices.priceOn(2, '2026-11-30')?.price.toString()).toBe('50');
  });
});
