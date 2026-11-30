export function parseNum(val, defaultVal = 0) {
  if (val === null || val === undefined) return defaultVal;
  if (typeof val === 'number') return Number.isNaN(val) ? defaultVal : val;
  const num = parseFloat(String(val).replace(/[,%]/g, '').trim());
  return Number.isNaN(num) ? defaultVal : num;
}

export function formatNum(val, dec = 2) {
  return Number(val || 0).toLocaleString('th-TH', { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

const cleanSpaceCache = new Map();
export function cleanAllSpaces(val) {
  if (val === null || val === undefined) return '';
  const str = typeof val === 'string' ? val : String(val);
  let cached = cleanSpaceCache.get(str);
  if (cached === undefined) {
    cached = str.replace(/\s+/g, '').trim().toLowerCase();
    if (cleanSpaceCache.size > 20000) cleanSpaceCache.clear();
    cleanSpaceCache.set(str, cached);
  }
  return cached;
}

export function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeAttr(str) {
  return String(str || '')
    .replace(/'/g, '&#39;')
    .replace(/"/g, '&quot;');
}
