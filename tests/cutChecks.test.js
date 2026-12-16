import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findLooseIslands, mmPerUnit, rasterPlan, MAX_RASTER_PIXELS } from '../js/cutChecks.js';
import { nestingTree, StockMode } from '../js/cutAnalysis.js';

const rect = (x, y, w, h) => ({ points: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]], closed: true });

test('nestingTree finds the innermost parent', () => {
    const { depths, parents } = nestingTree([rect(0, 0, 100, 100), rect(10, 10, 50, 50), rect(20, 20, 5, 5), rect(70, 70, 5, 5)]);
    assert.deepEqual(depths, [0, 1, 2, 1]);
    assert.deepEqual(parents, [-1, 0, 1, 0]);
});

test('parts mode: the piece is not an island, the middle of an "O" hole is', () => {
    // Panel outline, an O-shaped hole (outer ring cut) whose centre falls out, and a plain hole.
    const contours = [rect(0, 0, 100, 100), rect(10, 10, 30, 30), rect(20, 20, 10, 10), rect(60, 60, 10, 10)];
    const islands = findLooseIslands(contours, StockMode.PARTS);
    assert.equal(islands.length, 1);
    assert.deepEqual(islands[0].bbox, { x0: 20, y0: 20, x1: 30, y1: 30 });
    assert.equal(islands[0].area, 100);
});

test('island area subtracts the holes cut in it, and islands inside islands count too', () => {
    const contours = [
        rect(0, 0, 100, 100),  // piece
        rect(10, 10, 80, 80),  // hole
        rect(20, 20, 60, 60),  // island (3600) ...
        rect(30, 30, 40, 40),  // ... with a hole (1600)
        rect(40, 40, 20, 20),  // island inside that hole (400)
    ];
    const islands = findLooseIslands(contours, StockMode.PARTS);
    assert.deepEqual(islands.map(i => i.area), [2000, 400]);
});

test('separate parts on a sheet are pieces, not islands', () => {
    assert.deepEqual(findLooseIslands([rect(0, 0, 40, 40), rect(50, 0, 40, 40)], StockMode.PARTS), []);
});

test('sheet mode: cuts are holes, anything inside a hole is an island', () => {
    const contours = [rect(10, 10, 30, 30), rect(20, 20, 10, 10), rect(60, 60, 10, 10)];
    const islands = findLooseIslands(contours, StockMode.SHEET);
    assert.equal(islands.length, 1);
    assert.equal(islands[0].area, 100);
    assert.deepEqual(findLooseIslands([rect(10, 10, 5, 5)], StockMode.SHEET), []);
});

test('mmPerUnit reads the root width against the viewBox', () => {
    assert.equal(mmPerUnit('73.50mm', 73.5), 1);
    assert.equal(mmPerUnit('10in', 1000), 0.254);
    assert.ok(Math.abs(mmPerUnit('96px', 96) - 25.4 / 96) < 1e-12);
    assert.ok(Math.abs(mmPerUnit('96', 96) - 25.4 / 96) < 1e-12, 'unitless is CSS px');
    assert.equal(mmPerUnit(null, 100), 1, 'no width: assume mm');
    assert.equal(mmPerUnit('100%', 100), 1, 'percentages carry no size: assume mm');
});

test('rasterPlan aims for 4 px per kerf and respects the pixel cap', () => {
    const small = rasterPlan({ width: 100, height: 50 }, 0.5);
    assert.equal(small.scale, 8);
    assert.equal(small.kerfPx, 4);
    assert.deepEqual([small.width, small.height, small.coarse], [800, 400, false]);

    const big = rasterPlan({ width: 1200, height: 2400 }, 0.1);
    assert.ok(big.width * big.height <= MAX_RASTER_PIXELS * 1.01);
    assert.equal(big.coarse, true, 'a 0.1 mm kerf across a full sheet cannot be resolved');
});
