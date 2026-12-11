# Env configuration — market, trade, admin

These variables are read by `lib/config/env.ts` / `lib/market-env.ts`.  
Trade and market UIs must use app API routes; those routes use these keys.

## Market data providers

```bash
BINANCE_API_KEY=
COINGECKO_API_KEY=
COINMARKETCAP_API_KEY=
MASSIVE_API_KEY=
FRANKFURTER_API_URL=https://api.frankfurter.dev/v2
# Legacy aliases for Twelve Data:
MARKET_DATA_API_KEY=
MARKET_DATA_API_URL=
TWELVE_DATA_API_KEY=
TWELVE_DATA_BASE_URL=https://api.twelvedata.com
TWELVE_DATA_WS_URL=wss://ws.twelvedata.com
FINNHUB_API_KEY=
ALPHA_VANTAGE_API_KEY=
FMP_API_KEY=
MARKET_DATA_DISPLAY_LICENSES_CONFIRMED=false
MARKET_TICK_MS=1000
```

Crypto quotes use Binance first, then CoinGecko, CoinMarketCap, and Massive when
their server-side keys are configured; Frankfurter supplies date-stamped foreign
exchange rates. Frankfurter accepts only the official HTTPS base URLs
`https://api.frankfurter.dev/v2` and `https://api.frankfurter.app`. Keys are sent
only to their matching provider, and are never included in browser configuration.
External quotes are best-effort and depend on provider uptime, rate limits, and
account entitlements. Configure an entitled provider for dependable stock quotes;
the dashboard reports unavailable quotes instead of presenting simulated prices as
live data. No external feed can guarantee 100% availability.

## Trade execution

Trading is always handled by Aurevia's internal simulated execution engine. There is
no broker, exchange, or external order-routing configuration. Market-data provider
settings above only supply optional prices and do not route or execute orders.

## Admin access

```bash
# Values already consumed by getServerConfiguration().auth
# Admin login form: "Configured admin username or email"
NEXTAUTH_SECRET=
NEXTAUTH_URL=
# Admin username / email / password as already defined in your env.ts auth block
```

## Support / complaints (existing)

```bash
# support.supportEmail, support.complaintsEmail, support.supportPhone
```

Do not put provider API keys in client bundles. Only `NEXT_PUBLIC_*` values are public.

The production server reads these values from `process.env`, including Render's service environment. At startup it logs only whether each provider is configured and whether the production licensing flag is set; it never logs API-key values.
