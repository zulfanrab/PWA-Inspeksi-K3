// src/components/report/PayloadMeterBar.tsx
import { useState, useMemo } from 'react';
import { compressDataUrl, yieldToMain } from '../../utils/photoCompressor';
import {
  getJointDocPhoto,
  getOrderedDocPhotos,
  type DocPhotoItemState,
} from './DocumentationPhotoPicker';
import type { AttachmentPageItem } from './AttachmentSectionCard';

const MAX_SAFE_BYTES = 4.2 * 1024 * 1024; // 4.2 MB batas aman sebelum limit 4.5 MB server
const WARN_BYTES = 3.1 * 1024 * 1024;

interface PayloadMeterBarProps {
  photos: DocPhotoItemState[];
  bapAttachments: AttachmentPageItem[];
  extraAttachments: AttachmentPageItem[];
  skpPerusahaanImage?: string;
  skpAhliImage?: string;
  onUpdatePhotos: (updater: (prev: DocPhotoItemState[]) => DocPhotoItemState[]) => void;
  onUpdateBap: (next: AttachmentPageItem[]) => void;
  onUpdateExtra: (next: AttachmentPageItem[]) => void;
  onNotice?: (type: 'success' | 'info' | 'error', text: string) => void;
}

export function estimateFastReportPayloadBytes({
  photos,
  bapAttachments,
  extraAttachments,
  skpPerusahaanImage,
  skpAhliImage,
}: {
  photos: DocPhotoItemState[];
  bapAttachments: AttachmentPageItem[];
  extraAttachments: AttachmentPageItem[];
  skpPerusahaanImage?: string;
  skpAhliImage?: string;
}): number {
  const ordered = getOrderedDocPhotos(photos);
  const joint = getJointDocPhoto(photos);
  let bytes = 32 * 1024; // Overhead JSON form, checklist, narasi

  for (const p of ordered) {
    bytes += p.dataUrl ? p.dataUrl.length : 180 * 1024; // Estimasi foto Drive jika belum di-resolve lokal
  }
  if (joint) {
    bytes += joint.dataUrl ? joint.dataUrl.length : 220 * 1024;
  }
  for (const att of bapAttachments) {
    bytes += att.dataUrl ? att.dataUrl.length : 0;
  }
  for (const att of extraAttachments) {
    bytes += att.dataUrl ? att.dataUrl.length : 0;
  }
  if (skpPerusahaanImage) bytes += skpPerusahaanImage.length;
  if (skpAhliImage) bytes += skpAhliImage.length;
  return bytes;
}

export function PayloadMeterBar({
  photos,
  bapAttachments,
  extraAttachments,
  skpPerusahaanImage,
  skpAhliImage,
  onUpdatePhotos,
  onUpdateBap,
  onUpdateExtra,
  onNotice,
}: PayloadMeterBarProps) {
  const [compressing, setCompressing] = useState<{ done: number; total: number } | null>(null);

  const estimatedBytes = useMemo(
    () =>
      estimateFastReportPayloadBytes({
        photos,
        bapAttachments,
        extraAttachments,
        skpPerusahaanImage,
        skpAhliImage,
      }),
    [photos, bapAttachments, extraAttachments, skpPerusahaanImage, skpAhliImage]
  );

  const mb = estimatedBytes / (1024 * 1024);
  const maxMb = MAX_SAFE_BYTES / (1024 * 1024);
  const pct = Math.min(100, Math.round((estimatedBytes / MAX_SAFE_BYTES) * 100));

  const isOver = estimatedBytes > MAX_SAFE_BYTES;
  const isWarn = !isOver && estimatedBytes >= WARN_BYTES;

  const hasLocalMedia = useMemo(() => {
    const hasPhoto = photos.some((p) => (p.selectionOrder !== null || p.isJointPhoto) && p.dataUrl.includes('base64,'));
    const hasAtt = bapAttachments.some((a) => a.dataUrl.includes('base64,')) || extraAttachments.some((a) => a.dataUrl.includes('base64,'));
    return hasPhoto || hasAtt;
  }, [photos, bapAttachments, extraAttachments]);

  const handleCompressMedia = async () => {
    const selectedPhotoIds = new Set(
      photos.filter((p) => (p.selectionOrder !== null || p.isJointPhoto) && p.dataUrl.includes('base64,')).map((p) => p.id)
    );
    const total = selectedPhotoIds.size + bapAttachments.length + extraAttachments.length;
    if (total === 0) return;

    setCompressing({ done: 0, total });
    let done = 0;

    try {
      const targetPhotoDim = isOver ? 880 : 960;
      const targetPhotoQual = isOver ? 0.56 : 0.65;
      const targetAttDim = isOver ? 1050 : 1200;
      const targetAttQual = isOver ? 0.58 : 0.68;

      const compressedMap = new Map<string, string>();
      for (const p of photos) {
        if (!selectedPhotoIds.has(p.id)) continue;
        const nextUrl = await compressDataUrl(p.dataUrl, targetPhotoDim, targetPhotoQual);
        if (nextUrl && nextUrl.length < p.dataUrl.length) {
          compressedMap.set(p.id, nextUrl);
        }
        done++;
        setCompressing({ done, total });
        await yieldToMain();
      }
      if (compressedMap.size > 0) {
        onUpdatePhotos((prev) =>
          prev.map((p) => {
            const c = compressedMap.get(p.id);
            return c ? { ...p, dataUrl: c } : p;
          })
        );
      }

      if (bapAttachments.length > 0) {
        const nextBap: AttachmentPageItem[] = [];
        for (const att of bapAttachments) {
          const nextUrl = att.dataUrl.includes('base64,')
            ? await compressDataUrl(att.dataUrl, targetAttDim, targetAttQual)
            : att.dataUrl;
          nextBap.push(
            nextUrl && nextUrl.length < att.dataUrl.length ? { ...att, dataUrl: nextUrl } : att
          );
          done++;
          setCompressing({ done, total });
          await yieldToMain();
        }
        onUpdateBap(nextBap);
      }

      if (extraAttachments.length > 0) {
        const nextExtra: AttachmentPageItem[] = [];
        for (const att of extraAttachments) {
          const nextUrl = att.dataUrl.includes('base64,')
            ? await compressDataUrl(att.dataUrl, targetAttDim, targetAttQual)
            : att.dataUrl;
          nextExtra.push(
            nextUrl && nextUrl.length < att.dataUrl.length ? { ...att, dataUrl: nextUrl } : att
          );
          done++;
          setCompressing({ done, total });
          await yieldToMain();
        }
        onUpdateExtra(nextExtra);
      }

      onNotice?.('success', 'Foto & lampiran berhasil dikompresi ulang agar muat ke batas server.');
    } catch {
      onNotice?.('error', 'Sebagian media gagal dikompresi ulang.');
    } finally {
      setCompressing(null);
    }
  };

  return (
    <div
      className={`rounded-xl border px-3.5 py-2.5 space-y-2 ${
        isOver
          ? 'bg-red-50 border-red-200 text-red-900'
          : isWarn
          ? 'bg-amber-50 border-amber-200 text-amber-900'
          : 'bg-gray-50 border-gray-200 text-gray-700'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-extrabold">
              Ukuran Paket Ekspor: {mb.toFixed(2)} / {maxMb.toFixed(1)} MB
            </span>
            <span
              className={`px-1.5 py-0.5 rounded text-[9.5px] font-black uppercase ${
                isOver
                  ? 'bg-red-600 text-white'
                  : isWarn
                  ? 'bg-amber-500 text-white'
                  : 'bg-emerald-100 text-emerald-800'
              }`}
            >
              {isOver ? 'Melebihi Batas' : isWarn ? 'Mendekati Batas' : 'Aman'}
            </span>
          </div>
          {isOver && (
            <p className="text-[10.5px] text-red-700 mt-0.5">
              Terlalu besar untuk dikirim ke server (maks 4.2 MB). Kompres otomatis atau kurangi beberapa foto/halaman PDF.
            </p>
          )}
        </div>

        {(isWarn || isOver) && hasLocalMedia && (
          <button
            type="button"
            disabled={compressing !== null}
            onClick={handleCompressMedia}
            className={`px-2.5 py-1.5 rounded-lg text-[11px] font-extrabold transition-colors shrink-0 disabled:opacity-50 ${
              isOver
                ? 'bg-red-600 hover:bg-red-700 text-white'
                : 'bg-amber-600 hover:bg-amber-700 text-white'
            }`}
          >
            {compressing
              ? `⏳ Kompres ${compressing.done}/${compressing.total}...`
              : '🗜️ Kompres Ulang Otomatis'}
          </button>
        )}
      </div>

      <div className="w-full h-1.5 bg-white/80 border border-gray-200/70 rounded-full overflow-hidden">
        <div
          className={`h-full transition-all duration-300 ${
            isOver ? 'bg-red-600' : isWarn ? 'bg-amber-500' : 'bg-emerald-500'
          }`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}
