import { describe, it, expect } from 'vitest';
import { orientationFor, stanceCount } from './stanceOrientation';

const shown = (v, n, inv) => (inv ? n + 1 - v : v);

describe('stanceCount', () => {
  it("uses the topic's own stances, and five when none are loaded", () => {
    expect(stanceCount({ stances: [1, 2, 3, 4] })).toBe(4);
    expect(stanceCount({})).toBe(5);
    expect(stanceCount({ stances: [] })).toBe(5);
  });
});

describe('orientationFor', () => {
  it.each([4, 5])('points every spoke the asked way on a topic with %i stances', (n) => {
    const middle = (n + 1) / 2;
    for (let v = 0.5; v <= n + 0.5; v += 0.5) {
      for (const inv of [false, true]) {
        const max = orientationFor('max', v, n, inv) ?? inv;
        const min = orientationFor('min', v, n, inv) ?? inv;
        expect(shown(v, n, max)).toBeGreaterThanOrEqual(middle);
        expect(shown(v, n, min)).toBeLessThanOrEqual(middle);
      }
    }
  });

  it('flips the third of four stances inward, where the fixed middle of 3 left it out', () => {
    expect(orientationFor('min', 3, 4, false)).toBe(true);
  });

  it('leaves the middle of five alone', () => {
    expect(orientationFor('max', 3, 5, false)).toBeNull();
    expect(orientationFor('min', 3, 5, true)).toBeNull();
  });
});
