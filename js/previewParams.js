/**
 * Preview tab parameter schemas. Pure data so tests/paramHelp.test.js can check
 * that every control ships with hover help.
 */

export const PREVIEW_CHECK_PARAMS = [
    { key: 'previewKerfMm', label: 'Kerf / bit', default: 0.1, min: 0.01, max: 10, step: 0.05, unit: 'mm',
      help: 'Width of your bit or laser kerf. Material narrower than this gets a yellow box because it may burn away or snap.' },
];
