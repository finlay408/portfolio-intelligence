/**
 * Light job: refresh quotes (CLAUDE.md §4.2).
 *
 * GitHub Actions calls this with `Authorization: Bearer $CRON_SECRET`. Heavy
 * work never comes through here — the nightly analytics rebuild runs Python
 * directly against Postgres, because it does not fit in a serverless timeout.
 *
 * GitHub throttles the five-minute schedule to a few runs a day, so this is a
 * background top-up. `/api/quotes/refresh` keeps an open page current.
 *
 *   GET /api/cron/quotes?market=us
 */
import { withCronAuth } from '@/lib/auth';
import { refreshQuotes } from '@/lib/quotes';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export const GET = withCronAuth(async (request: Request) => {
  const market = new URL(request.url).searchParams.get('market')?.toLowerCase() ?? 'all';
  return Response.json({ ok: true, market, ...(await refreshQuotes({ market })) });
});
