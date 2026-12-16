/**
 * Renderer - handles switching between wireframe and filled preview modes
 *
 * Preview uses SVG masks to "punch holes" in material:
 * - A <mask> is created with a white rect (fully opaque = material visible)
 * - Cut-through paths are cloned into the mask with black fill (transparent = hole)
 * - The mask is applied to the wood-colored material rectangle
 * - This correctly handles overlapping paths, z-ordering, etc.
 */

import { LayerType } from './layerTagger.js';
import { StockMode, chooseStockMode } from './cutAnalysis.js';
import {
    flattenPathData, parseTransform, multiply, isIdentity, subpathsToPathData,
} from './geometry/pathData.js';

let currentMode = 'wireframe';
let materialColor = '#C4A265';

// Preview elements we create/manage
let previewGroup = null;  // <g> containing the material rect with mask
let maskEl = null;
let defsEl = null;
let docBounds = null;     // the loaded drawing's viewBox, see getDocBounds
let hiddenStrays = [];    // top-level non-layer elements hidden while previewing

/**
 * Store original styles for all paths so we can restore wireframe mode.
 */
const originalStyles = new WeakMap();

function saveOriginalStyle(el) {
    if (!originalStyles.has(el)) {
        originalStyles.set(el, {
            fill: el.getAttribute('fill'),
            stroke: el.getAttribute('stroke'),
            strokeWidth: el.getAttribute('stroke-width'),
            display: el.style.display,
            fillStyle: el.style.fill,
            strokeStyle: el.style.stroke,
        });
    }
}

/**
 * Inject the SVG into the viewport canvas.
 */
export function injectSVG(parsedSVG, canvasEl) {
    // Clear existing content
    canvasEl.innerHTML = '';
    previewGroup = null;
    maskEl = null;
    defsEl = null;

    const svgEl = parsedSVG.svgElement;

    // Copy viewBox only; width/height come from CSS so the canvas fills its
    // container instead of being pinned to the source SVG's physical size.
    const vb = parsedSVG.viewBox;
    if (vb) {
        canvasEl.setAttribute('viewBox', vb);
    } else if (parsedSVG.width && parsedSVG.height) {
        canvasEl.setAttribute('viewBox', `0 0 ${parsedSVG.width} ${parsedSVG.height}`);
    }
    docBounds = parseViewBox(canvasEl.getAttribute('viewBox'));
    hiddenStrays = [];
    canvasEl.removeAttribute('width');
    canvasEl.removeAttribute('height');

    // Import all children from the parsed SVG into our canvas
    const imported = document.importNode(svgEl, true);

    // Move all children from the imported SVG to our canvas
    while (imported.firstChild) {
        canvasEl.appendChild(imported.firstChild);
    }

    // Copy over any namespace attributes (inkscape, etc.), but never width/height:
    // CSS drives layout and viewBox drives export.
    for (const attr of svgEl.attributes) {
        if (attr.name === 'xmlns' || attr.name === 'width' || attr.name === 'height') continue;
        if (!canvasEl.hasAttribute(attr.name)) {
            canvasEl.setAttribute(attr.name, attr.value);
        }
    }

    // Save original styles for all path elements
    const allPaths = canvasEl.querySelectorAll('path, polygon, polyline, rect, circle, ellipse, line');
    allPaths.forEach(saveOriginalStyle);
}

/**
 * Set the material color for preview mode.
 */
export function setMaterialColor(color) {
    materialColor = color;
    // Update the material rect fill if in preview mode
    if (currentMode === 'preview' && previewGroup) {
        const matRect = previewGroup.querySelector('.pieceout-material');
        if (matRect) matRect.setAttribute('fill', materialColor);
    }
}

/**
 * Get the current rendering mode.
 */
export function getMode() {
    return currentMode;
}

/**
 * Switch to wireframe mode - restore original SVG styles, remove preview elements.
 */
export function showWireframe(canvasEl, layerState) {
    currentMode = 'wireframe';

    // Remove preview elements
    if (previewGroup && previewGroup.parentNode) {
        previewGroup.parentNode.removeChild(previewGroup);
    }
    if (defsEl && defsEl.parentNode) {
        defsEl.parentNode.removeChild(defsEl);
    }
    previewGroup = null;
    maskEl = null;
    defsEl = null;
    hiddenStrays.forEach(({ el, display }) => { el.style.display = display; });
    hiddenStrays = [];

    // Restore original styles and visibility for all layers
    layerState.forEach(layer => {
        const group = findLayerGroup(canvasEl, layer);
        if (!group) return;

        group.style.display = '';
        const paths = group.querySelectorAll('path, polygon, polyline, rect, circle, ellipse, line');
        paths.forEach(el => {
            const orig = originalStyles.get(el);
            if (orig) {
                el.setAttribute('fill', orig.fill || 'none');
                el.setAttribute('stroke', orig.stroke || '');
                if (orig.strokeWidth) el.setAttribute('stroke-width', orig.strokeWidth);
                el.style.display = orig.display || '';
                el.style.fill = orig.fillStyle || '';
                el.style.stroke = orig.strokeStyle || '';
            }
        });
    });
}

/**
 * Everything the preview and the cut checks need about the CUT layers, in
 * drawing coordinates: the evenodd material path (with the stock rectangle
 * prepended in "sheet" mode), the flattened contours, the stock decision and
 * the drawing bounds.
 *
 * "parts" means the outermost cut lines are the pieces, "sheet" means the cuts are holes in
 * the stock (the drawing bounds); see cutAnalysis.js.
 *
 * @param {{setting?: string, hint?: string|null}} [stockOpts] user setting and producer hint
 */
export function getCutGeometry(canvasEl, layerState, { setting = StockMode.AUTO, hint = null } = {}) {
    const bounds = getDocBounds(canvasEl);
    let d = '';
    const contours = [];
    forEachLayerShape(canvasEl, layerState, LayerType.CUT, (el) => {
        const geom = elementGeometry(el, canvasEl);
        if (geom.d) d += ' ' + geom.d;
        contours.push(...geom.contours);
    });
    const stock = chooseStockMode(contours, bounds, { setting, hint });
    if (stock.mode === StockMode.SHEET) {
        const { x, y, width, height } = bounds;
        d = `M${x},${y} H${x + width} V${y + height} H${x} Z` + d;
    }
    return { d: d.trim(), contours, stock, bounds };
}

/**
 * Switch to preview mode using SVG mask + evenodd compound path.
 *
 * The key insight: cut paths are nested (outer border contains inner cutouts).
 * Using fill-rule="evenodd" on a compound path in the mask:
 *   - Outside all paths = black (no material - this is stock waste)
 *   - Inside outer border only = white (material visible - the piece)
 *   - Inside outer border AND an inner cutout = black (hole)
 *
 * In "sheet" stock mode the stock rectangle is prepended as the outermost
 * boundary, so files with only holes (no outline cut) still show material.
 * This naturally handles any nesting depth.
 *
 * @param {{setting?: string, hint?: string|null}} [stockOpts] see getCutGeometry
 * @param {object} [geometry] a getCutGeometry() result for these same tags, to skip recomputing it
 * @returns {{mode: string, auto: boolean, reason: string}} the stock decision used
 */
export function showPreview(canvasEl, layerState, bgColor, stockOpts = {}, geometry = null) {
    currentMode = 'preview';

    // Clean up any previous preview elements
    if (previewGroup && previewGroup.parentNode) {
        previewGroup.parentNode.removeChild(previewGroup);
    }
    if (defsEl && defsEl.parentNode) {
        defsEl.parentNode.removeChild(defsEl);
    }

    const ns = 'http://www.w3.org/2000/svg';
    const { d: compoundD, stock, bounds } = geometry || getCutGeometry(canvasEl, layerState, stockOpts);

    // --- Build the mask ---
    defsEl = document.createElementNS(ns, 'defs');
    maskEl = document.createElementNS(ns, 'mask');
    maskEl.setAttribute('id', 'pieceout-cut-mask');
    maskEl.setAttribute('maskUnits', 'userSpaceOnUse');
    // Use oversized mask bounds so panning never clips the masked content
    const pad = Math.max(bounds.width, bounds.height) * 10;
    maskEl.setAttribute('x', bounds.x - pad);
    maskEl.setAttribute('y', bounds.y - pad);
    maskEl.setAttribute('width', bounds.width + pad * 2);
    maskEl.setAttribute('height', bounds.height + pad * 2);

    // Black background = no material by default (outside the piece)
    const maskBg = document.createElementNS(ns, 'rect');
    maskBg.setAttribute('x', bounds.x - pad);
    maskBg.setAttribute('y', bounds.y - pad);
    maskBg.setAttribute('width', bounds.width + pad * 2);
    maskBg.setAttribute('height', bounds.height + pad * 2);
    maskBg.setAttribute('fill', 'black');
    maskEl.appendChild(maskBg);

    // Compound path with evenodd: toggles between white/black at each boundary
    if (compoundD.trim()) {
        const compoundPath = document.createElementNS(ns, 'path');
        compoundPath.setAttribute('d', compoundD.trim());
        compoundPath.setAttribute('fill', 'white');
        compoundPath.setAttribute('fill-rule', 'evenodd');
        compoundPath.setAttribute('stroke', 'none');
        maskEl.appendChild(compoundPath);
    }

    defsEl.appendChild(maskEl);
    canvasEl.insertBefore(defsEl, canvasEl.firstChild);

    // --- Build the masked material rectangle ---
    previewGroup = document.createElementNS(ns, 'g');
    previewGroup.setAttribute('id', 'pieceout-preview');

    const matRect = document.createElementNS(ns, 'rect');
    matRect.classList.add('pieceout-material');
    matRect.setAttribute('x', bounds.x - pad);
    matRect.setAttribute('y', bounds.y - pad);
    matRect.setAttribute('width', bounds.width + pad * 2);
    matRect.setAttribute('height', bounds.height + pad * 2);
    matRect.setAttribute('fill', materialColor);
    matRect.setAttribute('mask', 'url(#pieceout-cut-mask)');

    previewGroup.appendChild(matRect);

    // Add pocket layers as darker marks on top of material: closed shapes are filled
    // (a pocketed area), open lines are drawn as lines (an engraved stroke). Filling an
    // open line would close it with a chord and shade a region nobody cuts.
    const pocketColor = darkenColor(materialColor, 0.3);
    forEachLayerShape(canvasEl, layerState, LayerType.POCKET, (el) => {
        const clone = el.cloneNode(true);
        const open = !elementGeometry(el, canvasEl).contours.some(isClosedContour);
        clone.setAttribute('fill', open ? 'none' : pocketColor);
        clone.setAttribute('stroke', open ? pocketColor : 'none');
        clone.style.fill = open ? 'none' : pocketColor;
        clone.style.stroke = open ? pocketColor : 'none';
        if (open) {
            clone.setAttribute('stroke-width', '1.5');
            clone.setAttribute('vector-effect', 'non-scaling-stroke');
        }

        // The clone sits directly in previewGroup, so it needs its ancestors' transforms
        // folded into its own (the matrix already includes the element's own transform).
        const m = elementMatrix(el, canvasEl);
        if (isIdentity(m)) clone.removeAttribute('transform');
        else clone.setAttribute('transform', `matrix(${m.join(' ')})`);

        previewGroup.appendChild(clone);
    });

    // Insert preview group after defs
    canvasEl.insertBefore(previewGroup, defsEl.nextSibling);

    // Hide all original layer groups
    layerState.forEach(layer => {
        const group = findLayerGroup(canvasEl, layer);
        if (group && group !== canvasEl) {
            group.style.display = 'none';
        }
    });

    // Hide everything else drawn at the top level too (a background rect, stray shapes
    // outside any layer): the preview is only what the layers say gets cut. In a flat SVG
    // these are the layer's own shapes, which the mask and pocket clones already show.
    hiddenStrays.forEach(({ el, display }) => { el.style.display = display; });
    hiddenStrays = [];
    for (const el of canvasEl.children) {
        if (el === defsEl || el === previewGroup || el.tagName.toLowerCase() === 'g' || el.tagName.toLowerCase() === 'defs') continue;
        hiddenStrays.push({ el, display: el.style.display });
        el.style.display = 'none';
    }

    return stock;
}


const CHECK_COLORS = { island: '#e5484d', thin: '#f2c94c' };

/**
 * Draw (or clear, with null) the cut-check boxes on top of everything else.
 * Boxes are padded so a tiny feature still gets a visible, clickable mark.
 *
 * @param {{islands: Array<{bbox}>, thin: Array<{bbox}>}|null} checks  drawing coordinates
 * @param {{kind: string, index: number}|null} [selected]  the row picked in the sidebar
 */
export function drawCheckMarkers(canvasEl, checks, selected = null) {
    canvasEl.querySelector('#pieceout-checks')?.remove();
    if (!checks) return;
    const ns = 'http://www.w3.org/2000/svg';
    const group = document.createElementNS(ns, 'g');
    group.setAttribute('id', 'pieceout-checks');
    group.setAttribute('fill', 'none');
    group.setAttribute('pointer-events', 'none');
    const bounds = getDocBounds(canvasEl);
    const minPad = Math.max(bounds.width, bounds.height) * 0.004;
    const add = (kind, items) => items.forEach(({ bbox }, index) => {
        const pad = Math.max(minPad, 0.15 * Math.max(bbox.x1 - bbox.x0, bbox.y1 - bbox.y0));
        const rect = document.createElementNS(ns, 'rect');
        rect.setAttribute('x', bbox.x0 - pad);
        rect.setAttribute('y', bbox.y0 - pad);
        rect.setAttribute('width', bbox.x1 - bbox.x0 + pad * 2);
        rect.setAttribute('height', bbox.y1 - bbox.y0 + pad * 2);
        rect.setAttribute('stroke', CHECK_COLORS[kind]);
        const isSelected = selected && selected.kind === kind && selected.index === index;
        rect.setAttribute('stroke-width', isSelected ? '3' : '1.5');
        rect.setAttribute('vector-effect', 'non-scaling-stroke');
        group.appendChild(rect);
    });
    add('thin', checks.thin);
    add('island', checks.islands);
    canvasEl.appendChild(group);
}

const SHAPE_SELECTOR = 'path, polygon, polyline, rect, circle, ellipse, line';

/** Call fn for every shape element in the layers tagged `type`. */
function forEachLayerShape(canvasEl, layerState, type, fn) {
    layerState.forEach(layer => {
        if (layer.type !== type) return;
        const group = findLayerGroup(canvasEl, layer);
        if (!group) return;
        group.querySelectorAll(SHAPE_SELECTOR).forEach(el => {
            // In the flat (no layer groups) case the canvas holds our own preview elements too.
            if (el.closest('#pieceout-preview, #pieceout-checks, defs')) return;
            fn(el);
        });
    });
}

/**
 * Path data for the mask plus flattened contours for analysis, both in canvas
 * coordinates. Untransformed elements keep their exact (curved) path data;
 * transformed ones use the flattened polylines with the transform applied.
 */
function elementGeometry(el, canvasEl) {
    const raw = elementToPathData(el);
    if (!raw) return { d: null, contours: lineContours(el, canvasEl) };
    const m = elementMatrix(el, canvasEl);
    if (isIdentity(m)) {
        return { d: raw, contours: flattenPathData(raw) };
    }
    const contours = flattenPathData(raw, m);
    return { d: subpathsToPathData(contours), contours };
}

/** Closed with Z, or ending where it started (many exporters skip the Z). */
function isClosedContour({ points, closed }) {
    if (closed) return true;
    const [x0, y0] = points[0];
    const [x1, y1] = points[points.length - 1];
    return points.length > 2 && Math.abs(x0 - x1) < 1e-6 && Math.abs(y0 - y1) < 1e-6;
}

/** A <line> has no area, but pockets still need to know it is an open stroke. */
function lineContours(el, canvasEl) {
    if (el.tagName.toLowerCase() !== 'line') return [];
    const n = (a) => parseFloat(el.getAttribute(a)) || 0;
    const d = `M${n('x1')},${n('y1')} L${n('x2')},${n('y2')}`;
    return flattenPathData(d, elementMatrix(el, canvasEl));
}

/** The element's full transform up to (not including) stopAt, own transform last. */
function elementMatrix(el, stopAt) {
    const chain = [];
    for (let node = el; node && node !== stopAt; node = node.parentElement) {
        const t = node.getAttribute && node.getAttribute('transform');
        if (t) chain.unshift(t);
    }
    return chain.reduce((m, t) => multiply(m, parseTransform(t)), [1, 0, 0, 1, 0, 0]);
}

// --- Shape to path data converters ---

/**
 * Convert any SVG shape element to an untransformed path 'd' string.
 * Lines have no area and return null.
 */
function elementToPathData(el) {
    switch (el.tagName.toLowerCase()) {
        case 'path': return el.getAttribute('d');
        case 'rect': return rectToPath(el);
        case 'circle': return circleToPath(el);
        case 'ellipse': return ellipseToPath(el);
        case 'polygon': return polygonToPath(el);
        case 'polyline': return polylineToPath(el);
        default: return null;
    }
}

function rectToPath(el) {
    const x = parseFloat(el.getAttribute('x')) || 0;
    const y = parseFloat(el.getAttribute('y')) || 0;
    const w = parseFloat(el.getAttribute('width')) || 0;
    const h = parseFloat(el.getAttribute('height')) || 0;
    const rx = parseFloat(el.getAttribute('rx')) || 0;
    const ry = parseFloat(el.getAttribute('ry')) || rx;

    if (w === 0 || h === 0) return null;

    if (rx === 0 && ry === 0) {
        return `M${x},${y} H${x + w} V${y + h} H${x} Z`;
    }

    // Rounded rect
    const r = Math.min(rx, w / 2);
    const rv = Math.min(ry, h / 2);
    return `M${x + r},${y} H${x + w - r} A${r},${rv} 0 0 1 ${x + w},${y + rv} V${y + h - rv} A${r},${rv} 0 0 1 ${x + w - r},${y + h} H${x + r} A${r},${rv} 0 0 1 ${x},${y + h - rv} V${y + rv} A${r},${rv} 0 0 1 ${x + r},${y} Z`;
}

function circleToPath(el) {
    const cx = parseFloat(el.getAttribute('cx')) || 0;
    const cy = parseFloat(el.getAttribute('cy')) || 0;
    const r = parseFloat(el.getAttribute('r')) || 0;
    if (r === 0) return null;

    // Two-arc circle
    return `M${cx - r},${cy} A${r},${r} 0 1 0 ${cx + r},${cy} A${r},${r} 0 1 0 ${cx - r},${cy} Z`;
}

function ellipseToPath(el) {
    const cx = parseFloat(el.getAttribute('cx')) || 0;
    const cy = parseFloat(el.getAttribute('cy')) || 0;
    const rx = parseFloat(el.getAttribute('rx')) || 0;
    const ry = parseFloat(el.getAttribute('ry')) || 0;
    if (rx === 0 || ry === 0) return null;

    return `M${cx - rx},${cy} A${rx},${ry} 0 1 0 ${cx + rx},${cy} A${rx},${ry} 0 1 0 ${cx - rx},${cy} Z`;
}

function polygonToPath(el) {
    const points = el.getAttribute('points');
    if (!points) return null;
    const coords = points.trim().split(/[\s,]+/);
    if (coords.length < 4) return null;

    let d = `M${coords[0]},${coords[1]}`;
    for (let i = 2; i < coords.length; i += 2) {
        d += ` L${coords[i]},${coords[i + 1]}`;
    }
    d += ' Z';
    return d;
}

function polylineToPath(el) {
    const points = el.getAttribute('points');
    if (!points) return null;
    const coords = points.trim().split(/[\s,]+/);
    if (coords.length < 4) return null;

    let d = `M${coords[0]},${coords[1]}`;
    for (let i = 2; i < coords.length; i += 2) {
        d += ` L${coords[i]},${coords[i + 1]}`;
    }
    // No Z: a polyline is an open stroke. Fills (the cut mask) close it implicitly,
    // and pocket rendering needs to know it is open so it draws a line, not an area.
    return d;
}

/**
 * The drawing's own bounds (its viewBox as loaded), captured by injectSVG before the
 * viewport starts changing the canvas viewBox for zoom and pan. This is the stock
 * rectangle in "sheet" mode, so it must never be the current view.
 */
function getDocBounds(canvasEl) {
    if (docBounds) return docBounds;
    try {
        const b = canvasEl.getBBox();
        if (b.width > 0 && b.height > 0) return { x: b.x, y: b.y, width: b.width, height: b.height };
    } catch (e) {
        // getBBox throws when the canvas is not rendered; use the fallback below
    }
    return { x: 0, y: 0, width: 1000, height: 1000 };
}

function parseViewBox(vb) {
    if (!vb) return null;
    const [x, y, width, height] = vb.split(/[\s,]+/).map(Number);
    return [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0 ? { x, y, width, height } : null;
}

/**
 * Find the layer's group element within the canvas SVG.
 */
function findLayerGroup(canvasEl, layer) {
    if (layer.isFlat) {
        return canvasEl;
    }

    // Try matching by id
    const byId = canvasEl.querySelector(`g[id="${CSS.escape(layer.name)}"]`);
    if (byId) return byId;

    // Try matching by inkscape:label
    const allGroups = canvasEl.querySelectorAll('g');
    for (const g of allGroups) {
        const label = g.getAttribute('inkscape:label') || g.getAttribute('id');
        if (label === layer.name) return g;
    }

    return null;
}

/**
 * Darken a hex color by a factor (0-1).
 */
function darkenColor(hex, factor) {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    const dr = Math.round(r * (1 - factor));
    const dg = Math.round(g * (1 - factor));
    const db = Math.round(b * (1 - factor));
    return `#${dr.toString(16).padStart(2, '0')}${dg.toString(16).padStart(2, '0')}${db.toString(16).padStart(2, '0')}`;
}

function getCSSVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/**
 * Export the current SVG canvas as a PNG.
 */
/**
 * Export the piece as a PNG. The image frames `bounds` (drawing units), not the current
 * zoom and pan, so the export is the same however the view is sitting.
 *
 * @param {{x, y, width, height}} bounds  area to export, border included
 */
export function exportPNG(canvasEl, bounds) {
    const LONG_SIDE = 2048;
    const aspect = bounds.width / bounds.height;
    const w = aspect >= 1 ? LONG_SIDE : Math.max(1, Math.round(LONG_SIDE * aspect));
    const h = aspect >= 1 ? Math.max(1, Math.round(LONG_SIDE / aspect)) : LONG_SIDE;

    // The check boxes are a working aid, not part of the piece: leave them out of the image.
    const clone = canvasEl.cloneNode(true);
    clone.querySelector('#pieceout-checks')?.remove();
    clone.setAttribute('viewBox', `${bounds.x} ${bounds.y} ${bounds.width} ${bounds.height}`);
    clone.setAttribute('width', w);
    clone.setAttribute('height', h);
    const svgData = new XMLSerializer().serializeToString(clone);
    const blob = new Blob([svgData], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);

    const img = new Image();
    img.onerror = () => {
        URL.revokeObjectURL(url);
        alert('Could not render the PNG export.');
    };
    img.onload = () => {

        const offscreen = document.createElement('canvas');
        offscreen.width = w;
        offscreen.height = h;
        const ctx = offscreen.getContext('2d');

        // Draw background
        const viewport = document.getElementById('viewport');
        const bgStyle = getComputedStyle(viewport);
        ctx.fillStyle = bgStyle.backgroundColor || '#1c1c1e';
        ctx.fillRect(0, 0, w, h);

        ctx.drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);

        offscreen.toBlob(pngBlob => {
            const a = document.createElement('a');
            a.href = URL.createObjectURL(pngBlob);
            a.download = 'pieceout-preview.png';
            a.click();
            URL.revokeObjectURL(a.href);
        }, 'image/png');
    };
    img.src = url;
}
