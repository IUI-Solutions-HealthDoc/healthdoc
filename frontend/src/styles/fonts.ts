/**
 * IBM Plex, served from our own bundle.
 *
 * Not next/font/google: that asks Google for the fonts during every
 * `npm run build`, so an outage or an unexpected reply fails CI and the deploy
 * image with no change on our side. It did on 12 December 2026 ("Can't resolve
 * '@vercel/turbopack-next/internal/font/google/font'").
 * The stylesheets keep every subset (₹ is in latin-ext, not latin); the
 * browser only fetches the ones a page uses.
 *
 * --font-ibm-plex-sans / --font-ibm-plex-mono are defined in globals.css.
 */
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-sans/700.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "@fontsource/ibm-plex-mono/600.css";
