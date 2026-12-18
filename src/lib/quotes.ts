/**
 * Refresh `quotes_live` and today's FX rate.
 *
 * Three callers share this: the app itself while it is on screen, the GitHub
 * Actions schedule, and the CLI. The app is the one that matters for accuracy.
 * GitHub runs a "every five minutes" schedule a few times a day in practice,
 * which left hours-old prices on screen mid-session.
 *
 * Only what is open, watched or used as the S&P 500 proxy is fetched. Quoting
 * every line ever traded took 55 seconds and priced ~100 closed positions.
 */
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/db';
import { benchmarks, dataHealth, fxRatesDaily, instruments, quotesLive, watchlist } from '@/db/schema';
import { isWeekend, todayIso } from './dates';
import { loadLedger, toEngineInstrument } from './engine/load';
import { computePositions } from './engine/positions';
import { isUsVenue, needsRefresh } from './market-hours';
import { getLiveFx, getQuotes, setHealthSink } from './providers/registry';

export interface RefreshResult {
  requested: number;
  quotes: number;
  /** A silent shortfall is the thing to notice, so it is reported explicitly. */
  missing: number;
  fx: number;
}

/**
 * Today's FX row is provisional until the 22:30 UTC job replaces it with the
 * day's rate and rebuilds the snapshots. Writing after that would leave the
 * cached snapshot disagreeing with its own inputs, so intraday writes stop
 * first.
 */
const FX_FROM_HOUR_UTC = 6;
const FX_UNTIL_HOUR_UTC = 22;

/** Open positions, the watchlist, and the S&P 500 proxy. */
export async function quotedInstrumentIds(now = new Date()): Promise<number[]> {
  const [ledger, watched, proxies] = await Promise.all([
    loadLedger(),
    db.selectDistinct({ id: watchlist.instrumentId }).from(watchlist),
    db
      .select({ id: instruments.id })
      .from(benchmarks)
      .innerJoin(instruments, eq(instruments.symbol, benchmarks.proxySymbol))
      .where(eq(benchmarks.code, 'SPX')),
  ]);
  const { open } = computePositions(ledger.trades, ledger.corporateActions, ledger.cashFlows, {
    asOf: todayIso(now),
    strict: false,
  });
  return [
    ...new Set([...open.map((p) => p.instrumentId), ...watched.map((w) => w.id), ...proxies.map((p) => p.id)]),
  ];
}

export async function refreshQuotes(
  opts: { market?: string; onlyStale?: boolean; now?: Date } = {},
): Promise<RefreshResult> {
  const { market = 'all', onlyStale = false, now = new Date() } = opts;

  setHealthSink(async (event) => {
    if (event.status === 'ok') return;
    await db.insert(dataHealth).values({
      provider: event.provider,
      capability: event.capability,
      instrumentId: event.instrumentId,
      status: event.status,
      detail: event.detail,
      servedBy: event.servedBy,
    });
  });

  const ids = await quotedInstrumentIds(now);
  if (ids.length === 0) return { requested: 0, quotes: 0, missing: 0, fx: 0 };

  const rows = await db
    .select({ inst: instruments, asOf: quotesLive.asOf })
    .from(instruments)
    .leftJoin(quotesLive, eq(quotesLive.instrumentId, instruments.id))
    .where(inArray(instruments.id, ids));

  const targets = rows
    .filter(({ inst }) => {
      if (market === 'us') return isUsVenue(inst.exchangeMic);
      if (market === 'uk') return !isUsVenue(inst.exchangeMic);
      return true;
    })
    .filter(({ inst, asOf }) => !onlyStale || needsRefresh(inst.exchangeMic, asOf, now))
    .map(({ inst }) => toEngineInstrument(inst));
  if (targets.length === 0) return { requested: 0, quotes: 0, missing: 0, fx: 0 };

  const currencies = [...new Set(targets.map((t) => t.quoteCurrency))].filter((c) => c !== 'GBP');
  const [quotes, fx] = await Promise.all([getQuotes(targets), refreshFx(currencies, now)]);

  if (quotes.length > 0) {
    await db
      .insert(quotesLive)
      .values(
        quotes.map((q) => ({
          instrumentId: q.instrumentId,
          price: q.price.toFixed(),
          changePct: q.changePct?.toFixed() ?? null,
          asOf: q.asOf,
          delaySeconds: q.delaySeconds,
          provider: q.provider,
        })),
      )
      .onConflictDoUpdate({
        target: quotesLive.instrumentId,
        set: {
          price: sql.raw('excluded.price'),
          changePct: sql.raw('excluded.change_pct'),
          asOf: sql.raw('excluded.as_of'),
          delaySeconds: sql.raw('excluded.delay_seconds'),
          provider: sql.raw('excluded.provider'),
        },
        // A delayed fallback must not overwrite a newer price.
        setWhere: sql`excluded.as_of >= ${quotesLive.asOf}`,
      });
  }

  return {
    requested: targets.length,
    quotes: quotes.length,
    missing: targets.length - quotes.length,
    fx,
  };
}

/** Upserts today's rate per currency. A failure leaves the last stored rate in use. */
async function refreshFx(currencies: string[], now: Date): Promise<number> {
  const today = todayIso(now);
  const hour = now.getUTCHours();
  if (isWeekend(today) || hour < FX_FROM_HOUR_UTC || hour >= FX_UNTIL_HOUR_UTC) return 0;

  const rates = (await Promise.all(currencies.map((c) => getLiveFx(`${c}GBP`)))).filter(
    (r) => r !== null,
  );
  if (rates.length === 0) return 0;
  await db
    .insert(fxRatesDaily)
    .values(
      rates.map((r) => ({ pair: r.pair, rateDate: today, rate: r.rate.toFixed(), provider: r.provider })),
    )
    .onConflictDoUpdate({
      target: [fxRatesDaily.pair, fxRatesDaily.rateDate],
      set: { rate: sql.raw('excluded.rate'), provider: sql.raw('excluded.provider') },
    });
  return rates.length;
}
