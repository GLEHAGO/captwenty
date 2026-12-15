/**
 * Free vs. Email-Unlocked entitlements & daily usage tracking.
 *
 * Free tier:
 *   - 1 file at a time (single video or photo)
 *   - 2 compressions per calendar day (resets at local midnight)
 *
 * Email-unlocked tier (free signup):
 *   - Batch compression (up to 10 videos or 10 photos in one go)
 *   - Unlimited daily compressions
 *
 * Mailing list integration hook:
 *   Set VITE_SIGNUP_ENDPOINT in .env / GitHub Actions secrets when ready to forward
 *   signups to MailerLite, Kit (ConvertKit), Brevo, Mailchimp, Formspree, etc.
 */

export const FREE_DAILY_LIMIT = 2;
export const MAX_BATCH_FILES = 10;

const USAGE_KEY = 'captwenty_usage_v1';
const UNLOCK_KEY = 'captwenty_unlock_v1';

export function getTodayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || '').trim());
}

function safeReadJson(storage, key) {
  try {
    const raw = storage?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function safeWriteJson(storage, key, value) {
  try {
    storage?.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota / private mode failures
  }
}

function safeRemove(storage, key) {
  try {
    storage?.removeItem(key);
  } catch {
    // Ignore storage failures
  }
}

export function getDefaultStorage() {
  return typeof window !== 'undefined' ? window.localStorage : null;
}

export function getUnlockState(storage = getDefaultStorage()) {
  const saved = safeReadJson(storage, UNLOCK_KEY);
  if (saved && saved.email && isValidEmail(saved.email)) {
    return {
      unlocked: true,
      email: saved.email,
      unlockedAt: saved.unlockedAt || null,
      marketingOptIn: Boolean(saved.marketingOptIn),
    };
  }
  return { unlocked: false, email: null, unlockedAt: null, marketingOptIn: false };
}

export function getDailyUsage(storage = getDefaultStorage(), date = new Date()) {
  const today = getTodayKey(date);
  const saved = safeReadJson(storage, USAGE_KEY);
  if (!saved || saved.date !== today) {
    return { date: today, count: 0 };
  }
  return { date: today, count: Math.max(0, Number(saved.count) || 0) };
}

export function recordCompressionUsage(count = 1, storage = getDefaultStorage(), date = new Date()) {
  const current = getDailyUsage(storage, date);
  const updated = {
    date: current.date,
    count: current.count + Math.max(1, Number(count) || 1),
  };
  safeWriteJson(storage, USAGE_KEY, updated);
  return updated;
}

export function getEntitlementSummary(storage = getDefaultStorage(), date = new Date()) {
  const unlock = getUnlockState(storage);
  const usage = getDailyUsage(storage, date);
  const remainingFree = unlock.unlocked
    ? Infinity
    : Math.max(0, FREE_DAILY_LIMIT - usage.count);

  return {
    unlocked: unlock.unlocked,
    email: unlock.email,
    usedToday: usage.count,
    dailyLimit: FREE_DAILY_LIMIT,
    remainingFree,
    maxFilesPerRun: unlock.unlocked ? MAX_BATCH_FILES : 1,
  };
}

/**
 * Check whether the user is allowed to process `fileCount` files right now.
 * Returns { allowed: true } or { allowed: false, reason: 'batch' | 'daily_limit' }.
 */
export function checkEntitlement(fileCount = 1, storage = getDefaultStorage(), date = new Date()) {
  const summary = getEntitlementSummary(storage, date);
  if (summary.unlocked) {
    return { allowed: true, reason: null, summary };
  }
  if (fileCount > 1) {
    return { allowed: false, reason: 'batch', summary };
  }
  if (summary.usedToday >= FREE_DAILY_LIMIT) {
    return { allowed: false, reason: 'daily_limit', summary };
  }
  return { allowed: true, reason: null, summary };
}

/**
 * Unlock batch + unlimited mode with an email address.
 * Automatically forwards to VITE_SIGNUP_ENDPOINT if configured later.
 */
export async function submitEmailUnlock(
  { email, marketingOptIn = true, reason = 'manual' },
  { storage = getDefaultStorage(), endpoint = import.meta?.env?.VITE_SIGNUP_ENDPOINT || '' } = {},
) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!isValidEmail(normalized)) {
    throw new Error('Please enter a valid email address.');
  }

  const payload = {
    email: normalized,
    marketingOptIn: Boolean(marketingOptIn),
    reason,
    source: 'captwenty',
    unlockedAt: new Date().toISOString(),
  };

  if (endpoint) {
    try {
      await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
      });
    } catch {
      // Do not block the user's unlock if a third-party webhook temporarily fails
    }
  }

  safeWriteJson(storage, UNLOCK_KEY, payload);
  return getUnlockState(storage);
}

/**
 * Clear local unlock state (useful for testing free vs. unlocked flows).
 */
export function clearUnlockState(storage = getDefaultStorage()) {
  safeRemove(storage, UNLOCK_KEY);
}

export function resetDailyUsage(storage = getDefaultStorage()) {
  safeRemove(storage, USAGE_KEY);
}
