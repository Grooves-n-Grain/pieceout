/**
 * Cut checks for the Preview tab: islands (material that falls out) and the
 * raster sizing for thin-feature detection. Pure, DOM-free.
 *
 * Islands come straight from the vector geometry: with evenodd material, a
 * contour bounds material when its nesting depth has the material parity
 * (even in "parts" mode, odd in "sheet" mode, where the stock itself is the
 * outermost material). Material bounded by a contour that sits inside a hole
 * is not attached to anything, so it drops out when the holes are cut. In
 * "parts" mode the top-level contours are the pieces themselves, not islands.
 */

import { nestingTree, polygonArea, StockMode } from './cutAnalysis.js';

/**
 * @param {Array<{points: number[][]}>} contours  flattened cut contours (drawing units)
 * @param {string} mode  StockMode.PARTS or StockMode.SHEET, as used for the preview
 * @returns {Array<{bbox: {x0, y0, x1, y1}, area: number}>} largest first; area is
 *          the island's material (its outline minus the holes cut in it)
 */
export function findLooseIslands(contours, mode) {
    const usable = contours.filter(c => c.points.length >= 3 && polygonArea(c.points) > 0);
    const { depths, parents, boxes } = nestingTree(usable);
    const areas = usable.map(c => polygonArea(c.points));
    const holeArea = new Array(usable.length).fill(0);
    parents.forEach((p, i) => { if (p !== -1) holeArea[p] += areas[i]; });

    const materialParity = mode === StockMode.SHEET ? 1 : 0;
    const islands = [];
    usable.forEach((_, i) => {
        if (depths[i] % 2 !== materialParity) return;
        if (mode !== StockMode.SHEET && depths[i] === 0) return; // a piece, not an island
        islands.push({ bbox: boxes[i], area: Math.max(0, areas[i] - holeArea[i]) });
    });
    return islands.sort((a, b) => b.area - a.area);
}

/**
 * Millimetres per drawing unit, from the root <svg> width attribute and the
 * viewBox width. Unitless and px widths are CSS pixels (96 per inch); with no
 * usable width the drawing is taken to be in millimetres, as Vectric, Layout,
 * Trace and the DXF importer all write.
 */
export function mmPerUnit(widthAttr, viewBoxWidth) {
    const m = /^\s*([\d.]+(?:e[-+]?\d+)?)\s*(mm|cm|in|pt|pc|px|q)?\s*$/i.exec(widthAttr || '');
    const width = m ? parseFloat(m[1]) : NaN;
    if (!(width > 0) || !(viewBoxWidth > 0)) return 1;
    const perUnit = { mm: 1, cm: 10, in: 25.4, pt: 25.4 / 72, pc: 25.4 / 6, px: 25.4 / 96, q: 0.25 };
    return (width * perUnit[(m[2] || 'px').toLowerCase()]) / viewBoxWidth;
}

/** Pixels the thin-feature check would like across one kerf, and the most it may use. */
export const TARGET_KERF_PX = 4;
// About 25 px/mm over a 75 x 180 mm laser panel: enough for a 0.1 mm kerf (2.5 px).
export const MAX_RASTER_PIXELS = 8_000_000;

/**
 * Raster resolution for the thin-feature check.
 * @param {{width: number, height: number}} bounds  stock bounds, drawing units
 * @param {number} kerfUnits  kerf in drawing units
 * @returns {{scale: number, width: number, height: number, kerfPx: number, coarse: boolean}}
 *          scale is pixels per drawing unit; coarse means the pixel cap kept the kerf
 *          under 2 px, too few to judge (the check then reports nothing).
 */
export function rasterPlan(bounds, kerfUnits, maxPixels = MAX_RASTER_PIXELS) {
    const area = bounds.width * bounds.height;
    const wanted = TARGET_KERF_PX / kerfUnits;
    const capped = Math.sqrt(maxPixels / area);
    const scale = Math.min(wanted, capped);
    const kerfPx = kerfUnits * scale;
    return {
        scale,
        width: Math.max(1, Math.ceil(bounds.width * scale)),
        height: Math.max(1, Math.ceil(bounds.height * scale)),
        kerfPx,
        coarse: kerfPx < 2,
    };
}
