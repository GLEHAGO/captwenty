import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FREE_DAILY_LIMIT,
  MAX_BATCH_FILES,
  checkEntitlement,
  clearUnlockState,
  getEntitlementSummary,
  isValidEmail,
  recordCompressionUsage,
  submitEmailUnlock,
} from '../src/lib/entitlements.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test('free tier allows 1 file at a time up to FREE_DAILY_LIMIT per day', () => {
  const storage = createMemoryStorage();
  const today = new Date('2026-12-15T10:00:00Z');

  assert.equal(checkEntitlement(1, storage, today).allowed, true);
  assert.equal(getEntitlementSummary(storage, today).remainingFree, FREE_DAILY_LIMIT);

  recordCompressionUsage(1, storage, today);
  assert.equal(checkEntitlement(1, storage, today).allowed, true);
  assert.equal(getEntitlementSummary(storage, today).remainingFree, FREE_DAILY_LIMIT - 1);

  recordCompressionUsage(1, storage, today);
  const blocked = checkEntitlement(1, storage, today);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'daily_limit');

  // Next calendar day resets automatically
  const tomorrow = new Date('2026-12-16T08:00:00Z');
  assert.equal(checkEntitlement(1, storage, tomorrow).allowed, true);
  assert.equal(getEntitlementSummary(storage, tomorrow).remainingFree, FREE_DAILY_LIMIT);
});

test('free tier blocks multi-file batch selection with reason "batch"', () => {
  const storage = createMemoryStorage();
  const check = checkEntitlement(5, storage);
  assert.equal(check.allowed, false);
  assert.equal(check.reason, 'batch');
});

test('email unlock grants batch up to MAX_BATCH_FILES and unlimited daily use', async () => {
  const storage = createMemoryStorage();
  const today = new Date('2026-12-15T10:00:00Z');

  recordCompressionUsage(FREE_DAILY_LIMIT, storage, today);
  assert.equal(checkEntitlement(1, storage, today).allowed, false);

  await assert.rejects(
    () => submitEmailUnlock({ email: 'not-an-email' }, { storage, endpoint: '' }),
  );

  const unlocked = await submitEmailUnlock(
    { email: 'User@Example.com', marketingOptIn: true, reason: 'batch' },
    { storage, endpoint: '' },
  );
  assert.equal(unlocked.unlocked, true);
  assert.equal(unlocked.email, 'user@example.com');

  const summary = getEntitlementSummary(storage, today);
  assert.equal(summary.maxFilesPerRun, MAX_BATCH_FILES);
  assert.equal(checkEntitlement(10, storage, today).allowed, true);

  clearUnlockState(storage);
  assert.equal(getEntitlementSummary(storage, today).unlocked, false);
});

test('email validator accepts standard addresses and rejects invalid ones', () => {
  assert.equal(isValidEmail('alex@company.co'), true);
  assert.equal(isValidEmail('bad@'), false);
  assert.equal(isValidEmail('missing-at.com'), false);
});
