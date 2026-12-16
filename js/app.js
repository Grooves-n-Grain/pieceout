/**
 * PieceOut - CNC Cut Preview Tool
 * Main application entry point
 */

import { parseSVG, getSVGBounds } from './svgParser.js';
import { dxfToSVG } from './dxf/dxfToSvg.js';
import { looksLikeDXF } from './dxf/dxfParser.js';
import { StockMode } from './cutAnalysis.js';
import { findLooseIslands, mmPerUnit } from './cutChecks.js';
import { findThinSpots } from './previewChecks.js';
import { PREVIEW_CHECK_PARAMS } from './previewParams.js';
import { renderParamInputs } from './layout/layoutForm.js';
import {
    LayerType, createLayerState, renderLayerList,
    nextLayerType, saveLayerPreferences, loadLayerPreferences,
} from './layerTagger.js';
import {
    injectSVG, showWireframe, showPreview, getCutGeometry, drawCheckMarkers,
    setMaterialColor, exportPNG,
} from './renderer.js';
import {
    initViewport, setInitialView, zoomIn, zoomOut, zoomFit, getView, setView,
} from './viewport.js';
import { initLayout } from './layout/layoutUI.js';
import { initTrace } from './trace/traceUI.js';
import { initRelief } from './relief/reliefUI.js';
import { initGenerate } from './generate/generateUI.js';
import { loadUnits, saveUnits, getUnits, setUnits, onUnitsChange, formatArea, formatDisplay, displayUnit } from './units.js';

// --- State ---
let parsedSVG = null;
let layerState = [];
// Preview (the filled cut view) is the default: seeing the finished piece is the point of the tab.
let currentView = 'preview'; // 'wireframe' | 'preview'
// What the file's producer says its cuts mean (Layout: parts, Trace: holes in a panel). Auto
// stock mode only falls back to it when the geometry alone is ambiguous; null for user files.
let stockHint = null;
// Millimetres per drawing unit of the loaded file, for the kerf and island areas.
let unitMm = 1;
// Bumped on every load so cached check results from the previous file are never reused.
let loadId = 0;

// --- DOM refs ---
const dropZone = document.getElementById('drop-zone');
const fileInput = document.getElementById('file-input');
const traceFileInput = document.getElementById('trace-file-input');
const dropZoneTitle = document.getElementById('drop-zone-title');
const dropZoneSub = document.getElementById('drop-zone-sub');
const canvas = document.getElementById('svg-canvas');
const viewport = document.getElementById('viewport');
const layerListEl = document.getElementById('layer-list');
const importNoteEl = document.getElementById('import-note');
const stockModeSelect = document.getElementById('stock-mode');
const stockNoteEl = document.getElementById('stock-note');
const checksToggle = document.getElementById('checks-toggle');
const checksParamsEl = document.getElementById('checks-params');
const checksSummaryEl = document.getElementById('checks-summary');
const checksListEl = document.getElementById('checks-list');

let activeTab = 'preview'; // 'preview' | 'layout' | 'trace' | 'relief' | 'generate'
const tabViews = {}; // per-tab saved pan/zoom, keyed by tab name
const tabButtons = document.querySelectorAll('.tab-btn');

const btnWireframe = document.getElementById('btn-wireframe');
const btnPreview = document.getElementById('btn-preview');
const btnZoomIn = document.getElementById('btn-zoom-in');
const btnZoomOut = document.getElementById('btn-zoom-out');
const btnZoomFit = document.getElementById('btn-zoom-fit');
const btnExportPNG = document.getElementById('btn-export-png');
const bgSelect = document.getElementById('bg-select');
const materialColorInput = document.getElementById('material-color');
const btnLegend = document.getElementById('btn-legend');
const btnLegendClose = document.getElementById('btn-legend-close');
const legendEl = document.getElementById('legend');

const btnAllCut = document.getElementById('btn-all-cut');
const btnAllIgnore = document.getElementById('btn-all-ignore');
const btnClearTags = document.getElementById('btn-clear-tags');

// --- File drop handling ---

// The drop zone is shared by the two import tabs: it shows whenever the active tab has
// nothing loaded yet, with that tab's own wording, and routes a click to that tab's picker.
const DROP_ZONE_COPY = {
    preview: { title: 'Drop SVG or DXF file here', sub: 'or click to browse' },
    trace: { title: 'Drop an image here', sub: 'PNG, JPG or WebP, or click to browse' },
};

function updateDropZone() {
    const copy = DROP_ZONE_COPY[activeTab];
    const empty = activeTab === 'preview' ? !parsedSVG
        : activeTab === 'trace' ? !trace.hasImage()
        : false;
    if (copy) {
        dropZoneTitle.textContent = copy.title;
        dropZoneSub.textContent = copy.sub;
    }
    dropZone.classList.toggle('visible', Boolean(copy) && empty);
}

dropZone.addEventListener('click', () => (activeTab === 'trace' ? traceFileInput : fileInput).click());
fileInput.addEventListener('change', (e) => {
    if (e.target.files[0]) loadFile(e.target.files[0]);
});

// Drag events on the entire viewport container
const container = document.getElementById('viewport-container');

container.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (!DROP_ZONE_COPY[activeTab]) return;
    e.stopPropagation();
    dropZone.classList.add('drag-over');
    dropZone.classList.add('visible');
});

container.addEventListener('dragleave', (e) => {
    e.preventDefault();
    if (!DROP_ZONE_COPY[activeTab]) return;
    dropZone.classList.remove('drag-over');
    updateDropZone();
});

container.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropZone.classList.remove('drag-over');

    const file = e.dataTransfer?.files[0];
    if (activeTab === 'generate') {
        if (file) generate.loadSubjectFile(file);
        return;
    }
    if (activeTab === 'relief') {
        if (file) relief.loadFile(file);
        return;
    }
    if (activeTab === 'trace') {
        if (file) trace.loadFile(file);
        updateDropZone(); // hides again once the image lands, via onImageLoaded
        return;
    }
    if (activeTab === 'layout') return;

    if (!file) return;
    if (/\.(svg|dxf)$/i.test(file.name)) {
        loadFile(file);
    } else {
        alert(`Preview opens SVG or DXF files; "${file.name}" is neither.`);
    }
});

// --- File loading ---

function loadFile(file) {
    const reader = new FileReader();
    reader.onload = (e) => {
        try {
            const text = e.target.result;
            if (/\.dxf$/i.test(file.name) || looksLikeDXF(text)) {
                // DXF is converted to the same layered SVG the rest of Preview already reads.
                const result = dxfToSVG(text);
                loadSVGContent(result.svg, { importNote: dxfNote(result) });
            } else {
                loadSVGContent(text);
            }
        } catch (err) {
            console.error(`Error loading ${file.name}:`, err);
            alert(`Could not open ${file.name}: ${err.message}`);
        }
    };
    reader.onerror = () => alert(`Could not read ${file.name}.`);
    reader.readAsText(file);
}

/** Sidebar summary for an imported DXF: what was read, plus anything worth checking. */
function dxfNote({ shapeCount, layerCount, units, warnings }) {
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    return {
        summary: `DXF: ${plural(shapeCount, 'shape')} on ${plural(layerCount, 'layer')}, drawn in ${units}.`,
        warnings,
    };
}

function renderImportNote(note) {
    importNoteEl.replaceChildren();
    importNoteEl.hidden = !note;
    if (!note) return;
    const summary = document.createElement('div');
    summary.textContent = note.summary;
    importNoteEl.appendChild(summary);
    for (const w of note.warnings) {
        const line = document.createElement('div');
        line.className = 'warn';
        line.textContent = w;
        importNoteEl.appendChild(line);
    }
}

/**
 * @param {string} svgText
 * @param {{stockHint?: string|null, importNote?: {summary: string, warnings: string[]}|null}} [opts]
 */
function loadSVGContent(svgText, { stockHint: hint = null, importNote = null } = {}) {
    // Mutates the shared viewport via setInitialView below, so callers must switch to Preview
    // first: mutate the viewport only while the owning tab is active.
    parsedSVG = parseSVG(svgText);
    stockHint = hint;
    loadId++;
    selectedCheck = null;
    const vbWidth = parsedSVG.viewBox ? Number(parsedSVG.viewBox.split(/[\s,]+/)[2]) : parsedSVG.width;
    unitMm = mmPerUnit(parsedSVG.svgElement.getAttribute('width'), vbWidth);
    // Stock mode is a property of the file, so a new file starts back on Auto.
    stockModeSelect.value = StockMode.AUTO;
    renderImportNote(importNote);

    updateDropZone();

    // Inject SVG into canvas
    injectSVG(parsedSVG, canvas);

    // Set up layers
    layerState = createLayerState(parsedSVG.layers);
    loadLayerPreferences(layerState);

    // Render layer sidebar
    updateLayerList();

    // Set viewport — pass canvas for accurate content bounds via getBBox()
    const bounds = getSVGBounds(parsedSVG, canvas);
    setInitialView(bounds);
    // A newly loaded SVG always gets this fresh fit; discard any stale saved Preview view so
    // it can never be restored over the new content on some later tab switch. The user's next
    // zoom is captured normally when they leave Preview again.
    delete tabViews.preview;

    // Apply current view mode
    applyView();
}

// --- View mode switching ---

function applyView() {
    if (activeTab !== 'preview' || !parsedSVG) return;

    const bgColor = getBackgroundColor();

    const geometry = getCutGeometry(canvas, layerState, stockOptions());
    if (currentView === 'wireframe') {
        showWireframe(canvas, layerState);
        btnWireframe.classList.add('active');
        btnPreview.classList.remove('active');
    } else {
        showPreview(canvas, layerState, bgColor, stockOptions(), geometry);
        btnPreview.classList.add('active');
        btnWireframe.classList.remove('active');
    }
    updateStockNote(geometry.stock);
    updateChecks(geometry);
}

// --- Cut checks (islands and thin spots) ---

const CHECKS_STORAGE_KEY = 'pieceout-preview-checks';
const checksSettings = loadChecksSettings();
let checkResults = null;   // { islands, thin, coarse, pending } in drawing units
let selectedCheck = null;  // { kind, index } of the sidebar row last clicked
let thinCache = { key: null, value: null };
let thinTimer = null;

function loadChecksSettings() {
    const defaults = { enabled: true, previewKerfMm: PREVIEW_CHECK_PARAMS[0].default };
    try {
        const saved = JSON.parse(localStorage.getItem(CHECKS_STORAGE_KEY) || '{}');
        return {
            enabled: typeof saved.enabled === 'boolean' ? saved.enabled : defaults.enabled,
            previewKerfMm: Number.isFinite(saved.previewKerfMm) && saved.previewKerfMm > 0 ? saved.previewKerfMm : defaults.previewKerfMm,
        };
    } catch {
        return defaults;
    }
}

function saveChecksSettings() {
    try {
        localStorage.setItem(CHECKS_STORAGE_KEY, JSON.stringify(checksSettings));
    } catch {
        // storage unavailable (private mode): settings just last for this visit
    }
}

/**
 * Recompute and draw the checks for the geometry just rendered. Islands are exact and
 * cheap (vector nesting). Thin spots need a raster pass, so they are cached per file, tags,
 * stock mode and kerf, and computed just after the preview paints.
 */
function updateChecks(geometry) {
    clearTimeout(thinTimer);
    if (!checksSettings.enabled || !parsedSVG) {
        checkResults = null;
        drawCheckMarkers(canvas, null);
        renderChecksSidebar();
        return;
    }
    const islands = findLooseIslands(geometry.contours, geometry.stock.mode);
    const kerfUnits = checksSettings.previewKerfMm / unitMm;
    const key = [loadId, layerState.map(l => l.type).join(','), geometry.stock.mode, kerfUnits].join('|');
    const cached = thinCache.key === key ? thinCache.value : null;
    checkResults = { islands, thin: cached ? cached.spots : [], coarse: cached ? cached.coarse : false, pending: !cached };
    if (selectedCheck && !(checkResults[selectedCheck.kind === 'island' ? 'islands' : 'thin'] || [])[selectedCheck.index]) selectedCheck = null;
    drawCheckMarkers(canvas, checkResults, selectedCheck);
    renderChecksSidebar();
    if (cached) return;

    thinTimer = setTimeout(() => {
        let value;
        try {
            value = findThinSpots(geometry.d, geometry.bounds, kerfUnits);
        } catch (err) {
            console.error('Thin-spot check failed:', err);
            value = { spots: [], coarse: false, failed: true };
        }
        thinCache = { key, value };
        // The user may have moved on (another tab, another file) while this ran.
        if (activeTab !== 'preview' || !checkResults || !checkResults.pending) return;
        checkResults = { ...checkResults, thin: value.spots, coarse: value.coarse, failed: value.failed, pending: false };
        drawCheckMarkers(canvas, checkResults, selectedCheck);
        renderChecksSidebar();
    }, 30);
}

function renderChecksParams() {
    checksToggle.checked = checksSettings.enabled;
    renderParamInputs(checksParamsEl, PREVIEW_CHECK_PARAMS, checksSettings, (key, value) => {
        checksSettings[key] = value;
        saveChecksSettings();
        applyView();
    }, { units: getUnits() });
}

function renderChecksSidebar() {
    checksListEl.replaceChildren();
    const r = checkResults;
    if (!r) {
        checksSummaryEl.textContent = checksSettings.enabled && !parsedSVG ? 'Open a file to check it.' : '';
        return;
    }
    const units = getUnits();
    const kerfText = `${formatDisplay(checksSettings.previewKerfMm, 'mm', units)} ${displayUnit('mm', units)}`;
    const islandText = r.islands.length === 0 ? 'No islands.'
        : `${r.islands.length} island${r.islands.length === 1 ? '' : 's'} (red) will fall out unless bridged or kept as separate pieces.`;
    const thinText = r.pending ? 'Checking thin spots...'
        : r.failed ? 'The thin-spot check failed; see the browser console.'
            : r.coarse ? `This drawing is too large to check a ${kerfText} kerf.`
                : r.thin.length === 0 ? `Nothing narrower than ${kerfText}.`
                    : `${r.thin.length} spot${r.thin.length === 1 ? '' : 's'} (yellow) narrower than ${kerfText}.`;
    checksSummaryEl.textContent = `${islandText} ${thinText}`;

    const MAX_ROWS = 100;
    const rows = [
        ...r.islands.map((item, index) => ({ kind: 'island', index, item, label: `Island ${index + 1}: ${formatArea(item.area * unitMm * unitMm, units)}` })),
        ...r.thin.map((item, index) => ({ kind: 'thin', index, item, label: `Thin spot ${index + 1}` })),
    ];
    for (const row of rows.slice(0, MAX_ROWS)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'check-row';
        btn.title = 'Zoom to this spot (0 or Fit zooms back out)';
        if (selectedCheck && selectedCheck.kind === row.kind && selectedCheck.index === row.index) btn.classList.add('selected');
        const swatch = document.createElement('span');
        swatch.className = `check-swatch ${row.kind}`;
        btn.append(swatch, row.label);
        btn.addEventListener('click', () => {
            selectedCheck = { kind: row.kind, index: row.index };
            zoomToBox(row.item.bbox);
            drawCheckMarkers(canvas, checkResults, selectedCheck);
            renderChecksSidebar();
        });
        checksListEl.appendChild(btn);
    }
    if (rows.length > MAX_ROWS) {
        const more = document.createElement('p');
        more.textContent = `...and ${rows.length - MAX_ROWS} more.`;
        checksListEl.appendChild(more);
    }
}

/** Zoom so the box fills about a third of the view, keeping the Fit target unchanged. */
function zoomToBox(b) {
    const view = getView();
    const aspect = view.width / view.height;
    const size = Math.max(b.x1 - b.x0, b.y1 - b.y0, Math.max(view.origWidth, view.origHeight) * 0.01);
    let width = size * 3;
    let height = width / aspect;
    if (height < size * 3) {
        height = size * 3;
        width = height * aspect;
    }
    const cx = (b.x0 + b.x1) / 2;
    const cy = (b.y0 + b.y1) / 2;
    setView({ ...view, x: cx - width / 2, y: cy - height / 2, width, height });
}

checksToggle.addEventListener('change', () => {
    checksSettings.enabled = checksToggle.checked;
    saveChecksSettings();
    if (parsedSVG && activeTab === 'preview') applyView();
    else renderChecksSidebar();
});

function stockOptions() {
    return { setting: stockModeSelect.value, hint: stockHint };
}

const STOCK_REASONS = {
    outline: 'the outer cut is the edge of the piece.',
    parts: 'separate parts on a sheet.',
    holes: 'no outline cut found, so the cuts are shown as holes in the full drawing area.',
    'no-cuts': 'no cut layers, so the whole drawing area is material.',
};

/** Say what Auto decided and why, so a wrong guess is obvious and one click to fix. */
function updateStockNote(decision) {
    const text = !decision.auto ? ''
        : decision.reason === 'hint'
            ? `Auto: ${decision.mode === StockMode.PARTS ? 'separate parts' : 'holes in the panel'}, as sent by the ${decision.mode === StockMode.PARTS ? 'Layout' : 'Trace'} tab.`
            : `Auto: ${STOCK_REASONS[decision.reason]}`;
    stockNoteEl.textContent = text;
    stockNoteEl.hidden = !text;
}

function getBackgroundColor() {
    const bg = bgSelect.value;
    switch (bg) {
        case 'dark': return '#1c1c1e';
        case 'light': return '#f0f0f0';
        case 'checkerboard': return '#1a1a1a';
        default: return '#1c1c1e';
    }
}

// --- Tabs ---

function setTab(tab) {
    if (activeTab === 'relief' && tab !== 'relief') relief.hide();
    if (activeTab === 'generate' && tab !== 'generate') generate.hide();
    // Remember the tab we're leaving's own pan/zoom before switching away from it - the
    // canvas and its viewBox are shared by all three tabs, so without this every switch would
    // silently lose whatever view the previous tab had.
    if (activeTab !== tab) tabViews[activeTab] = getView();
    activeTab = tab;
    document.body.classList.toggle('mode-preview', tab === 'preview');
    document.body.classList.toggle('mode-layout', tab === 'layout');
    document.body.classList.toggle('mode-trace', tab === 'trace');
    document.body.classList.toggle('mode-relief', tab === 'relief');
    document.body.classList.toggle('mode-generate', tab === 'generate');
    tabButtons.forEach(btn => btn.classList.toggle('active', btn.dataset.tab === tab));

    if (tab === 'preview') {
        if (parsedSVG) {
            injectSVG(parsedSVG, canvas);
            const bounds = getSVGBounds(parsedSVG, canvas);
            setInitialView(bounds);
            applyView();
        } else {
            canvas.innerHTML = '';
        }
    } else if (tab === 'layout') {
        layout.show();
    } else if (tab === 'relief') {
        relief.show();
    } else if (tab === 'generate') {
        generate.show();
    } else {
        trace.show();
    }
    updateDropZone();

    // Restore this tab's own view over whatever it just fitted to on entry (a first-ever
    // visit has nothing saved yet, so its own fit stands).
    if (tabViews[tab]) setView(tabViews[tab]);
}

tabButtons.forEach(btn => btn.addEventListener('click', () => setTab(btn.dataset.tab)));

btnWireframe.addEventListener('click', () => {
    currentView = 'wireframe';
    applyView();
});

btnPreview.addEventListener('click', () => {
    currentView = 'preview';
    applyView();
});

// --- Zoom controls ---

function changeZoom(action) {
    if (activeTab === 'relief' && relief.zoom(action)) return;
    ({ in: zoomIn, out: zoomOut, fit: zoomFit })[action]();
}
btnZoomIn.addEventListener('click', () => changeZoom('in'));
btnZoomOut.addEventListener('click', () => changeZoom('out'));
btnZoomFit.addEventListener('click', () => changeZoom('fit'));

// --- Background toggle ---

function applyBackground() {
    viewport.className = '';
    switch (bgSelect.value) {
        case 'light': viewport.classList.add('bg-light'); break;
        case 'checkerboard': viewport.classList.add('bg-checkerboard'); break;
    }
    if (currentView === 'preview') {
        applyView();
    }
}

bgSelect.addEventListener('change', applyBackground);

// --- Legend ---

btnLegend.addEventListener('click', () => {
    legendEl.hidden = !legendEl.hidden;
});

btnLegendClose.addEventListener('click', () => {
    legendEl.hidden = true;
});

// --- Material color ---

stockModeSelect.addEventListener('change', () => applyView());

materialColorInput.addEventListener('input', (e) => {
    setMaterialColor(e.target.value);
    if (currentView === 'preview') {
        applyView();
    }
});

// --- Layer interactions ---

function updateLayerList() {
    renderLayerList(layerListEl, layerState, (index) => {
        layerState[index].type = nextLayerType(layerState[index].type);
        saveLayerPreferences(layerState);
        updateLayerList();
        applyView();
    });
}

btnAllCut.addEventListener('click', () => {
    layerState.forEach(l => l.type = LayerType.CUT);
    saveLayerPreferences(layerState);
    updateLayerList();
    applyView();
});

btnAllIgnore.addEventListener('click', () => {
    layerState.forEach(l => l.type = LayerType.IGNORE);
    saveLayerPreferences(layerState);
    updateLayerList();
    applyView();
});

btnClearTags.addEventListener('click', () => {
    // Re-run auto detection
    layerState = createLayerState(parsedSVG.layers);
    saveLayerPreferences(layerState);
    updateLayerList();
    applyView();
});

// --- PNG export ---

const EXPORT_BORDER_MM = 10;

btnExportPNG.addEventListener('click', () => {
    if (!parsedSVG || activeTab !== 'preview') return;
    exportPNG(canvas, exportBounds());
});

/**
 * What the PNG shows: the piece plus a 10 mm border. In "sheet" mode the piece is the whole
 * stock; in "parts" mode it is the extent of the cut lines, falling back to the drawing
 * bounds when nothing is tagged as a cut.
 */
function exportBounds() {
    const geometry = getCutGeometry(canvas, layerState, stockOptions());
    let box = geometry.bounds;
    if (geometry.stock.mode === StockMode.PARTS && geometry.contours.length) {
        // A loop, not Math.min(...points): traced files can hold more points than a call's arguments.
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const { points } of geometry.contours) {
            for (const [x, y] of points) {
                if (x < x0) x0 = x;
                if (x > x1) x1 = x;
                if (y < y0) y0 = y;
                if (y > y1) y1 = y;
            }
        }
        box = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    }
    const border = EXPORT_BORDER_MM / unitMm;
    return { x: box.x - border, y: box.y - border, width: box.width + border * 2, height: box.height + border * 2 };
}

// --- Keyboard shortcuts ---

document.addEventListener('keydown', (e) => {
    // Don't capture if typing in an input, select, or textarea (the Generate tab's prompt and
    // style preamble textareas need this too, or "f" while typing "roof" would flip the view).
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;

    switch (e.key.toLowerCase()) {
        case 'escape':
            if (!legendEl.hidden) { legendEl.hidden = true; break; }
            if (activeTab === 'trace') trace.clearSelection();
            break;
        case 'w':
            if (activeTab !== 'preview') break;
            currentView = 'wireframe';
            applyView();
            break;
        case 'f':
            if (activeTab !== 'preview') break;
            currentView = 'preview';
            applyView();
            break;
        case '=':
        case '+':
            changeZoom('in');
            break;
        case '-':
            changeZoom('out');
            break;
        case '0':
            changeZoom('fit');
            break;
        case 'v':
            if (activeTab !== 'trace') break;
            trace.toggleView();
            break;
    }
});

// --- Startup ---

initViewport(canvas);

// --- Units toggle (mm / in) ---
// Loaded and applied before the tabs initialise, so their first render already reflects a
// saved preference instead of flashing mm and then jumping to inches.
setUnits(loadUnits());
const unitsToggleEl = document.getElementById('units-toggle');
if (unitsToggleEl) {
    const unitsButtons = [...unitsToggleEl.querySelectorAll('button')];
    const syncUnitsButtons = () => {
        const units = getUnits();
        unitsButtons.forEach(btn => btn.classList.toggle('active', btn.dataset.units === units));
    };
    unitsButtons.forEach(btn => btn.addEventListener('click', () => {
        setUnits(btn.dataset.units);
        saveUnits(getUnits());
    }));
    onUnitsChange(syncUnitsButtons);
    onUnitsChange(() => { renderChecksParams(); renderChecksSidebar(); });
    syncUnitsButtons();
}

// Switch tabs first: loadSVGContent mutates the shared viewport, and it must do so while
// Preview is already the active tab (see the comment on loadSVGContent).
function sendToPreview(svgText, opts) {
    setTab('preview');
    loadSVGContent(svgText, opts);
}

const layout = initLayout({
    canvas,
    onSendToPreview: sendToPreview,
    isActive: () => activeTab === 'layout',
});

const trace = initTrace({
    canvas,
    getPanels: () => layout.getPanels(),
    onSendToPreview: sendToPreview,
    getBackground: getBackgroundColor,
    onImageLoaded: updateDropZone,
});

const relief = initRelief({ canvas, isActive: () => activeTab === 'relief' });

// Switch to Trace first, same reasoning as sendToPreview above: loadFile() mutates the shared
// viewport, and it must do so while Trace is already the active tab.
const generate = initGenerate({
    canvas,
    isActive: () => activeTab === 'generate',
    onSendToTrace: (file) => {
        setTab('trace');
        trace.loadFile(file);
    },
    // Same reasoning as loadSVGContent's delete tabViews.preview: a brand new result always
    // gets a fresh fit-to-view. Without discarding the stale saved Generate view here, the
    // generic tab-view restore below would silently reapply it over that fresh fit the next
    // time this tab becomes active (this matters especially when the result lands while
    // another tab was showing, since the fit only happens on that later show()).
    onNewResult: () => { delete tabViews.generate; },
});

// The browser restores #bg-select's value on reload but never fires its change event, so
// apply it explicitly before the first tab render.
applyBackground();
renderChecksParams();
renderChecksSidebar();
setTab('preview');
