/**
 * Base URL of the sibling `enterprise/platform` repo's own frontend
 * (the "Core Grid") — used by the "Back to Core Grid" links in DesktopShell.tsx/
 * MobileNavMenu.tsx. Falls back to that repo's own fixed dev port
 * (:5174) rather than an empty string, so a fresh dev checkout without
 * VITE_PLATFORM_BASE_URL set in .env.local still gets a working link
 * instead of a broken one — matching this app's own fixed dev port
 * (:5173) fallback convention elsewhere. Production builds use the
 * canonical Core Grid domain directly so a stale hosting-provider build
 * variable cannot route product navigation back to the retired domain.
 */
export const PLATFORM_BASE_URL = import.meta.env.PROD
  ? "https://simpleleanagile.com"
  : (import.meta.env.VITE_PLATFORM_BASE_URL ?? "http://localhost:5174");
