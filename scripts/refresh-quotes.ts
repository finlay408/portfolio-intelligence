/**
 * Refresh live quotes for held and watched instruments (§8).
 *
 *   npm run refresh-quotes -- --market=us
 *   npm run refresh-quotes -- --market=uk
 *
 * The work is in `src/lib/quotes.ts`, shared with the app and the cron route.
 */
import { refreshQuotes } from '../src/lib/quotes';
import { args, runJob } from './_util';

const argv = args();
const market = typeof argv.market === 'string' ? argv.market.toLowerCase() : 'all';

await runJob(`quotes-${market}`, async () => {
  const result = await refreshQuotes({ market });
  if (result.missing > 0) {
    console.warn(
      `[quotes] ${result.missing} of ${result.requested} instruments returned no quote; ` +
        'they will fall back to their last daily close. See data_health.',
    );
  }
  return { market, ...result };
});
