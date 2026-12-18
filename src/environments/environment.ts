/**
 * Production environment values. `apiBaseUrl` must match manufest_be's
 * mount prefix (`/api/v1`, see manufest_be/src/routes/index.js) on whatever
 * host the API is deployed to. `credentials.interceptor.ts` is wired the
 * same way manufest_seller's is (cookie auth + CSRF double-submit header),
 * ready for when customer auth/cart/wishlist land on real routes.
 *
 * 2026-09-10: this file previously pointed at `http://localhost:4000` with
 * the real HTTPS URL commented out, and `angular.json` had no
 * `fileReplacements` swapping it for `environment.development.ts` in any
 * build configuration — meaning *every* build, `ng serve` included, always
 * used this same file, and a `ng build --configuration production` would
 * have shipped `http://localhost:4000` (unreachable, and plain HTTP) to
 * real users. Fixed by wiring `fileReplacements` into `angular.json`'s
 * `build.development` configuration (so `ng serve`/dev builds now use
 * `environment.development.ts`'s `localhost:4000` instead) and restoring
 * the real HTTPS endpoint here — this is the file every other build
 * configuration actually ships. This app is a public, unauthenticated
 * storefront that "anyone" reaches directly, so serving it over plain HTTP
 * in production was a real regression, not just a broken link: no
 * transport encryption for API calls, and `credentials.interceptor.ts`'s
 * CSRF cookie has no `Secure` guarantee to rely on over HTTP.
 */
// manufestweave.in is the main site and manufestweave.com the secondary one; both
// serve every app. The auth cookies are SameSite=Strict, so the API must be
// called on the SAME registrable domain the page was opened on - a .com visitor
// calling the .in API would have its cookies blocked and could never log in.
// Only these two literal values can ever result (the hostname is never echoed
// into the URL); localhost / anything else falls back to the main .in site.
const siteDomain =
  typeof window !== 'undefined' && /(^|\.)manufestweave\.com$/i.test(window.location.hostname)
    ? 'manufestweave.com'
    : 'manufestweave.in';

export const environment = {
  production: true,
  apiBaseUrl: `https://${siteDomain}/api/v1`,
  // apiBaseUrl: 'http://localhost:4000/api/v1',
  csrfCookieName: 'XSRF-TOKEN',
  csrfHeaderName: 'X-XSRF-TOKEN',
  // Shows the "test environment / dummy products" notice (see
  // shared/test-mode-banner). Flip to false once this is the real,
  // official launch — that's the only change needed to remove it.
  showTestBanner: true,
  // Checkout note "dispatch may take a few extra days" while courier
  // booking is being set up (seller/admin courierEnabled=false). Set to
  // false at courier go-live.
  showDispatchDelayNotice: true,
  // How often an open storefront tab re-checks the live banner set
  // (ResponsiveBannerComponent) — see environment.development.ts.
  bannerPollMs: 15 * 60 * 1000,
  // Google Analytics 4 measurement ID (G-XXXXXXXXXX). Empty = GA off; the
  // first-party Site Analytics beacons still run. GA only ever loads after
  // the visitor accepts analytics cookies (core/services/analytics.service.ts).
  gaMeasurementId: '',
  /** Manufacturer-facing manufest_seller app — every "Sell on Manufest" entry point links out here. */
  sellerAppUrl: `https://seller.${siteDomain}`,
};
