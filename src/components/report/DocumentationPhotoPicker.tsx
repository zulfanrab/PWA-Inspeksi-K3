// src/components/report/DocumentationPhotoPicker.tsx
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  compressFileToDataUrl,
  rotateImageDataUrl90,
  yieldToMain,
} from '../../utils/photoCompressor';
import { isHeicFile } from '../../utils/heicConvert';
import { registerBackInterceptor } from '../../utils/navigationGuard';

export interface DocPhotoItemState {
  id: string;
  dataUrl: string;
  driveFileId?: string;
  fileName?: string;
  caption: string;
  /** null = belum dipilih; 1, 2, 3, ... = urutan foto pada lampiran Dokumentasi Pemeriksaan */
  selectionOrder: number | null;
  /** true = dipilih khusus sebagai Foto Bersama Pihak Perusahaan */
  isJointPhoto: boolean;
  /** true = diunggah langsung di tahap Narasi & Foto */
  isUploaded?: boolean;
}

export interface AiPhotoSuggestionItem {
  id: string;
  caption: string;
  isJointPhoto?: boolean;
}

function cleanCaptionFromFileName(fileName: string, fallbackIdx: number): string {
  const noExt = fileName.replace(/\.[^.]+$/, '').trim();
  const cleaned = noExt.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  // Hindari nama acak kamera seperti IMG_20260712_102344 atau WhatsApp Image ...
  if (
    !cleaned ||
    /^(img|dsc|pxl|vid|wa|whatsapp image|photo|screenshot)[\s0-9]*$/i.test(cleaned) ||
    /^[0-9\s]+$/.test(cleaned)
  ) {
    return `Dokumentasi Pemeriksaan ${fallbackIdx}`;
  }
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function isSupportedImageFile(file: File): boolean {
  if (isHeicFile(file)) return true;
  if (file.type && file.type.startsWith('image/')) return true;
  return /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(file.name || '');
}

/**
 * Inisialisasi state foto laporan dari foto inspeksi lapangan + foto tambahan tersimpan.
 */
export function initDocPhotos(sourcePhotos: any[] = [], initialReportData?: any): DocPhotoItemState[] {
  const docMeta = initialReportData?.photoDocumentation;
  const savedOrderIds: string[] = Array.isArray(docMeta?.selectedOrderIds)
    ? docMeta.selectedOrderIds.map((v: any) => String(v))
    : [];
  const savedJointId = docMeta?.jointPhotoId ? String(docMeta.jointPhotoId) : '';
  const savedCaptions: Record<string, string> =
    docMeta?.captionsById && typeof docMeta.captionsById === 'object' ? docMeta.captionsById : {};
  const savedPhotosArr: any[] = Array.isArray(docMeta?.photos) ? docMeta.photos : [];
  const savedJointDataUrl = typeof docMeta?.jointPhoto === 'string' ? docMeta.jointPhoto : '';

  const items: DocPhotoItemState[] = (sourcePhotos || []).map((p: any, idx: number) => {
    const id = p?.id !== undefined && p?.id !== null && String(p.id) !== '' ? String(p.id) : String(idx);
    const driveId = p?.driveFileId ? String(p.driveFileId) : '';
    const isJoint = Boolean(savedJointId && (savedJointId === id || (driveId && savedJointId === driveId)));
    let orderIdx = savedOrderIds.indexOf(id);
    if (orderIdx < 0 && driveId) {
      orderIdx = savedOrderIds.indexOf(driveId);
    }
    const selectionOrder = !isJoint && orderIdx >= 0 ? orderIdx + 1 : null;

    return {
      id,
      dataUrl: p?.dataUrl || '',
      driveFileId: p?.driveFileId,
      fileName: p?.fileName,
      caption:
        savedCaptions[id] ||
        (driveId ? savedCaptions[driveId] : '') ||
        p?.caption ||
        p?.fileName ||
        `Dokumentasi Pemeriksaan ${idx + 1}`,
      selectionOrder,
      isJointPhoto: isJoint,
    };
  });

  // Gabungkan foto tambahan yang pernah diunggah langsung di tahap Narasi & Foto
  // (atau laporan instan tanpa sourcePhotos / laporan yang disync dari perangkat lain)
  const existingIdSet = new Set<string>();
  items.forEach((it) => {
    existingIdSet.add(it.id);
    if (it.driveFileId) existingIdSet.add(it.driveFileId);
  });

  savedPhotosArr.forEach((p: any, idx: number) => {
    const candidateId = String(p?.sourceId || p?.id || savedOrderIds[idx] || `saved_${idx}`);
    if (existingIdSet.has(candidateId)) return;
    if (!p?.dataUrl && !p?.driveFileId) return;

    const orderIdx = savedOrderIds.indexOf(candidateId);
    items.push({
      id: candidateId,
      dataUrl: p?.dataUrl || '',
      driveFileId: p?.driveFileId,
      fileName: p?.fileName,
      caption: savedCaptions[candidateId] || p?.caption || `Dokumentasi Pemeriksaan ${items.length + 1}`,
      selectionOrder: orderIdx >= 0 ? orderIdx + 1 : idx + 1,
      isJointPhoto: false,
      isUploaded: true,
    });
    existingIdSet.add(candidateId);
  });

  if (savedJointDataUrl && !items.some((it) => it.isJointPhoto)) {
    const jId = savedJointId || 'saved_joint_photo';
    if (!existingIdSet.has(jId)) {
      items.push({
        id: jId,
        dataUrl: savedJointDataUrl,
        caption: savedCaptions[jId] || 'Foto Bersama Pihak Perusahaan',
        selectionOrder: null,
        isJointPhoto: true,
        isUploaded: true,
      });
    }
  }

  return normalizeSequentialOrders(items);
}

/** Mengambil data URL base64 foto dari state lokal atau proxy Drive dengan pengecekan error HTTP. */
export async function resolveDocPhotoDataUrl(
  photo: Pick<DocPhotoItemState, 'dataUrl' | 'driveFileId'>,
  apiBase: string
): Promise<string> {
  if (photo.dataUrl && photo.dataUrl.includes('base64,')) return photo.dataUrl;
  if (!photo.driveFileId) return '';
  const res = await fetch(`${apiBase}/api/photo-proxy?fileId=${encodeURIComponent(photo.driveFileId)}`);
  if (!res.ok) {
    throw new Error(`Gagal memuat foto Drive (HTTP ${res.status})`);
  }
  const blob = await res.blob();
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Gagal membaca data foto.'));
    reader.readAsDataURL(blob);
  });
}

/** Rapikan ulang nomor urutan agar selalu beruntun 1, 2, 3, ... tanpa celah angka. */
export function normalizeSequentialOrders(items: DocPhotoItemState[]): DocPhotoItemState[] {
  const ordered = items
    .filter((p) => p.selectionOrder !== null && !p.isJointPhoto)
    .sort((a, b) => (a.selectionOrder ?? 0) - (b.selectionOrder ?? 0));

  const rankMap = new Map<string, number>();
  ordered.forEach((p, idx) => rankMap.set(p.id, idx + 1));

  return items.map((item) => {
    if (item.isJointPhoto) {
      return { ...item, selectionOrder: null };
    }
    const rank = rankMap.get(item.id) ?? null;
    return item.selectionOrder === rank ? item : { ...item, selectionOrder: rank };
  });
}

/** Mengambil daftar foto dokumentasi terurut sesuai klik pengguna (#1, #2, #3, ...). */
export function getOrderedDocPhotos(photos: DocPhotoItemState[]): DocPhotoItemState[] {
  return photos
    .filter((p) => p.selectionOrder !== null && !p.isJointPhoto)
    .sort((a, b) => (a.selectionOrder ?? 0) - (b.selectionOrder ?? 0));
}

/** Mengambil foto yang dipilih sebagai Foto Bersama Pihak Perusahaan. */
export function getJointDocPhoto(photos: DocPhotoItemState[]): DocPhotoItemState | undefined {
  return photos.find((p) => p.isJointPhoto);
}

/** Toggle pilihan foto ke dalam urutan dokumentasi (gaya pilih foto TikTok / Instagram). */
export function toggleDocPhotoOrder(prev: DocPhotoItemState[], photoId: string): DocPhotoItemState[] {
  const target = prev.find((p) => p.id === photoId);
  if (!target) return prev;

  if (target.selectionOrder !== null && !target.isJointPhoto) {
    const next = prev.map((item) =>
      item.id === photoId ? { ...item, selectionOrder: null } : item
    );
    return normalizeSequentialOrders(next);
  }

  const maxOrder = prev.reduce(
    (max, item) => (!item.isJointPhoto && item.selectionOrder !== null && item.selectionOrder > max ? item.selectionOrder : max),
    0
  );

  const next = prev.map((item) =>
    item.id === photoId
      ? { ...item, selectionOrder: maxOrder + 1, isJointPhoto: false }
      : item
  );
  return normalizeSequentialOrders(next);
}

/** Geser posisi urutan foto dokumentasi ke kiri (-1) atau kanan (+1). */
export function moveDocPhotoOrder(prev: DocPhotoItemState[], photoId: string, delta: -1 | 1): DocPhotoItemState[] {
  const ordered = getOrderedDocPhotos(prev);
  const idx = ordered.findIndex((p) => p.id === photoId);
  const targetIdx = idx + delta;
  if (idx < 0 || targetIdx < 0 || targetIdx >= ordered.length) return prev;

  const swapped = [...ordered];
  const tmp = swapped[idx];
  swapped[idx] = swapped[targetIdx];
  swapped[targetIdx] = tmp;

  const rankMap = new Map<string, number>();
  swapped.forEach((p, i) => rankMap.set(p.id, i + 1));

  return prev.map((item) =>
    rankMap.has(item.id) ? { ...item, selectionOrder: rankMap.get(item.id)! } : item
  );
}

/** Pilih semua foto non-Foto-Bersama secara berurutan. */
export function selectAllDocPhotosInOrder(prev: DocPhotoItemState[]): DocPhotoItemState[] {
  const ordered = getOrderedDocPhotos(prev);
  let nextOrder = ordered.length + 1;
  return normalizeSequentialOrders(
    prev.map((item) => {
      if (item.isJointPhoto || item.selectionOrder !== null) return item;
      return { ...item, selectionOrder: nextOrder++ };
    })
  );
}

/** Hapus 1 foto dari daftar laporan (tidak menghapus dari sesi inspeksi asli). */
export function removeDocPhoto(prev: DocPhotoItemState[], photoId: string): DocPhotoItemState[] {
  return normalizeSequentialOrders(prev.filter((item) => item.id !== photoId));
}

/** Pilih atau lepas satu foto khusus sebagai Foto Bersama Pihak Perusahaan. */
export function toggleJointDocPhoto(prev: DocPhotoItemState[], photoId: string): DocPhotoItemState[] {
  const target = prev.find((p) => p.id === photoId);
  if (!target) return prev;

  const willSelect = !target.isJointPhoto;
  const next = prev.map((item) => {
    if (item.id === photoId) {
      return {
        ...item,
        isJointPhoto: willSelect,
        selectionOrder: willSelect ? null : item.selectionOrder,
      };
    }
    return willSelect ? { ...item, isJointPhoto: false } : item;
  });

  return normalizeSequentialOrders(next);
}

/** Kosongkan pilihan Foto Bersama tanpa mengubah urutan foto dokumentasi lainnya. */
export function clearJointDocPhoto(prev: DocPhotoItemState[]): DocPhotoItemState[] {
  return prev.map((item) => (item.isJointPhoto ? { ...item, isJointPhoto: false } : item));
}

/** Pangkas jumlah foto dokumentasi terpilih hingga maksimal `targetCount` (menjaga #1..#targetCount). */
export function trimDocPhotosToCount(prev: DocPhotoItemState[], targetCount: number): DocPhotoItemState[] {
  const next = prev.map((item) =>
    item.selectionOrder !== null && item.selectionOrder > targetCount
      ? { ...item, selectionOrder: null }
      : item
  );
  return normalizeSequentialOrders(next);
}

/** Reset semua pilihan foto dokumentasi & foto bersama kembali ke nol. */
export function resetDocPhotoSelection(prev: DocPhotoItemState[]): DocPhotoItemState[] {
  return prev.map((item) => ({ ...item, selectionOrder: null, isJointPhoto: false }));
}

/** Terapkan saran caption & pengelompokan dari AI secara berurutan. */
export function applyAiPhotoSuggestions(
  prev: DocPhotoItemState[],
  aiItems: AiPhotoSuggestionItem[]
): DocPhotoItemState[] {
  const jointCandidate = aiItems.find((it) => Boolean(it.isJointPhoto));
  const jointId = jointCandidate ? String(jointCandidate.id) : '';
  const orderedIds: string[] = aiItems
    .filter((it) => String(it.id) !== jointId)
    .map((it) => String(it.id));

  const next = prev.map((p) => {
    const match = aiItems.find((it) => String(it.id) === p.id);
    if (!match) return p;

    const isJoint = Boolean(jointId && p.id === jointId);
    const seqIdx = orderedIds.indexOf(p.id);
    return {
      ...p,
      caption: match.caption || p.caption,
      isJointPhoto: isJoint,
      selectionOrder: isJoint ? null : seqIdx >= 0 ? seqIdx + 1 : p.selectionOrder,
    };
  });

  return normalizeSequentialOrders(next);
}

/** Bangun metadata ringan agar saat Edit Laporan urutan & Foto Bersama tersimpan utuh. */
export function buildPhotoSelectionMeta(photos: DocPhotoItemState[]) {
  const ordered = getOrderedDocPhotos(photos);
  const joint = getJointDocPhoto(photos);
  const captionsById: Record<string, string> = {};
  photos.forEach((p) => {
    captionsById[p.id] = p.caption || '';
  });
  return {
    selectedOrderIds: ordered.map((p) => p.id),
    jointPhotoId: joint?.id || '',
    captionsById,
  };
}

interface DocumentationPhotoPickerProps {
  photos: DocPhotoItemState[];
  onChange: React.Dispatch<React.SetStateAction<DocPhotoItemState[]>>;
  apiBase: string;
  onAutoCategorize?: () => void;
  aiLoading?: boolean;
}

/**
 * Pemilih & Pengunggah Foto Dokumentasi (Drag & Drop + Multi-Upload + Urutan Gaya TikTok/IG + Foto Bersama):
 * - Bisa langsung drag & drop atau pilih banyak foto (JPG, PNG, WebP, HEIC iPhone) tanpa harus upload dari awal
 * - Ketuk foto satu per satu untuk menetapkan urutan Foto #1, #2, #3, dst.
 * - Pilih 1 foto khusus untuk bagian "Foto Bersama Pihak Perusahaan"
 */
export function DocumentationPhotoPicker({
  photos,
  onChange,
  apiBase,
  onAutoCategorize,
  aiLoading = false,
}: DocumentationPhotoPickerProps) {
  const orderedPhotos = useMemo(() => getOrderedDocPhotos(photos), [photos]);
  const jointPhoto = useMemo(() => getJointDocPhoto(photos), [photos]);
  const nextOrder = orderedPhotos.length + 1;
  const remainder = orderedPhotos.length % 3;
  const targetTrim = orderedPhotos.length - remainder;

  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ current: number; total: number } | null>(null);
  const [uploadFeedback, setUploadFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [lightboxPhotoId, setLightboxPhotoId] = useState<string | null>(null);
  const [rotatingPhotoId, setRotatingPhotoId] = useState<string | null>(null);

  const lightboxIdx = useMemo(
    () => (lightboxPhotoId ? photos.findIndex((p) => p.id === lightboxPhotoId) : -1),
    [photos, lightboxPhotoId]
  );
  const lightboxPhoto = lightboxIdx >= 0 ? photos[lightboxIdx] : null;

  useEffect(() => {
    if (!lightboxPhotoId) return;
    if (lightboxIdx < 0) {
      setLightboxPhotoId(null);
      return;
    }
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const unregister = registerBackInterceptor(() => {
      setLightboxPhotoId(null);
      return true;
    });
    const onKeyDown = (e: KeyboardEvent) => {
      const activeTag = (document.activeElement?.tagName || '').toLowerCase();
      if (e.key === 'Escape') {
        setLightboxPhotoId(null);
        return;
      }
      if (activeTag === 'input' || activeTag === 'textarea') return;
      if (e.key === 'ArrowLeft' && lightboxIdx > 0) {
        setLightboxPhotoId(photos[lightboxIdx - 1].id);
      } else if (e.key === 'ArrowRight' && lightboxIdx < photos.length - 1) {
        setLightboxPhotoId(photos[lightboxIdx + 1].id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      unregister();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [lightboxPhotoId, lightboxIdx, photos]);

  const resolveSrc = (p: DocPhotoItemState) =>
    p.dataUrl || (p.driveFileId ? `${apiBase}/api/photo-proxy?fileId=${p.driveFileId}` : '');

  const handleRotatePhoto = async (photo: DocPhotoItemState) => {
    if (rotatingPhotoId) return;
    setRotatingPhotoId(photo.id);
    try {
      const rawSrc =
        photo.dataUrl && photo.dataUrl.includes('base64,')
          ? photo.dataUrl
          : await resolveDocPhotoDataUrl(photo, apiBase);
      if (!rawSrc) {
        setUploadFeedback({ type: 'error', text: 'Foto belum dapat dimuat untuk diputar.' });
        return;
      }
      const rotated = await rotateImageDataUrl90(rawSrc, 'cw', 0.85);
      onChange((prev) =>
        prev.map((item) => (item.id === photo.id ? { ...item, dataUrl: rotated } : item))
      );
    } catch (err: any) {
      setUploadFeedback({ type: 'error', text: `Gagal memutar foto: ${err?.message || 'error'}` });
    } finally {
      setRotatingPhotoId(null);
    }
  };

  const ingestImageFiles = async (rawFiles: File[]) => {
    const validFiles = rawFiles.filter(isSupportedImageFile);
    if (validFiles.length === 0) {
      setUploadFeedback({
        type: 'error',
        text: 'Format file tidak didukung. Gunakan foto JPG, PNG, WebP, atau HEIC (iPhone).',
      });
      return;
    }

    setUploadFeedback(null);
    setUploadProgress({ current: 0, total: validFiles.length });

    const newlyProcessed: Array<{ dataUrl: string; fileName: string }> = [];
    let failedCount = 0;

    for (let i = 0; i < validFiles.length; i++) {
      const file = validFiles[i];
      setUploadProgress({ current: i + 1, total: validFiles.length });
      try {
        const compressed = await compressFileToDataUrl(file, 1280, 0.8);
        if (compressed && compressed.includes('base64,')) {
          newlyProcessed.push({ dataUrl: compressed, fileName: file.name || `Foto_${i + 1}.jpg` });
        } else {
          failedCount++;
        }
      } catch (err) {
        console.warn('[DocumentationPhotoPicker] Gagal proses foto:', file.name, err);
        failedCount++;
      }
      await yieldToMain();
    }

    if (newlyProcessed.length > 0) {
      onChange((prev) => {
        let currentMaxOrder = prev.reduce(
          (max, item) => (!item.isJointPhoto && item.selectionOrder !== null && item.selectionOrder > max ? item.selectionOrder : max),
          0
        );
        const startIdx = prev.length;
        const addedItems: DocPhotoItemState[] = newlyProcessed.map((entry, idx) => ({
          id: `upload_${Date.now().toString(36)}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
          dataUrl: entry.dataUrl,
          fileName: entry.fileName,
          caption: cleanCaptionFromFileName(entry.fileName, startIdx + idx + 1),
          selectionOrder: ++currentMaxOrder,
          isJointPhoto: false,
          isUploaded: true,
        }));
        return normalizeSequentialOrders([...prev, ...addedItems]);
      });

      setUploadFeedback({
        type: 'success',
        text:
          failedCount > 0
            ? `${newlyProcessed.length} foto ditambahkan & langsung masuk urutan (${failedCount} file dilewati).`
            : `${newlyProcessed.length} foto berhasil ditambahkan & otomatis masuk urutan dokumentasi.`,
      });
    } else {
      setUploadFeedback({
        type: 'error',
        text: 'Gagal membaca file gambar. Pastikan file tidak rusak.',
      });
    }

    setUploadProgress(null);
  };

  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    await ingestImageFiles(files);
  };

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    if (e.dataTransfer.types?.includes('Files')) {
      setIsDraggingOver(true);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDraggingOver(false);
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDraggingOver(false);
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length === 0) return;
    await ingestImageFiles(files);
  };

  const handlePaste = async (e: React.ClipboardEvent) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgFiles = items
      .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
      .map((it) => it.getAsFile())
      .filter((f): f is File => Boolean(f));
    if (imgFiles.length > 0) {
      e.preventDefault();
      await ingestImageFiles(imgFiles);
    }
  };

  return (
    <div
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onPaste={handlePaste}
      className={`relative bg-white rounded-2xl border-2 p-4 space-y-3.5 transition-all ${
        isDraggingOver
          ? 'border-emerald-500 bg-emerald-50/40 ring-4 ring-emerald-200/60'
          : 'border-gray-200'
      }`}
    >
      {/* Overlay Visual Saat User Menarik File ke Atas Area Foto */}
      {isDraggingOver && (
        <div className="pointer-events-none absolute inset-0 z-20 rounded-2xl bg-emerald-600/10 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="bg-white border-2 border-dashed border-emerald-500 rounded-2xl px-6 py-4 text-center shadow-lg">
            <p className="text-2xl mb-1">📥</p>
            <p className="text-xs font-extrabold text-emerald-800">
              Lepaskan Foto di Sini untuk Langsung Ditambahkan
            </p>
            <p className="text-[11px] text-emerald-600 mt-0.5">
              Otomatis dikompres &amp; masuk urutan dokumentasi
            </p>
          </div>
        </div>
      )}

      {/* Input File Tersembunyi (Multi-Foto + HEIC) */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/*,.heic,.heif"
        onChange={handleFileInputChange}
        disabled={uploadProgress !== null}
        className="hidden"
      />

      {/* Header Bagian Dokumentasi Foto */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-extrabold text-gray-800 uppercase tracking-wider">
              Dokumentasi Foto Laporan
            </h3>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
              {orderedPhotos.length} Foto Dokumentasi
            </span>
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                jointPhoto
                  ? 'bg-amber-50 text-amber-800 border-amber-300'
                  : 'bg-gray-100 text-gray-500 border-gray-200'
              }`}
            >
              {jointPhoto ? '1 Foto Bersama' : '0 Foto Bersama'}
            </span>
          </div>
          <p className="text-[11px] text-gray-500 leading-relaxed">
            <strong>Tarik &amp; lepas (Drag &amp; Drop)</strong> atau unggah foto langsung di sini, ketuk untuk mengatur urutan (<strong>3 foto/baris</strong>), lalu pilih 1 <strong>Foto Bersama</strong>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploadProgress !== null}
            className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold transition-colors disabled:opacity-50"
          >
            {uploadProgress
              ? `⏳ Proses ${uploadProgress.current}/${uploadProgress.total}...`
              : '+ Upload Foto'}
          </button>
          {photos.length > 0 && orderedPhotos.length < photos.filter((p) => !p.isJointPhoto).length && (
            <button
              type="button"
              onClick={() => onChange((prev) => selectAllDocPhotosInOrder(prev))}
              className="px-2.5 py-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-800 text-[11px] font-bold transition-colors"
            >
              ✓ Pilih Semua
            </button>
          )}
          {(orderedPhotos.length > 0 || jointPhoto) && (
            <button
              type="button"
              onClick={() => onChange((prev) => resetDocPhotoSelection(prev))}
              className="px-2.5 py-1.5 rounded-lg bg-gray-100 hover:bg-red-50 border border-gray-200 hover:border-red-200 text-gray-700 hover:text-red-700 text-[11px] font-bold transition-colors"
            >
              ↺ Reset Pilihan
            </button>
          )}
          {onAutoCategorize && photos.length > 0 && (
            <button
              type="button"
              onClick={onAutoCategorize}
              disabled={aiLoading}
              className="px-3 py-1.5 rounded-lg bg-indigo-50 border border-indigo-200 text-indigo-700 text-[11px] font-bold hover:bg-indigo-100 disabled:opacity-50"
            >
              {aiLoading ? 'Menyusun...' : '✨ Susun & Caption AI'}
            </button>
          )}
        </div>
      </div>

      {/* Dropzone Drag & Drop Interaktif (Selalu Tersedia — Luas saat kosong, Ringkas saat sudah ada foto) */}
      <div
        role="button"
        tabIndex={0}
        onClick={() => fileInputRef.current?.click()}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            fileInputRef.current?.click();
          }
        }}
        className={`w-full rounded-xl border-2 border-dashed transition-all cursor-pointer flex items-center justify-center text-center ${
          photos.length === 0 ? 'p-6 flex-col gap-2' : 'px-4 py-2.5 flex-row gap-3'
        } ${
          isDraggingOver
            ? 'border-emerald-500 bg-emerald-50'
            : 'border-emerald-300/80 bg-emerald-50/30 hover:bg-emerald-50/70 hover:border-emerald-400'
        }`}
      >
        <span className={photos.length === 0 ? 'text-3xl' : 'text-lg shrink-0'}>📤</span>
        <div className={photos.length === 0 ? 'space-y-1' : 'text-left flex-1 min-w-0'}>
          <p className="text-xs font-extrabold text-emerald-900">
            {uploadProgress
              ? `Mengompres & menambahkan foto (${uploadProgress.current}/${uploadProgress.total})...`
              : photos.length === 0
              ? 'Tarik & Lepas (Drag & Drop) Foto ke Sini atau Klik untuk Memilih'
              : 'Tarik & Lepas foto tambahan ke sini atau klik untuk menambah foto dari perangkat'}
          </p>
          <p className="text-[10.5px] text-emerald-700/80">
            Mendukung multi-foto (JPG, PNG, WebP, HEIC iPhone) &amp; Paste (Ctrl+V) • Tidak perlu buat sesi inspeksi dari awal
          </p>
        </div>
      </div>

      {uploadFeedback && (
        <div
          className={`px-3 py-2 rounded-xl text-[11px] font-bold flex items-center justify-between gap-2 border ${
            uploadFeedback.type === 'success'
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
              : 'bg-red-50 text-red-700 border-red-200'
          }`}
        >
          <span>{uploadFeedback.type === 'success' ? '✅' : '⚠️'} {uploadFeedback.text}</span>
          <button
            type="button"
            onClick={() => setUploadFeedback(null)}
            className="text-xs opacity-60 hover:opacity-100 px-1"
          >
            ✕
          </button>
        </div>
      )}

      {/* Slot Khusus Foto Bersama Pihak Perusahaan */}
      {photos.length > 0 && (
        jointPhoto ? (
          <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-300 flex items-center gap-3">
            <img
              src={resolveSrc(jointPhoto)}
              alt={jointPhoto.caption}
              className="w-14 h-14 object-cover rounded-lg border border-amber-300 shrink-0 bg-amber-100"
            />
            <div className="flex-1 min-w-0">
              <p className="text-[11px] font-extrabold text-amber-900">
                ★ Terpilih sebagai Foto Bersama Pihak Perusahaan
              </p>
              <p className="text-[11px] text-amber-800 truncate">
                {jointPhoto.caption || 'Foto Bersama Pihak Perusahaan'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => onChange((prev) => clearJointDocPhoto(prev))}
              className="px-2.5 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-800 text-[10px] font-bold hover:bg-amber-100 shrink-0"
            >
              Lepas
            </button>
          </div>
        ) : (
          <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-800 font-medium">
            👥 <strong>Foto Bersama Pihak Perusahaan belum dipilih.</strong> Klik tombol{' '}
            <span className="font-bold">👥 Jadikan Foto Bersama</span> pada salah satu foto di bawah.
          </div>
        )
      )}

      {/* Strip Urutan Foto Dokumentasi Terpilih (#1 -> #2 -> #3 ...) dengan Geser Kiri/Kanan */}
      {photos.length > 0 && (
        orderedPhotos.length > 0 ? (
          <div className="p-2.5 rounded-xl bg-emerald-50/70 border border-emerald-200 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-bold text-emerald-900">
                Urutan Foto Dokumentasi Terpilih ({orderedPhotos.length}):
              </span>
              <span className="text-[10px] text-emerald-700">
                Geser ◀ ▶ untuk tukar urutan, atau × untuk lepas
              </span>
            </div>
            <div className="flex items-center gap-2.5 overflow-x-auto pb-1">
              {orderedPhotos.map((item, idx) => (
                <div key={item.id} className="relative shrink-0 flex flex-col items-center gap-1">
                  <div className="relative">
                    <img
                      src={resolveSrc(item)}
                      alt={item.caption}
                      className="w-14 h-14 object-cover rounded-lg border-2 border-emerald-500 bg-gray-100"
                    />
                    <span className="absolute -top-1.5 -left-1.5 w-5 h-5 rounded-full bg-emerald-600 text-white text-[10px] font-black flex items-center justify-center shadow border border-white">
                      {item.selectionOrder}
                    </span>
                    <button
                      type="button"
                      onClick={() => onChange((prev) => toggleDocPhotoOrder(prev, item.id))}
                      title={`Lepas Foto #${item.selectionOrder}`}
                      aria-label={`Lepas Foto #${item.selectionOrder}`}
                      className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-white text-gray-700 hover:bg-red-600 hover:text-white border border-gray-300 text-[10px] font-black flex items-center justify-center shadow"
                    >
                      ×
                    </button>
                  </div>
                  {orderedPhotos.length > 1 && (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => onChange((prev) => moveDocPhotoOrder(prev, item.id, -1))}
                        className="px-1.5 py-0.5 rounded bg-white border border-emerald-200 text-[9px] font-bold text-emerald-700 disabled:opacity-30"
                        title="Geser ke kiri"
                      >
                        ◀
                      </button>
                      <button
                        type="button"
                        disabled={idx === orderedPhotos.length - 1}
                        onClick={() => onChange((prev) => moveDocPhotoOrder(prev, item.id, 1))}
                        className="px-1.5 py-0.5 rounded bg-white border border-emerald-200 text-[9px] font-bold text-emerald-700 disabled:opacity-30"
                        title="Geser ke kanan"
                      >
                        ▶
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="p-2.5 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-[11px] text-slate-600 font-medium text-center">
            👆 <strong>Belum ada foto dokumentasi yang dipilih.</strong> Ketuk gambar di bawah secara berurutan atau tekan <strong>✓ Pilih Semua</strong>.
          </div>
        )
      )}

      {/* Info Kerapian Baris (3 foto per baris di dokumen Word) */}
      {orderedPhotos.length > 0 && remainder !== 0 && (
        <div className="p-2.5 rounded-xl bg-blue-50 border border-blue-200 text-[11px] text-blue-800 flex flex-wrap items-center justify-between gap-2">
          <span>
            ℹ️ Terpilih <strong>{orderedPhotos.length} foto dokumentasi</strong> (laporan menyusun{' '}
            <strong>3 foto per baris</strong>). Tambah <strong>{3 - remainder}</strong> foto lagi atau kurangi{' '}
            <strong>{remainder}</strong> foto terakhir agar baris terakhir terisi penuh tanpa kotak kosong.
          </span>
          {targetTrim >= 3 && (
            <button
              type="button"
              onClick={() => onChange((prev) => trimDocPhotosToCount(prev, targetTrim))}
              className="px-2.5 py-1 rounded-lg bg-blue-600 text-white font-bold text-[10px] hover:bg-blue-700 shrink-0"
            >
              Kurangi Jadi {targetTrim} Foto
            </button>
          )}
        </div>
      )}

      {/* Galeri Pilih Foto */}
      {photos.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 sm:gap-3">
          {photos.map((p) => {
            const isOrdered = p.selectionOrder !== null && !p.isJointPhoto;
            return (
              <div
                key={p.id}
                className={`p-2 rounded-xl border space-y-2 transition-all ${
                  p.isJointPhoto
                    ? 'border-amber-500 bg-amber-50/70 ring-2 ring-amber-200'
                    : isOrdered
                    ? 'border-emerald-500 bg-emerald-50/50 ring-2 ring-emerald-200'
                    : 'border-gray-200 bg-white hover:border-emerald-300'
                }`}
              >
                <div className="relative">
                  {/* Thumbnail Bisa Diketuk Langsung untuk Pilih/Batal Urutan */}
                  <button
                    type="button"
                    onClick={() => onChange((prev) => toggleDocPhotoOrder(prev, p.id))}
                    title={
                      isOrdered
                        ? `Batal pilih Foto ke-${p.selectionOrder}`
                        : `Ketuk untuk menjadikan Foto ke-${nextOrder}`
                    }
                    className="relative w-full block rounded-lg overflow-hidden bg-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  >
                    <img
                      src={resolveSrc(p)}
                      alt={p.caption}
                      className="w-full h-32 sm:h-36 object-cover"
                    />

                    {/* Lingkaran Nomor Gaya TikTok / Instagram di Pojok Kanan Atas */}
                    <span
                      className={`absolute top-2 right-2 w-7 h-7 rounded-full flex items-center justify-center text-xs font-black border-2 border-white shadow-md transition-transform ${
                        isOrdered
                          ? 'bg-emerald-600 text-white scale-105'
                          : p.isJointPhoto
                          ? 'bg-amber-500 text-white scale-105'
                          : 'bg-black/40 text-white/90 hover:bg-emerald-600/80'
                      }`}
                    >
                      {isOrdered ? p.selectionOrder : p.isJointPhoto ? '★' : ''}
                    </span>

                    {/* Label Status Jelas di Pojok Kiri Bawah Foto */}
                    {(isOrdered || p.isJointPhoto) && (
                      <span
                        className={`absolute bottom-2 left-2 px-2 py-0.5 rounded-md text-[10px] font-extrabold text-white shadow ${
                          p.isJointPhoto ? 'bg-amber-600/95' : 'bg-emerald-600/95'
                        }`}
                      >
                        {p.isJointPhoto ? '★ Foto Bersama' : `Foto ke-${p.selectionOrder}`}
                      </span>
                    )}
                  </button>

                  {/* Tombol Hapus Foto dari Daftar Laporan di Pojok Kiri Atas */}
                  <button
                    type="button"
                    onClick={() => onChange((prev) => removeDocPhoto(prev, p.id))}
                    title="Hapus foto ini dari daftar laporan"
                    aria-label="Hapus foto dari daftar laporan"
                    className="absolute top-2 left-2 w-6 h-6 rounded-full bg-black/55 hover:bg-red-600 text-white text-[11px] font-bold flex items-center justify-center shadow transition-colors"
                  >
                    ✕
                  </button>
                </div>

                {/* Tombol Aksi Ringkas (Foto Bersama + Putar + Zoom) */}
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => onChange((prev) => toggleJointDocPhoto(prev, p.id))}
                    className={`flex-1 py-1.5 px-2 rounded-lg text-[10.5px] font-bold transition-colors border truncate ${
                      p.isJointPhoto
                        ? 'bg-amber-600 text-white border-amber-600 hover:bg-amber-700'
                        : 'bg-amber-50/80 text-amber-800 border-amber-200 hover:bg-amber-100'
                    }`}
                  >
                    {p.isJointPhoto ? '★ Foto Bersama' : '👥 Foto Bersama'}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRotatePhoto(p)}
                    disabled={rotatingPhotoId === p.id}
                    title="Putar foto 90° searah jarum jam"
                    aria-label="Putar foto 90 derajat"
                    className="w-8 h-7 rounded-lg bg-gray-100 hover:bg-emerald-50 border border-gray-200 hover:border-emerald-300 text-gray-700 text-xs font-bold flex items-center justify-center shrink-0 disabled:opacity-50"
                  >
                    {rotatingPhotoId === p.id ? '⏳' : '↻'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setLightboxPhotoId(p.id)}
                    title="Perbesar foto & edit keterangan"
                    aria-label="Perbesar foto"
                    className="w-8 h-7 rounded-lg bg-gray-100 hover:bg-slate-200 border border-gray-200 text-gray-700 text-xs font-bold flex items-center justify-center shrink-0"
                  >
                    🔍
                  </button>
                </div>

                {/* Input Keterangan Foto */}
                <input
                  type="text"
                  value={p.caption}
                  onChange={(e) => {
                    const v = e.target.value;
                    onChange((prev) =>
                      prev.map((item) => (item.id === p.id ? { ...item, caption: v } : item))
                    );
                  }}
                  placeholder="Tulis keterangan foto..."
                  className="w-full px-2.5 py-1.5 text-xs bg-white text-gray-900 border border-gray-200 rounded-lg focus:outline-none focus:border-emerald-500"
                />
              </div>
            );
          })}
        </div>
      )}

      {/* Modal Lightbox Zoom, Rotasi 90° & Edit Caption Cepat */}
      {lightboxPhoto && (
        <div
          className="fixed inset-0 z-[85] h-[100dvh] bg-slate-950/92 text-white flex flex-col"
          onClick={() => setLightboxPhotoId(null)}
        >
          {/* Header Lightbox */}
          <div
            className="flex items-center justify-between gap-2 px-4 pb-3 border-b border-white/10 shrink-0"
            style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 12px)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="min-w-0">
              <p className="text-xs font-extrabold truncate">
                Foto {lightboxIdx + 1} dari {photos.length}
                {lightboxPhoto.fileName ? ` • ${lightboxPhoto.fileName}` : ''}
              </p>
              <p className="text-[10.5px] text-slate-400">
                {lightboxPhoto.isJointPhoto
                  ? '★ Terpilih sebagai Foto Bersama'
                  : lightboxPhoto.selectionOrder !== null
                  ? `✓ Masuk Dokumentasi Urutan #${lightboxPhoto.selectionOrder}`
                  : 'Belum masuk urutan dokumentasi'}
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => handleRotatePhoto(lightboxPhoto)}
                disabled={rotatingPhotoId === lightboxPhoto.id}
                className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold border border-white/15 disabled:opacity-50"
              >
                {rotatingPhotoId === lightboxPhoto.id ? '⏳ Putar...' : '↻ Putar 90°'}
              </button>
              <button
                type="button"
                onClick={() => setLightboxPhotoId(null)}
                className="px-3 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 text-xs font-extrabold"
              >
                ✕ Tutup
              </button>
            </div>
          </div>

          {/* Area Gambar Utama */}
          <div
            className="flex-1 min-h-0 relative flex items-center justify-center p-3 sm:p-6 overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {lightboxIdx > 0 && (
              <button
                type="button"
                onClick={() => setLightboxPhotoId(photos[lightboxIdx - 1].id)}
                aria-label="Foto sebelumnya"
                className="hidden sm:flex absolute left-4 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-black/55 hover:bg-black/80 border border-white/20 items-center justify-center text-sm font-black"
              >
                ◀
              </button>
            )}
            <img
              src={resolveSrc(lightboxPhoto)}
              alt={lightboxPhoto.caption}
              className="max-h-full max-w-full object-contain rounded-lg select-none"
            />
            {lightboxIdx < photos.length - 1 && (
              <button
                type="button"
                onClick={() => setLightboxPhotoId(photos[lightboxIdx + 1].id)}
                aria-label="Foto berikutnya"
                className="hidden sm:flex absolute right-4 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-black/55 hover:bg-black/80 border border-white/20 items-center justify-center text-sm font-black"
              >
                ▶
              </button>
            )}
          </div>

          {/* Kontrol Bawah Lightbox */}
          <div
            className="bg-slate-900/95 border-t border-white/10 px-4 pt-3 space-y-2.5 shrink-0"
            style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 12px)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <input
              type="text"
              value={lightboxPhoto.caption}
              onChange={(e) => {
                const v = e.target.value;
                onChange((prev) =>
                  prev.map((item) => (item.id === lightboxPhoto.id ? { ...item, caption: v } : item))
                );
              }}
              placeholder="Tulis keterangan foto..."
              className="w-full px-3 py-2 rounded-xl bg-slate-800 border border-slate-700 text-xs text-white placeholder-slate-400 focus:outline-none focus:border-emerald-400"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onChange((prev) => toggleDocPhotoOrder(prev, lightboxPhoto.id))}
                  className={`px-3 py-2 rounded-xl text-xs font-bold border ${
                    lightboxPhoto.selectionOrder !== null && !lightboxPhoto.isJointPhoto
                      ? 'bg-emerald-600 text-white border-emerald-500'
                      : 'bg-slate-800 text-slate-200 border-slate-700'
                  }`}
                >
                  {lightboxPhoto.selectionOrder !== null && !lightboxPhoto.isJointPhoto
                    ? `✓ Urutan #${lightboxPhoto.selectionOrder}`
                    : '+ Masuk Urutan'}
                </button>
                <button
                  type="button"
                  onClick={() => onChange((prev) => toggleJointDocPhoto(prev, lightboxPhoto.id))}
                  className={`px-3 py-2 rounded-xl text-xs font-bold border ${
                    lightboxPhoto.isJointPhoto
                      ? 'bg-amber-600 text-white border-amber-500'
                      : 'bg-slate-800 text-slate-200 border-slate-700'
                  }`}
                >
                  {lightboxPhoto.isJointPhoto ? '★ Foto Bersama' : '👥 Foto Bersama'}
                </button>
              </div>
              <div className="flex items-center gap-1.5 sm:hidden">
                <button
                  type="button"
                  disabled={lightboxIdx <= 0}
                  onClick={() => lightboxIdx > 0 && setLightboxPhotoId(photos[lightboxIdx - 1].id)}
                  className="px-3 py-2 rounded-xl bg-slate-800 border border-slate-700 text-xs font-bold disabled:opacity-30"
                >
                  ◀
                </button>
                <button
                  type="button"
                  disabled={lightboxIdx >= photos.length - 1}
                  onClick={() => lightboxIdx < photos.length - 1 && setLightboxPhotoId(photos[lightboxIdx + 1].id)}
                  className="px-3 py-2 rounded-xl bg-slate-800 border border-slate-700 text-xs font-bold disabled:opacity-30"
                >
                  ▶
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
