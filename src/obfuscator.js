/**
 * obfuscator.js — Pure PII anonymizer.
 * No DOM access. No chrome.* calls. No side effects.
 * Storage is the caller's responsibility.
 */

// ─── Validators ──────────────────────────────────────────────────────────────

const DNI_LETTERS = 'TRWAGMYFPDXBNJZSQVHLCKE';

export function validateDNI(str) {
  const m = str.match(/^(\d{8})([TRWAGMYFPDXBNJZSQVHLCKE])$/i);
  if (!m) return false;
  return DNI_LETTERS[parseInt(m[1], 10) % 23] === m[2].toUpperCase();
}

export function validateNIE(str) {
  const m = str.match(/^([XYZ])(\d{7})([TRWAGMYFPDXBNJZSQVHLCKE])$/i);
  if (!m) return false;
  const prefix = { X: '0', Y: '1', Z: '2' }[m[1].toUpperCase()];
  return DNI_LETTERS[parseInt(prefix + m[2], 10) % 23] === m[3].toUpperCase();
}

export function validateCIF(str) {
  const m = str.match(/^([ABCDEFGHJKLMNPQRSUVW])(\d{7})([0-9A-J])$/i);
  if (!m) return false;
  const digits = m[2];
  let oddSum = 0, evenSum = 0;
  for (let i = 0; i < 7; i++) {
    const d = parseInt(digits[i], 10);
    if ((i + 1) % 2 !== 0) {           // positions 1, 3, 5, 7 (1-indexed)
      oddSum += d;
    } else {                            // positions 2, 4, 6 (1-indexed)
      const doubled = d * 2;
      evenSum += doubled > 9 ? doubled - 9 : doubled;
    }
  }
  const controlDigit = (10 - ((oddSum + evenSum) % 10)) % 10;
  const controlLetters = 'JABCDEFGHI';  // 0→J, 1→A, … 9→I
  const ctrl = m[3].toUpperCase();
  return ctrl === String(controlDigit) || ctrl === controlLetters[controlDigit];
}

export function validateIBAN(str) {
  const iban = str.replace(/\s/g, '').toUpperCase();
  if (iban.length !== 24 || !iban.startsWith('ES')) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  const numeric = rearranged.replace(/[A-Z]/g, c => String(c.charCodeAt(0) - 55));
  return BigInt(numeric) % 97n === 1n;
}

function luhn(str) {
  const digits = str.replace(/[ -]/g, '');
  if (!/^\d+$/.test(digits)) return false;
  let sum = 0, double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = parseInt(digits[i], 10);
    if (double) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

// ─── Patterns (most specific first) ──────────────────────────────────────────

const PATTERNS = [
  {
    type: 'IBAN',
    // ES + 2 check digits + 20 digits = 24 chars, optional spaces between groups
    regex: /\bES\d{2}[\s]?\d{4}[\s]?\d{4}[\s]?\d{4}[\s]?\d{4}[\s]?\d{4}\b/g,
    validate: validateIBAN,
  },
  {
    type: 'CIF',
    regex: /\b[ABCDEFGHJKLMNPQRSUVW]\d{7}[0-9A-J]\b/g,
    validate: validateCIF,
  },
  {
    type: 'NIE',
    regex: /\b[XYZ]\d{7}[TRWAGMYFPDXBNJZSQVHLCKE]\b/g,
    validate: validateNIE,
  },
  {
    type: 'DNI',
    regex: /\b\d{8}[TRWAGMYFPDXBNJZSQVHLCKE]\b/g,
    validate: validateDNI,
  },
  {
    type: 'CARD',
    regex: /\b(?:\d[ -]?){13,16}\d\b/g,
    validate: luhn,
  },
  {
    type: 'PHONE',
    // Negative lookbehind/lookahead prevent matching mid-sequence digits.
    // Handles +34 prefix (with or without space) or standalone Spanish mobile (6xx/7xx).
    regex: /(?<!\d)(?:\+34[\s-]?)?[67]\d{8}(?!\d)/g,
    validate: null,
  },
  {
    type: 'EMAIL',
    regex: /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g,
    validate: null,
  },
];

// ─── Internal helpers ─────────────────────────────────────────────────────────

/** Collect all non-overlapping PII matches in priority order. */
function collectMatches(text) {
  const candidates = [];
  for (let priority = 0; priority < PATTERNS.length; priority++) {
    const { type, regex, validate } = PATTERNS[priority];
    const re = new RegExp(regex.source, regex.flags);
    for (const m of text.matchAll(re)) {
      if (validate && !validate(m[0])) continue;
      candidates.push({ start: m.index, end: m.index + m[0].length, original: m[0], type, priority });
    }
  }
  candidates.sort((a, b) => a.start - b.start || a.priority - b.priority);

  const accepted = [];
  let lastEnd = -1;
  for (const c of candidates) {
    if (c.start >= lastEnd) { accepted.push(c); lastEnd = c.end; }
  }
  return accepted;
}

/** Build the reverse map and counters from an existing token map. */
function buildState(existingMap) {
  const reverseMap = new Map(Object.entries(existingMap).map(([t, o]) => [o, t]));
  const counters = {};
  for (const token of Object.keys(existingMap)) {
    const m = token.match(/^\[([A-Z]+)_(\d+)\]$/);
    if (m) { const n = parseInt(m[2], 10); if ((counters[m[1]] ?? 0) < n) counters[m[1]] = n; }
  }
  return { reverseMap, counters };
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * detect(text, existingMap?) → Match[]
 *
 * Returns all PII matches found in text, each with a preview token showing
 * what it would be replaced with. Does not modify anything.
 *
 * @param {string} text
 * @param {Record<string, string>} existingMap  token → original
 * @returns {Array<{start:number, end:number, original:string, type:string, token:string}>}
 */
export function detect(text, existingMap = {}) {
  const matches = collectMatches(text);
  const { reverseMap, counters } = buildState(existingMap);
  const previewCounters = { ...counters };

  return matches.map(m => {
    let token;
    if (reverseMap.has(m.original)) {
      token = reverseMap.get(m.original);
    } else {
      previewCounters[m.type] = (previewCounters[m.type] ?? 0) + 1;
      token = `[${m.type}_${previewCounters[m.type]}]`;
    }
    return { ...m, token };
  });
}

/**
 * applyMatches(text, confirmedMatches, existingMap?) → { redacted, map }
 *
 * Applies a caller-provided (possibly filtered) list of matches.
 * Matches must come from detect() so they already carry .token.
 *
 * @param {string} text
 * @param {Array}  confirmedMatches  subset of what detect() returned
 * @param {Record<string, string>} existingMap
 * @returns {{ redacted: string, map: Record<string, string> }}
 */
export function applyMatches(text, confirmedMatches, existingMap = {}) {
  const map = { ...existingMap };
  const sorted = [...confirmedMatches].sort((a, b) => b.start - a.start); // right-to-left
  let redacted = text;
  for (const { start, end, original, token } of sorted) {
    map[token] = original;
    redacted = redacted.slice(0, start) + token + redacted.slice(end);
  }
  return { redacted, map };
}

/**
 * anonymize(text, existingMap?) → { redacted, map }
 *
 * Convenience wrapper: detect + applyMatches in one call.
 * Pure. Returns a new map merged with existingMap. Does not call storage.
 *
 * @param {string} text
 * @param {Record<string, string>} existingMap  token → original
 * @returns {{ redacted: string, map: Record<string, string> }}
 */
export function anonymize(text, existingMap = {}) {
  const matches = detect(text, existingMap);
  return applyMatches(text, matches, existingMap);
}

/**
 * deanonymize(text, map) → string
 *
 * Pure. Takes the map as input, no storage access.
 *
 * @param {string} text
 * @param {Record<string, string>} map  token → original
 * @returns {string}
 */
export function deanonymize(text, map) {
  // Longest tokens first to avoid partial matches on tokens sharing a prefix
  const tokens = Object.keys(map).sort((a, b) => b.length - a.length);
  let result = text;
  for (const token of tokens) {
    const escaped = token.replace(/[[\]\\^$.|?*+(){}]/g, '\\$&');
    result = result.replace(new RegExp(escaped, 'g'), map[token]);
  }
  return result;
}
