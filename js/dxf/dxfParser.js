/**
 * ASCII DXF reader. Pure, DOM-free.
 *
 * Reads the parts of a DXF that matter for a cut preview: the units header,
 * the layer table (names and colours), block definitions and the ENTITIES
 * section. Entities are returned as raw group-code lists; dxfGeometry.js turns
 * them into polylines. Binary DXF is rejected with a clear message.
 */

export class DXFError extends Error {}

const BOM = String.fromCharCode(0xfeff);
const stripBOM = (text) => (text.startsWith(BOM) ? text.slice(1) : text);

/** Split DXF text into [code, value] pairs. */
export function readPairs(text) {
    if (text.startsWith('AutoCAD Binary DXF')) {
        throw new DXFError('This is a binary DXF. Save it as an ASCII DXF and try again.');
    }
    const lines = text.split(/\r\n|\r|\n/);
    const pairs = [];
    for (let i = 0; i + 1 < lines.length; i += 2) {
        const codeText = lines[i].trim();
        if (codeText === '') {
            // Tolerate blank trailing lines, but not a blank code mid-file.
            if (lines.slice(i).every(l => l.trim() === '')) break;
            throw new DXFError(`Malformed DXF: missing group code at line ${i + 1}.`);
        }
        const code = Number(codeText);
        if (!Number.isInteger(code)) {
            throw new DXFError(`Malformed DXF: "${codeText.slice(0, 20)}" at line ${i + 1} is not a group code.`);
        }
        pairs.push([code, lines[i + 1].trim()]);
    }
    return pairs;
}

/** True when the text looks like a DXF (binary signature, or first pair 0 / SECTION). */
export function looksLikeDXF(text) {
    if (text.startsWith('AutoCAD Binary DXF')) return true;
    const head = stripBOM(text).split(/\r\n|\r|\n/, 4).map(s => s.trim());
    return head[0] === '0' && head[1] === 'SECTION';
}

/**
 * Group a flat run of pairs into entities: each starts at a code-0 pair.
 * Returns [{ type, pairs }], pairs excluding the leading code 0.
 */
function splitEntities(pairs) {
    const entities = [];
    let current = null;
    for (const [code, value] of pairs) {
        if (code === 0) {
            current = { type: value, pairs: [] };
            entities.push(current);
        } else if (current) {
            current.pairs.push([code, value]);
        }
    }
    return entities;
}

/**
 * Attach VERTEX entities to their POLYLINE and drop SEQEND and ATTRIB runs,
 * so every old-style POLYLINE carries its own vertices.
 */
function attachSequences(entities) {
    const out = [];
    let owner = null;
    for (const e of entities) {
        if (e.type === 'VERTEX' || e.type === 'ATTRIB') {
            if (owner && e.type === 'VERTEX' && owner.type === 'POLYLINE') owner.vertices.push(e);
            continue;
        }
        if (e.type === 'SEQEND') {
            owner = null;
            continue;
        }
        if (e.type === 'POLYLINE') {
            e.vertices = [];
            owner = e;
        } else if (e.type === 'INSERT') {
            owner = e; // swallows its ATTRIB run, if any
        } else {
            owner = null;
        }
        out.push(e);
    }
    return out;
}

/** Split the pair list into named sections: { HEADER: [...], TABLES: [...], ... }. */
function splitSections(pairs) {
    const sections = {};
    let i = 0;
    while (i < pairs.length) {
        const [code, value] = pairs[i];
        if (code === 0 && value === 'SECTION' && pairs[i + 1] && pairs[i + 1][0] === 2) {
            const name = pairs[i + 1][1];
            const start = i + 2;
            let end = start;
            while (end < pairs.length && !(pairs[end][0] === 0 && pairs[end][1] === 'ENDSEC')) end++;
            sections[name] = pairs.slice(start, end);
            i = end + 1;
        } else if (code === 0 && value === 'EOF') {
            break;
        } else {
            i++;
        }
    }
    return sections;
}

function readHeader(pairs = []) {
    const header = {};
    let variable = null;
    for (const [code, value] of pairs) {
        if (code === 9) variable = value;
        else if (variable && !(variable in header)) header[variable] = value;
    }
    return header;
}

function readLayers(pairs = []) {
    const layers = new Map();
    for (const entry of splitEntities(pairs)) {
        if (entry.type !== 'LAYER') continue;
        const name = entry.pairs.find(([c]) => c === 2)?.[1];
        if (name === undefined) continue;
        const color = Number(entry.pairs.find(([c]) => c === 62)?.[1] ?? 7);
        const flags = Number(entry.pairs.find(([c]) => c === 70)?.[1] ?? 0);
        // A negative colour means the layer is switched off; flag bit 1 means frozen.
        layers.set(name, { name, color: Math.abs(color) || 7, off: color < 0, frozen: (flags & 1) === 1 });
    }
    return layers;
}

function readBlocks(pairs = []) {
    const blocks = new Map();
    let current = null;
    let body = [];
    for (const e of splitEntities(pairs)) {
        if (e.type === 'BLOCK') {
            const get = (c) => e.pairs.find(([code]) => code === c)?.[1];
            current = { name: get(2), base: [Number(get(10) || 0), Number(get(20) || 0)] };
            body = [];
        } else if (e.type === 'ENDBLK') {
            if (current && current.name !== undefined) {
                current.entities = attachSequences(body);
                blocks.set(current.name, current);
            }
            current = null;
        } else if (current) {
            body.push(e);
        }
    }
    return blocks;
}

/**
 * Parse ASCII DXF text.
 * @returns {{ header: object, layers: Map, blocks: Map, entities: Array<{type, pairs, vertices?}> }}
 */
export function parseDXF(text) {
    const pairs = readPairs(stripBOM(text));
    const sections = splitSections(pairs);
    if (!sections.ENTITIES) {
        throw new DXFError('No ENTITIES section found: this file has no drawing in it.');
    }
    return {
        header: readHeader(sections.HEADER),
        layers: readLayers(sections.TABLES),
        blocks: readBlocks(sections.BLOCKS),
        entities: attachSequences(splitEntities(sections.ENTITIES)),
    };
}
