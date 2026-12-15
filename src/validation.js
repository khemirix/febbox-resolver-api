const SHARE_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;
const NUMERIC_RE = /^\d{1,20}$/;

export function isShareKey(value) {
  return typeof value === 'string' && SHARE_KEY_RE.test(value);
}

export function normalizeTitle(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/**
 * Normalize a title for matching/comparison (case, punctuation, whitespace).
 * Used for Supabase title matching; does NOT affect the search query format.
 */
export function normalizeTitleForMatch(value) {
  let s = String(value ?? '');
  // strip diacritics
  s = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  s = s.toLowerCase();
  s = s.replace(/&/g, ' and ');
  s = s.replace(/['’`]/g, '');
  // keep letters/numbers, collapse rest to space
  s = s.replace(/[^a-z0-9]+/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

export function normalizeYear(value) {
  const year = String(value ?? '').trim();
  return /^\d{4}$/.test(year) ? year : '';
}

export function parseMediaType(value) {
  const type = String(value ?? '').trim().toLowerCase();
  if (type === 'movie') return { type: 'movie', boxType: 1 };
  if (type === 'tv') return { type: 'tv', boxType: 2 };
  return null;
}

export function parseBoxType(value) {
  const type = String(value ?? '').trim();
  if (type === '1') return 1;
  if (type === '2') return 2;
  return null;
}

export function parseNumericId(value, { allowZero = true } = {}) {
  const raw = String(value ?? '').trim();
  if (!NUMERIC_RE.test(raw)) return null;
  if (!allowZero && Number(raw) === 0) return null;
  return raw;
}
