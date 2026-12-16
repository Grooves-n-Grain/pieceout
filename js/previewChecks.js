/**
 * Thin-feature check for the Preview tab (browser only): rasterises the
 * evenodd material path and runs the same morphological check as the Trace
 * tab (trace/thin.js), then maps the boxes back to drawing coordinates.
 */

import { findThinFeatures } from './trace/thin.js';
import { rasterPlan } from './cutChecks.js';

/**
 * @param {string} d  evenodd material path data (renderer getCutGeometry().d)
 * @param {{x, y, width, height}} bounds  drawing bounds, drawing units
 * @param {number} kerfUnits  kerf in drawing units
 * @returns {{spots: Array<{bbox: {x0, y0, x1, y1}}>, coarse: boolean}}
 */
export function findThinSpots(d, bounds, kerfUnits) {
    if (!d || !(kerfUnits > 0)) return { spots: [], coarse: false };
    const plan = rasterPlan(bounds, kerfUnits);
    if (plan.coarse) return { spots: [], coarse: true };

    // A margin of empty pixels so material at the drawing's edge has an edge to measure against.
    const pad = Math.ceil(plan.kerfPx) + 2;
    const W = plan.width + pad * 2;
    const H = plan.height + pad * 2;
    const canvas = typeof OffscreenCanvas === 'function'
        ? new OffscreenCanvas(W, H)
        : Object.assign(document.createElement('canvas'), { width: W, height: H });
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.setTransform(plan.scale, 0, 0, plan.scale, pad - bounds.x * plan.scale, pad - bounds.y * plan.scale);
    ctx.fillStyle = '#000';
    ctx.fill(new Path2D(d), 'evenodd');

    const rgba = ctx.getImageData(0, 0, W, H).data;
    const data = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) data[i] = rgba[i * 4 + 3] >= 128 ? 1 : 0;

    const spots = findThinFeatures({ width: W, height: H, data }, plan.kerfPx).map(({ bbox }) => ({
        bbox: {
            x0: bounds.x + (bbox.x0 - pad) / plan.scale,
            y0: bounds.y + (bbox.y0 - pad) / plan.scale,
            x1: bounds.x + (bbox.x1 + 1 - pad) / plan.scale,
            y1: bounds.y + (bbox.y1 + 1 - pad) / plan.scale,
        },
    }));
    return { spots, coarse: false };
}
