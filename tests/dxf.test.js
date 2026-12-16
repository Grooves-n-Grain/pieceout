import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDXF, looksLikeDXF, DXFError } from '../js/dxf/dxfParser.js';
import { entitiesToShapes } from '../js/dxf/dxfGeometry.js';
import { dxfToSVG } from '../js/dxf/dxfToSvg.js';

/** Build a minimal ASCII DXF: entities is an array of [code, value] pairs. */
function dxf(entities, { units = 4, layers = [], blocks = [] } = {}) {
    const pairs = [];
    if (units !== null) pairs.push([0, 'SECTION'], [2, 'HEADER'], [9, '$INSUNITS'], [70, units], [0, 'ENDSEC']);
    if (layers.length) {
        pairs.push([0, 'SECTION'], [2, 'TABLES'], [0, 'TABLE'], [2, 'LAYER']);
        for (const [name, color] of layers) pairs.push([0, 'LAYER'], [2, name], [70, 0], [62, color]);
        pairs.push([0, 'ENDTAB'], [0, 'ENDSEC']);
    }
    if (blocks.length) {
        pairs.push([0, 'SECTION'], [2, 'BLOCKS']);
        for (const b of blocks) pairs.push(...b);
        pairs.push([0, 'ENDSEC']);
    }
    pairs.push([0, 'SECTION'], [2, 'ENTITIES'], ...entities, [0, 'ENDSEC'], [0, 'EOF']);
    return pairs.map(([c, v]) => `${c}\n${v}`).join('\n') + '\n';
}

const lwRect = (layer, x, y, w, h) => [
    [0, 'LWPOLYLINE'], [8, layer], [90, 4], [70, 1],
    [10, x], [20, y], [10, x + w], [20, y], [10, x + w], [20, y + h], [10, x], [20, y + h],
];

const shapesOf = (text) => {
    const d = parseDXF(text);
    return entitiesToShapes(d.entities, d.blocks);
};
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('looksLikeDXF recognises ASCII and binary DXF, not SVG', () => {
    assert.equal(looksLikeDXF('0\nSECTION\n2\nHEADER\n'), true);
    assert.equal(looksLikeDXF('  0\r\nSECTION\r\n'), true);
    assert.equal(looksLikeDXF('AutoCAD Binary DXF\r\n'), true);
    assert.equal(looksLikeDXF('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), false);
});

test('binary, malformed and empty files fail with a readable message', () => {
    assert.throws(() => parseDXF('AutoCAD Binary DXF\r\n\x1a\x00'), DXFError);
    assert.throws(() => parseDXF('0\nSECTION\nnot-a-code\nX\n'), /not a group code/);
    assert.throws(() => parseDXF('0\nSECTION\n2\nHEADER\n0\nENDSEC\n0\nEOF\n'), /No ENTITIES/);
    assert.throws(() => dxfToSVG(dxf([[0, 'TEXT'], [8, '0'], [1, 'hello']])), /No cut geometry.*TEXT/);
});

test('a closed LWPOLYLINE becomes a layer group with Y flipped and a matching viewBox', () => {
    const { svg, units, shapeCount, layerCount, warnings } = dxfToSVG(dxf(lwRect('CUT_OUTLINE', 0, 0, 10, 20), { layers: [['CUT_OUTLINE', 4]] }));
    assert.equal(units, 'millimetres');
    assert.equal(shapeCount, 1);
    assert.equal(layerCount, 1);
    assert.deepEqual(warnings, []);
    assert.match(svg, /viewBox="0 -20 10 20"/);
    assert.match(svg, /<g id="CUT_OUTLINE" inkscape:label="CUT_OUTLINE"/);
    assert.match(svg, /d="M0,0 L10,0 L10,-20 L0,-20 Z"/);
    assert.match(svg, /xmlns:inkscape=/);
});

test('units: inches scale to mm, missing units warn and assume mm', () => {
    const inch = dxfToSVG(dxf(lwRect('CUT', 0, 0, 1, 2), { units: 1 }));
    assert.equal(inch.units, 'inches');
    assert.match(inch.svg, /width="25.4mm" height="50.8mm"/);
    const none = dxfToSVG(dxf(lwRect('CUT', 0, 0, 1, 2), { units: null }));
    assert.equal(none.units, 'millimetres');
    assert.match(none.warnings.join(' '), /assumed/);
});

test('bulges become arcs: bulge 1 is a CCW semicircle', () => {
    const { shapes } = shapesOf(dxf([[0, 'LWPOLYLINE'], [8, 'CUT'], [90, 2], [70, 1], [10, 0], [20, 0], [42, 1], [10, 10], [20, 0], [42, 1]]));
    const pts = shapes[0].polylines[0].points;
    for (const [x, y] of pts) close(Math.hypot(x - 5, y), 5);
    // CCW from (0,0) to (10,0) about (5,0) passes below the chord, then the second bulge returns above it.
    assert.ok(pts.some(([, y]) => y < -4.9));
    assert.ok(pts.some(([, y]) => y > 4.9));
});

test('CIRCLE, ARC, LINE and ELLIPSE', () => {
    const { shapes } = shapesOf(dxf([
        [0, 'CIRCLE'], [8, 'A'], [10, 1], [20, 2], [40, 3],
        [0, 'ARC'], [8, 'A'], [10, 0], [20, 0], [40, 10], [50, 0], [51, 90],
        [0, 'LINE'], [8, 'A'], [10, 0], [20, 0], [11, 5], [21, 5],
        [0, 'ELLIPSE'], [8, 'A'], [10, 0], [20, 0], [11, 10], [21, 0], [40, 0.5], [41, 0], [42, 2 * Math.PI],
    ]));
    const [circle, arc, line, ellipse] = shapes.map(s => s.polylines[0]);
    assert.equal(circle.closed, true);
    for (const [x, y] of circle.points) close(Math.hypot(x - 1, y - 2), 3);
    assert.equal(arc.closed, false);
    close(arc.points[0][0], 10); close(arc.points[0][1], 0);
    close(arc.points.at(-1)[0], 0); close(arc.points.at(-1)[1], 10);
    assert.deepEqual(line, { points: [[0, 0], [5, 5]], closed: false });
    assert.equal(ellipse.closed, true);
    close(Math.max(...ellipse.points.map(p => p[1])), 5, 1e-3);
    close(Math.max(...ellipse.points.map(p => p[0])), 10, 1e-3);
});

test('old-style POLYLINE with VERTEX and SEQEND', () => {
    const { shapes } = shapesOf(dxf([
        [0, 'POLYLINE'], [8, 'CUT_THROUGH'], [66, 1], [10, 0], [20, 0], [70, 1],
        [0, 'VERTEX'], [8, 'CUT_THROUGH'], [10, 1], [20, 1],
        [0, 'VERTEX'], [8, 'CUT_THROUGH'], [10, 4], [20, 1],
        [0, 'VERTEX'], [8, 'CUT_THROUGH'], [10, 4], [20, 3],
        [0, 'SEQEND'], [8, 'CUT_THROUGH'],
        [0, 'LINE'], [8, 'OTHER'], [10, 0], [20, 0], [11, 1], [21, 0],
    ]));
    assert.equal(shapes.length, 2);
    assert.deepEqual(shapes[0], { layer: 'CUT_THROUGH', color: 256, polylines: [{ points: [[1, 1], [4, 1], [4, 3]], closed: true }] });
    assert.equal(shapes[1].layer, 'OTHER');
});

test('INSERT expands its block with scale, rotation and base point; layer 0 inherits', () => {
    const block = [
        [0, 'BLOCK'], [2, 'SQ'], [8, '0'], [10, 1], [20, 1], [70, 0],
        [0, 'LINE'], [8, '0'], [10, 1], [20, 1], [11, 2], [21, 1],
        [0, 'LINE'], [8, 'FIXED'], [10, 1], [20, 1], [11, 1], [21, 2],
        [0, 'ENDBLK'],
    ];
    const { shapes } = shapesOf(dxf([[0, 'INSERT'], [8, 'PARTS'], [2, 'SQ'], [10, 10], [20, 0], [41, 2], [42, 2], [50, 90]], { blocks: [block] }));
    assert.equal(shapes.length, 2);
    assert.equal(shapes[0].layer, 'PARTS', 'block entities on layer 0 take the insert layer');
    assert.equal(shapes[1].layer, 'FIXED');
    // Base (1,1) maps to the insert point; +X in the block becomes +Y after a 90 degree turn, scaled by 2.
    const [[ax, ay], [bx, by]] = shapes[0].polylines[0].points;
    close(ax, 10); close(ay, 0); close(bx, 10); close(by, 2);
});

test('a missing block is reported, not thrown', () => {
    const { shapes, notes } = shapesOf(dxf([[0, 'INSERT'], [8, 'X'], [2, 'NOPE'], [10, 0], [20, 0], ...lwRect('CUT', 0, 0, 1, 1)]));
    assert.equal(shapes.length, 1);
    assert.ok(notes.has('missing-block'));
});

test('extrusion (0,0,-1) mirrors X for OCS entities', () => {
    const { shapes } = shapesOf(dxf([[0, 'CIRCLE'], [8, 'C'], [10, 10], [20, 0], [40, 1], [210, 0], [220, 0], [230, -1]]));
    const xs = shapes[0].polylines[0].points.map(p => p[0]);
    close((Math.min(...xs) + Math.max(...xs)) / 2, -10);
});

test('SPLINE evaluates clamped B-splines and falls back to fit points', () => {
    const { shapes } = shapesOf(dxf([
        [0, 'SPLINE'], [8, 'S'], [70, 8], [71, 3], [72, 8], [73, 4], [74, 0],
        [40, 0], [40, 0], [40, 0], [40, 0], [40, 1], [40, 1], [40, 1], [40, 1],
        [10, 0], [20, 0], [10, 0], [20, 10], [10, 10], [20, 10], [10, 10], [20, 0],
        [0, 'SPLINE'], [8, 'S'], [70, 8], [71, 3], [74, 3], [11, 0], [21, 0], [11, 5], [21, 5], [11, 10], [21, 0],
    ]));
    const curve = shapes[0].polylines[0].points;
    assert.deepEqual(curve[0], [0, 0]);
    close(curve.at(-1)[0], 10); close(curve.at(-1)[1], 0);
    // A cubic Bezier with these control points peaks at y = 7.5.
    close(Math.max(...curve.map(p => p[1])), 7.5, 1e-3);
    assert.deepEqual(shapes[1].polylines[0].points, [[0, 0], [5, 5], [10, 0]]);
});

test('unsupported and paper-space items are skipped with warnings', () => {
    const { warnings, shapeCount } = dxfToSVG(dxf([
        ...lwRect('CUT', 0, 0, 10, 10),
        [0, 'TEXT'], [8, 'CUT'], [1, 'hi'],
        [0, 'HATCH'], [8, 'CUT'],
        [0, 'TEXT'], [8, 'CUT'], [1, 'again'],
        [0, 'LINE'], [8, 'BORDER'], [67, 1], [10, 0], [20, 0], [11, 1], [21, 1],
    ]));
    assert.equal(shapeCount, 1);
    const text = warnings.join(' ');
    assert.match(text, /2 TEXT, 1 HATCH/);
    assert.match(text, /Paper-space/);
});

test('layer names and order: table order first, names escaped for XML', () => {
    const { svg } = dxfToSVG(dxf([...lwRect('B & C', 0, 0, 1, 1), ...lwRect('A', 2, 0, 1, 1), ...lwRect('EXTRA', 4, 0, 1, 1)], { layers: [['A', 1], ['B & C', 3]] }));
    const ids = [...svg.matchAll(/<g id="([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(ids, ['A', 'B &amp; C', 'EXTRA']);
});
