// src/utils/reportAutoSave.ts
// Auto-save real-time ke IndexedDB + Crash Recovery pointer (layaknya Word / Google Docs)
import { useEffect, useRef, useState, useCallback } from 'react';
import { db } from '../db/db';

const RECOVERY_STORAGE_KEY = 'aksara_active_report_recovery';

export interface ActiveReportRecovery {
  reportId: number;
  typeCode: 'IPP' | 'IL';
  companyName: string;
  step: number;
  updatedAt: string;
}

export function getActiveReportRecovery(): ActiveReportRecovery | null {
  try {
    const raw = localStorage.getItem(RECOVERY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.reportId === 'number' &&
      (parsed.typeCode === 'IPP' || parsed.typeCode === 'IL')
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function setActiveReportRecovery(info: ActiveReportRecovery): void {
  try {
    localStorage.setItem(RECOVERY_STORAGE_KEY, JSON.stringify(info));
  } catch {
    // ignore storage quota errors
  }
}

export function clearActiveReportRecovery(): void {
  try {
    localStorage.removeItem(RECOVERY_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export type AutoSaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'error';

interface UseReportAutoSaveOptions {
  typeCode: 'IPP' | 'IL';
  initialReportId: number | null;
  step: number;
  companyName: string;
  /** String/serialized signature atau versi perubahan dari state wizard */
  changeSignature: string;
  /** Builder payload lengkap untuk disimpan ke db.reports */
  buildPayload: () => any;
  /** Jangan auto-save jika sedang proses ekspor ke server */
  disabled?: boolean;
  /** Callback saat reportId baru pertama kali dibuat di IndexedDB */
  onReportIdCreated?: (id: number) => void;
}

export function useReportAutoSave({
  typeCode,
  initialReportId,
  step,
  companyName,
  changeSignature,
  buildPayload,
  disabled = false,
  onReportIdCreated,
}: UseReportAutoSaveOptions) {
  const [savedReportId, setSavedReportId] = useState<number | null>(initialReportId);
  const savedReportIdRef = useRef<number | null>(initialReportId);
  const [autoSaveStatus, setAutoSaveStatus] = useState<AutoSaveStatus>('idle');
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);

  const buildPayloadRef = useRef(buildPayload);
  buildPayloadRef.current = buildPayload;

  const metaRef = useRef({ typeCode, step, companyName });
  metaRef.current = { typeCode, step, companyName };

  const onReportIdCreatedRef = useRef(onReportIdCreated);
  onReportIdCreatedRef.current = onReportIdCreated;

  const firstSignatureRef = useRef<string | null>(null);
  const hasDirtyChangesRef = useRef(false);
  const isSavingRef = useRef(false);
  const pendingResaveRef = useRef(false);
  const debounceTimerRef = useRef<number | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (debounceTimerRef.current) {
        window.clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  // Sinkronkan bila parent mengganti reportId secara eksternal
  useEffect(() => {
    if (initialReportId !== null && initialReportId !== savedReportIdRef.current) {
      savedReportIdRef.current = initialReportId;
      setSavedReportId(initialReportId);
    }
  }, [initialReportId]);

  const executeSave = useCallback(async (force = false): Promise<number | null> => {
    if (!force && !hasDirtyChangesRef.current && savedReportIdRef.current === null) {
      return null;
    }

    if (isSavingRef.current) {
      pendingResaveRef.current = true;
      return savedReportIdRef.current;
    }

    isSavingRef.current = true;
    if (isMountedRef.current) setAutoSaveStatus('saving');

    try {
      const payload = buildPayloadRef.current();
      let targetId = savedReportIdRef.current;

      if (targetId !== null) {
        await db.reports.put({ ...payload, id: targetId });
      } else {
        targetId = Number(await db.reports.add(payload));
        savedReportIdRef.current = targetId;
        if (isMountedRef.current) setSavedReportId(targetId);
        onReportIdCreatedRef.current?.(targetId);
      }

      hasDirtyChangesRef.current = false;
      const nowTime = new Date().toLocaleTimeString('id-ID', {
        hour: '2-digit',
        minute: '2-digit',
      });
      if (isMountedRef.current) {
        setLastSavedAt(nowTime);
        setAutoSaveStatus('saved');
      }

      const { typeCode: tc, step: curStep, companyName: comp } = metaRef.current;
      setActiveReportRecovery({
        reportId: targetId,
        typeCode: tc,
        companyName: String(comp || '').trim() || `Laporan ${tc}`,
        step: curStep,
        updatedAt: new Date().toISOString(),
      });

      return targetId;
    } catch (err) {
      console.error('[AutoSave] Gagal menyimpan draf otomatis:', err);
      if (isMountedRef.current) setAutoSaveStatus('error');
      return savedReportIdRef.current;
    } finally {
      isSavingRef.current = false;
      if (pendingResaveRef.current) {
        pendingResaveRef.current = false;
        void executeSave(true);
      }
    }
  }, []);

  // Jadwalkan auto-save setiap kali ada perubahan data (debounce 1.2 detik)
  useEffect(() => {
    if (disabled) return;

    if (firstSignatureRef.current === null) {
      firstSignatureRef.current = changeSignature;
      // Jika membuka draf/laporan existing, catat pointer recovery segera
      if (savedReportIdRef.current !== null) {
        setActiveReportRecovery({
          reportId: savedReportIdRef.current,
          typeCode: metaRef.current.typeCode,
          companyName: String(metaRef.current.companyName || '').trim() || `Laporan ${metaRef.current.typeCode}`,
          step: metaRef.current.step,
          updatedAt: new Date().toISOString(),
        });
      }
      return;
    }

    if (changeSignature === firstSignatureRef.current && !hasDirtyChangesRef.current) {
      return;
    }

    hasDirtyChangesRef.current = true;
    setAutoSaveStatus((prev) => (prev === 'saving' ? prev : 'pending'));

    if (debounceTimerRef.current) {
      window.clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = window.setTimeout(() => {
      void executeSave(false);
    }, 1200);
  }, [changeSignature, disabled, executeSave]);

  // Flush segera saat tab/aplikasi disembunyikan, di-refresh, atau laptop akan mati
  useEffect(() => {
    const flushNow = () => {
      if (disabled) return;
      if (hasDirtyChangesRef.current || savedReportIdRef.current !== null) {
        if (debounceTimerRef.current) {
          window.clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        void executeSave(hasDirtyChangesRef.current);
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushNow();
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', flushNow);
    window.addEventListener('beforeunload', flushNow);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', flushNow);
      window.removeEventListener('beforeunload', flushNow);
    };
  }, [disabled, executeSave]);

  const syncSavedReportId = useCallback((id: number) => {
    savedReportIdRef.current = id;
    setSavedReportId(id);
  }, []);

  return {
    savedReportId,
    syncSavedReportId,
    autoSaveStatus,
    lastSavedAt,
    saveNow: () => executeSave(true),
  };
}
