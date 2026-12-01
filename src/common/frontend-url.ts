import { Logger } from '@nestjs/common';

/** Frontend routes that emails and credential responses link to. */
export const FRONTEND_ROUTES = {
  signIn: '/sign-in',
  warehouseSignIn: '/warehouse-sign-in',
  resetPassword: '/reset-password',
} as const;

// The FE's `npm run dev` port (secure-store-fe/package.json).
const DEV_FALLBACK = 'http://localhost:3003';
const log = new Logger('FrontendUrl');
let warnedAboutFallback = false;

/**
 * Absolute link into the frontend, built from FRONTEND_URL. A missing
 * FRONTEND_URL falls back to the Next.js dev server, with a one-time
 * warning; in production the startup check warns as well.
 */
export function frontendUrl(path: string): string {
  let base = process.env.FRONTEND_URL?.trim();
  if (!base) {
    base = DEV_FALLBACK;
    if (!warnedAboutFallback) {
      log.warn(`FRONTEND_URL is not set; email links will point at ${base}.`);
      warnedAboutFallback = true;
    }
  }
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return base.replace(/\/+$/, '') + suffix;
}
