'use strict';

const { computeWindowSize } = require('../lib/pet-size');

describe('computeWindowSize', () => {
  test('defaults: no margin, no scale, not a sub-agent -> exact display size', () => {
    const { width, height } = computeWindowSize({ displayWidth: 200, displayHeight: 150 });
    expect(width).toBeCloseTo(200);
    expect(height).toBeCloseTo(150);
  });

  test('scale multiplies both dimensions', () => {
    const { width, height } = computeWindowSize({ displayWidth: 200, displayHeight: 100 }, { scale: 1.5 });
    expect(width).toBeCloseTo(300);
    expect(height).toBeCloseTo(150);
  });

  test('scale below 1 shrinks', () => {
    const { width } = computeWindowSize({ displayWidth: 200, displayHeight: 200 }, { scale: 0.5 });
    expect(width).toBeCloseTo(100);
  });

  // A sub-agent window's size must never be a fixed fraction of the main
  // window's scale — it's driven entirely by whichever `scale` value the
  // caller passes (main.js passes the independently-configured
  // subAgentWindowScale for sub-agent windows, the shared `scale` for the
  // main window). `subAgent` is accepted for call-site convenience but no
  // longer affects the computed size at all.
  test('subAgent flag alone (no scale) leaves size unchanged — it is a no-op on sizing', () => {
    const { width, height } = computeWindowSize({ displayWidth: 200, displayHeight: 200 }, { subAgent: true });
    expect(width).toBeCloseTo(200);
    expect(height).toBeCloseTo(200);
  });

  test('subAgent flag does not compose with scale — only scale determines the multiplier', () => {
    const { width } = computeWindowSize({ displayWidth: 200, displayHeight: 200 }, { subAgent: true, scale: 2 });
    expect(width).toBeCloseTo(400); // 200 * 2, not 200 * 0.5 * 2
  });

  test('passing a sub-agent-scale value directly (e.g. subAgentWindowScale) sizes it, same as any other scale', () => {
    const { width } = computeWindowSize({ displayWidth: 200, displayHeight: 200 }, { subAgent: true, scale: 0.5 });
    expect(width).toBeCloseTo(100); // 200 * 0.5 — identical to passing scale: 0.5 without subAgent
  });

  test('marginX/marginY grow each axis independently, without shrinking the sprite', () => {
    const { width, height } = computeWindowSize({ displayWidth: 160, displayHeight: 100 }, { marginX: 20, marginY: 5 });
    expect(width).toBeCloseTo(200);  // 160 + 2*20
    expect(height).toBeCloseTo(110); // 100 + 2*5
  });

  test('zero margin (no border, or border disabled) leaves size unchanged', () => {
    const { width, height } = computeWindowSize({ displayWidth: 200, displayHeight: 200 }, { marginX: 0, marginY: 0 });
    expect(width).toBeCloseTo(200);
    expect(height).toBeCloseTo(200);
  });

  test('margins scale along with scale, not just the sprite — subAgent flag has no bearing', () => {
    const { width, height } = computeWindowSize(
      { displayWidth: 160, displayHeight: 160 },
      { marginX: 20, marginY: 20, scale: 2, subAgent: true }
    );
    // (160 + 2*20) * 2 = 400 — subAgent no longer contributes a 0.5x factor
    expect(width).toBeCloseTo(400);
    expect(height).toBeCloseTo(400);
  });
});
