// src/utils/reportAutoFill.ts
// Katalog Auto-Fill cerdas dari Master Klien, Riwayat Inspeksi, & Arsip Laporan Lokal
import { ClientRepository, db } from '../db/db';

const ROMAN_MONTHS = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'];
const LAST_INSPECTOR_KEY = 'aksara_last_inspector_id';

export interface ClientAutoFillEntry {
  name: string;
  address: string;
  lastIppReport?: any;
  lastIlReport?: any;
  reportCount: number;
}

/**
 * Menggabungkan data perusahaan + alamat + laporan terakhir dari Master Klien, Arsip Laporan, dan Riwayat Inspeksi.
 */
export async function loadClientAutoFillCatalog(): Promise<ClientAutoFillEntry[]> {
  const [clients, reports, sessions] = await Promise.all([
    ClientRepository.getAll('recent').catch(() => []),
    db.reports.toArray().catch(() => []),
    db.inspection_sessions.toArray().catch(() => []),
  ]);

  const byKey = new Map<string, ClientAutoFillEntry>();

  const upsert = (rawName: unknown, rawAddress: unknown): ClientAutoFillEntry | null => {
    const name = String(rawName || '').trim();
    if (!name) return null;
    const key = name.toLowerCase();
    const addr = String(rawAddress || '').trim();
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.address && addr) existing.address = addr;
      return existing;
    }
    const created: ClientAutoFillEntry = {
      name,
      address: addr,
      reportCount: 0,
    };
    byKey.set(key, created);
    return created;
  };

  // 1. Dari Master Klien (alamat resmi paling bersih)
  clients.forEach((c) => upsert(c.name, c.address));

  // 2. Dari Arsip Laporan (urutkan terbaru dulu)
  const sortedReports = [...reports].sort((a, b) => {
    const ta = new Date(a?.updatedAt || a?.createdAt || 0).getTime();
    const tb = new Date(b?.updatedAt || b?.createdAt || 0).getTime();
    return tb - ta;
  });

  sortedReports.forEach((rep) => {
    const entry = upsert(rep?.generalData?.companyName, rep?.generalData?.companyAddress);
    if (!entry) return;
    entry.reportCount += 1;
    const code = String(rep?.inspectionTypeCode || '').toUpperCase();
    if (code === 'IPP' && !entry.lastIppReport) {
      entry.lastIppReport = rep;
    } else if (code === 'IL' && !entry.lastIlReport) {
      entry.lastIlReport = rep;
    }
  });

  // 3. Dari Riwayat Inspeksi
  sessions.forEach((s) => {
    upsert(s.clientName, s.unitData?.alamatPerusahaan || s.unitData?.lokasiUnit);
  });

  return Array.from(byKey.values()).sort((a, b) => {
    if (b.reportCount !== a.reportCount) return b.reportCount - a.reportCount;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Menghasilkan saran nomor laporan berikutnya secara instan berbasis arsip lokal
 * (Format: "001 / ARP / IPP / XII / 2026").
 */
export async function suggestLocalReportNumber(
  typeCode: 'IPP' | 'IL',
  reportDateIso?: string
): Promise<string> {
  const refDate = reportDateIso ? new Date(`${reportDateIso}T12:00:00+07:00`) : new Date();
  const validDate = isNaN(refDate.getTime()) ? new Date() : refDate;
  const year = validDate.getFullYear();
  const month = validDate.getMonth() + 1;
  const roman = ROMAN_MONTHS[month] || String(month);

  let maxSeq = 0;
  try {
    const allReports = await db.reports.toArray();
    for (const r of allReports) {
      if (String(r?.inspectionTypeCode || '').toUpperCase() !== typeCode) continue;
      const numStr = String(r?.reportNumber || '').trim();
      if (!numStr) continue;
      if (numStr.includes(String(year))) {
        const m = numStr.match(/^\s*(\d{1,5})\s*\//);
        if (m) {
          const parsed = parseInt(m[1], 10);
          if (!isNaN(parsed) && parsed > maxSeq) maxSeq = parsed;
        }
      }
    }
  } catch {
    // fallback ke 001
  }

  const nextPadded = String(maxSeq + 1).padStart(3, '0');
  return `${nextPadded} / ARP / ${typeCode} / ${roman} / ${year}`;
}

export function getLastInspectorId(): string {
  try {
    return localStorage.getItem(LAST_INSPECTOR_KEY) || '';
  } catch {
    return '';
  }
}

export function saveLastInspectorId(id: string): void {
  try {
    if (id) localStorage.setItem(LAST_INSPECTOR_KEY, id);
  } catch {
    // ignore storage quota errors
  }
}
