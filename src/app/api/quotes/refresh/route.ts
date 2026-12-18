/**
 * Refresh stale prices for the page on screen. Called by `QuoteRefresher`
 * after first paint, so no page ever waits on a provider (§12). Cheap when
 * there is nothing to do: a market that has shut and whose close is already
 * stored is not asked again.
 */
import { AuthError, requireOwner } from '@/lib/auth';
import { refreshQuotes } from '@/lib/quotes';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST() {
  try {
    await requireOwner();
    return Response.json({ ok: true, ...(await refreshQuotes({ onlyStale: true })) });
  } catch (err) {
    console.error('[quotes] refresh failed', err);
    return Response.json(
      { ok: false, error: 'quote refresh failed' },
      { status: err instanceof AuthError ? err.status : 500 },
    );
  }
}
