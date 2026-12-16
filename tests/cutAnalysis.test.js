import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    chooseStockMode, nestingDepths, pointInPolygon, polygonArea, StockMode,
} from '../js/cutAnalysis.js';

const rect = (x, y, w, h) => ({ points: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]], closed: true });
const STOCK = { x: 0, y: 0, width: 100, height: 200 };

test('geometry helpers', () => {
    assert.equal(polygonArea(rect(0, 0, 10, 5).points), 50);
    assert.equal(pointInPolygon([5, 2], rect(0, 0, 10, 5).points), true);
    assert.equal(pointInPolygon([15, 2], rect(0, 0, 10, 5).points), false);
    assert.deepEqual(nestingDepths([rect(0, 0, 100, 100), rect(10, 10, 50, 50), rect(20, 20, 5, 5)]), [0, 1, 2]);
});

test('an outline around holes is a part', () => {
    const r = chooseStockMode([rect(0, 0, 100, 200), rect(10, 10, 5, 5), rect(30, 30, 5, 5)], STOCK);
    assert.deepEqual(r, { mode: StockMode.PARTS, auto: true, reason: 'outline' });
});

test('small holes with no outline are holes in the sheet (laser panel art, inscriptions)', () => {
    const holes = [rect(10, 10, 5, 3), rect(20, 10, 4, 3), rect(30, 10, 6, 3)];
    assert.equal(chooseStockMode(holes, STOCK).mode, StockMode.SHEET);
    assert.equal(chooseStockMode(holes, STOCK).reason, 'holes');
});

test('many top-level shapes read as panel art even when each is large', () => {
    const many = [];
    for (let i = 0; i < 51; i++) many.push(rect(i * 2, 0, 1.5, 150));
    assert.equal(chooseStockMode(many, { width: 100, height: 150 }).mode, StockMode.SHEET);
});

test('a few large separate shapes are parts on a sheet (Vectric or Layout nests)', () => {
    const parts = [rect(0, 0, 40, 90), rect(50, 0, 40, 90), rect(0, 100, 90, 40)];
    assert.deepEqual(chooseStockMode(parts, STOCK), { mode: StockMode.PARTS, auto: true, reason: 'parts' });
});

test('no cut geometry means the whole sheet is material', () => {
    assert.deepEqual(chooseStockMode([], STOCK), { mode: StockMode.SHEET, auto: true, reason: 'no-cuts' });
    // Degenerate contours (a lone line) do not count as cuts.
    assert.equal(chooseStockMode([{ points: [[0, 0], [10, 10]], closed: false }], STOCK).reason, 'no-cuts');
});

test('a producer hint settles ambiguous files but never overrides a clear outline', () => {
    const holes = [rect(10, 10, 5, 3), rect(20, 10, 4, 3)];
    assert.deepEqual(chooseStockMode(holes, STOCK, { hint: StockMode.PARTS }), { mode: StockMode.PARTS, auto: true, reason: 'hint' });
    const outlined = [rect(0, 0, 100, 200), rect(10, 10, 5, 5)];
    assert.equal(chooseStockMode(outlined, STOCK, { hint: StockMode.SHEET }).reason, 'outline');
});

test('a manual setting always wins', () => {
    const outlined = [rect(0, 0, 100, 200), rect(10, 10, 5, 5)];
    assert.deepEqual(chooseStockMode(outlined, STOCK, { setting: StockMode.SHEET }), { mode: StockMode.SHEET, auto: false, reason: 'manual' });
    assert.equal(chooseStockMode([], STOCK, { setting: StockMode.PARTS }).mode, StockMode.PARTS);
});
