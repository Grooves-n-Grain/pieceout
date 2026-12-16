/**
 * Decides what the Preview tab should treat as material. Pure, DOM-free.
 *
 * A cut file can mean two different things:
 *   - "parts": the outermost cut lines are the edges of the pieces you keep
 *     (a Vectric part with its profile, a Layout sheet of nested parts).
 *   - "sheet": the cuts are holes in a panel and no outline cut is drawn
 *     (laser panel art, an inscription, a Trace export without its outline).
 * Both render with an evenodd mask; "sheet" adds the stock rectangle as the
 * outermost boundary. The file itself can't say which one it is, so Auto
 * guesses from the contour nesting and the user can override it.
 */

export const StockMode = {
    AUTO: 'auto',
    PARTS: 'parts',
    SHEET: 'sheet',
};

/** Top-level contours smaller than this share of the stock read as holes, not parts. */
export const SMALL_PART_SHARE = 0.01;
/** More top-level contours than this reads as panel art, not a nest of parts. */
export const MAX_PARTS = 50;

export function bbox(points) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of points) {
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
    }
    return { x0, y0, x1, y1 };
}

export function polygonArea(points) {
    let sum = 0;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
        sum += (points[j][0] + points[i][0]) * (points[j][1] - points[i][1]);
    }
    return Math.abs(sum) / 2;
}

/** Ray-casting point-in-polygon (the polygon is implicitly closed). */
export function pointInPolygon([px, py], points) {
    let inside = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
        const [xi, yi] = points[i];
        const [xj, yj] = points[j];
        if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
}

function boxContains(outer, inner) {
    return outer.x0 <= inner.x0 && outer.y0 <= inner.y0 && outer.x1 >= inner.x1 && outer.y1 >= inner.y1;
}

/**
 * Nesting of every contour: depth (how many other contours contain it) and
 * parent (the innermost containing contour's index, or -1). Containment is
 * tested with one vertex of the inner contour, which is exact for cut files
 * (cut lines do not cross each other).
 */
export function nestingTree(contours) {
    const boxes = contours.map(c => bbox(c.points));
    const containers = contours.map((c, i) => {
        const found = [];
        for (let j = 0; j < contours.length; j++) {
            if (j === i || !boxContains(boxes[j], boxes[i])) continue;
            if (pointInPolygon(c.points[0], contours[j].points)) found.push(j);
        }
        return found;
    });
    const depths = containers.map(found => found.length);
    // The innermost container is the deepest one.
    const parents = containers.map(found =>
        found.reduce((best, j) => (best === -1 || depths[j] > depths[best] ? j : best), -1));
    return { depths, parents, boxes };
}

export function nestingDepths(contours) {
    return nestingTree(contours).depths;
}

/**
 * Pick the stock mode for a set of cut contours.
 *
 * @param {Array<{points: number[][]}>} contours  flattened cut subpaths, doc coordinates
 * @param {{width: number, height: number}} stock the stock rectangle (the document bounds)
 * @param {object} [opts]
 * @param {string} [opts.setting]  StockMode chosen by the user (default AUTO)
 * @param {string} [opts.hint]     PARTS or SHEET from whoever produced the file; used by
 *                                 Auto only when the geometry itself is ambiguous
 * @returns {{mode: string, auto: boolean, reason: string}}
 */
export function chooseStockMode(contours, stock, { setting = StockMode.AUTO, hint = null } = {}) {
    if (setting === StockMode.PARTS || setting === StockMode.SHEET) {
        return { mode: setting, auto: false, reason: 'manual' };
    }
    const usable = contours.filter(c => c.points.length >= 3 && polygonArea(c.points) > 0);
    if (usable.length === 0) {
        return { mode: StockMode.SHEET, auto: true, reason: 'no-cuts' };
    }
    const depths = nestingDepths(usable);
    const top = usable.filter((_, i) => depths[i] === 0);
    if (top.length === 1) {
        return { mode: StockMode.PARTS, auto: true, reason: 'outline' };
    }
    if (hint === StockMode.PARTS || hint === StockMode.SHEET) {
        return { mode: hint, auto: true, reason: 'hint' };
    }
    const stockArea = stock.width * stock.height;
    const smallest = Math.min(...top.map(c => polygonArea(c.points)));
    if (top.length > MAX_PARTS || !(stockArea > 0) || smallest < stockArea * SMALL_PART_SHARE) {
        return { mode: StockMode.SHEET, auto: true, reason: 'holes' };
    }
    return { mode: StockMode.PARTS, auto: true, reason: 'parts' };
}
