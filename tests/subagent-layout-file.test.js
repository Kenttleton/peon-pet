const { validateLayout, loadLayoutFromDir } = require('../lib/subagent-layout-file');

describe('validateLayout', () => {
  const valid = () => ({ name: 'test', slots: [
    { relativeTo: -1, offset: { stepCount: 1, angleDeg: 90, zIndex: 1 } },
  ] });

  test('a minimal valid layout has no errors', () => {
    expect(validateLayout(valid())).toEqual([]);
  });

  test('empty slots array is invalid', () => {
    expect(validateLayout({ name: 'test', slots: [] }).length).toBeGreaterThan(0);
  });

  test('relativeTo out of range is invalid', () => {
    const layout = valid();
    layout.slots.push({ relativeTo: 5, offset: { stepCount: 1, angleDeg: 0, zIndex: 1 } });
    expect(validateLayout(layout).length).toBeGreaterThan(0);
  });

  test('relativeTo equal to own index is invalid', () => {
    const layout = { name: 'test', slots: [
      { relativeTo: -1, offset: { stepCount: 1, angleDeg: 90, zIndex: 1 } },
      { relativeTo: 1, offset: { stepCount: 1, angleDeg: 0, zIndex: 0 } },
    ] };
    expect(validateLayout(layout).length).toBeGreaterThan(0);
  });

  test('stepCount of 0 is invalid', () => {
    const layout = valid();
    layout.slots[0].offset.stepCount = 0;
    expect(validateLayout(layout).length).toBeGreaterThan(0);
  });

  test('no slot referencing main (-1) is invalid', () => {
    const layout = { name: 'test', slots: [
      { relativeTo: 1, offset: { stepCount: 1, angleDeg: 0, zIndex: 1 } },
      { relativeTo: 0, offset: { stepCount: 1, angleDeg: 0, zIndex: 0 } },
    ] };
    expect(validateLayout(layout).length).toBeGreaterThan(0);
  });

  test('a two-slot cycle (not through main) is invalid', () => {
    const layout = { name: 'test', slots: [
      { relativeTo: -1, offset: { stepCount: 1, angleDeg: 90, zIndex: 1 } },
      { relativeTo: 2, offset: { stepCount: 1, angleDeg: 0, zIndex: 0 } },
      { relativeTo: 1, offset: { stepCount: 1, angleDeg: 0, zIndex: 0 } },
    ] };
    expect(validateLayout(layout).length).toBeGreaterThan(0);
  });

  test('a slot resolving to z=0 relative to main is invalid', () => {
    const layout = valid();
    layout.slots[0].offset.zIndex = 0;
    expect(validateLayout(layout).length).toBeGreaterThan(0);
  });

  test('a chained slot with zIndex 0 inheriting a nonzero z is valid', () => {
    const layout = { name: 'test', slots: [
      { relativeTo: -1, offset: { stepCount: 1, angleDeg: 90, zIndex: 1 } },
      { relativeTo: 0, offset: { stepCount: 1, angleDeg: 180, zIndex: 0 } },
    ] };
    expect(validateLayout(layout)).toEqual([]);
  });

  test('angleDeg out of range (> 360) is invalid', () => {
    const layout = valid();
    layout.slots[0].offset.angleDeg = 400;
    const errors = validateLayout(layout);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.includes('angleDeg'))).toBe(true);
  });

  test('angleDeg of NaN is invalid', () => {
    const layout = valid();
    layout.slots[0].offset.angleDeg = NaN;
    const errors = validateLayout(layout);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.includes('angleDeg'))).toBe(true);
  });

  test('zIndex of 1.5 (non-integer) is invalid', () => {
    const layout = valid();
    layout.slots[0].offset.zIndex = 1.5;
    const errors = validateLayout(layout);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.includes('zIndex'))).toBe(true);
  });

  test('zIndex of a non-numeric string is invalid', () => {
    const layout = valid();
    layout.slots[0].offset.zIndex = 'x';
    const errors = validateLayout(layout);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.includes('zIndex'))).toBe(true);
  });
});

describe('loadLayoutFromDir', () => {
  test('returns null for a missing file', () => {
    expect(loadLayoutFromDir('/tmp/definitely-not-a-real-dir-xyz', 'nope')).toBeNull();
  });
});
