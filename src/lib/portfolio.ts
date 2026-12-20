/**
 * The read model behind every page.
 *
 * Two rules from §12 shape this file:
 *
 *   "Fast. All analytics precomputed. No page should wait on an external API."
 *      — nothing here calls a provider. Live quotes come from `quotes_live`,
 *        which a scheduled job fills; risk comes from `analytics_snapshots`,
 *        which the nightly Python job fills.
 *
 *   "Data freshness is always visible."
 *      — every price carries the delay and provider that produced it, all the
 *        way to the badge.
 *
 * Positions themselves are still derived from the ledger on every read (§2).
 * That is cheap — it is a walk over the trade list — and it is what guarantees
 * the displayed holdings can never drift from the trades behind them.
 */
import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { db } from '@/db';
import {
  accounts,
  analyticsSnapshots,
  benchmarks,
  corporateActions,
  dataHealth,
  earningsEvents,
  instruments,
  jobRuns,
  macroSeries,
  portfolioDaily,
  pricesDaily,
  quotesLive,
} from '@/db/schema';
import { Decimal, ONE, ZERO, dec, divOrZero } from './decimal';
import { addDays, daysBetween, eachDay, monthKey, quarterKey, todayIso, yearKey } from './dates';
import { isLatestClose, isMarketOpen } from './market-hours';
import type { LevelPoint } from './engine/windows';
import {
  attribute,
  byInstrument,
  makeGroupers,
  periodReturns,
  type AttributionResult,
} from './engine/attribution';
import { groupWeights, summariseWeights, type WeightRow } from './engine/concentration';
import { loadFx, loadLatestPrices, loadLedger } from './engine/load';
import { computePositions } from './engine/positions';
import { EXIT_RULE, exitWatch, isSingleStock, type ExitWatch } from './engine/exit-watch';
import { cashOn, toAttributionDays, type DailySnapshot } from './engine/snapshots';
import { chainLink, dailyTwrSeries, maxDrawdown, type TwrPoint } from './engine/twr';
import { portfolioMwr } from './engine/xirr';
import { quotedInstrumentIds } from './quotes';
import { decompose, type FxLookup, type PriceLookup } from './engine/valuation';
import type { EngineInstrument, IsoDate, Position, ReturnDecomposition } from './types';

export interface QuoteInfo {
  price: Decimal;
  changePct: Decimal | null;
  /** Age of the price in seconds, measured from its own timestamp. */
  delaySeconds: number | null;
  provider: string | null;
  asOf: string | null;
  /** True when the price came from a stored daily close, not a live quote. */
  isStale: boolean;
  /** The latest session's closing price, with the market now shut. Current, not late. */
  atClose: boolean;
}

export interface HoldingRow {
  position: Position;
  symbol: string;
  name: string;
  sector: string | null;
  country: string | null;
  exchangeMic: string | null;
  quoteCurrency: string;
  assetClass: string;
  quote: QuoteInfo | null;
  fxToGbp: Decimal;
  marketValueGbp: Decimal;
  unrealisedGbp: Decimal;
  unrealisedPct: Decimal | null;
  dayChangeGbp: Decimal | null;
  weight: Decimal;
  decomposition: ReturnDecomposition | null;
  /** Set when the holding could not be stated in GBP, with the reason. */
  unvaluedReason: string | null;
  /** Trailing-stop status for a watched single stock; null for everything else. */
  exitWatch: ExitWatch | null;
}

export interface OverviewData {
  accountId: number | null;
  accountName: string;
  asOf: IsoDate;
  holdings: HoldingRow[];
  closed: Position[];
  /** Symbol and name for every instrument ever held, including closed lines. */
  instrumentById: Map<number, EngineInstrument>;
  marketValueGbp: Decimal;
  costBasisGbp: Decimal;
  cashGbp: Decimal;
  totalValueGbp: Decimal;
  unrealisedGbp: Decimal;
  realisedGbp: Decimal;
  dividendsGbp: Decimal;
  feesGbp: Decimal;
  netDepositsGbp: Decimal;
  dayChangeGbp: Decimal | null;
  dayChangePct: Decimal | null;
  twr: {
    series: TwrPoint[];
    sinceInception: Decimal | null;
    ytd: Decimal | null;
    oneMonth: Decimal | null;
    threeMonth: Decimal | null;
    maxDrawdown: ReturnType<typeof maxDrawdown> | null;
  };
  /**
   * Total value against cumulative net deposits, one point per cached day. The
   * gap between the two lines is the money the portfolio has made or lost.
   */
  valueSeries: Array<{ date: IsoDate; valueGbp: number; netDepositsGbp: number }>;
  mwr: number | null;
  concentration: ReturnType<typeof summariseWeights>;
  bySector: ReturnType<typeof groupWeights>;
  byRevenueGeography: ReturnType<typeof groupWeights>;
  byListingCountry: ReturnType<typeof groupWeights>;
  byCurrency: ReturnType<typeof groupWeights>;
  byTheme: ReturnType<typeof groupWeights>;
  topMovers: HoldingRow[];
  bottomMovers: HoldingRow[];
  warnings: string[];
  /** True when `portfolio_daily` is empty and the time series is unavailable. */
  needsRecompute: boolean;
}

async function resolveAccount(accountId?: number) {
  const rows = accountId
    ? await db.select().from(accounts).where(eq(accounts.id, accountId))
    : await db.select().from(accounts);
  return {
    id: accountId ?? null,
    name: accountId ? (rows[0]?.name ?? `Account ${accountId}`) : 'All accounts',
    rows,
  };
}

export async function getOverview(accountId?: number): Promise<OverviewData> {
  const asOf = todayIso();
  const account = await resolveAccount(accountId);
  const ledger = await loadLedger(accountId ? { accountId } : {});

  // Lenient mode: one malformed row degrades a single position rather than
  // blanking the dashboard. Strict mode belongs to the jobs and the tests.
  const derived = computePositions(ledger.trades, ledger.corporateActions, ledger.cashFlows, {
    asOf,
    accountId,
    strict: false,
  });

  // Only open positions need a price, and each needs only its latest close and
  // the one before (for the day change). Loading the full history from
  // inception for everything ever held — ~40k rows — was the slowest part of
  // every page, so this asks the database for exactly those two rows per line.
  // `priceOn`'s carry-forward still works: the two rows are the latest two
  // whatever their dates, so a stale line keeps its last known price.
  const openIds = derived.open.map((p) => p.instrumentId);
  const earliest =
    [...ledger.trades.map((t) => t.tradeDate), ...ledger.cashFlows.map((f) => f.flowDate)].sort()[0] ??
    addDays(asOf, -400);

  const [prices, fx, quoteRows] = await Promise.all([
    loadLatestPrices(openIds, asOf),
    loadFx(earliest, asOf),
    openIds.length > 0
      ? db.select().from(quotesLive).where(inArray(quotesLive.instrumentId, openIds))
      : Promise.resolve([]),
  ]);

  const quoteByInstrument = new Map(quoteRows.map((q) => [q.instrumentId, q]));
  const holdings = derived.open
    .map((position) => toHoldingRow(position, ledger, prices, fx, quoteByInstrument, asOf))
    .filter((h): h is HoldingRow => h !== null);

  const marketValueGbp = holdings.reduce<Decimal>((a, h) => a.plus(h.marketValueGbp), ZERO);
  for (const h of holdings) h.weight = divOrZero(h.marketValueGbp, marketValueGbp);
  holdings.sort((a, b) => b.marketValueGbp.comparedTo(a.marketValueGbp));
  await attachExitWatch(holdings, ledger, asOf);

  const costBasisGbp = holdings.reduce<Decimal>((a, h) => a.plus(h.position.costBasisGbp), ZERO);
  const cashGbp = cashOn(ledger.trades, ledger.cashFlows, asOf, accountId);
  const realisedGbp = derived.all.reduce<Decimal>((a, p) => a.plus(p.realisedGbpAverage), ZERO);
  const dividendsGbp = derived.all.reduce<Decimal>((a, p) => a.plus(p.dividendsGbp), ZERO);
  const feesGbp = derived.all.reduce<Decimal>((a, p) => a.plus(p.feesGbp), ZERO);
  const netDepositsGbp = ledger.cashFlows
    .filter((f) => (f.kind === 'deposit' || f.kind === 'withdrawal') && f.flowDate <= asOf)
    .reduce<Decimal>((a, f) => a.plus(f.amount.times(f.fxRate)), ZERO);

  const dayChangeGbp = holdings.every((h) => h.dayChangeGbp === null)
    ? null
    : holdings.reduce<Decimal>((a, h) => a.plus(h.dayChangeGbp ?? ZERO), ZERO);

  // --- time series, from the cache ---
  const snapshots = await db
    .select({
      accountId: portfolioDaily.accountId,
      snapDate: portfolioDaily.snapDate,
      twrDaily: portfolioDaily.twrDaily,
      marketValueGbp: portfolioDaily.marketValueGbp,
      cashGbp: portfolioDaily.cashGbp,
      netFlowGbp: portfolioDaily.netFlowGbp,
    })
    .from(portfolioDaily)
    .where(accountId ? eq(portfolioDaily.accountId, accountId) : sql`true`)
    .orderBy(portfolioDaily.snapDate);

  const merged = mergeSnapshots(snapshots);
  const series = merged.length > 0 ? dailyTwrSeries(merged) : [];
  const startOfYear = `${asOf.slice(0, 4)}-01-01`;

  const mwr = portfolioMwr(
    ledger.cashFlows
      .filter((f) => f.kind === 'deposit' || f.kind === 'withdrawal')
      .map((f) => ({ date: f.flowDate, depositGbp: f.amount.times(f.fxRate).toNumber() })),
    { date: asOf, valueGbp: marketValueGbp.plus(cashGbp).toNumber() },
  );

  // --- exposure tables ---
  const groupers = makeGroupers(ledger.meta);
  const weightRows: WeightRow[] = holdings.map((h) => ({
    key: String(h.position.instrumentId),
    label: h.symbol,
    weight: h.weight,
    valueGbp: h.marketValueGbp,
  }));
  const positionsForGrouping = holdings.map((h) => ({
    instrumentId: h.position.instrumentId,
    valueGbp: h.marketValueGbp,
  }));

  const movers = [...holdings]
    .filter((h) => h.dayChangeGbp !== null)
    .sort((a, b) => (b.quote?.changePct ?? ZERO).comparedTo(a.quote?.changePct ?? ZERO));

  return {
    accountId: account.id,
    accountName: account.name,
    asOf,
    holdings,
    closed: derived.closed,
    instrumentById: ledger.instrumentById,
    marketValueGbp,
    costBasisGbp,
    cashGbp,
    totalValueGbp: marketValueGbp.plus(cashGbp),
    unrealisedGbp: marketValueGbp.minus(costBasisGbp),
    realisedGbp,
    dividendsGbp,
    feesGbp,
    netDepositsGbp,
    dayChangeGbp,
    dayChangePct:
      dayChangeGbp && !marketValueGbp.isZero()
        ? dayChangeGbp.div(marketValueGbp.minus(dayChangeGbp))
        : null,
    twr: {
      series,
      sinceInception: series.length > 0 ? series.at(-1)!.cumulative.minus(ONE) : null,
      ytd: windowReturn(series, startOfYear),
      oneMonth: windowReturn(series, addDays(asOf, -30)),
      threeMonth: windowReturn(series, addDays(asOf, -91)),
      maxDrawdown: series.length > 0 ? maxDrawdown(series) : null,
    },
    valueSeries: (() => {
      let deposits = ZERO;
      return merged.flatMap((m) => {
        deposits = deposits.plus(m.netFlowGbp);
        // An unvalued day is left off the chart rather than drawn as a dip.
        if (!m.marketValueGbp) return [];
        return [
          {
            date: m.date,
            valueGbp: m.marketValueGbp.toNumber(),
            netDepositsGbp: deposits.toNumber(),
          },
        ];
      });
    })(),
    mwr,
    concentration: summariseWeights(weightRows),
    bySector: groupWeights(positionsForGrouping, groupers.sector),
    byRevenueGeography: groupWeights(positionsForGrouping, groupers.revenueGeography),
    byListingCountry: groupWeights(positionsForGrouping, groupers.listingCountry),
    byCurrency: groupWeights(positionsForGrouping, groupers.currency),
    byTheme: groupWeights(positionsForGrouping, groupers.theme),
    topMovers: movers.slice(0, 5),
    bottomMovers: movers.slice(-5).reverse(),
    warnings: [
      ...derived.warnings.map((w) => `${w.date}: ${w.message}`),
      ...holdings
        .filter((h) => h.unvaluedReason)
        .map((h) => `${h.symbol} is not valued in the total: ${h.unvaluedReason}`),
    ],
    needsRecompute: merged.length === 0,
  };
}

function toHoldingRow(
  position: Position,
  ledger: Awaited<ReturnType<typeof loadLedger>>,
  prices: PriceLookup,
  fx: FxLookup,
  quotes: Map<number, typeof quotesLive.$inferSelect>,
  asOf: IsoDate,
): HoldingRow | null {
  const inst = ledger.instrumentById.get(position.instrumentId);
  if (!inst) return null;

  const daily = prices.priceOn(position.instrumentId, asOf);
  const stored = quotes.get(position.instrumentId);
  // A quote left over from before the last daily close is the older of the two.
  const live =
    stored && daily && stored.asOf.toISOString().slice(0, 10) < daily.date ? undefined : stored;
  const previous = daily ? prices.priceOn(position.instrumentId, addDays(daily.date, -1)) : null;

  // Prefer a live quote; fall back to the last stored close, and say which.
  const quote: QuoteInfo | null = live
    ? {
        price: dec(live.price),
        changePct: live.changePct === null ? null : dec(live.changePct).div(100),
        // The real age, not the provider's nominal delay: a quote nobody has
        // refreshed for four hours is four hours old, whatever its feed promises.
        delaySeconds: Math.max(0, Math.round((Date.now() - live.asOf.getTime()) / 1000)),
        provider: live.provider,
        asOf: live.asOf.toISOString(),
        isStale: false,
        atClose: !isMarketOpen(inst.exchangeMic) && isLatestClose(inst.exchangeMic, live.asOf),
      }
    : daily
      ? {
          price: daily.price,
          changePct:
            previous && !previous.price.isZero()
              ? daily.price.div(previous.price).minus(ONE)
              : null,
          // Report the real age of the close rather than a nominal delay, so a
          // price from six months ago is not badged as "15 min delayed".
          delaySeconds: Math.max(0, daysBetween(daily.date, asOf)) * 86_400,
          provider: 'daily close',
          asOf: daily.date,
          isStale: true,
          atClose: false,
        }
      : null;

  // A missing FX rate is not parity. Without one the position cannot be stated
  // in GBP at all, so it is left unvalued and the UI says why.
  const rate = inst.quoteCurrency === 'GBP' ? ONE : fx.rateOn(inst.quoteCurrency, 'GBP', asOf);
  const fxToGbp = rate ?? ONE;
  const valuable = quote !== null && rate !== null;
  const marketValueGbp = valuable ? quote!.price.times(position.quantity).times(fxToGbp) : ZERO;
  const unrealisedGbp = marketValueGbp.minus(position.costBasisGbp);

  // Today's move in pounds is the price move and the currency move together.
  const dayChangeGbp = quote
    ? marketValueGbp.minus(
        marketValueGbp.div(
          ONE.plus(quote.changePct ?? ZERO).times(
            fxDayRatio(fx, inst.quoteCurrency, (quote.asOf ?? asOf).slice(0, 10)),
          ),
        ),
      )
    : null;

  return {
    position,
    symbol: inst.symbol,
    name: inst.name,
    sector: inst.sector,
    country: inst.country,
    exchangeMic: inst.exchangeMic,
    quoteCurrency: inst.quoteCurrency,
    assetClass: inst.assetClass,
    quote,
    fxToGbp,
    marketValueGbp,
    unrealisedGbp: valuable ? unrealisedGbp : ZERO,
    unrealisedPct:
      valuable && !position.costBasisGbp.isZero()
        ? unrealisedGbp.div(position.costBasisGbp)
        : null,
    dayChangeGbp,
    weight: ZERO,
    decomposition: valuable ? decompose(position, quote!.price, fxToGbp) : null,
    unvaluedReason: valuable
      ? null
      : quote === null
        ? 'no price history'
        : `no ${inst.quoteCurrency}/GBP rate`,
    exitWatch: null,
  };
}

/**
 * Attach a trailing-stop status to each watched holding (see engine/exit-watch).
 *
 * Needs every close since each holding opened, which the overview otherwise
 * avoids loading. Only the handful of watched single stocks are fetched, and
 * only from their own start dates, so this stays a few hundred rows.
 */
async function attachExitWatch(
  holdings: HoldingRow[],
  ledger: Awaited<ReturnType<typeof loadLedger>>,
  asOf: IsoDate,
): Promise<void> {
  const watched = holdings.filter(
    (h) =>
      h.position.openedOn !== null &&
      h.unvaluedReason === null &&
      isSingleStock(h.assetClass, h.sector) &&
      h.marketValueGbp.greaterThanOrEqualTo(EXIT_RULE.minValueGbp),
  );
  if (watched.length === 0) return;

  const from = watched.map((h) => h.position.openedOn!).sort()[0]!;
  const rows = await db
    .select({ instrumentId: pricesDaily.instrumentId, date: pricesDaily.priceDate, close: pricesDaily.close })
    .from(pricesDaily)
    .where(
      and(
        inArray(
          pricesDaily.instrumentId,
          watched.map((h) => h.position.instrumentId),
        ),
        gte(pricesDaily.priceDate, from),
        lte(pricesDaily.priceDate, asOf),
      ),
    );

  const closesById = new Map<number, Array<{ date: IsoDate; close: Decimal }>>();
  for (const r of rows) {
    const list = closesById.get(r.instrumentId) ?? [];
    list.push({ date: r.date, close: dec(r.close) });
    closesById.set(r.instrumentId, list);
  }

  for (const h of watched) {
    const id = h.position.instrumentId;
    h.exitWatch = exitWatch({
      since: h.position.openedOn!,
      closes: closesById.get(id) ?? [],
      splits: ledger.corporateActions.filter((a) => a.instrumentId === id),
      // A stale close is not a live price; the latest stored close covers it.
      livePrice: h.quote && !h.quote.isStale ? h.quote.price : null,
      avgUnitCost: h.position.currency === h.quoteCurrency ? h.position.avgUnitCostLocal : null,
    });
  }
}

/** How far a currency moved against the pound on the day of a quote; 1 when unknown. */
function fxDayRatio(fx: FxLookup, currency: string, date: IsoDate): Decimal {
  if (currency === 'GBP') return ONE;
  const now = fx.rateOn(currency, 'GBP', date);
  const before = fx.rateOn(currency, 'GBP', addDays(date, -1));
  return now && before && !before.isZero() ? now.div(before) : ONE;
}

/**
 * Sum snapshots across accounts when no single account is selected.
 *
 * Accounts do not share a calendar: an ISA holding US names has a snapshot on
 * the August bank holiday, a GIA holding only UK names does not. Summing only
 * the rows that exist on each date makes the second account's value disappear
 * for a day and reappear the next — a phantom -14% followed by a +15%, chained
 * straight into TWR, volatility and max drawdown.
 *
 * So each account is forward-filled: an account with no row on a date still
 * holds whatever it held the day before.
 *
 * A day the recompute could not fully value comes back as null, never as the
 * partial total stored with it. The cached row keeps what WAS valued, so its
 * market value understates the portfolio by whatever was missing — on 30
 * November 2026 every dollar holding, which read as a −15% day. The recompute
 * marks such a day by storing a null return after a funded day (the only other
 * null is an account's first funded day, whose previous value is zero), and
 * that mark is honoured here. A gap also nulls the day after it, which loses
 * one real return; that is the safe direction to be wrong in.
 */
function mergeSnapshots(
  rows: Array<{
    accountId: number;
    snapDate: string;
    twrDaily: string | null;
    marketValueGbp: string;
    cashGbp: string;
    netFlowGbp: string;
  }>,
) {
  const dates = [...new Set(rows.map((r) => r.snapDate))].sort();
  const accountIds = [...new Set(rows.map((r) => r.accountId))];

  const byAccountDate = new Map<string, { value: Decimal; flow: Decimal; gap: boolean }>();
  const previousValue = new Map<number, Decimal>();
  for (const r of rows) {
    const value = dec(r.marketValueGbp).plus(dec(r.cashGbp));
    const before = previousValue.get(r.accountId);
    byAccountDate.set(`${r.accountId}:${r.snapDate}`, {
      value,
      flow: dec(r.netFlowGbp),
      gap: r.twrDaily === null && before !== undefined && !before.isZero(),
    });
    previousValue.set(r.accountId, value);
  }

  const lastKnown = new Map<number, Decimal>();
  return dates.map((date) => {
    let marketValueGbp: Decimal | null = ZERO;
    let netFlowGbp = ZERO;
    for (const accountId of accountIds) {
      const row = byAccountDate.get(`${accountId}:${date}`);
      if (row) {
        lastKnown.set(accountId, row.value);
        netFlowGbp = netFlowGbp.plus(row.flow);
        if (row.gap) marketValueGbp = null;
      }
      // An account that has not started yet contributes nothing; one that is
      // simply closed for the day contributes what it held yesterday.
      if (marketValueGbp) marketValueGbp = marketValueGbp.plus(lastKnown.get(accountId) ?? ZERO);
    }
    return { date, marketValueGbp, netFlowGbp };
  });
}

function windowReturn(series: TwrPoint[], from: IsoDate): Decimal | null {
  const window = series.filter((p) => p.date > from);
  if (window.length === 0) return null;
  return chainLink(window.map((p) => p.dailyReturn));
}

/* ---------------- Analytics snapshots ---------------- */

export async function getAnalytics<T = Record<string, unknown>>(
  kind: string,
  accountId?: number,
): Promise<{ payload: T; snapDate: string; computedAt: Date } | null> {
  const rows = await db
    .select()
    .from(analyticsSnapshots)
    .where(
      accountId
        ? and(eq(analyticsSnapshots.kind, kind), eq(analyticsSnapshots.accountId, accountId))
        : eq(analyticsSnapshots.kind, kind),
    )
    .orderBy(desc(analyticsSnapshots.snapDate))
    .limit(1);

  const row = rows[0];
  if (!row) return null;
  return { payload: row.payload as T, snapDate: row.snapDate, computedAt: row.computedAt };
}

/* ---------------- Market context: benchmark levels and the risk-free rate ---------------- */

export interface MarketContext {
  benchmark: {
    code: string;
    name: string;
    currency: string;
    proxySymbol: string;
    /** Key into `levels` for the GBP-translated series — the default view (§3.3). */
    gbpLabel: string;
    /** Key into `levels` for the local-currency series, or null for a GBP benchmark. */
    localLabel: string | null;
    levels: Record<string, LevelPoint[]>;
    /** The latest session's move in pounds, from the live quote when it is newer than the bars. */
    dayChangeGbp: number | null;
  } | null;
  /** Daily GBP risk-free rate by calendar date, carried forward. Empty until FRED is loaded. */
  riskFreeDaily: Map<IsoDate, number>;
  riskFreeSource: string | null;
}

/**
 * Benchmark price levels in both currencies, read straight from the stored
 * daily bars and FX so the comparison is always as current as the portfolio
 * series it sits beside. Regressions still come from the nightly job; this is
 * only the plain "you versus the index" arithmetic.
 *
 * A missing FX rate drops the day rather than assuming parity (§3).
 */
export async function getMarketContext(code = 'SPX'): Promise<MarketContext> {
  const [bench] = await db.select().from(benchmarks).where(eq(benchmarks.code, code)).limit(1);
  const riskFree = await loadRiskFree();

  if (!bench) return { benchmark: null, ...riskFree };

  const [proxy] = await db
    .select({ id: instruments.id, quoteCurrency: instruments.quoteCurrency })
    .from(instruments)
    .where(eq(instruments.symbol, bench.proxySymbol))
    .limit(1);
  if (!proxy) return { benchmark: null, ...riskFree };

  const rows = await db
    .select({ date: pricesDaily.priceDate, close: pricesDaily.close })
    .from(pricesDaily)
    .where(eq(pricesDaily.instrumentId, proxy.id))
    .orderBy(asc(pricesDaily.priceDate));
  if (rows.length === 0) return { benchmark: null, ...riskFree };

  const [quote] = await db.select().from(quotesLive).where(eq(quotesLive.instrumentId, proxy.id)).limit(1);
  const quoteDate = quote?.asOf.toISOString().slice(0, 10);
  const lastMove = (levels: LevelPoint[]) =>
    levels.length >= 2 ? levels.at(-1)!.level / levels.at(-2)!.level - 1 : null;
  const dayChange = (levels: LevelPoint[], lookup: FxLookup | null) => {
    // Without a quote the bars may end a session ago, and yesterday's move shown
    // beside today's is worse than none.
    if (!quote || !quoteDate || quote.changePct === null) return null;
    if (quoteDate < rows.at(-1)!.date) return lastMove(levels);
    const ratio = lookup ? fxDayRatio(lookup, proxy.quoteCurrency, quoteDate).toNumber() : 1;
    return (1 + Number(quote.changePct) / 100) * ratio - 1;
  };

  const local: LevelPoint[] = rows.map((r) => ({ date: r.date, level: Number(r.close) }));
  const gbpLabel = `${bench.name} (GBP)`;

  if (proxy.quoteCurrency === 'GBP') {
    return {
      benchmark: {
        code: bench.code,
        name: bench.name,
        currency: 'GBP',
        proxySymbol: bench.proxySymbol,
        gbpLabel,
        localLabel: null,
        levels: { [gbpLabel]: local },
        dayChangeGbp: dayChange(local, null),
      },
      ...riskFree,
    };
  }

  const fx = await loadFx(rows[0]!.date, todayIso());
  const gbp: LevelPoint[] = [];
  for (const r of rows) {
    const rate = fx.rateOn(proxy.quoteCurrency, 'GBP', r.date);
    if (rate) gbp.push({ date: r.date, level: Number(r.close) * rate.toNumber() });
  }
  const localLabel = `${bench.name} (${proxy.quoteCurrency})`;

  return {
    benchmark: {
      code: bench.code,
      name: bench.name,
      currency: proxy.quoteCurrency,
      proxySymbol: bench.proxySymbol,
      gbpLabel,
      localLabel,
      levels: { [gbpLabel]: gbp, [localLabel]: local },
      dayChangeGbp: dayChange(gbp, fx),
    },
    ...riskFree,
  };
}

/** SONIA from FRED (IUDSOIA), annualised percent, as a daily decimal by calendar date. */
async function loadRiskFree(): Promise<Pick<MarketContext, 'riskFreeDaily' | 'riskFreeSource'>> {
  const rows = await db
    .select({ date: macroSeries.obsDate, value: macroSeries.value })
    .from(macroSeries)
    .where(eq(macroSeries.seriesId, 'IUDSOIA'))
    .orderBy(asc(macroSeries.obsDate));
  const observations = rows.filter((r) => r.value !== null);
  if (observations.length === 0) return { riskFreeDaily: new Map(), riskFreeSource: null };

  const byDate = new Map(observations.map((r) => [r.date, Number(r.value) / 100 / 252]));
  const out = new Map<IsoDate, number>();
  let last = 0;
  for (const d of eachDay(observations[0]!.date, todayIso())) {
    last = byDate.get(d) ?? last;
    out.set(d, last);
  }
  return { riskFreeDaily: out, riskFreeSource: 'SONIA (FRED IUDSOIA)' };
}

/* ---------------- Operational views ---------------- */

export async function getDataHealth(hours = 48) {
  const quotedIds = await quotedInstrumentIds();
  const since = new Date(Date.now() - hours * 3_600_000);
  const [events, jobs, staleQuotes] = await Promise.all([
    db
      .select()
      .from(dataHealth)
      .where(gte(dataHealth.occurredAt, since))
      .orderBy(desc(dataHealth.occurredAt))
      .limit(200),
    db.select().from(jobRuns).orderBy(desc(jobRuns.startedAt)).limit(25),
    db
      .select({
        instrumentId: quotesLive.instrumentId,
        symbol: instruments.symbol,
        exchangeMic: instruments.exchangeMic,
        asOf: quotesLive.asOf,
        provider: quotesLive.provider,
      })
      .from(quotesLive)
      .innerJoin(instruments, eq(instruments.id, quotesLive.instrumentId))
      .where(inArray(quotesLive.instrumentId, quotedIds))
      .orderBy(quotesLive.asOf),
  ]);

  return { events, jobs, quotes: staleQuotes };
}

/** Corporate actions awaiting confirmation (§6). */
export async function getPendingActions() {
  return db
    .select({
      action: corporateActions,
      symbol: instruments.symbol,
      name: instruments.name,
    })
    .from(corporateActions)
    .innerJoin(instruments, eq(instruments.id, corporateActions.instrumentId))
    .where(eq(corporateActions.applied, false))
    .orderBy(desc(corporateActions.actionDate));
}

export async function getUpcomingEarnings(days = 30) {
  const today = todayIso();
  return db
    .select({
      event: earningsEvents,
      symbol: instruments.symbol,
      name: instruments.name,
    })
    .from(earningsEvents)
    .innerJoin(instruments, eq(instruments.id, earningsEvents.instrumentId))
    .where(
      and(gte(earningsEvents.reportDate, today), sql`${earningsEvents.reportDate} <= ${addDays(today, days)}`),
    )
    .orderBy(earningsEvents.reportDate)
    .limit(20);
}

export interface MacroTile {
  id: string;
  latest: number | null;
  latestDate: IsoDate | null;
  /** Change against the last observation at least a month before the latest. */
  change: number | null;
  /** Recent observations, oldest first, for a sparkline. */
  recent: number[];
}

/**
 * The latest reading of each FRED series, with its one-month change and a
 * short history for a sparkline. Series have different frequencies — VIX is
 * daily, CPI monthly — so "a month ago" is found by date, not by counting
 * observations back.
 */
export async function getMacroTiles(ids: string[], points = 63): Promise<MacroTile[]> {
  const since = addDays(todayIso(), -Math.max(Math.ceil(points * 1.6), 400));
  const rows = await db
    .select({ id: macroSeries.seriesId, date: macroSeries.obsDate, value: macroSeries.value })
    .from(macroSeries)
    .where(and(inArray(macroSeries.seriesId, ids), gte(macroSeries.obsDate, since)))
    .orderBy(asc(macroSeries.obsDate));

  return ids.map((id) => {
    const series = rows.filter((r) => r.id === id && r.value !== null);
    const values = series.map((r) => Number(r.value));
    const latest = values.at(-1) ?? null;
    const latestDate = series.at(-1)?.date ?? null;
    const monthBefore = latestDate ? addDays(latestDate, -30) : null;
    const previousRow = monthBefore ? series.filter((r) => r.date <= monthBefore).at(-1) : undefined;
    const previous = previousRow ? Number(previousRow.value) : null;
    return {
      id,
      latest,
      latestDate,
      change: latest === null || previous === null ? null : latest - previous,
      recent: values.slice(-points),
    };
  });
}

export async function listAccounts() {
  return db.select().from(accounts).orderBy(accounts.id);
}

/* ---------------- Attribution ---------------- */

export interface AttributionGrids {
  from: IsoDate;
  to: IsoDate;
  days: number;
  totalReturn: Decimal;
  grids: Record<string, AttributionResult>;
  labels: Map<string, string>;
  months: ReturnType<typeof periodReturns>;
  quarters: ReturnType<typeof periodReturns>;
  years: ReturnType<typeof periodReturns>;
  needsRecompute: boolean;
}

/**
 * Rebuild the attribution grids from `portfolio_daily`.
 *
 * The cached `holdings` payload carries each day's quantity, local price and FX
 * rate, which is exactly what the weight-and-return decomposition needs — so
 * this reads the cache rather than re-deriving positions for every day.
 */
export async function getAttribution(
  accountId?: number,
  from?: IsoDate,
): Promise<AttributionGrids> {
  const ledger = await loadLedger(accountId ? { accountId } : {});
  const rows = await db
    .select()
    .from(portfolioDaily)
    .where(
      accountId
        ? from
          ? and(eq(portfolioDaily.accountId, accountId), gte(portfolioDaily.snapDate, from))
          : eq(portfolioDaily.accountId, accountId)
        : from
          ? gte(portfolioDaily.snapDate, from)
          : sql`true`,
    )
    .orderBy(portfolioDaily.snapDate);

  const snapshots = rebuildSnapshots(rows);
  const days = toAttributionDays(snapshots);
  const groupers = makeGroupers(ledger.meta);

  const labels = new Map<string, string>();
  for (const inst of ledger.instruments) labels.set(String(inst.id), inst.symbol);

  const grids: Record<string, AttributionResult> = {
    position: attribute(days, byInstrument),
    sector: attribute(days, groupers.sector),
    theme: attribute(days, groupers.theme),
    revenueGeography: attribute(days, groupers.revenueGeography),
    listingCountry: attribute(days, groupers.listingCountry),
    currency: attribute(days, groupers.currency),
    assetClass: attribute(days, groupers.assetClass),
  };

  return {
    from: snapshots[0]?.date ?? todayIso(),
    to: snapshots.at(-1)?.date ?? todayIso(),
    days: days.length,
    totalReturn: grids.position!.totalReturn,
    grids,
    labels,
    months: periodReturns(days, monthKey),
    quarters: periodReturns(days, quarterKey),
    years: periodReturns(days, yearKey),
    needsRecompute: rows.length === 0,
  };
}

/**
 * Merge cached rows back into snapshots for the whole portfolio.
 *
 * Accounts are forward-filled onto the union of dates for the same reason as in
 * `mergeSnapshots`: an account closed for a bank holiday still holds what it
 * held yesterday, and dropping it for a day would produce a phantom loss that
 * attribution would then explain as a real one.
 */
function rebuildSnapshots(rows: Array<typeof portfolioDaily.$inferSelect>): DailySnapshot[] {
  interface AccountDay {
    marketValueGbp: Decimal;
    costBasisGbp: Decimal;
    cashGbp: Decimal;
    netFlowGbp: Decimal;
    positions: DailySnapshot['positions'];
  }

  const parse = (row: typeof portfolioDaily.$inferSelect): AccountDay => ({
    marketValueGbp: dec(row.marketValueGbp),
    costBasisGbp: dec(row.costBasisGbp),
    cashGbp: dec(row.cashGbp),
    netFlowGbp: dec(row.netFlowGbp),
    positions: (
      (row.holdings ?? []) as Array<{
        instrument_id: number;
        quantity: string;
        price_local: string | null;
        fx_to_gbp: string;
        value_gbp: string;
        cost_basis_gbp: string;
      }>
    ).map((h) => ({
      instrumentId: h.instrument_id,
      quantity: dec(h.quantity),
      priceLocal: h.price_local === null ? null : dec(h.price_local),
      fxToGbp: dec(h.fx_to_gbp),
      valueGbp: dec(h.value_gbp),
      costBasisGbp: dec(h.cost_basis_gbp),
    })),
  });

  const byAccountDate = new Map<string, AccountDay>();
  for (const row of rows) byAccountDate.set(`${row.accountId}:${row.snapDate}`, parse(row));

  const dates = [...new Set(rows.map((r) => r.snapDate))].sort();
  const accountIds = [...new Set(rows.map((r) => r.accountId))];
  const lastKnown = new Map<number, AccountDay>();

  return dates.map((date) => {
    let marketValueGbp = ZERO;
    let costBasisGbp = ZERO;
    let cashGbp = ZERO;
    let netFlowGbp = ZERO;
    let positions: DailySnapshot['positions'] = [];

    for (const accountId of accountIds) {
      const today = byAccountDate.get(`${accountId}:${date}`);
      if (today) {
        lastKnown.set(accountId, today);
        netFlowGbp = netFlowGbp.plus(today.netFlowGbp);
      }
      const effective = lastKnown.get(accountId);
      if (!effective) continue; // account has not started yet
      marketValueGbp = marketValueGbp.plus(effective.marketValueGbp);
      costBasisGbp = costBasisGbp.plus(effective.costBasisGbp);
      cashGbp = cashGbp.plus(effective.cashGbp);
      positions = [...positions, ...effective.positions];
    }

    return {
      date,
      marketValueGbp,
      costBasisGbp,
      cashGbp,
      totalValueGbp: marketValueGbp.plus(cashGbp),
      netFlowGbp,
      positions,
      // The cached row records only what WAS valued; anything unvaluable was
      // already reported by the job that wrote it.
      unvalued: [],
    };
  });
}
