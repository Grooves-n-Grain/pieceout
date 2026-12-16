/**
 * DXF to layered SVG for the Preview tab. Pure, DOM-free.
 *
 * Output follows the same conventions as PieceOut's own SVGs: 1 unit = 1 mm,
 * one <g> per DXF layer (id and inkscape:label = the layer name), so the
 * existing layer tagger, preview and PNG export work unchanged. DXF is Y-up
 * and SVG is Y-down, so Y is flipped; the viewBox is the drawing's extents.
 */

import { parseDXF } from './dxfParser.js';
import { entitiesToShapes } from './dxfGeometry.js';

/** $INSUNITS code to millimetres per drawing unit. */
const UNIT_SCALE = {
    1: { mm: 25.4, name: 'inches' },
    2: { mm: 304.8, name: 'feet' },
    4: { mm: 1, name: 'millimetres' },
    5: { mm: 10, name: 'centimetres' },
    6: { mm: 1000, name: 'metres' },
    8: { mm: 0.0000254, name: 'microinches' },
    9: { mm: 0.0254, name: 'mils' },
    10: { mm: 914.4, name: 'yards' },
};

/** AutoCAD colour index 1-6 to stroke colours; everything else gets neutral grey. */
const ACI = { 1: '#ff4d4d', 2: '#ffd84d', 3: '#4dd968', 4: '#4dd9d9', 5: '#4d7dff', 6: '#e04dff' };
const NEUTRAL = '#9a9a9a';
const aciColor = (n) => ACI[n] || NEUTRAL;

const fmt = (n) => {
    const s = n.toFixed(4).replace(/\.?0+$/, '');
    return s === '-0' ? '0' : s;
};

function escapeXml(s) {
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function pathData(polylines, scale) {
    return polylines
        .map(({ points, closed }) =>
            'M' + points.map(([x, y]) => fmt(x * scale) + ',' + fmt(-y * scale)).join(' L') + (closed ? ' Z' : ''),
        )
        .join(' ');
}

/**
 * Convert ASCII DXF text to an SVG string.
 * @returns {{ svg: string, units: string, shapeCount: number, layerCount: number, warnings: string[] }}
 * @throws {DXFError} for binary, malformed or empty files
 */
export function dxfToSVG(text) {
    const dxf = parseDXF(text);
    const warnings = [];

    const unitCode = Number(dxf.header.$INSUNITS);
    let unit = UNIT_SCALE[unitCode];
    if (!unit) {
        unit = { mm: 1, name: 'millimetres' };
        warnings.push('The file does not say what units it uses, so millimetres were assumed. Check the size before cutting.');
    }

    const { shapes, skipped, notes } = entitiesToShapes(dxf.entities, dxf.blocks);
    if (shapes.length === 0) {
        const what = skipped.size ? ` (only ${[...skipped.keys()].join(', ')})` : '';
        throw new Error(`No cut geometry found in this DXF${what}. PieceOut reads lines, polylines, arcs, circles, ellipses and splines.`);
    }
    if (skipped.size) {
        const list = [...skipped].map(([type, n]) => `${n} ${type}`).join(', ');
        warnings.push(`Skipped items PieceOut can't preview: ${list}.`);
    }
    warnings.push(...notes.values());

    // Extents in output (mm, Y-down) coordinates.
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of shapes) {
        for (const pl of s.polylines) {
            for (const [x, y] of pl.points) {
                const sx = x * unit.mm;
                const sy = -y * unit.mm;
                if (sx < x0) x0 = sx;
                if (sx > x1) x1 = sx;
                if (sy < y0) y0 = sy;
                if (sy > y1) y1 = sy;
            }
        }
    }
    const w = Math.max(x1 - x0, 1e-6);
    const h = Math.max(y1 - y0, 1e-6);

    // Layers in table order first, then any that only appear on entities.
    const order = [...dxf.layers.keys()];
    const byLayer = new Map();
    for (const s of shapes) {
        if (!byLayer.has(s.layer)) byLayer.set(s.layer, []);
        byLayer.get(s.layer).push(s);
    }
    const names = [...order.filter(n => byLayer.has(n)), ...[...byLayer.keys()].filter(n => !order.includes(n))];

    const groups = names.map((name) => {
        const layerColor = aciColor(dxf.layers.get(name)?.color ?? 7);
        const paths = byLayer.get(name).map((s) => {
            const own = s.color > 0 && s.color < 256 ? ` stroke="${aciColor(s.color)}"` : '';
            return `    <path d="${pathData(s.polylines, unit.mm)}"${own} vector-effect="non-scaling-stroke"/>`;
        });
        const id = escapeXml(name);
        return `  <g id="${id}" inkscape:label="${id}" inkscape:groupmode="layer" fill="none" stroke="${layerColor}" stroke-width="1">\n${paths.join('\n')}\n  </g>`;
    });

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" width="${fmt(w)}mm" height="${fmt(h)}mm" viewBox="${fmt(x0)} ${fmt(y0)} ${fmt(w)} ${fmt(h)}">\n${groups.join('\n')}\n</svg>\n`;

    return { svg, units: unit.name, shapeCount: shapes.length, layerCount: names.length, warnings };
}
