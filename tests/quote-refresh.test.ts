/**
 * The refresh an open page makes, mid-session, against an in-process Postgres
 * built from the real migrations and a stubbed Yahoo. Never touches `.env`.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, db } from '../src/db';
import { cache } from '../src/lib/providers/rate-limiter';
import { refreshQuotes } from '../src/lib/quotes';

const dir = mkdtempSync(join(tmpdir(), 'pi-quotes-'));
const MID_SESSION = new Date('2026-12-18T15:00:00Z'); // both markets trading
let requested: string[] = [];
let aaplTime = '2026-12-18T14:59:00Z';

const YAHOO: Record<string, () => object> = {
  AAPL: () => ({ currency: 'USD', regularMarketPrice: 210, chartPreviousClose: 200, regularMarketTime: Date.parse(aaplTime) / 1000 }),
  'RR.L': () => ({ currency: 'GBp', regularMarketPrice: 1250, chartPreviousClose: 1000, regularMarketTime: Date.parse('2026-12-18T14:45:00Z') / 1000 }),
  'USDGBP=X': () => ({ currency: 'GBP', regularMarketPrice: 0.79, regularMarketTime: Date.parse('2026-12-18T15:00:00Z') / 1000 }),
};

beforeAll(async () => {
  await closeDb();
  process.env.DATABASE_URL = `pglite://${dir}`;
  for (const key of ['FINNHUB_API_KEY', 'ALPACA_KEY_ID', 'ALPACA_SECRET_KEY']) delete process.env[key];
  for (const file of readdirSync('drizzle').filter((f) => f.endsWith('.sql')).sort()) {
    for (const statement of readFileSync(join('drizzle', file), 'utf8').split('--> statement-breakpoint')) {
      if (statement.trim()) await db.execute(sql.raw(statement));
    }
  }
  await db.execute(sql`insert into accounts (id, name, wrapper) values (1, 'ISA', 'ISA')`);
  await db.execute(sql`
    insert into instruments (id, symbol, name, asset_class, exchange_mic, quote_currency, quote_multiplier, yahoo_symbol) values
      (1, 'AAPL', 'Apple', 'equity', 'XNAS', 'USD', 1, 'AAPL'),
      (2, 'RR.L', 'Rolls-Royce', 'equity', 'XLON', 'GBP', 0.01, 'RR.L'),
      (3, 'SOLD', 'Sold', 'equity', 'XNAS', 'USD', 1, 'SOLD')`);
  await db.execute(sql`
    insert into trades (account_id, instrument_id, trade_date, side, quantity, price, trade_currency, fx_rate) values
      (1, 1, '2026-01-05', 'buy', 2, 150, 'USD', 0.8),
      (1, 2, '2026-01-05', 'buy', 10, 8, 'GBP', 1),
      (1, 3, '2026-01-05', 'buy', 5, 10, 'USD', 0.8),
      (1, 3, '2026-02-05', 'sell', 5, 12, 'USD', 0.8)`);
  await db.execute(sql`insert into fx_rates_daily values ('USDGBP', '2026-12-17', 0.78, 'yahoo')`);

  vi.stubGlobal('fetch', async (url: string) => {
    const symbol = decodeURIComponent(new URL(url).pathname.split('/').pop()!);
    requested.push(symbol);
    return Response.json({ chart: { result: [{ meta: YAHOO[symbol]!(), indicators: {} }] } });
  });
}, 30_000);

beforeEach(() => {
  requested = [];
  cache.clear();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await closeDb();
  rmSync(dir, { recursive: true, force: true });
});

const rows = async (q: ReturnType<typeof sql>) => {
  const r = (await db.execute(q)) as unknown as { rows?: unknown[] } & unknown[];
  return (r.rows ?? [...r]) as Array<Record<string, unknown>>;
};

describe('refreshQuotes', () => {
  it('prices open positions and today’s FX, leaving sold lines alone', async () => {
    const result = await refreshQuotes({ onlyStale: true, now: MID_SESSION });
    expect(result).toEqual({ requested: 2, quotes: 2, missing: 0, fx: 1 });
    expect(requested).not.toContain('SOLD');

    const quotes = await rows(sql`select instrument_id, price from quotes_live order by 1`);
    expect(quotes.map((q) => Number(q.price))).toEqual([210, 12.5]); // pence never stored
    const fx = await rows(sql`select rate from fx_rates_daily where rate_date = '2026-12-18'`);
    expect(Number(fx[0]!.rate)).toBe(0.79);
  });

  it('does not let an older quote replace a newer one', async () => {
    YAHOO.AAPL = () => ({ currency: 'USD', regularMarketPrice: 1, chartPreviousClose: 200, regularMarketTime: Date.parse(aaplTime) / 1000 });
    aaplTime = '2026-12-18T14:00:00Z';
    await refreshQuotes({ onlyStale: true, now: MID_SESSION });
    const [q] = await rows(sql`select price from quotes_live where instrument_id = 1`);
    expect(Number(q!.price)).toBe(210);
  });

  it('leaves the FX rate alone once the end-of-day job owns it, and asks for nothing at the weekend', async () => {
    const evening = await refreshQuotes({ now: new Date('2026-12-18T22:40:00Z') });
    expect(evening.fx).toBe(0);

    await db.execute(sql`update quotes_live set as_of = '2026-12-18T21:00:03Z'`);
    requested = [];
    const saturday = await refreshQuotes({ onlyStale: true, now: new Date('2026-12-19T12:00:00Z') });
    expect(saturday.requested).toBe(0);
    expect(requested).toEqual([]);
  });
});
