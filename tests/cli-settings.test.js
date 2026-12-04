'use strict';

const { packHasBorderAsset } = require('../lib/cli/settings');

describe('packHasBorderAsset', () => {
  // orc has a borders asset (used throughout the renderer-rewrite test
  // plan's border-toggle checks).
  test('returns true for a pack with a border asset', () => {
    expect(packHasBorderAsset({ pet: 'orc' })).toBe(true);
  });

  // test-atlas and laptop-guy both have no borders asset — the `peon-pet
  // border on/off` command should be able to tell the user this instead
  // of silently no-op'ing (test plan 5.4).
  test('returns false for a pack with no border asset', () => {
    expect(packHasBorderAsset({ pet: 'test-atlas' })).toBe(false);
    expect(packHasBorderAsset({ pet: 'laptop-guy' })).toBe(false);
  });

  test('returns false for an unresolvable pack name', () => {
    expect(packHasBorderAsset({ pet: 'definitely-not-a-real-pack-xyz' })).toBe(false);
  });

  test('defaults to orc (has a border) when app.pet is undefined', () => {
    expect(packHasBorderAsset({})).toBe(true);
  });
});
