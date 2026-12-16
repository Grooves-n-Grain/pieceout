/**
 * Pure SVG geometry helpers: path data flattening and transform parsing.
 *
 * DOM-free so the Preview stock analysis and the DXF importer can share it and
 * Node tests can import it. Curves are flattened to polylines; the result is
 * meant for previews and containment checks, not for re-export.
 */

const IDENTITY = [1, 0, 0, 1, 0, 0];

/** Multiply two affine matrices [a, b, c, d, e, f] (SVG order): result = m1 * m2. */
export function multiply(m1, m2) {
    const [a1, b1, c1, d1, e1, f1] = m1;
    const [a2, b2, c2, d2, e2, f2] = m2;
    return [
        a1 * a2 + c1 * b2,
        b1 * a2 + d1 * b2,
        a1 * c2 + c1 * d2,
        b1 * c2 + d1 * d2,
        a1 * e2 + c1 * f2 + e1,
        b1 * e2 + d1 * f2 + f1,
    ];
}

export function applyMatrix(m, [x, y]) {
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

export function isIdentity(m) {
    return m.every((v, i) => Math.abs(v - IDENTITY[i]) < 1e-12);
}

/**
 * Parse an SVG transform attribute (matrix, translate, scale, rotate, skewX, skewY,
 * in any combination) into one matrix. Unknown or malformed parts are ignored.
 */
export function parseTransform(str) {
    let m = IDENTITY.slice();
    if (!str) return m;
    const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
    let match;
    while ((match = re.exec(str))) {
        const args = (match[2].match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) || []).map(Number);
        let t = null;
        switch (match[1]) {
            case 'matrix':
                if (args.length === 6) t = args;
                break;
            case 'translate':
                if (args.length >= 1) t = [1, 0, 0, 1, args[0], args[1] || 0];
                break;
            case 'scale':
                if (args.length >= 1) t = [args[0], 0, 0, args.length > 1 ? args[1] : args[0], 0, 0];
                break;
            case 'rotate': {
                if (args.length < 1) break;
                const r = (args[0] * Math.PI) / 180;
                const cos = Math.cos(r);
                const sin = Math.sin(r);
                t = [cos, sin, -sin, cos, 0, 0];
                if (args.length >= 3) {
                    const [, cx, cy] = args;
                    t = multiply(multiply([1, 0, 0, 1, cx, cy], t), [1, 0, 0, 1, -cx, -cy]);
                }
                break;
            }
            case 'skewX':
                if (args.length >= 1) t = [1, 0, Math.tan((args[0] * Math.PI) / 180), 1, 0, 0];
                break;
            case 'skewY':
                if (args.length >= 1) t = [1, Math.tan((args[0] * Math.PI) / 180), 0, 1, 0, 0];
                break;
        }
        if (t) m = multiply(m, t);
    }
    return m;
}

// --- Path data tokenising ---

const PARAM_COUNT = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };
const NUMBER_RE = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/y;

/** Split path data into [{ cmd, args }] segments, one per command instance. */
function tokenize(d) {
    const segments = [];
    let i = 0;
    let cmd = null;
    const skip = () => {
        while (i < d.length && /[\s,]/.test(d[i])) i++;
    };
    const readNumber = () => {
        skip();
        NUMBER_RE.lastIndex = i;
        const m = NUMBER_RE.exec(d);
        if (!m) return null;
        i = NUMBER_RE.lastIndex;
        return parseFloat(m[0]);
    };
    const readFlag = () => {
        skip();
        if (d[i] === '0' || d[i] === '1') return Number(d[i++]);
        return null;
    };

    while (true) {
        skip();
        if (i >= d.length) break;
        const ch = d[i];
        if (/[a-zA-Z]/.test(ch)) {
            if (!(ch.toLowerCase() in PARAM_COUNT)) break; // unknown command: stop like browsers do
            cmd = ch;
            i++;
            if (cmd.toLowerCase() === 'z') {
                segments.push({ cmd, args: [] });
                continue;
            }
        } else if (!cmd || cmd.toLowerCase() === 'z') {
            break; // numbers without a command: malformed
        }
        const lower = cmd.toLowerCase();
        const args = [];
        for (let k = 0; k < PARAM_COUNT[lower]; k++) {
            const v = lower === 'a' && (k === 3 || k === 4) ? readFlag() : readNumber();
            if (v === null || Number.isNaN(v)) return segments;
            args.push(v);
        }
        segments.push({ cmd, args });
        // Extra coordinate pairs after a moveto are implicit linetos.
        if (cmd === 'M') cmd = 'L';
        else if (cmd === 'm') cmd = 'l';
    }
    return segments;
}

// --- Flattening ---

const CUBIC_STEPS = 16;
const QUAD_STEPS = 12;

function cubicPoints(p0, p1, p2, p3, out) {
    for (let s = 1; s <= CUBIC_STEPS; s++) {
        const t = s / CUBIC_STEPS;
        const mt = 1 - t;
        out.push([
            mt * mt * mt * p0[0] + 3 * mt * mt * t * p1[0] + 3 * mt * t * t * p2[0] + t * t * t * p3[0],
            mt * mt * mt * p0[1] + 3 * mt * mt * t * p1[1] + 3 * mt * t * t * p2[1] + t * t * t * p3[1],
        ]);
    }
}

function quadPoints(p0, p1, p2, out) {
    for (let s = 1; s <= QUAD_STEPS; s++) {
        const t = s / QUAD_STEPS;
        const mt = 1 - t;
        out.push([
            mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0],
            mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1],
        ]);
    }
}

/** Number of chords for an arc sweep: about 5.6 degrees each, at least 2. */
export function arcSteps(sweep) {
    return Math.min(256, Math.max(2, Math.ceil(Math.abs(sweep) / (Math.PI / 32))));
}

/** SVG elliptical arc (endpoint parameterisation, spec appendix B.2.4) to points. */
function arcPoints(p0, rxIn, ryIn, rotDeg, largeArc, sweep, p1, out) {
    let rx = Math.abs(rxIn);
    let ry = Math.abs(ryIn);
    if (rx === 0 || ry === 0 || (p0[0] === p1[0] && p0[1] === p1[1])) {
        out.push(p1);
        return;
    }
    const phi = (rotDeg * Math.PI) / 180;
    const cos = Math.cos(phi);
    const sin = Math.sin(phi);
    const dx = (p0[0] - p1[0]) / 2;
    const dy = (p0[1] - p1[1]) / 2;
    const x1p = cos * dx + sin * dy;
    const y1p = -sin * dx + cos * dy;
    const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
    if (lambda > 1) {
        const s = Math.sqrt(lambda);
        rx *= s;
        ry *= s;
    }
    const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
    const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
    let coef = Math.sqrt(Math.max(0, num / den));
    if (largeArc === sweep) coef = -coef;
    const cxp = (coef * rx * y1p) / ry;
    const cyp = (-coef * ry * x1p) / rx;
    const cx = cos * cxp - sin * cyp + (p0[0] + p1[0]) / 2;
    const cy = sin * cxp + cos * cyp + (p0[1] + p1[1]) / 2;
    const angle = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    const theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
    let delta = angle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
    if (!sweep && delta > 0) delta -= 2 * Math.PI;
    else if (sweep && delta < 0) delta += 2 * Math.PI;
    const n = arcSteps(delta);
    for (let s = 1; s < n; s++) {
        const t = theta1 + (delta * s) / n;
        const ex = rx * Math.cos(t);
        const ey = ry * Math.sin(t);
        out.push([cos * ex - sin * ey + cx, sin * ex + cos * ey + cy]);
    }
    out.push(p1);
}

/**
 * Flatten SVG path data into subpaths: [{ points: [[x, y], ...], closed }].
 * An optional matrix is applied to every output point. Subpaths with fewer than
 * two points are dropped.
 */
export function flattenPathData(d, matrix = null) {
    const subpaths = [];
    if (!d) return subpaths;
    let cur = [0, 0];
    let start = [0, 0];
    let points = null;
    let lastCtrl = null; // reflected control point for S / T
    let lastCmd = '';

    const finish = (closed) => {
        if (points && points.length >= 2) subpaths.push({ points, closed });
        points = null;
    };
    const ensure = () => {
        if (!points) points = [cur.slice()];
    };

    for (const { cmd, args } of tokenize(d)) {
        const rel = cmd === cmd.toLowerCase();
        const lower = cmd.toLowerCase();
        const abs = (x, y) => (rel ? [cur[0] + x, cur[1] + y] : [x, y]);
        switch (lower) {
            case 'm': {
                finish(false);
                cur = abs(args[0], args[1]);
                start = cur.slice();
                points = [cur.slice()];
                lastCtrl = null;
                break;
            }
            case 'l': {
                ensure();
                cur = abs(args[0], args[1]);
                points.push(cur.slice());
                lastCtrl = null;
                break;
            }
            case 'h': {
                ensure();
                cur = [rel ? cur[0] + args[0] : args[0], cur[1]];
                points.push(cur.slice());
                lastCtrl = null;
                break;
            }
            case 'v': {
                ensure();
                cur = [cur[0], rel ? cur[1] + args[0] : args[0]];
                points.push(cur.slice());
                lastCtrl = null;
                break;
            }
            case 'c': {
                ensure();
                const c1 = abs(args[0], args[1]);
                const c2 = abs(args[2], args[3]);
                const end = abs(args[4], args[5]);
                cubicPoints(cur, c1, c2, end, points);
                lastCtrl = c2;
                cur = end;
                break;
            }
            case 's': {
                ensure();
                const c1 = lastCtrl && 'cs'.includes(lastCmd) ? [2 * cur[0] - lastCtrl[0], 2 * cur[1] - lastCtrl[1]] : cur.slice();
                const c2 = abs(args[0], args[1]);
                const end = abs(args[2], args[3]);
                cubicPoints(cur, c1, c2, end, points);
                lastCtrl = c2;
                cur = end;
                break;
            }
            case 'q': {
                ensure();
                const c = abs(args[0], args[1]);
                const end = abs(args[2], args[3]);
                quadPoints(cur, c, end, points);
                lastCtrl = c;
                cur = end;
                break;
            }
            case 't': {
                ensure();
                const c = lastCtrl && 'qt'.includes(lastCmd) ? [2 * cur[0] - lastCtrl[0], 2 * cur[1] - lastCtrl[1]] : cur.slice();
                const end = abs(args[0], args[1]);
                quadPoints(cur, c, end, points);
                lastCtrl = c;
                cur = end;
                break;
            }
            case 'a': {
                ensure();
                const end = abs(args[5], args[6]);
                arcPoints(cur, args[0], args[1], args[2], args[3], args[4], end, points);
                cur = end;
                lastCtrl = null;
                break;
            }
            case 'z': {
                if (points) {
                    finish(true);
                }
                cur = start.slice();
                lastCtrl = null;
                break;
            }
        }
        lastCmd = lower;
    }
    finish(false);

    if (matrix && !isIdentity(matrix)) {
        for (const sp of subpaths) sp.points = sp.points.map(p => applyMatrix(matrix, p));
    }
    return subpaths;
}

/** Serialise flattened subpaths back to absolute M/L/Z path data. */
export function subpathsToPathData(subpaths, decimals = 4) {
    const f = (n) => Number(n.toFixed(decimals)).toString();
    return subpaths.map(({ points, closed }) =>
        'M' + points.map(([x, y]) => f(x) + ',' + f(y)).join(' L') + (closed ? ' Z' : ''),
    ).join(' ');
}
