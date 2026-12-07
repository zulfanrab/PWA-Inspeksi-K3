// src/utils/reportHistory.ts
import { useState, useEffect, useRef, useCallback } from 'react';

export interface HistoryEntry<T> {
  sig: string;
  data: T;
}

export interface UseReportHistoryOptions<T> {
  /** Ringkasan string ringan dari seluruh state yang ingin di-track undo/redo */
  signature: string;
  /** Mengambil snapshot state saat ini */
  getSnapshot: () => T;
  /** Menerapkan snapshot saat undo/redo dijalankan */
  applySnapshot: (snapshot: T) => void;
  /** Maksimum riwayat undo yang disimpan di memori */
  maxHistory?: number;
  /** Jeda pengelompokan ketikan cepat sebelum masuk 1 langkah undo (ms) */
  debounceMs?: number;
  /** Nonaktifkan pintasan keyboard (mis. saat modal terbuka) */
  disableShortcuts?: boolean;
}

export interface UseReportHistoryResult {
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  redo: () => void;
}

function cloneHistoryData<T>(data: T): T {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(data);
    } catch {
      // Fallback ke JSON clone bila ada objek non-cloneable
    }
  }
  return JSON.parse(JSON.stringify(data)) as T;
}

/**
 * Hook Undo/Redo bergaya Google Docs / Word:
 * - Mengelompokkan ketikan cepat agar 1 kata/kalimat jadi 1 langkah undo,
 *   namun tetap merespons Undo secara instan meski user belum berhenti mengetik 450ms.
 * - Menggunakan settle window singkat saat mount agar normalisasi state awal tidak
 *   menimbulkan riwayat Undo palsu.
 * - Menggunakan `isRestoringRef` untuk mencegah loop / glitch saat state dipulihkan.
 */
export function useReportHistory<T>({
  signature,
  getSnapshot,
  applySnapshot,
  maxHistory = 45,
  debounceMs = 450,
  disableShortcuts = false,
}: UseReportHistoryOptions<T>): UseReportHistoryResult {
  const pastRef = useRef<HistoryEntry<T>[]>([]);
  const committedRef = useRef<HistoryEntry<T> | null>(null);
  const futureRef = useRef<HistoryEntry<T>[]>([]);
  const timerRef = useRef<number | null>(null);
  const restoreTimerRef = useRef<number | null>(null);
  const isRestoringRef = useRef<boolean>(false);
  const settledRef = useRef<boolean>(false);

  const latestRef = useRef({
    sig: signature,
    getSnapshot,
    applySnapshot,
    disableShortcuts,
  });
  latestRef.current = {
    sig: signature,
    getSnapshot,
    applySnapshot,
    disableShortcuts,
  };

  const [counts, setCounts] = useState<{ past: number; future: number; dirty: boolean }>({
    past: 0,
    future: 0,
    dirty: false,
  });

  const syncCounts = useCallback((dirtyOverride?: boolean) => {
    const isDirty =
      dirtyOverride !== undefined
        ? dirtyOverride
        : Boolean(committedRef.current && latestRef.current.sig !== committedRef.current.sig);

    setCounts((prev) => {
      const nextPast = pastRef.current.length;
      const nextFuture = futureRef.current.length;
      if (prev.past === nextPast && prev.future === nextFuture && prev.dirty === isDirty) {
        return prev;
      }
      return { past: nextPast, future: nextFuture, dirty: isDirty };
    });
  }, []);

  const commitPending = useCallback(() => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const committed = committedRef.current;
    const { sig, getSnapshot: readSnap } = latestRef.current;
    if (!committed || sig === committed.sig) {
      syncCounts(false);
      return;
    }
    pastRef.current.push(committed);
    if (pastRef.current.length > maxHistory) {
      pastRef.current.shift();
    }
    committedRef.current = {
      sig,
      data: cloneHistoryData(readSnap()),
    };
    futureRef.current = [];
    syncCounts(false);
  }, [maxHistory, syncCounts]);

  // Beri jeda 80ms saat mount agar efek sinkronisasi awal (mis. formula/checklist) selesai dulu
  useEffect(() => {
    const t = window.setTimeout(() => {
      settledRef.current = true;
      committedRef.current = {
        sig: latestRef.current.sig,
        data: cloneHistoryData(latestRef.current.getSnapshot()),
      };
      pastRef.current = [];
      futureRef.current = [];
      syncCounts(false);
    }, 80);

    return () => {
      window.clearTimeout(t);
      if (timerRef.current) {
        window.clearTimeout(timerRef.current);
      }
      if (restoreTimerRef.current) {
        window.clearTimeout(restoreTimerRef.current);
      }
    };
  }, [syncCounts]);

  const markRestoringWindow = useCallback(() => {
    isRestoringRef.current = true;
    if (restoreTimerRef.current) {
      window.clearTimeout(restoreTimerRef.current);
    }
    restoreTimerRef.current = window.setTimeout(() => {
      isRestoringRef.current = false;
      restoreTimerRef.current = null;
      if (committedRef.current) {
        committedRef.current = {
          sig: latestRef.current.sig,
          data: cloneHistoryData(latestRef.current.getSnapshot()),
        };
      }
      syncCounts(false);
    }, 60);
  }, [syncCounts]);

  // Pantau perubahan signature
  useEffect(() => {
    if (!settledRef.current || !committedRef.current) {
      committedRef.current = {
        sig: signature,
        data: cloneHistoryData(latestRef.current.getSnapshot()),
      };
      return;
    }

    if (isRestoringRef.current) {
      if (timerRef.current) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      committedRef.current = {
        sig: signature,
        data: cloneHistoryData(latestRef.current.getSnapshot()),
      };
      syncCounts(false);
      return;
    }

    if (signature === committedRef.current.sig) {
      if (timerRef.current) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      syncCounts(false);
      return;
    }

    // Ada editan baru dari user -> bersihkan future stack dan tandai dirty agar Undo langsung aktif
    futureRef.current = [];
    syncCounts(true);

    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      commitPending();
    }, debounceMs);
  }, [signature, debounceMs, commitPending, syncCounts]);

  const undo = useCallback(() => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    const committed = committedRef.current;
    if (!committed) return;

    const { sig, getSnapshot: readSnap, applySnapshot: restore } = latestRef.current;

    // Jika user baru mengetik (< debounceMs) dan langsung klik Undo, kembalikan ke committed state
    if (sig !== committed.sig) {
      futureRef.current.push({
        sig,
        data: cloneHistoryData(readSnap()),
      });
      markRestoringWindow();
      restore(cloneHistoryData(committed.data));
      syncCounts(false);
      return;
    }

    if (pastRef.current.length === 0) return;

    const prevEntry = pastRef.current.pop()!;
    futureRef.current.push(committed);
    committedRef.current = prevEntry;
    markRestoringWindow();
    restore(cloneHistoryData(prevEntry.data));
    syncCounts(false);
  }, [markRestoringWindow, syncCounts]);

  const redo = useCallback(() => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (futureRef.current.length === 0) return;

    const committed = committedRef.current;
    const nextEntry = futureRef.current.pop()!;

    if (committed) {
      pastRef.current.push(committed);
      if (pastRef.current.length > maxHistory) {
        pastRef.current.shift();
      }
    }

    committedRef.current = nextEntry;
    markRestoringWindow();
    latestRef.current.applySnapshot(cloneHistoryData(nextEntry.data));
    syncCounts(false);
  }, [maxHistory, markRestoringWindow, syncCounts]);

  const canUndo = counts.past > 0 || counts.dirty;
  const canRedo = counts.future > 0;

  // Pintasan keyboard standar (Ctrl+Z / Cmd+Z dan Ctrl+Y / Cmd+Shift+Z)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (latestRef.current.disableShortcuts) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;

      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) {
        if (pastRef.current.length > 0 || (committedRef.current && latestRef.current.sig !== committedRef.current.sig)) {
          e.preventDefault();
          undo();
        }
      } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
        if (futureRef.current.length > 0) {
          e.preventDefault();
          redo();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [undo, redo]);

  return {
    canUndo,
    canRedo,
    undo,
    redo,
  };
}
