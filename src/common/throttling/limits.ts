import { byBodyEmail, byUser, byUserAndPurpose } from './trackers';

/**
 * Rate limits for the routes attackers aim at (SEC-06), for use with
 * `@Throttle(...)`. Every route also has the global per-IP limit
 * (throttling.module.ts). `ip` counts per client address; `account` per
 * account or user, so neither many addresses against one account nor one
 * address against many accounts gets through.
 */
const MINUTE = 60_000;

/** Password sign-in and the desk's first step. */
export const SIGN_IN = {
  ip: { limit: 30, ttl: 5 * MINUTE },
  account: { limit: 10, ttl: 15 * MINUTE, getTracker: byBodyEmail },
};

/** The desk's later steps: changing its password, picking a manager. */
export const DESK_STEP = {
  ip: { limit: 30, ttl: 5 * MINUTE },
};

/** Asking for a reset link: each one sends an email. */
export const RESET_REQUEST = {
  ip: { limit: 10, ttl: 60 * MINUTE },
  account: { limit: 3, ttl: 60 * MINUTE, getTracker: byBodyEmail },
};

/** Using a reset link. */
export const RESET = {
  ip: { limit: 20, ttl: 60 * MINUTE },
};

/** Asking for a one-time code: each one sends an email. */
export const CODE_REQUEST = {
  account: { limit: 5, ttl: 10 * MINUTE, getTracker: byUserAndPurpose },
};

/**
 * NIN/BVN lookups, which preview whether an identity is a client (B-3):
 * one count for the POST and the older GET.
 */
export const IDENTITY_LOOKUP = {
  account: {
    limit: 10,
    ttl: MINUTE,
    getTracker: byUser,
    generateKey: (_context: unknown, tracker: string, name: string) =>
      `identity-lookup:${name}:${tracker}`,
  },
};

/**
 * Routes that ask for the account password again (changing the password,
 * the PIN or two-factor): 5 tries per 15 minutes per user, counted across
 * all of them, so a stolen session can't guess the password (B-9).
 */
export const PASSWORD_RECHECK = {
  account: {
    limit: 5,
    ttl: 15 * MINUTE,
    getTracker: byUser,
    generateKey: (_context: unknown, tracker: string, name: string) =>
      `password-recheck:${name}:${tracker}`,
  },
};
