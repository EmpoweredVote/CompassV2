import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

// PostHog identify() must never receive the account id (ev-cto P10-02, decided
// 2026-12-04). Every call must pass the accounts API's analytics_id, an HMAC of
// the account id. This scans the app's own source for identify( calls whose
// argument does not name analytics_id / analyticsId.

const ROOT = join(process.cwd(), 'src');
const CODE = /\.(js|jsx|ts|tsx)$/;
const TEST = /\.(test|spec)\.(js|jsx|ts|tsx)$/;

export function badIdentifyCalls(text) {
  const bad = [];
  const call = /(?<!function\s)(?<![\w.$])identify\(\s*([^),]*)/g;
  for (const m of text.matchAll(call)) {
    if (m[1].trim() && !/analytics_?id/i.test(m[1])) bad.push(m[0]);
  }
  return bad;
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (CODE.test(name) && !TEST.test(name)) out.push(p);
  }
  return out;
}

describe('PostHog identify() never gets the account id', () => {
  it('catches a planted call with the account id (positive control)', () => {
    expect(badIdentifyCalls('if (user.id) identify(user.id);')).toHaveLength(1);
    expect(badIdentifyCalls('identify(userId)')).toHaveLength(1);
    expect(badIdentifyCalls('identify(session.accountId)')).toHaveLength(1);
    expect(badIdentifyCalls('identify(me.analytics_id)')).toHaveLength(0);
  });

  it('finds no such call in the app source', () => {
    const files = walk(ROOT);
    expect(files.length).toBeGreaterThan(40);
    const found = files.flatMap((f) => badIdentifyCalls(readFileSync(f, 'utf8')).map((c) => `${f}: ${c}`));
    expect(found).toEqual([]);
  });

  it('still sees the identify call it is guarding', () => {
    const calls = walk(ROOT).filter((f) => /(?<![\w.$])identify\(/.test(readFileSync(f, 'utf8')));
    expect(calls.length).toBeGreaterThan(0);
  });
});
