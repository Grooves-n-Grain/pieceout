import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flattenPathData, parseTransform, applyMatrix, subpathsToPathData } from '../js/geometry/pathData.js';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const closePt = (p, q, eps) => { close(p[0], q[0], eps); close(p[1], q[1], eps); };

test('absolute and relative lines, H/V and Z produce closed subpaths', () => {
    const [a, b] = flattenPathData('M0,0 H10 V10 H0 Z m20,0 l10,0 l0,10 l-10,0 z');
    assert.equal(a.closed, true);
    assert.deepEqual(a.points, [[0, 0], [10, 0], [10, 10], [0, 10]]);
    // Relative moveto after Z is relative to the previous subpath's start point.
    assert.deepEqual(b.points, [[20, 0], [30, 0], [30, 10], [20, 10]]);
    assert.equal(b.closed, true);
});

test('implicit lineto after moveto and compact number syntax', () => {
    // "10-5.5.5 1e1" is two pairs: (10, -5.5) and (.5, 1e1).
    const [sp] = flattenPathData('M0 0 10-5.5.5 1e1');
    assert.deepEqual(sp.points, [[0, 0], [10, -5.5], [0.5, 10]]);
    assert.equal(sp.closed, false);
});

test('open path stays open', () => {
    const [sp] = flattenPathData('M0,0 L5,5 L10,0');
    assert.equal(sp.closed, false);
    assert.equal(sp.points.length, 3);
});

test('cubic and quadratic curves end exactly on their end points', () => {
    const [c] = flattenPathData('M0,0 C0,10 10,10 10,0 S20,-10 20,0');
    closePt(c.points.at(-1), [20, 0]);
    const [q] = flattenPathData('M0,0 Q5,10 10,0 T20,0');
    closePt(q.points.at(-1), [20, 0]);
    // The smooth quad reflects its control point below the axis.
    assert.ok(q.points.some(([, y]) => y < -1));
});

test('arc with compact flags traces a circle of the right radius', () => {
    // Two half-circle arcs across a diameter, flags written without separators ("1020,0").
    const [sp] = flattenPathData('M-10,0 a10,10 0 1020,0 a10,10 0 10-20,0z');
    for (const p of sp.points) close(Math.hypot(p[0], p[1]), 10, 1e-6);
    assert.ok(sp.points.length > 32, 'arcs are flattened into many chords');
    assert.equal(sp.closed, true);
});

test('parseTransform handles translate, rotate about a point, scale and matrix chains', () => {
    closePt(applyMatrix(parseTransform('translate(5)'), [1, 1]), [6, 1]);
    closePt(applyMatrix(parseTransform('rotate(90 10 10)'), [20, 10]), [10, 20]);
    closePt(applyMatrix(parseTransform('translate(100 0) scale(0.5)'), [20, 20]), [110, 10]);
    closePt(applyMatrix(parseTransform('matrix(1 0 0 1 3 4)'), [0, 0]), [3, 4]);
    closePt(applyMatrix(parseTransform(''), [7, 8]), [7, 8]);
});

test('flattenPathData applies a matrix and serialises back to path data', () => {
    const sps = flattenPathData('M0,0 L10,0 L10,10 Z', parseTransform('scale(2)'));
    assert.deepEqual(sps[0].points, [[0, 0], [20, 0], [20, 20]]);
    assert.equal(subpathsToPathData(sps), 'M0,0 L20,0 L20,20 Z');
});

test('malformed data stops parsing without throwing', () => {
    assert.deepEqual(flattenPathData(''), []);
    assert.deepEqual(flattenPathData(null), []);
    const sps = flattenPathData('M0,0 L10,0 L10,10 X 5,5');
    assert.equal(sps.length, 1);
    assert.equal(sps[0].points.length, 3);
});
