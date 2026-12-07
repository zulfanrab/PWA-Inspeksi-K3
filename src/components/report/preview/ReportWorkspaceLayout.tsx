// src/components/report/preview/ReportWorkspaceLayout.tsx
import React, { useState, useEffect, useRef } from 'react';
import { useResponsive } from '../../../hooks/useResponsive';
import { registerBackInterceptor } from '../../../utils/navigationGuard';
import type { ReportPreviewData } from '../../../utils/reportTemplatePayload';
import { LiveDocumentPreview } from './LiveDocumentPreview';
import { TechnicalSymbolBar } from '../TechnicalSymbolBar';

export interface ReportWorkspaceBottomNavContext {
  isDesktop: boolean;
  openPreview: () => void;
  showDesktopPreview: boolean;
  toggleDesktopPreview: () => void;
}

interface ReportWorkspaceLayoutProps {
  previewData: ReportPreviewData;
  stickyHeader: React.ReactNode;
  bottomNav: React.ReactNode | ((ctx: ReportWorkspaceBottomNavContext) => React.ReactNode);
  /** Kunci langkah aktif untuk mereset posisi scroll ke atas tiap berpindah step */
  stepKey?: string | number;
  /** Tampilkan bar simbol kontekstual otomatis saat input teks/narasi aktif (default true) */
  enableSymbolBar?: boolean;
  children: React.ReactNode;
}

/**
 * Adaptive Split-Screen Workspace (Desktop >= 1024px) &
 * Full-Focus Mobile Form Workspace dengan Preview Modal di Bottom Bar (< 1024px).
 */
export function ReportWorkspaceLayout({
  previewData,
  stickyHeader,
  bottomNav,
  stepKey,
  enableSymbolBar = true,
  children,
}: ReportWorkspaceLayoutProps) {
  const { isDesktop } = useResponsive();
  const [showDesktopPreview, setShowDesktopPreview] = useState(true);
  const [showMobileModal, setShowMobileModal] = useState(false);
  const [splitRatio, setSplitRatio] = useState<number>(44);
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const [keyboardInset, setKeyboardInset] = useState<number>(0);

  const workspaceRef = useRef<HTMLDivElement>(null);
  const leftScrollRef = useRef<HTMLDivElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const prevStepKeyRef = useRef<string | number | undefined>(stepKey);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  // Auto-scroll ke paling atas tiap kali berpindah langkah (Step 1 <-> 2 <-> 3 <-> 4)
  useEffect(() => {
    if (stepKey === undefined) return;
    if (prevStepKeyRef.current === stepKey) return;
    prevStepKeyRef.current = stepKey;

    if (isDesktop) {
      leftScrollRef.current?.scrollTo({ top: 0, behavior: 'auto' });
    } else {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  }, [stepKey, isDesktop]);

  // Pantau visualViewport pada mobile (khusus iOS Safari / browser tanpa adjustResize)
  // agar bar bawah & bar simbol tetap mengapung di atas keyboard virtual
  useEffect(() => {
    if (isDesktop || typeof window === 'undefined' || !window.visualViewport) {
      setKeyboardInset(0);
      return;
    }
    const vv = window.visualViewport;
    const syncInset = () => {
      const inset = Math.max(0, Math.round(window.innerHeight - (vv.height + vv.offsetTop)));
      setKeyboardInset(inset > 40 ? inset : 0);
    };
    syncInset();
    vv.addEventListener('resize', syncInset);
    vv.addEventListener('scroll', syncInset);
    return () => {
      vv.removeEventListener('resize', syncInset);
      vv.removeEventListener('scroll', syncInset);
    };
  }, [isDesktop]);

  const handleStartDragSplit = (e: React.PointerEvent) => {
    e.preventDefault();
    dragCleanupRef.current?.();
    setIsDraggingSplit(true);

    const onMove = (ev: PointerEvent) => {
      const el = workspaceRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = ((ev.clientX - rect.left) / rect.width) * 100;
      setSplitRatio(Math.max(28, Math.min(68, Math.round(pct * 10) / 10)));
    };

    const stopDrag = () => {
      setIsDraggingSplit(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', stopDrag);
      window.removeEventListener('pointercancel', stopDrag);
      dragCleanupRef.current = null;
    };

    dragCleanupRef.current = stopDrag;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', stopDrag);
    window.addEventListener('pointercancel', stopDrag);
  };

  // Pastikan tombol Back perangkat di Mobile menutup modal preview terlebih dahulu
  useEffect(() => {
    if (!showMobileModal) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const unregister = registerBackInterceptor(() => {
      setShowMobileModal(false);
      return true;
    });
    return () => {
      document.body.style.overflow = prevOverflow;
      unregister();
    };
  }, [showMobileModal]);

  const navCtx: ReportWorkspaceBottomNavContext = {
    isDesktop,
    openPreview: () => setShowMobileModal(true),
    showDesktopPreview,
    toggleDesktopPreview: () => setShowDesktopPreview((v) => !v),
  };

  const renderedBottomNav =
    typeof bottomNav === 'function' ? bottomNav(navCtx) : bottomNav;

  if (isDesktop) {
    return (
      <div
        ref={workspaceRef}
        data-report-workspace
        className={`flex bg-gray-50 text-gray-900 border border-gray-200 rounded-2xl overflow-hidden shadow-sm h-[calc(100vh-92px)] min-h-[480px] ${
          isDraggingSplit ? 'select-none' : ''
        }`}
      >
        {/* KIRI: Form Input Wizard */}
        <div
          style={showDesktopPreview ? { width: `${splitRatio}%` } : undefined}
          className={`flex flex-col min-w-0 bg-gray-50 h-full ${
            showDesktopPreview ? 'shrink-0' : 'w-full'
          }`}
        >
          <div className="shrink-0 bg-white border-b border-gray-200 px-4 py-2.5 flex items-center justify-between gap-2">
            <div className="flex-1 min-w-0">{stickyHeader}</div>
          </div>

          <div ref={leftScrollRef} className="flex-1 overflow-y-auto p-4">
            <div className={showDesktopPreview ? 'space-y-4' : 'space-y-4 max-w-3xl mx-auto w-full'}>
              {children}
            </div>
          </div>

          <div className="shrink-0 bg-white border-t border-gray-200 px-4 py-2.5">
            <div className={showDesktopPreview ? '' : 'max-w-3xl mx-auto'}>
              {enableSymbolBar && <TechnicalSymbolBar mode="contextual" />}
              {renderedBottomNav}
            </div>
          </div>
        </div>

        {/* PEMISAH TENGAH BISA DIGESER */}
        {showDesktopPreview && (
          <div
            onPointerDown={handleStartDragSplit}
            onDoubleClick={() => setSplitRatio(44)}
            title="Geser kiri/kanan untuk mengatur lebar Form & Preview (klik 2x untuk reset)"
            className={`w-2 cursor-col-resize shrink-0 flex items-center justify-center transition-colors border-l border-r border-gray-200 ${
              isDraggingSplit ? 'bg-emerald-500' : 'bg-gray-100 hover:bg-emerald-100'
            }`}
          >
            <span className={`text-[10px] font-bold leading-none ${isDraggingSplit ? 'text-white' : 'text-gray-400'}`}>
              ⋮
            </span>
          </div>
        )}

        {/* KANAN: Real .docx Live Document Preview */}
        {showDesktopPreview && (
          <div className="flex-1 h-full flex flex-col min-w-0">
            <LiveDocumentPreview
              previewData={previewData}
              mode="desktop"
              activeStep={typeof stepKey === 'number' ? stepKey : undefined}
              onHideDesktop={() => setShowDesktopPreview(false)}
            />
          </div>
        )}
      </div>
    );
  }

  // MOBILE / TABLET LAYOUT (< 1024px) — Mode Fokus Penuh tanpa menumpuk header app
  return (
    <div
      data-report-workspace
      className="min-h-screen bg-gray-50 text-gray-900 pb-28"
    >
      <div
        className="sticky top-0 z-20 bg-white/95 backdrop-blur-sm border-b border-gray-200 px-3.5 pb-2.5"
        style={{ paddingTop: 'calc(10px + env(safe-area-inset-top, 0px))' }}
      >
        <div className="max-w-3xl mx-auto">{stickyHeader}</div>
      </div>

      <div className="max-w-3xl mx-auto p-3.5 space-y-4">{children}</div>

      {/* Bottom Sticky Bar Mobile + Contextual Symbol Bar (Bebas tumpang tindih, aman untuk jempol) */}
      <div
        className="fixed left-0 right-0 z-20 bg-white/95 backdrop-blur-sm border-t border-gray-200 px-3.5 pt-2.5 shadow-[0_-2px_10px_rgba(0,0,0,0.04)]"
        style={{
          bottom: `${keyboardInset}px`,
          paddingBottom:
            keyboardInset > 40 ? '8px' : 'calc(10px + env(safe-area-inset-bottom, 0px))',
        }}
      >
        <div className="max-w-3xl mx-auto">
          {enableSymbolBar && <TechnicalSymbolBar mode="contextual" />}
          {renderedBottomNav}
        </div>
      </div>

      {/* Modal Fullscreen Preview Mobile */}
      {showMobileModal && (
        <div className="fixed inset-0 z-[80] h-[100dvh] bg-slate-900/75 flex flex-col overflow-hidden">
          <div className="flex-1 min-h-0 flex flex-col bg-slate-200 overflow-hidden">
            <LiveDocumentPreview
              previewData={previewData}
              mode="mobile-modal"
              activeStep={typeof stepKey === 'number' ? stepKey : undefined}
              onCloseMobile={() => setShowMobileModal(false)}
            />
          </div>
        </div>
      )}
    </div>
  );
}
