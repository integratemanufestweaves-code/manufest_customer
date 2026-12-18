/**
 * Local dev environment — points at manufest_be running via `npm run dev`
 * (default PORT=4000, see manufest_be/.env.example). Swap the host/port if
 * your local backend uses different values.
 *
 * Wired up via `angular.json`'s `build.development` `fileReplacements`
 * (added 2026-09-10) — `ng serve` and `ng build --configuration
 * development` both resolve `environments/environment` to this file.
 * Before that fix, this file was dead: nothing replaced `environment.ts`
 * in any build configuration, so every build (dev *and* production) used
 * the same file — see `environment.ts`'s own header comment for what that
 * broke. `manufest_seller` still has this gap open as of this writing;
 * don't copy its "not wired up" pattern into new apps.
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
  production: false,
  apiBaseUrl: `https://${siteDomain}/api/v1`,
  // apiBaseUrl: 'http://localhost:4000/api/v1',
  csrfCookieName: 'XSRF-TOKEN',
  csrfHeaderName: 'X-XSRF-TOKEN',
  // Shows the "test environment / dummy products" notice (see
  // shared/test-mode-banner). Flip to false once this is the real,
  // official launch — that's the only change needed to remove it.
  showTestBanner: true,
  showDispatchDelayNotice: true,
  // How often an open storefront tab re-checks the live banner set
  // (ResponsiveBannerComponent) — same 15 minutes as production. Drop it
  // to e.g. 10 * 1000 temporarily to watch admin changes land quickly.
  bannerPollMs: 15 * 60 * 1000,
  // Google Analytics 4 measurement ID (G-XXXXXXXXXX). Empty = GA off; the
  // first-party Site Analytics beacons still run. GA only ever loads after
  // the visitor accepts analytics cookies (core/services/analytics.service.ts).
  gaMeasurementId: '',
  /** Manufacturer-facing manufest_seller app — every "Sell on Manufest" entry point links out here. */
  sellerAppUrl: `https://seller.${siteDomain}`,
};
