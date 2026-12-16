/**
 * DXF entities to polylines. Pure, DOM-free.
 *
 * Every supported entity becomes one or more { points, closed } polylines in
 * drawing coordinates (DXF units, Y up). Arcs, bulges, ellipses and splines are
 * flattened into short chords, which is plenty for a cut preview. INSERTs are
 * expanded through their block definitions with the full insert transform.
 */

import { arcSteps, multiply, applyMatrix } from '../geometry/pathData.js';

const TAU = Math.PI * 2;
const MAX_INSERT_DEPTH = 16;
const MAX_SPLINE_SAMPLES = 4000;

/** Entity types that carry no cut geometry; skipped without counting as unsupported. */
const SILENT_TYPES = new Set(['POINT', 'VIEWPORT', 'ATTDEF']);

const num = (pairs, code, fallback = 0) => {
    const found = pairs.find(([c]) => c === code);
    if (!found) return fallback;
    const v = Number(found[1]);
    return Number.isFinite(v) ? v : fallback;
};
const nums = (pairs, code) => pairs.filter(([c]) => c === code).map(([, v]) => Number(v));
const str = (pairs, code, fallback = '') => pairs.find(([c]) => c === code)?.[1] ?? fallback;

/** Paired coordinate lists (e.g. codes 10/20) in file order. */
function points2D(pairs, xCode, yCode) {
    const pts = [];
    let x = null;
    for (const [c, v] of pairs) {
        if (c === xCode) x = Number(v);
        else if (c === yCode && x !== null) {
            pts.push([x, Number(v)]);
            x = null;
        }
    }
    return pts;
}

/**
 * Mirror matrix for an entity's Object Coordinate System. Flat 2D drawings use
 * extrusion (0, 0, 1) or (0, 0, -1); the latter (common from mirrored CAD
 * geometry) flips X. Tilted extrusions are not flat drawings and are reported.
 */
function ocsMatrix(pairs) {
    const nz = num(pairs, 230, 1);
    if (nz < 0) return [-1, 0, 0, 1, 0, 0];
    return null;
}

function isTilted(pairs) {
    return Math.abs(num(pairs, 230, 1)) < 0.999;
}

/** Points along an arc around (cx, cy), from angle a0 sweeping by `sweep` (radians, CCW positive). */
function arcPolyline(cx, cy, r, a0, sweep, includeStart = true) {
    const n = arcSteps(sweep);
    const pts = [];
    for (let k = includeStart ? 0 : 1; k <= n; k++) {
        const a = a0 + (sweep * k) / n;
        pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
    return pts;
}

/** Points from p1 to p2 for a polyline segment with a bulge (p1 excluded). */
function bulgeSegment(p1, p2, bulge) {
    if (!bulge || Math.abs(bulge) < 1e-9) return [p2];
    const dx = p2[0] - p1[0];
    const dy = p2[1] - p1[1];
    if (dx === 0 && dy === 0) return [p2];
    const theta = 4 * Math.atan(bulge);
    const k = (1 - bulge * bulge) / (4 * bulge);
    const cx = (p1[0] + p2[0]) / 2 - k * dy;
    const cy = (p1[1] + p2[1]) / 2 + k * dx;
    const r = Math.hypot(p1[0] - cx, p1[1] - cy);
    const a0 = Math.atan2(p1[1] - cy, p1[0] - cx);
    const pts = arcPolyline(cx, cy, r, a0, theta, false);
    pts[pts.length - 1] = p2; // land exactly on the next vertex
    return pts;
}

/** Vertices [{ x, y, bulge }] to one polyline; a closed polyline's last bulge closes it. */
function bulgePolyline(vertices, closed) {
    if (vertices.length === 0) return null;
    const pts = [[vertices[0].x, vertices[0].y]];
    for (let i = 0; i + 1 < vertices.length; i++) {
        const a = vertices[i];
        const b = vertices[i + 1];
        pts.push(...bulgeSegment([a.x, a.y], [b.x, b.y], a.bulge));
    }
    if (closed && vertices.length > 1) {
        const last = vertices[vertices.length - 1];
        const seg = bulgeSegment([last.x, last.y], [vertices[0].x, vertices[0].y], last.bulge);
        seg.pop(); // the closing point is implied by closed = true
        pts.push(...seg);
    }
    return pts.length >= 2 ? { points: pts, closed } : null;
}

function lwpolylineVertices(pairs) {
    const vertices = [];
    for (const [c, v] of pairs) {
        if (c === 10) vertices.push({ x: Number(v), y: 0, bulge: 0 });
        else if (c === 20 && vertices.length) vertices[vertices.length - 1].y = Number(v);
        else if (c === 42 && vertices.length) vertices[vertices.length - 1].bulge = Number(v);
    }
    return vertices;
}

/** Evaluate a (possibly rational) B-spline at t with de Boor's algorithm. */
function deBoor(t, degree, knots, ctrl, weights) {
    const n = ctrl.length;
    let k = degree;
    while (k < n - 1 && t >= knots[k + 1]) k++;
    const d = [];
    for (let j = 0; j <= degree; j++) {
        const i = k - degree + j;
        const w = weights ? weights[i] : 1;
        d.push([ctrl[i][0] * w, ctrl[i][1] * w, w]);
    }
    for (let r = 1; r <= degree; r++) {
        for (let j = degree; j >= r; j--) {
            const i = k - degree + j;
            const denom = knots[i + degree - r + 1] - knots[i];
            const alpha = denom === 0 ? 0 : (t - knots[i]) / denom;
            d[j] = [
                (1 - alpha) * d[j - 1][0] + alpha * d[j][0],
                (1 - alpha) * d[j - 1][1] + alpha * d[j][1],
                (1 - alpha) * d[j - 1][2] + alpha * d[j][2],
            ];
        }
    }
    const [x, y, w] = d[degree];
    return w === 0 ? [x, y] : [x / w, y / w];
}

function splinePolyline(pairs, warn) {
    const flags = num(pairs, 70, 0);
    const closed = (flags & 1) === 1;
    const degree = num(pairs, 71, 3);
    const knots = nums(pairs, 40);
    const weights = nums(pairs, 41);
    const ctrl = points2D(pairs, 10, 20);
    const fit = points2D(pairs, 11, 21);

    if (ctrl.length > degree && knots.length === ctrl.length + degree + 1) {
        const t0 = knots[degree];
        const t1 = knots[ctrl.length];
        const samples = Math.min(MAX_SPLINE_SAMPLES, Math.max(32, ctrl.length * 12));
        const w = weights.length === ctrl.length ? weights : null;
        const pts = [];
        for (let s = 0; s <= samples; s++) pts.push(deBoor(t0 + ((t1 - t0) * s) / samples, degree, knots, ctrl, w));
        return { points: pts, closed };
    }
    if (fit.length >= 2) {
        warn('spline-fit', 'Some splines only had fit points; they are drawn through those points.');
        return { points: fit, closed };
    }
    if (ctrl.length >= 2) {
        warn('spline-bad', 'Some splines had inconsistent knot data; their control polygon is drawn instead.');
        return { points: ctrl, closed };
    }
    return null;
}

/** One entity (not INSERT) to polylines in its own coordinates. */
function primitivePolylines(e, warn) {
    const p = e.pairs;
    switch (e.type) {
        case 'LINE':
            return [{ points: [[num(p, 10), num(p, 20)], [num(p, 11), num(p, 21)]], closed: false }];
        case 'LWPOLYLINE': {
            const poly = bulgePolyline(lwpolylineVertices(p), (num(p, 70) & 1) === 1);
            return poly ? [poly] : [];
        }
        case 'POLYLINE': {
            const flags = num(p, 70);
            if (flags & (16 | 64)) {
                warn('mesh', 'Polygon meshes and polyface meshes are 3D surfaces and were skipped.');
                return [];
            }
            const vertices = (e.vertices || [])
                // Skip spline-frame control points (16) and polyface face records (128).
                .filter(v => (num(v.pairs, 70) & (16 | 128)) === 0)
                .map(v => ({ x: num(v.pairs, 10), y: num(v.pairs, 20), bulge: num(v.pairs, 42) }));
            const poly = bulgePolyline(vertices, (flags & 1) === 1);
            return poly ? [poly] : [];
        }
        case 'CIRCLE': {
            const r = num(p, 40);
            if (!(r > 0)) return [];
            const pts = arcPolyline(num(p, 10), num(p, 20), r, 0, TAU);
            pts.pop();
            return [{ points: pts, closed: true }];
        }
        case 'ARC': {
            const r = num(p, 40);
            if (!(r > 0)) return [];
            const a0 = (num(p, 50) * Math.PI) / 180;
            let a1 = (num(p, 51, 360) * Math.PI) / 180;
            while (a1 <= a0) a1 += TAU;
            return [{ points: arcPolyline(num(p, 10), num(p, 20), r, a0, a1 - a0), closed: false }];
        }
        case 'ELLIPSE': {
            const [cx, cy] = [num(p, 10), num(p, 20)];
            const [mx, my] = [num(p, 11), num(p, 21)];
            const ratio = num(p, 40, 1);
            const nz = num(p, 230, 1) < 0 ? -1 : 1;
            // Minor axis = ratio * (extrusion x major axis): (-my, mx) for +Z, (my, -mx) for -Z.
            const [ux, uy] = [-my * ratio * nz, mx * ratio * nz];
            const t0 = num(p, 41, 0);
            let t1 = num(p, 42, TAU);
            while (t1 <= t0) t1 += TAU;
            const full = Math.abs(t1 - t0 - TAU) < 1e-6;
            const n = arcSteps(t1 - t0);
            const pts = [];
            for (let k = 0; k <= n; k++) {
                const t = t0 + ((t1 - t0) * k) / n;
                pts.push([cx + mx * Math.cos(t) + ux * Math.sin(t), cy + my * Math.cos(t) + uy * Math.sin(t)]);
            }
            if (full) pts.pop();
            return [{ points: pts, closed: full }];
        }
        case 'SPLINE': {
            const poly = splinePolyline(p, warn);
            return poly ? [poly] : [];
        }
        default:
            return null; // unsupported
    }
}

/** Entity types read with an OCS (their coordinates need the extrusion mirror). */
const OCS_TYPES = new Set(['LWPOLYLINE', 'POLYLINE', 'CIRCLE', 'ARC', 'INSERT']);

/**
 * Expand entities (recursing into INSERTs) into shapes:
 * [{ layer, color, polylines: [{ points, closed }] }] in WCS drawing units.
 *
 * @param {Array} entities   entities from parseDXF
 * @param {Map} blocks       block definitions from parseDXF
 * @returns {{ shapes: Array, skipped: Map<string, number>, notes: Map<string, string> }}
 */
export function entitiesToShapes(entities, blocks) {
    const shapes = [];
    const skipped = new Map();
    const notes = new Map();
    const warn = (key, message) => notes.set(key, message);

    const walk = (list, matrix, inheritedLayer, depth, insertColor) => {
        for (const e of list) {
            const p = e.pairs;
            if (num(p, 67) === 1) {
                warn('paper', 'Paper-space items (title blocks, sheet borders) were left out.');
                continue;
            }
            if (num(p, 60) === 1) continue; // invisible entity
            let layer = str(p, 8, '0');
            if (layer === '0' && inheritedLayer !== null) layer = inheritedLayer;
            let color = num(p, 62, 256);
            if (color === 0 && insertColor !== null) color = insertColor; // BYBLOCK

            if (OCS_TYPES.has(e.type) && isTilted(p)) {
                warn('tilted', 'Some shapes are drawn on a tilted plane and were skipped.');
                continue;
            }
            const ocs = OCS_TYPES.has(e.type) ? ocsMatrix(p) : null;
            const local = ocs ? multiply(matrix, ocs) : matrix;

            if (e.type === 'INSERT') {
                const block = blocks.get(str(p, 2));
                if (!block) {
                    warn('missing-block', 'Some block references point to blocks that are not in the file.');
                    continue;
                }
                if (depth >= MAX_INSERT_DEPTH) {
                    warn('deep-block', 'Blocks nested more than 16 deep were skipped.');
                    continue;
                }
                const sx = num(p, 41, 1);
                const sy = num(p, 42, 1);
                const rot = (num(p, 50, 0) * Math.PI) / 180;
                const cols = Math.max(1, num(p, 70, 1));
                const rows = Math.max(1, num(p, 71, 1));
                const colGap = num(p, 44, 0);
                const rowGap = num(p, 45, 0);
                const [bx, by] = block.base;
                const cos = Math.cos(rot);
                const sin = Math.sin(rot);
                for (let r = 0; r < rows; r++) {
                    for (let c = 0; c < cols; c++) {
                        // Array spacing runs along the rotated insert axes.
                        const ox = c * colGap * cos - r * rowGap * sin;
                        const oy = c * colGap * sin + r * rowGap * cos;
                        let m = [1, 0, 0, 1, num(p, 10) + ox, num(p, 20) + oy];
                        m = multiply(m, [cos, sin, -sin, cos, 0, 0]);
                        m = multiply(m, [sx, 0, 0, sy, 0, 0]);
                        m = multiply(m, [1, 0, 0, 1, -bx, -by]);
                        walk(block.entities, multiply(local, m), layer, depth + 1, color === 256 || color === 0 ? insertColor : color);
                    }
                }
                continue;
            }

            const polylines = primitivePolylines(e, warn);
            if (polylines === null) {
                if (!SILENT_TYPES.has(e.type)) skipped.set(e.type, (skipped.get(e.type) || 0) + 1);
                continue;
            }
            if (polylines.length === 0) continue;
            for (const pl of polylines) pl.points = pl.points.map(pt => applyMatrix(local, pt));
            shapes.push({ layer, color, polylines });
        }
    };

    walk(entities, [1, 0, 0, 1, 0, 0], null, 0, null);
    return { shapes, skipped, notes };
}
