// src/utils/symbolFormatter.ts
// Utilitas format otomatis simbol teknis K3 (±, mm², m², m³, Ω, °C, dll.)

/**
 * Format simbol teknis secara aman saat mengetik (onChange) tanpa mengganggu input kode seperti "M20".
 * - "+-" atau "+/-" -> "±"
 * - "mm2" / "cm2" -> "mm²" / "cm²"
 * - "mm3" / "cm3" -> "mm³" / "cm³"
 * - "m2 " / "m3 " (saat diikuti spasi/tanda baca) -> "m² " / "m³ "
 * - "^2" / "^3" -> "²" / "³"
 */
export function formatTechnicalSymbolsLive(raw: string): string {
  if (!raw || typeof raw !== 'string') return raw;
  return raw
    .replace(/(^|[\s(:])(?:\+\/-|\+-)(?=\s|\d|$)/g, '$1±')
    .replace(/(^|[\s\d(])(mm)2(?![a-zA-Z0-9])/gi, '$1mm²')
    .replace(/(^|[\s\d(])(cm)2(?![a-zA-Z0-9])/gi, '$1cm²')
    .replace(/(^|[\s\d(])(mm)3(?![a-zA-Z0-9])/gi, '$1mm³')
    .replace(/(^|[\s\d(])(cm)3(?![a-zA-Z0-9])/gi, '$1cm³')
    .replace(/(\d\s*)(m)2(?=[\s),.;/])/gi, '$1m²')
    .replace(/(\d\s*)(m)3(?=[\s),.;/])/gi, '$1m³')
    .replace(/\^2(?![0-9])/g, '²')
    .replace(/\^3(?![0-9])/g, '³');
}

/**
 * Format simbol teknis penuh (untuk onBlur, live preview, dan ekspor Word/PDF).
 * Juga mengonversi "2500 m2" / "2500m2" di akhir kalimat menjadi "2500 m²" / "2500m²".
 */
export function formatTechnicalSymbols(raw: string): string {
  if (!raw || typeof raw !== 'string') return raw;
  if (raw.startsWith('data:image/') || raw.includes('base64,')) return raw;
  return formatTechnicalSymbolsLive(raw)
    .replace(/(\d\s*)(m)2(?=$|[\s),.;/])/gi, '$1m²')
    .replace(/(\d\s*)(m)3(?=$|[\s),.;/])/gi, '$1m³');
}

const SKIP_SYMBOL_KEYS = new Set([
  'id',
  'cloudId',
  'inspectionId',
  'itemId',
  'componentId',
  'categoryId',
  'driveFolderId',
  'driveFileId',
  'docxDriveFileId',
  'pdfDriveFileId',
  'reportNumber',
  'inspectorRegNumber',
  'inspectorCertNumber',
  'inspectionDate',
  'reportDate',
  'dataUrl',
  'image',
  'bapImage',
  'jointPhoto',
  'skpAhliImage',
  'skpPerusahaanImage',
  'img1',
  'img2',
  'img3',
  'sourceFileName',
  'fileName',
  'result',
]);

/**
 * Normalisasi rekursif simbol teknis pada payload template Word/Preview
 * agar output dokumen selalu rapi memakai ±, mm², m², m³.
 */
export function deepFormatTechnicalSymbols<T>(value: T, currentKey?: string): T {
  if (currentKey && SKIP_SYMBOL_KEYS.has(currentKey)) return value;
  if (typeof value === 'string') {
    return formatTechnicalSymbols(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepFormatTechnicalSymbols(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value as Record<string, any>)) {
      out[k] = deepFormatTechnicalSymbols(v, k);
    }
    return out as T;
  }
  return value;
}

/**
 * Toggle awalan "± " pada nilai dimensi (mis. "5 meter" <-> "± 5 meter").
 */
export function togglePlusMinusPrefix(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '± ';
  if (trimmed.startsWith('±')) {
    return trimmed.replace(/^±\s*/, '');
  }
  if (trimmed.startsWith('+-') || trimmed.startsWith('+/-')) {
    return `± ${trimmed.replace(/^(?:\+\/-|\+-)\s*/, '')}`;
  }
  return `± ${trimmed}`;
}

/**
 * Menambahkan satuan kuadrat/teknis ke akhir teks bila belum ada.
 */
export function appendUnitIfMissing(raw: string, unit: string): string {
  const trimmed = formatTechnicalSymbols(String(raw || '').trim());
  if (!trimmed) return unit;
  if (trimmed.toLowerCase().endsWith(unit.toLowerCase())) return trimmed;
  return `${trimmed} ${unit}`;
}
