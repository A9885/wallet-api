import { describe, expect, it } from 'vitest';
import { checkTotals, findSecrets, forbiddenTracked, outsideScope, parseTotals } from './verify.mjs';

const map = {
  always: ['logs/handoffs.md'],
  roles: { builder_a: ['src/db.ts', 'src/repository/'], reviewer: [] },
};

describe('parseTotals', () => {
  it('reads passed and failed, ignoring colour codes', () => {
    expect(parseTotals('      Tests  90 passed (90)')).toEqual({ passed: 90, failed: 0 });
    expect(parseTotals('\x1b[2m      Tests \x1b[22m \x1b[31m2 failed\x1b[39m | 88 passed (90)')).toEqual({ passed: 88, failed: 2 });
    expect(parseTotals('no summary')).toBeNull();
  });
});

describe('checkTotals (baseline)', () => {
  it('passes at or above the baseline', () => {
    expect(checkTotals({ passed: 90, failed: 0 }, 90).ok).toBe(true);
    expect(checkTotals({ passed: 95, failed: 0 }, 90).ok).toBe(true);
  });
  it('fails below the baseline, on any failure, or without totals', () => {
    expect(checkTotals({ passed: 89, failed: 0 }, 90).ok).toBe(false);
    expect(checkTotals({ passed: 100, failed: 1 }, 90).ok).toBe(false);
    expect(checkTotals(null, 90).ok).toBe(false);
  });
});

describe('outsideScope', () => {
  it('allows owned files, directories, and the handoff log', () => {
    expect(outsideScope(['src/db.ts', 'src/repository/index.ts', 'logs/handoffs.md'], 'builder_a', map)).toEqual([]);
  });
  it('flags other files, including prefix look-alikes', () => {
    expect(outsideScope(['src/routes/index.ts', 'src/db.tsx', 'src/repository2/x.ts'], 'builder_a', map))
      .toEqual(['src/routes/index.ts', 'src/db.tsx', 'src/repository2/x.ts']);
  });
  it('lets read-only roles touch only the handoff log; unknown role throws', () => {
    expect(outsideScope(['src/db.ts'], 'reviewer', map)).toEqual(['src/db.ts']);
    expect(() => outsideScope([], 'nobody', map)).toThrow(/unknown role/);
  });
});

describe('forbiddenTracked and findSecrets', () => {
  it('flags db and env files but not .env.example', () => {
    expect(forbiddenTracked(['wallet.db', 'a/x.db-wal', 'x.db-shm', '.env', 'web/.env.local', '.env.example', 'src/db.ts']))
      .toEqual(['wallet.db', 'a/x.db-wal', 'x.db-shm', '.env', 'web/.env.local']);
  });
  it('finds obvious secrets and ignores ordinary words', () => {
    expect(findSecrets('key = sk' + '-' + 'a'.repeat(24))).toHaveLength(1);
    expect(findSecrets('-----BEGIN RSA ' + 'PRIVATE KEY-----')).toHaveLength(1);
    expect(findSecrets('api_key' + '=hunter2')).toHaveLength(1);
    expect(findSecrets('risk-averse task-list')).toEqual([]);
  });
});
