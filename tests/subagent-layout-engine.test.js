const { resolveSlotPositions } = require('../lib/subagent-layout-engine');

const mainBounds = { x: 100, y: 100, width: 200, height: 200 }; // mainRadius = 100
const subSize = { width: 100, height: 100 }; // subRadius = 50

test('a single slot touching main at angle 90 lands directly right of main, centered vertically', () => {
  const layout = { slots: [{ relativeTo: -1, offset: { stepCount: 1, angleDeg: 90, zIndex: 1 } }] };
  const [p] = resolveSlotPositions(layout, { mainBounds, subSize });
  // mainCenter = (200,200); radius = mainRadius+subRadius = 150; center = (350, 200); topLeft = center - 50
  expect(p.topLeftX).toBeCloseTo(300, 5);
  expect(p.topLeftY).toBeCloseTo(150, 5);
  expect(p.z).toBe(1);
});

test('stepCount 2 adds one full sub-diameter of distance beyond touching', () => {
  const layout = { slots: [{ relativeTo: -1, offset: { stepCount: 2, angleDeg: 90, zIndex: 1 } }] };
  const [p] = resolveSlotPositions(layout, { mainBounds, subSize });
  // radius = 150 + (2-1)*2*50 = 250; center = (450,200); topLeft = (400,150)
  expect(p.topLeftX).toBeCloseTo(400, 5);
  expect(p.topLeftY).toBeCloseTo(150, 5);
});

test('a slot chained off another slot resolves relative to that slot’s own position', () => {
  const layout = { slots: [
    { relativeTo: -1, offset: { stepCount: 1, angleDeg: 90, zIndex: 1 } },   // slot 0: directly right of main, touching
    { relativeTo: 0,  offset: { stepCount: 1, angleDeg: 180, zIndex: 0 } }, // slot 1: one diameter below slot 0
  ] };
  const positions = resolveSlotPositions(layout, { mainBounds, subSize });
  // slot 0 center = (350, 200); slot 1 touching distance = subRadius+subRadius = 100; center = (350, 300); topLeft = (300, 250)
  expect(positions[1].topLeftX).toBeCloseTo(300, 5);
  expect(positions[1].topLeftY).toBeCloseTo(250, 5);
  expect(positions[1].z).toBe(1); // inherited unchanged (offset.zIndex: 0) from slot 0's z of 1
});

test('resolution order does not depend on array order — a slot can reference a later index', () => {
  const layout = { slots: [
    { relativeTo: 1, offset: { stepCount: 1, angleDeg: 180, zIndex: 0 } }, // slot 0 depends on slot 1
    { relativeTo: -1, offset: { stepCount: 1, angleDeg: 90, zIndex: 1 } }, // slot 1 depends on main
  ] };
  const positions = resolveSlotPositions(layout, { mainBounds, subSize });
  expect(positions[0].topLeftX).toBeCloseTo(300, 5); // same as slot 1's position, offset below it
  expect(positions[1].topLeftX).toBeCloseTo(300, 5);
});

test('a 6-slot radial layout produces 6 positions, all equidistant from main center', () => {
  const angles = [90, 30, 330, 270, 210, 150];
  const layout = { slots: angles.map(a => ({ relativeTo: -1, offset: { stepCount: 1, angleDeg: a, zIndex: 1 } })) };
  const positions = resolveSlotPositions(layout, { mainBounds, subSize });
  expect(positions).toHaveLength(6);
  const dist = (p) => Math.hypot((p.topLeftX + 50) - 200, (p.topLeftY + 50) - 200);
  const distances = positions.map(dist);
  distances.forEach(d => expect(d).toBeCloseTo(distances[0], 4));
});
