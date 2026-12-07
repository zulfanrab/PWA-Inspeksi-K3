// src/components/report/IlReportWizard.tsx
import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  db,
  InspectorRepository,
  CompanySkpRepository,
  type InspectorProfile,
} from '../../db/db';
import { getConfigByCode } from '../../report-configs/registry';
import { PUIL_CROSS_SECTIONS } from '../../report-configs/instalasi-listrik/forms';
import {
  PUIL_2011_KHA_TABLE,
  lookupPuilKha,
  computeIlAnalysis,
  type IlAnalysisResult,
} from '../../report-configs/instalasi-listrik/formulas';
import { FormulaEngine } from '../../engines/FormulaEngine';
import { ImageCompressor } from '../../engines/ImageCompressor';
import { compressFileToDataUrl } from '../../utils/photoCompressor';
import { getApiBaseUrl } from '../../config';
import { registerBackInterceptor } from '../../utils/navigationGuard';
import { useReportAutoSave, clearActiveReportRecovery } from '../../utils/reportAutoSave';
import { useReportHistory } from '../../utils/reportHistory';
import { UndoRedoControls } from './UndoRedoControls';
import {
  parseApiJson,
  formatTanggalHuruf,
  estimateJsonPayloadBytes,
} from '../../utils/reportHelpers';
import {
  formatTechnicalSymbolsLive,
  appendUnitIfMissing,
} from '../../utils/symbolFormatter';
import {
  loadClientAutoFillCatalog,
  suggestLocalReportNumber,
  getLastInspectorId,
  saveLastInspectorId,
  type ClientAutoFillEntry,
} from '../../utils/reportAutoFill';
import {
  AttachmentSectionCard,
  mapInitialAttachments,
  type AttachmentPageItem,
} from './AttachmentSectionCard';
import { PayloadMeterBar } from './PayloadMeterBar';
import {
  ReportWorkspaceLayout,
  type ReportWorkspaceBottomNavContext,
} from './preview/ReportWorkspaceLayout';
import type { ReportPreviewData } from '../../utils/reportTemplatePayload';
import {
  DocumentationPhotoPicker,
  applyAiPhotoSuggestions,
  buildPhotoSelectionMeta,
  getJointDocPhoto,
  getOrderedDocPhotos,
  initDocPhotos,
  normalizeSequentialOrders,
  resolveDocPhotoDataUrl,
  type DocPhotoItemState,
} from './DocumentationPhotoPicker';

const PLN_KVA_PRESETS = [
  '16.5', '23', '33', '41.5', '53', '66', '82.5', '105', '131', '147', '164', '197', '240', '345', '555', '690', '1000',
];
const STANDARD_CB_RATINGS = [
  16, 25, 32, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000,
];

function formatDefaultCableSizeText(mm2: string, core: string): string {
  if (core === '1') return `4 × (1 × ${mm2}) mm²`;
  if (core === '2') return `2 × ${mm2} mm²`;
  return `4 × ${mm2} mm²`;
}

interface IlReportWizardProps {
  selectedInspection: any;
  reportId: number | null;
  initialReportData?: any;
  onChangeSource?: () => void;
  onClose: () => void;
}

const CHECKLIST_QUICK_RESULTS = [
  'Baik',
  'Sesuai',
  'Ada',
  'Kurang',
  'Tidak Ada',
  'Tidak berfungsi',
] as const;

const PROBLEM_RESULTS = new Set(['Kurang', 'Tidak Ada', 'Tidak berfungsi']);

function isChecklistItemFaulty(itemId: string, hasil: string): boolean {
  const clean = String(hasil || '').trim();
  if (!clean) return false;
  // Item 4.6 "Barang-barang yang tidak terpakai" -> Tidak Ada = baik, Ada = temuan
  if (itemId === '4.6') {
    return clean.toLowerCase() === 'ada' || clean.toLowerCase() === 'kurang';
  }
  return PROBLEM_RESULTS.has(clean);
}

function parseKvaNumber(raw: unknown): string {
  const match = String(raw || '').replace(/,/g, '.').match(/[0-9]+(\.[0-9]+)?/);
  return match ? match[0] : '';
}

function buildTestingMirrorMap(fd: Record<string, any>, analysis: IlAnalysisResult): Record<string, string> {
  const hasThermal =
    String(fd.suhuR ?? '').trim() !== '' ||
    String(fd.suhuS ?? '').trim() !== '' ||
    String(fd.suhuT ?? '').trim() !== '';
  const groundingRaw = String(fd.tahananPentanahan ?? '').trim();

  return {
    '5.1': fd.teganganKerja || `${analysis.teganganVolt} Volt`,
    '5.2': `R: ${analysis.arusR} A, S: ${analysis.arusS} A, T: ${analysis.arusT} A, N: ${fd.arusNetral || 0} A, PE: ${fd.arusPE || 0} A`,
    '5.3': analysis.groundingPass ? 'Baik / Terpasang' : 'Tidak Memenuhi / Perlu Perbaikan',
    '5.4': fd.susutTeganganStatus || 'Memenuhi (< 3% Daya, < 1,5% Penerangan)',
    '5.5': hasThermal
      ? `R: ${fd.suhuR || '-'} °C, S: ${fd.suhuS || '-'} °C, T: ${fd.suhuT || '-'} °C`
      : '-',
    '5.6': groundingRaw
      ? `${groundingRaw} Ω (${analysis.groundingPass ? 'Memenuhi <= 5 Ω' : 'Tidak Memenuhi > 5 Ω'})`
      : '-',
    '5.7': `${analysis.khaKabel} A >= ${analysis.khaHitung} A (${analysis.khaPass ? 'ACC' : 'TIDAK ACC'})`,
    '5.8':
      analysis.kapasitasProteksiNum > 0
        ? `${analysis.kapasitasProteksi} A >= ${analysis.ratingCbHitung} A (${analysis.proteksiPass ? 'ACC' : 'TIDAK ACC'})`
        : '-',
    '5.9': String(fd.dayaPeneranganAmp || '').trim()
      ? `${String(fd.dayaPeneranganAmp).replace(/\s*a$/i, '')} A`
      : fd.dayaPenerangan || '-',
    '5.10': String(fd.dayaAcAmp || '').trim()
      ? `${String(fd.dayaAcAmp).replace(/\s*a$/i, '')} A`
      : '-',
    '5.11': String(fd.dayaMesinAmp || '').trim()
      ? `${String(fd.dayaMesinAmp).replace(/\s*a$/i, '')} A`
      : fd.dayaTenaga || '-',
  };
}

export function IlReportWizard({
  selectedInspection,
  reportId,
  initialReportData,
  onChangeSource,
  onClose,
}: IlReportWizardProps) {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(() => {
    const savedStep = Number(initialReportData?.lastStep);
    return savedStep === 2 || savedStep === 3 || savedStep === 4 ? savedStep : 1;
  });
  const [showOcrModal, setShowOcrModal] = useState(false);
  const [showPuilTableModal, setShowPuilTableModal] = useState(false);
  const handleSafeCloseRef = useRef<(() => void) | null>(null);
  const config = getConfigByCode('IL');
  const apiBase = getApiBaseUrl();

  useEffect(() => {
    const unregister = registerBackInterceptor(() => {
      if (showOcrModal) {
        setShowOcrModal(false);
        return true;
      }
      if (showPuilTableModal) {
        setShowPuilTableModal(false);
        return true;
      }
      if (step > 1) {
        setStep((prev) => (prev > 1 ? ((prev - 1) as 1 | 2 | 3 | 4) : prev));
        return true;
      }
      if (handleSafeCloseRef.current) {
        handleSafeCloseRef.current();
      } else {
        clearActiveReportRecovery();
        onClose();
      }
      return true;
    });
    return unregister;
  }, [step, showOcrModal, showPuilTableModal, onClose]);

  useEffect(() => {
    if (!showOcrModal && !showPuilTableModal) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowOcrModal(false);
        setShowPuilTableModal(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [showOcrModal, showPuilTableModal]);

  // --- INSPECTORS & COMPANY SKP ---
  const [inspectors, setInspectors] = useState<InspectorProfile[]>([]);
  const [selectedInspectorId, setSelectedInspectorId] = useState<string>('');
  const [syncingInspectors, setSyncingInspectors] = useState(false);
  const [companySkpImage, setCompanySkpImage] = useState<string>(
    initialReportData?.generalData?.skpPerusahaanImage || ''
  );

  // --- STEP 1: DATA UMUM MULTI-ACCORDION & AUTO-FILL ---
  const [openSections, setOpenSections] = useState<{
    umum_identitas: boolean;
    umum_daya: boolean;
    umum_listrik: boolean;
  }>({
    umum_identitas: true,
    umum_daya: false,
    umum_listrik: false,
  });
  const [reportNumber, setReportNumber] = useState<string>(initialReportData?.reportNumber || '');
  const [autoNumberLoading, setAutoNumberLoading] = useState(false);
  const [draftSaving, setDraftSaving] = useState(false);
  const cloudIdRef = useRef<string>(
    initialReportData?.cloudId ||
      `IL_${selectedInspection?.id || 'instant'}_${Date.now().toString(36)}`
  );
  const [uiNotice, setUiNotice] = useState<{ type: 'success' | 'info' | 'error'; text: string } | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const showNotice = (type: 'success' | 'info' | 'error', text: string) => {
    setUiNotice({ type, text });
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setUiNotice(null), 4500);
  };
  useEffect(() => () => { if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current); }, []);

  const [clientCatalog, setClientCatalog] = useState<ClientAutoFillEntry[]>([]);
  const [showClientSuggest, setShowClientSuggest] = useState(false);
  const [matchedPrevIl, setMatchedPrevIl] = useState<any>(null);
  const [customCableTextEdited, setCustomCableTextEdited] = useState<boolean>(Boolean(initialReportData?.technicalData?.ukuranKabel));
  const [checklistOnlyFaults, setChecklistOnlyFaults] = useState(false);
  const [collapsedCats, setCollapsedCats] = useState<Record<string, boolean>>({});
  const [expandedCustomIlRows, setExpandedCustomIlRows] = useState<Record<string, boolean>>({});
  const [narrativeSyncedSnapshot, setNarrativeSyncedSnapshot] = useState<string>('');
  const ocrFileInputRef = useRef<HTMLInputElement>(null);

  const unitData = selectedInspection?.unitData || {};
  const [formData, setFormData] = useState<Record<string, any>>(() => {
    const todayIso = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' });
    const rawSysVolt = String(unitData.teganganSistem || '');
    const is1PhaseInit =
      String(unitData.jumlahPhasa || '').toLowerCase().includes('1') ||
      rawSysVolt.includes('1 Phase');
    const initDayaNum =
      unitData.dayaTerpasangKva ?? (parseKvaNumber(unitData.dayaTerpasang) || '16.5');
    const initMm2 = String(unitData.luasPenampangMm2 || '10');
    const initCore = String(unitData.jumlahIntiKabel || '3-4');
    const initInst = String(unitData.instalasiKabel || 'Di Udara');
    const initKha = unitData.khaKabel ?? lookupPuilKha(initMm2, initCore, initInst) ?? 60;

    const base: Record<string, any> = {
      companyName: selectedInspection?.clientName || '',
      companyAddress: unitData.alamatPerusahaan || unitData.lokasiUnit || '',
      inspectionDate: unitData.tanggal_inspeksi || selectedInspection?.tanggal_inspeksi || todayIso,
      reportDate: todayIso,

      // 12 Data Umum resmi Template_IL-v1.docx
      instalatirPemasang: unitData.instalatirPemasang || '-',
      sumberTegangan: unitData.sumberTegangan || 'PLN',
      sumberDayaListrik:
        unitData.sumberDayaListrik || (initDayaNum ? `${initDayaNum} kVA` : ''),
      dayaPenerangan: unitData.dayaPenerangan || '',
      dayaTenaga: unitData.dayaTenaga || '',
      jumlahPhasa: is1PhaseInit ? '1 Phase' : unitData.jumlahPhasa || '3 Phase',
      frekuensi: unitData.frekuensi || '50 Hz',
      jenisArus: unitData.jenisArus || 'AC (Alternating Current)',
      teganganKerja:
        unitData.teganganKerja || (is1PhaseInit ? '220 Volt' : '220 / 380 Volt'),
      lokasiPanel: unitData.lokasiPanel || unitData.lokasiUnit || unitData.namaUnit || '',

      // Input Analisis & Pengujian PUIL 2011
      dayaTerpasangKva: initDayaNum,
      teganganVolt: unitData.teganganVolt ?? (is1PhaseInit ? 220 : 380),
      cosPhi: unitData.cosPhi ?? 0.8,
      jenisKabel: unitData.jenisKabel || 'NYY',
      ukuranKabel: unitData.ukuranKabel || '4 × (1 × 10) mm²',
      luasPenampangMm2: initMm2,
      jumlahIntiKabel: initCore,
      instalasiKabel: initInst,
      khaKabel: initKha,
      jenisProteksi: unitData.jenisProteksi || unitData.jenisProteksiUtama || 'MCCB',
      kapasitasProteksi: unitData.kapasitasProteksi ?? unitData.ratingProteksiUtama ?? '',

      // Pengukuran Beban, Suhu & Pentanahan
      arusR: unitData.arusR ?? unitData.bebanR ?? 0,
      arusS: unitData.arusS ?? unitData.bebanS ?? 0,
      arusT: unitData.arusT ?? unitData.bebanT ?? 0,
      arusNetral: unitData.arusNetral ?? 0,
      arusPE: unitData.arusPE ?? 0,
      suhuR: unitData.suhuR ?? '',
      suhuS: unitData.suhuS ?? '',
      suhuT: unitData.suhuT ?? '',
      tahananPentanahan: unitData.tahananPentanahan ?? unitData.nilaiGrounding ?? '',
      dayaPeneranganAmp: unitData.dayaPeneranganAmp ?? '',
      dayaAcAmp: unitData.dayaAcAmp ?? '',
      dayaMesinAmp: unitData.dayaMesinAmp ?? '',
      susutTeganganStatus: unitData.susutTeganganStatus || 'Memenuhi (< 3% Daya, < 1,5% Penerangan)',
    };

    if (initialReportData) {
      const merged = {
        ...base,
        ...(initialReportData.generalData || {}),
        ...(initialReportData.technicalData || {}),
      };
      if (!merged.inspectionDate) merged.inspectionDate = todayIso;
      if (!merged.reportDate) merged.reportDate = todayIso;
      return merged;
    }
    return base;
  });

  // Real-time PUIL 2011 computation
  const analysis = useMemo(() => computeIlAnalysis(formData), [formData]);

  // --- STEP 2: CHECKLIST 5 KATEGORI + TABEL 2.5 MODAL ---
  const [editedTestingRows, setEditedTestingRows] = useState<Record<string, boolean>>(() => {
    const edited: Record<string, boolean> = {};
    if (initialReportData?.checklistData?.checklistSections) {
      const mirror = buildTestingMirrorMap(formData, analysis);
      initialReportData.checklistData.checklistSections.forEach((sec: any) => {
        (sec.items || []).forEach((it: any) => {
          if (it.itemId && String(it.itemId).startsWith('5.') && it.hasil !== undefined) {
            if (String(it.hasil) !== (mirror[it.itemId] ?? '')) {
              edited[it.itemId] = true;
            }
          }
        });
      });
    }
    return edited;
  });
  const [checklistResults, setChecklistResults] = useState<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    if (config) {
      config.checklists.categories.forEach((cat) =>
        cat.components.forEach((comp) =>
          comp.items.forEach((item) => {
            if (cat.categoryId === 'pengujian') {
              map[item.itemId] = '-';
            } else if (item.itemId === '4.6') {
              map[item.itemId] = 'Tidak Ada';
            } else if (cat.categoryId === 'daerah_kerja') {
              map[item.itemId] = 'Sesuai';
            } else {
              map[item.itemId] = 'Baik';
            }
          })
        )
      );
    }

    if (initialReportData?.checklistData?.checklistSections) {
      initialReportData.checklistData.checklistSections.forEach((sec: any) => {
        (sec.items || []).forEach((it: any) => {
          if (it.itemId && it.hasil !== undefined) {
            map[it.itemId] = String(it.hasil);
          } else if (it.obyek && config) {
            for (const cat of config.checklists.categories) {
              for (const comp of cat.components) {
                const matched = comp.items.find((cfgIt) => cfgIt.description === it.obyek);
                if (matched && it.hasil !== undefined) {
                  map[matched.itemId] = String(it.hasil);
                }
              }
            }
          }
        });
      });
    } else if (Array.isArray(initialReportData?.checklistData?.components)) {
      initialReportData.checklistData.components.forEach((comp: any) => {
        (comp.items || []).forEach((it: any) => {
          if (it.itemId && (it.hasil !== undefined || it.result !== undefined)) {
            map[it.itemId] = String(it.hasil ?? it.result);
          }
        });
      });
    }
    return map;
  });

  // Auto-mirror Category 5 (Pengujian) from Step 2 measurement/formula inputs
  useEffect(() => {
    const mirror = buildTestingMirrorMap(formData, analysis);
    setChecklistResults((prev) => {
      let changed = false;
      const next = { ...prev };
      Object.entries(mirror).forEach(([itemId, val]) => {
        if (!editedTestingRows[itemId] && next[itemId] !== val) {
          next[itemId] = val;
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [formData, analysis, editedTestingRows]);

  // --- STEP 3: NARASI, SYARAT-SYARAT, FOTO, LAMPIRAN ---
  const [visualSummary, setVisualSummary] = useState<string>(
    initialReportData?.aiNarrative?.sections?.visualSummary || ''
  );
  const [testingSummary, setTestingSummary] = useState<string>(
    initialReportData?.aiNarrative?.sections?.testingSummary || ''
  );
  const [conclusion, setConclusion] = useState<string>(
    initialReportData?.aiNarrative?.sections?.conclusion || ''
  );
  const [recommendations, setRecommendations] = useState<string>(
    initialReportData?.aiNarrative?.sections?.recommendations || ''
  );
  const [closingNote, setClosingNote] = useState<string>(
    initialReportData?.aiNarrative?.sections?.closingNote || ''
  );

  const [photos, setPhotos] = useState<DocPhotoItemState[]>(() =>
    initDocPhotos(selectedInspection?.photos || [], initialReportData)
  );

  // --- LAMPIRAN BAP (SEBELUM SKP) & LAMPIRAN TAMBAHAN (SETELAH SKP) ---
  const [bapAttachments, setBapAttachments] = useState<AttachmentPageItem[]>(() =>
    mapInitialAttachments(initialReportData?.bapAttachments, 'bap')
  );
  const [extraAttachments, setExtraAttachments] = useState<AttachmentPageItem[]>(() =>
    mapInitialAttachments(initialReportData?.extraAttachments, 'extra')
  );

  // --- AI & EXPORT STATES ---
  const [ocrLoading, setOcrLoading] = useState(false);
  const [aiNarrativeLoading, setAiNarrativeLoading] = useState(false);
  const [aiPhotoLoading, setAiPhotoLoading] = useState(false);
  const [qcLoading, setQcLoading] = useState(false);
  const [qcNotes, setQcNotes] = useState<string | null>(null);

  const [exportingFormat, setExportingFormat] = useState<'docx' | 'pdf' | null>(null);
  const [offlineDocxLoading, setOfflineDocxLoading] = useState(false);
  const [exportResult, setExportResult] = useState<{
    docxFileId?: string;
    pdfFileId?: string;
    message?: string;
  } | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  // --- LOAD INSPECTORS & COMPANY SKP ---
  useEffect(() => {
    let cancelled = false;
    const initInspectors = async () => {
      let [list, localSkp] = await Promise.all([
        InspectorRepository.getAll(),
        CompanySkpRepository.getSkpImage(),
      ]);
      if (cancelled) return;
      if (list.length === 0 || !localSkp) {
        try {
          const res = await fetch(`${apiBase}/api/report?action=inspectors`);
          const data = await parseApiJson(res);
          if (cancelled) return;
          if (data.success) {
            if (Array.isArray(data.inspectors) && data.inspectors.length > 0 && list.length === 0) {
              await InspectorRepository.replaceAllFromSync(data.inspectors);
              list = await InspectorRepository.getAll();
            }
            if (typeof data.companySkpImage === 'string' && data.companySkpImage && !localSkp) {
              await CompanySkpRepository.saveSkpImage(data.companySkpImage);
              localSkp = data.companySkpImage;
            }
          }
        } catch {
          // ignore offline
        }
      }
      if (cancelled) return;
      if (localSkp) {
        setCompanySkpImage((prev) => prev || localSkp);
      }
      setInspectors(list);
      if (list.length > 0) {
        setSelectedInspectorId((prev) => {
          if (prev) return prev;
          if (initialReportData?.generalData?.inspectorName) {
            const matched = list.find((i) => i.name === initialReportData.generalData.inspectorName);
            if (matched) return matched.id;
          }
          const remembered = getLastInspectorId();
          if (remembered && list.some((i) => i.id === remembered)) return remembered;
          return list[0].id;
        });
      }
    };
    initInspectors();
    loadClientAutoFillCatalog().then((cat) => {
      if (!cancelled) setClientCatalog(cat);
    });
    return () => {
      cancelled = true;
    };
  }, [apiBase, initialReportData]);

  const filteredClientSuggestions = useMemo(() => {
    const q = String(formData.companyName || '').trim().toLowerCase();
    if (!q) return clientCatalog.slice(0, 6);
    return clientCatalog
      .filter((c) => c.name.toLowerCase().includes(q) || c.address.toLowerCase().includes(q))
      .slice(0, 6);
  }, [clientCatalog, formData.companyName]);

  const handleSelectClientAutoFill = (entry: ClientAutoFillEntry) => {
    setFormData((prev) => ({
      ...prev,
      companyName: entry.name,
      companyAddress: entry.address || prev.companyAddress,
    }));
    setShowClientSuggest(false);
    if (entry.address) {
      showNotice('info', `Auto-fill alamat untuk ${entry.name}.`);
    }
  };

  const handleApplyPreviousIlData = (prevRep: any) => {
    const tech = prevRep?.technicalData || {};
    const gen = prevRep?.generalData || {};
    setFormData((prev) => ({
      ...prev,
      companyAddress: gen.companyAddress || prev.companyAddress,
      instalatirPemasang: tech.instalatirPemasang || prev.instalatirPemasang,
      sumberTegangan: tech.sumberTegangan || prev.sumberTegangan,
      sumberDayaListrik: tech.sumberDayaListrik || prev.sumberDayaListrik,
      dayaPenerangan: tech.dayaPenerangan || prev.dayaPenerangan,
      dayaTenaga: tech.dayaTenaga || prev.dayaTenaga,
      jumlahPhasa: tech.jumlahPhasa || prev.jumlahPhasa,
      frekuensi: tech.frekuensi || prev.frekuensi,
      jenisArus: tech.jenisArus || prev.jenisArus,
      teganganKerja: tech.teganganKerja || prev.teganganKerja,
      lokasiPanel: tech.lokasiPanel || prev.lokasiPanel,
      dayaTerpasangKva: tech.dayaTerpasangKva ?? prev.dayaTerpasangKva,
      teganganVolt: tech.teganganVolt ?? prev.teganganVolt,
      cosPhi: tech.cosPhi ?? prev.cosPhi,
      jenisKabel: tech.jenisKabel || prev.jenisKabel,
      ukuranKabel: tech.ukuranKabel || prev.ukuranKabel,
      luasPenampangMm2: tech.luasPenampangMm2 || prev.luasPenampangMm2,
      jumlahIntiKabel: tech.jumlahIntiKabel || prev.jumlahIntiKabel,
      instalasiKabel: tech.instalasiKabel || prev.instalasiKabel,
      khaKabel: tech.khaKabel ?? prev.khaKabel,
      jenisProteksi: tech.jenisProteksi || prev.jenisProteksi,
      kapasitasProteksi: tech.kapasitasProteksi ?? prev.kapasitasProteksi,
    }));
    showNotice('success', `Data umum & spesifikasi panel disalin dari laporan ${prevRep.reportNumber || 'sebelumnya'}.`);
  };

  const handleLocalFormatNumber = async () => {
    const suggested = await suggestLocalReportNumber('IL', formData.reportDate);
    setReportNumber(suggested);
    showNotice('success', `Nomor laporan disusun otomatis: ${suggested}`);
  };

  const handleSyncInspectors = async () => {
    setSyncingInspectors(true);
    try {
      const res = await fetch(`${apiBase}/api/report?action=inspectors`);
      const data = await res.json();
      if (data.success) {
        if (Array.isArray(data.inspectors)) {
          await InspectorRepository.replaceAllFromSync(data.inspectors);
          const updated = await InspectorRepository.getAll();
          setInspectors(updated);
          if (updated.length > 0 && !selectedInspectorId) {
            setSelectedInspectorId(updated[0].id);
          }
        }
        if (typeof data.companySkpImage === 'string') {
          if (data.companySkpImage) {
            await CompanySkpRepository.saveSkpImage(data.companySkpImage);
          }
          setCompanySkpImage(data.companySkpImage);
        }
      }
    } catch (err: any) {
      alert(`Gagal sinkronisasi Master Ahli K3 & SKP: ${err.message}`);
    } finally {
      setSyncingInspectors(false);
    }
  };

  const handleAutoNumber = async () => {
    setAutoNumberLoading(true);
    try {
      const refDate = formData.reportDate ? new Date(`${formData.reportDate}T00:00:00+07:00`) : new Date();
      const year = isNaN(refDate.getTime()) ? new Date().getFullYear() : refDate.getFullYear();
      const month = isNaN(refDate.getTime()) ? new Date().getMonth() + 1 : refDate.getMonth() + 1;

      const res = await fetch(`${apiBase}/api/report?action=sequence`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inspectionTypeCode: 'IL', year, month }),
      });
      const data = await parseApiJson(res);
      if (!res.ok || !data.success || !data.fullReportNumber) {
        throw new Error(data.error || 'Gagal mengambil nomor urut otomatis.');
      }
      setReportNumber(data.fullReportNumber);
      showNotice('success', `Nomor laporan dialokasikan: ${data.fullReportNumber}`);
    } catch (err: any) {
      const localFallback = await suggestLocalReportNumber('IL', formData.reportDate);
      setReportNumber(localFallback);
      showNotice('info', `Server nomor antrean sibuk (${err.message}). Menggunakan saran lokal: ${localFallback}`);
    } finally {
      setAutoNumberLoading(false);
    }
  };

  const selectedInspector = useMemo(
    () => inspectors.find((i) => i.id === selectedInspectorId) || null,
    [inspectors, selectedInspectorId]
  );

  // Field change handler with smart PUIL KHA auto-lookup, 2-way kVA sync, cable size sync & symbol live format
  const handleFieldChange = (fieldId: string, value: any) => {
    const formattedVal =
      typeof value === 'string' &&
      fieldId !== 'inspectionDate' &&
      fieldId !== 'reportDate' &&
      fieldId !== 'dayaTerpasangKva' &&
      fieldId !== 'teganganVolt' &&
      fieldId !== 'cosPhi' &&
      fieldId !== 'khaKabel' &&
      fieldId !== 'kapasitasProteksi'
        ? formatTechnicalSymbolsLive(value)
        : value;

    if (fieldId === 'ukuranKabel') {
      setCustomCableTextEdited(true);
    }

    setFormData((prev) => {
      const next = { ...prev, [fieldId]: formattedVal };

      if (fieldId === 'sumberDayaListrik') {
        const parsed = parseKvaNumber(formattedVal);
        if (parsed) next.dayaTerpasangKva = parsed;
      } else if (fieldId === 'dayaTerpasangKva') {
        const str = String(formattedVal ?? '').trim();
        if (str) {
          const prevParsed = parseKvaNumber(prev.sumberDayaListrik);
          if (!String(prev.sumberDayaListrik || '').trim() || prevParsed === String(prev.dayaTerpasangKva)) {
            next.sumberDayaListrik = `${str} kVA`;
          }
        }
      } else if (fieldId === 'jumlahPhasa') {
        const is1Ph = String(formattedVal).includes('1');
        if (is1Ph && Number(prev.teganganVolt) === 380) next.teganganVolt = 220;
        if (!is1Ph && Number(prev.teganganVolt) === 220) next.teganganVolt = 380;
        if (is1Ph && prev.teganganKerja === '220 / 380 Volt') next.teganganKerja = '220 Volt';
        if (!is1Ph && prev.teganganKerja === '220 Volt') next.teganganKerja = '220 / 380 Volt';
      }

      if (
        fieldId === 'luasPenampangMm2' ||
        fieldId === 'jumlahIntiKabel' ||
        fieldId === 'instalasiKabel'
      ) {
        const mm2 = String(next.luasPenampangMm2 || '10');
        const core = String(next.jumlahIntiKabel || '3-4');
        const inst = String(next.instalasiKabel || 'Di Udara');
        const lookedUp = lookupPuilKha(mm2, core, inst);
        next.khaKabel = lookedUp !== null ? lookedUp : '';
        if (!customCableTextEdited && (fieldId === 'luasPenampangMm2' || fieldId === 'jumlahIntiKabel')) {
          next.ukuranKabel = formatDefaultCableSizeText(mm2, core);
        }
      }

      return next;
    });
  };

  // --- COLLECT CHECKLIST FAULTS ---
  const checklistFaults = useMemo(() => {
    const faults: string[] = [];
    config?.checklists.categories.forEach((cat) => {
      if (cat.categoryId === 'pengujian') return;
      cat.components.forEach((comp) =>
        comp.items.forEach((it) => {
          const val = checklistResults[it.itemId] || '';
          if (isChecklistItemFaulty(it.itemId, val)) {
            faults.push(`${it.description} (${val})`);
          }
        })
      );
    });
    return faults;
  }, [config, checklistResults]);

  // --- TEMPLATE NARASI BAKU IL (UU 1/1970, PERMENAKER 12/2015 & 33/2015, PUIL 2011) ---
  const buildDefaultNarratives = () => {
    const company = formData.companyName || 'Perusahaan';
    const lokasi = formData.lokasiPanel || 'Panel LVMDP/SDP';
    const allFormulaPass =
      analysis.khaPass &&
      (analysis.kapasitasProteksiNum <= 0 || analysis.proteksiPass) &&
      analysis.unbalancePass &&
      analysis.groundingPass;

    const visualText =
      checklistFaults.length === 0
        ? `Pemeriksaan dokumen teknis dan pemeriksaan visual terhadap Panel Hubung Bagi (${lokasi}) di ${company} yang meliputi bagian tampak luar PHB, tampak dalam PHB, sistem terminasi, serta daerah kerja panel secara umum dalam kondisi baik, bersih, rapi, dan sesuai ketentuan keselamatan kerja listrik (PUIL 2011).`
        : `Pemeriksaan visual pada Panel Hubung Bagi (${lokasi}) di ${company} secara umum berjalan baik, namun ditemukan beberapa catatan ketidaksesuaian pada komponen berikut: ${checklistFaults.join('; ')}.`;

    const testingText =
      `Pengujian kelistrikan pada ${lokasi} menghasilkan arus beban terukur R = ${analysis.arusR} A, S = ${analysis.arusS} A, T = ${analysis.arusT} A dengan ketidakseimbangan beban (I unbalance) sebesar ${analysis.unbalancePercent}% (${analysis.unbalancePass ? 'MEMENUHI batas < 20%' : 'MELEBIHI batas >= 20%'}). ` +
      `Evaluasi kapasitas penghantar utama (${analysis.jenisKabel} ${analysis.ukuranKabel}) memiliki KHA ${analysis.khaKabel} A dibandingkan kebutuhan 125% × In sebesar ${analysis.khaHitung} A (${analysis.khaPass ? 'ACC' : 'TIDAK ACC'}), dan proteksi utama ${analysis.jenisProteksi} ${analysis.kapasitasProteksi} A terhadap batas 115% × In sebesar ${analysis.ratingCbHitung} A (${analysis.proteksiPass ? 'ACC' : 'BELUM ACC'}). ` +
      (String(formData.tahananPentanahan || '').trim()
        ? `Nilai tahanan pentanahan terukur ${formData.tahananPentanahan} Ω (${analysis.groundingPass ? 'MEMENUHI SNI max 5 Ω' : 'MELEBIHI batas 5 Ω'}).`
        : '');

    const concText =
      allFormulaPass && checklistFaults.length === 0
        ? `Berdasarkan hasil pemeriksaan visual, pengukuran teknis, dan analisis perhitungan sesuai PUIL 2011, Instalasi Listrik pada ${lokasi} di ${company} dinyatakan MEMENUHI SYARAT KESELAMATAN DAN KESEHATAN KERJA (LAIK OPERASI) mengacu pada UU No. 1 Tahun 1970, Permenaker No. 12 Tahun 2015, dan Permenaker RI No. 33 Tahun 2015.`
        : `Berdasarkan hasil pemeriksaan visual dan pengujian teknis pada ${lokasi} di ${company}, Instalasi Listrik dinyatakan BELUM SEPENUHNYA MEMENUHI SYARAT K3 dan memerlukan tindak lanjut perbaikan sesuai ketentuan Permenaker No. 12 Tahun 2015 jo. Permenaker No. 33 Tahun 2015 serta PUIL 2011.`;

    const recList: string[] = [];
    if (checklistFaults.length > 0) {
      recList.push(`Segera lengkapi/perbaiki temuan pemeriksaan visual: ${checklistFaults.join('; ')}.`);
    }
    if (!analysis.khaPass) {
      recList.push(`Sesuaikan ukuran penghantar utama agar KHA kabel minimal >= ${analysis.khaHitung} A (125% × In) sesuai PUIL 2011.`);
    }
    if (analysis.kapasitasProteksiNum > 0 && !analysis.proteksiPass) {
      recList.push(`Sesuaikan kapasitas gawai proteksi utama (${analysis.jenisProteksi}) minimal >= ${analysis.ratingCbHitung} A (115% × In).`);
    }
    if (!analysis.unbalancePass) {
      recList.push(`Lakukan penyeimbangan distribusi beban antar phasa R, S, dan T agar nilai I unbalance di bawah 20%.`);
    }
    if (!analysis.groundingPass) {
      recList.push(`Perbaiki sistem pembumian panel hingga nilai tahanan pentanahan <= 5 Ω sesuai SNI/PUIL 2011.`);
    }
    recList.push(
      'Lakukan pemeliharaan berkala meliputi pembersihan bagian dalam panel, pengecekan kekencangan baut terminasi/busbar, serta pemantauan suhu penghantar dan beban phasa R-S-T.'
    );
    recList.push(
      'Laksanakan pemeriksaan dan pengujian ulang (riksa uji berkala) paling lambat 1 (satu) tahun sekali sesuai Permenaker No. 12 Tahun 2015 jo. Permenaker No. 33 Tahun 2015.'
    );

    const recText = recList.map((r, i) => `${i + 1}. ${r}`).join('\n');
    const noteText =
      'Agar syarat-syarat keselamatan kerja listrik tersebut dilaksanakan dan dijaga konsistensinya demi mencegah bahaya sentuh langsung, tidak langsung, maupun bahaya kebakaran akibat listrik.';

    return { visualText, testingText, concText, recText, noteText };
  };

  const currentNarrativeDataSnapshot = useMemo(
    () =>
      JSON.stringify({
        companyName: formData.companyName,
        lokasiPanel: formData.lokasiPanel,
        arusNominal: analysis.arusNominal,
        khaKabel: analysis.khaKabel,
        khaPass: analysis.khaPass,
        kapasitasProteksi: analysis.kapasitasProteksi,
        proteksiPass: analysis.proteksiPass,
        unbalancePercent: analysis.unbalancePercent,
        tahananPentanahan: formData.tahananPentanahan,
        checklistFaults,
      }),
    [
      formData.companyName,
      formData.lokasiPanel,
      formData.tahananPentanahan,
      analysis.arusNominal,
      analysis.khaKabel,
      analysis.khaPass,
      analysis.kapasitasProteksi,
      analysis.proteksiPass,
      analysis.unbalancePercent,
      checklistFaults,
    ]
  );

  const isNarrativeStale = Boolean(
    narrativeSyncedSnapshot &&
      narrativeSyncedSnapshot !== currentNarrativeDataSnapshot &&
      (visualSummary || testingSummary || conclusion || recommendations)
  );

  useEffect(() => {
    if (
      step === 3 &&
      !visualSummary &&
      !testingSummary &&
      !conclusion &&
      !recommendations
    ) {
      const def = buildDefaultNarratives();
      setVisualSummary(def.visualText);
      setTestingSummary(def.testingText);
      setConclusion(def.concText);
      setRecommendations(def.recText);
      if (!closingNote) setClosingNote(def.noteText);
      setNarrativeSyncedSnapshot(currentNarrativeDataSnapshot);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  const handleSetCategoryAllGood = (categoryId: string) => {
    const cat = config?.checklists.categories.find((c) => c.categoryId === categoryId);
    if (!cat) return;
    setChecklistResults((prev) => {
      const next = { ...prev };
      cat.components.forEach((comp) =>
        comp.items.forEach((item) => {
          if (item.itemId === '4.6') {
            next[item.itemId] = 'Tidak Ada';
          } else if (categoryId === 'daerah_kerja') {
            next[item.itemId] = 'Sesuai';
          } else {
            next[item.itemId] = 'Baik';
          }
        })
      );
      return next;
    });
  };

  const handleSetAllCategoriesGood = () => {
    if (!config) return;
    setChecklistResults((prev) => {
      const next = { ...prev };
      config.checklists.categories.forEach((cat) => {
        if (cat.categoryId === 'pengujian') return;
        cat.components.forEach((comp) =>
          comp.items.forEach((item) => {
            if (item.itemId === '4.6') next[item.itemId] = 'Tidak Ada';
            else if (cat.categoryId === 'daerah_kerja') next[item.itemId] = 'Sesuai';
            else next[item.itemId] = 'Baik';
          })
        );
      });
      return next;
    });
    showNotice('success', 'Seluruh kategori pemeriksaan visual disetel ke Baik / Sesuai.');
  };

  const recommendedCbRating = useMemo(() => {
    const req = analysis.ratingCbHitungNum || 0;
    if (req <= 0) return null;
    return STANDARD_CB_RATINGS.find((r) => r >= req) ?? null;
  }, [analysis.ratingCbHitungNum]);

  const sectionCompletion = useMemo(() => {
    const isFilled = (k: string) => {
      const v = String(formData[k] ?? '').trim();
      return v !== '' && v !== '-';
    };
    return {
      umum_identitas: {
        filled: ['companyName', 'companyAddress', 'instalatirPemasang', 'lokasiPanel'].filter(isFilled).length,
        total: 4,
      },
      umum_daya: {
        filled: ['sumberTegangan', 'sumberDayaListrik', 'dayaPenerangan', 'dayaTenaga'].filter(isFilled).length,
        total: 4,
      },
      umum_listrik: {
        filled: ['jumlahPhasa', 'frekuensi', 'jenisArus', 'teganganKerja'].filter(isFilled).length,
        total: 4,
      },
    };
  }, [formData]);

  // --- HELPER FOTO ---
  const resolvePhotoDataUrl = async (p: DocPhotoItemState): Promise<string> =>
    resolveDocPhotoDataUrl(p, apiBase);

  // --- AI VISION OCR CLAMP METER / THERMOGRAF ---
  const runOcrFromDataUrl = async (rawUrl: string) => {
    setOcrLoading(true);
    try {
      const compressed = await ImageCompressor.compress(rawUrl, 1024, 0.85);
      const res = await fetch(`${apiBase}/api/report?action=vision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'ocr_meter',
          inspectionType: 'IL',
          imageDataUrl: compressed,
        }),
      });
      const data = await parseApiJson(res);
      if (!res.ok || !data.success) throw new Error(data.error || 'Gagal membaca foto alat ukur.');

      const d = data.data || {};
      const updates: Record<string, any> = {};
      if (d.arusR !== undefined && d.arusR !== '') updates.arusR = d.arusR;
      if (d.arusS !== undefined && d.arusS !== '') updates.arusS = d.arusS;
      if (d.arusT !== undefined && d.arusT !== '') updates.arusT = d.arusT;
      if (d.teganganVolt !== undefined && d.teganganVolt !== '') updates.teganganVolt = d.teganganVolt;
      if (d.suhuR !== undefined && d.suhuR !== '') updates.suhuR = d.suhuR;
      if (d.suhuS !== undefined && d.suhuS !== '') updates.suhuS = d.suhuS;
      if (d.suhuT !== undefined && d.suhuT !== '') updates.suhuT = d.suhuT;
      if (d.tahananPentanahan !== undefined && d.tahananPentanahan !== '') {
        updates.tahananPentanahan = String(d.tahananPentanahan);
      } else if (d.resistanceValue !== undefined && d.resistanceValue !== '') {
        updates.tahananPentanahan = String(d.resistanceValue);
      }

      setShowOcrModal(false);
      if (Object.keys(updates).length > 0) {
        setFormData((prev) => ({ ...prev, ...updates }));
        showNotice('success', `AI OCR berhasil menerapkan: ${Object.keys(updates).join(', ')}.`);
      } else {
        showNotice('info', 'Tidak ada angka clamp meter / thermograf yang terbaca jelas dari foto.');
      }
    } catch (err: any) {
      showNotice('error', `AI Vision OCR gagal: ${err.message}`);
    } finally {
      setOcrLoading(false);
    }
  };

  const handleRunOcrOnPhoto = async (photo: DocPhotoItemState) => {
    setOcrLoading(true);
    try {
      const rawUrl = await resolvePhotoDataUrl(photo);
      if (!rawUrl) throw new Error('Foto tidak tersedia.');
      await runOcrFromDataUrl(rawUrl);
    } catch (err: any) {
      showNotice('error', `AI Vision OCR gagal: ${err.message}`);
      setOcrLoading(false);
    }
  };

  const handleOcrDirectFile = async (file: File) => {
    setOcrLoading(true);
    try {
      const dataUrl = await compressFileToDataUrl(file, 1280, 0.85);
      if (!dataUrl) throw new Error('Gagal membaca file foto alat ukur.');
      setPhotos((prev) => {
        const maxOrder = prev.reduce(
          (max, item) => (!item.isJointPhoto && item.selectionOrder !== null && item.selectionOrder > max ? item.selectionOrder : max),
          0
        );
        return normalizeSequentialOrders([
          ...prev,
          {
            id: `ocr_${Date.now().toString(36)}`,
            dataUrl,
            fileName: file.name,
            caption: 'Pengukuran Alat Ukur Instalasi Listrik',
            selectionOrder: maxOrder + 1,
            isJointPhoto: false,
            isUploaded: true,
          },
        ]);
      });
      await runOcrFromDataUrl(dataUrl);
    } catch (err: any) {
      showNotice('error', `Gagal memproses foto OCR: ${err.message}`);
      setOcrLoading(false);
    }
  };

  // --- AI POLES NARASI (IL) ---
  const handlePolishNarrativeWithAI = async () => {
    if (!config) return;
    setAiNarrativeLoading(true);
    try {
      const contextText = `DATA LAPORAN INSTALASI LISTRIK (IL):
- Pemilik: ${formData.companyName}
- Lokasi Panel: ${formData.lokasiPanel}
- Sumber Daya: ${formData.sumberTegangan}, ${formData.sumberDayaListrik}, ${formData.jumlahPhasa}, ${formData.teganganKerja}
- Analisis Arus Nominal (In): ${analysis.arusNominal} A
- KHA Kabel (${analysis.jenisKabel} ${analysis.ukuranKabel}, ${analysis.instalasiKabel}): ${analysis.khaKabel} A vs 125% In = ${analysis.khaHitung} A -> ${analysis.khaPass ? 'ACC' : 'TIDAK ACC'}
- Proteksi Utama (${analysis.jenisProteksi}): ${analysis.kapasitasProteksi} A vs 115% In = ${analysis.ratingCbHitung} A -> ${analysis.proteksiPass ? 'ACC' : 'TIDAK ACC'}
- Beban Phasa R/S/T: ${analysis.arusR} A / ${analysis.arusS} A / ${analysis.arusT} A (Unbalance: ${analysis.unbalancePercent}% -> ${analysis.unbalancePass ? 'ACC < 20%' : 'TIDAK ACC >= 20%'})
- Suhu R/S/T: ${formData.suhuR || '-'}°C / ${formData.suhuS || '-'}°C / ${formData.suhuT || '-'}°C
- Tahanan Pentanahan: ${formData.tahananPentanahan || '-'} Ω (${analysis.groundingPass ? 'Memenuhi ≤ 5 Ω' : 'Tidak Memenuhi > 5 Ω'})
- Temuan Checklist: ${checklistFaults.length > 0 ? checklistFaults.join('; ') : 'Semua komponen baik dan sesuai'}
- Draf saat ini:
  PEMERIKSAAN: ${visualSummary}
  PENGUJIAN: ${testingSummary}
  KESIMPULAN: ${conclusion}
  SYARAT-SYARAT: ${recommendations}`;

      const res = await fetch(`${apiBase}/api/report?action=narrative`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelTier: 'pro',
          systemPrompt: `${config.aiPrompts.systemPrompt}\n\n${contextText}`,
          prompts: {
            executiveSummary: 'Poles narasi bagian PEMERIKSAAN (visual panel luar, dalam, terminasi, daerah kerja) agar padat, baku Disnaker, dan objektif.',
            findings: 'Ringkas temuan visual checklist bila ada.',
            testResults: 'Poles narasi bagian PENGUJIAN (beban RST, unbalance, suhu, pentanahan, KHA kabel, rating CB) tanpa mengubah angka.',
            recommendations: 'Poles poin SYARAT - SYARAT mengacu UU No. 1/1970, Permenaker 12/2015, Permenaker 33/2015, dan PUIL 2011.',
            conclusion: 'Poles KESIMPULAN akhir kelayakan instalasi listrik sesuai status deterministik pada konteks.',
          },
        }),
      });
      const data = await parseApiJson(res);
      if (!res.ok || !data.success) throw new Error(data.error || 'Gagal memoles narasi AI.');
      const d = data.data || {};
      if (d.executiveSummary) setVisualSummary(d.executiveSummary);
      if (d.testResultsNarrative) setTestingSummary(d.testResultsNarrative);
      if (d.conclusion) setConclusion(d.conclusion);
      if (d.recommendations) setRecommendations(d.recommendations);
      setNarrativeSyncedSnapshot(currentNarrativeDataSnapshot);
      showNotice('success', `Narasi berhasil dipoles AI (${data.modelUsed || 'Gemini'}).`);
    } catch (err: any) {
      showNotice('error', `Gagal memoles narasi AI: ${err.message}`);
    } finally {
      setAiNarrativeLoading(false);
    }
  };

  // --- AI AUTO-SORTIR & CAPTION FOTO (RESILIENT PER FOTO) ---
  const handleAutoCategorizePhotos = async () => {
    if (photos.length === 0) return;
    setAiPhotoLoading(true);
    try {
      const sample = photos.slice(0, 9);
      const settled = await Promise.all(
        sample.map(async (p) => {
          try {
            const raw = await resolvePhotoDataUrl(p);
            if (!raw) return null;
            const compressed = await ImageCompressor.compress(raw, 640, 0.7);
            return compressed ? { id: p.id, dataUrl: compressed } : null;
          } catch {
            return null;
          }
        })
      );
      const compressedList = settled.filter((x): x is { id: string; dataUrl: string } => Boolean(x));
      if (compressedList.length === 0) {
        throw new Error('Tidak ada foto yang dapat dibaca untuk dikirim ke AI.');
      }

      const res = await fetch(`${apiBase}/api/report?action=vision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'categorize_photos',
          photos: compressedList,
          context: {
            inspectionType: 'IL',
            lokasiPanel: formData.lokasiPanel,
            arusR: analysis.arusR,
            arusS: analysis.arusS,
            arusT: analysis.arusT,
            tahananPentanahan: formData.tahananPentanahan,
          },
        }),
      });
      const data = await parseApiJson(res);
      if (!res.ok || !data.success) throw new Error(data.error || 'Gagal menyusun foto otomatis.');
      const items: Array<{ id: string; caption: string; isJointPhoto?: boolean }> = data.data?.items || [];
      setPhotos((prev) => applyAiPhotoSuggestions(prev, items));
      showNotice('success', `AI selesai menyusun & memberi caption pada ${items.length} foto.`);
    } catch (err: any) {
      showNotice('error', `Gagal menyusun foto otomatis: ${err.message}`);
    } finally {
      setAiPhotoLoading(false);
    }
  };

  // --- PRE-FLIGHT QC ---
  const missingFields = useMemo(() => {
    const keys: Array<{ key: string; label: string }> = [
      { key: 'companyName', label: 'Pemilik / Nama Perusahaan' },
      { key: 'companyAddress', label: 'Alamat Perusahaan' },
      { key: 'sumberDayaListrik', label: 'Sumber Daya Listrik' },
      { key: 'lokasiPanel', label: 'Lokasi Panel' },
      { key: 'dayaTerpasangKva', label: 'Daya Terpasang (kVA)' },
      { key: 'kapasitasProteksi', label: 'Kapasitas Proteksi (A)' },
    ];
    return keys.filter((k) => !String(formData[k.key] ?? '').trim());
  }, [formData]);

  const handleRunPreFlightQc = async () => {
    setQcLoading(true);
    setQcNotes(null);
    try {
      const res = await fetch(`${apiBase}/api/report?action=vision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'preflight_qc',
          payload: {
            inspectionType: 'IL',
            formData,
            analysis,
            visualSummary,
            testingSummary,
            conclusion,
            recommendations,
          },
        }),
      });
      const data = await parseApiJson(res);
      if (!res.ok || !data.success) throw new Error(data.error || 'Gagal menjalankan QC.');
      setQcNotes(data.data?.summary || 'Tidak ditemukan kontradiksi data.');
    } catch (err: any) {
      setQcNotes(`QC AI tidak tersedia: ${err.message}`);
    } finally {
      setQcLoading(false);
    }
  };

  // --- EXPORT WORD / PDF ---
  const handleExport = async (format: 'docx' | 'pdf') => {
    if (!reportNumber.trim()) {
      showNotice('error', 'Mohon isi Nomor Laporan terlebih dahulu di Langkah 1 (ketik manual atau tekan Format / Auto Nomor).');
      setStep(1);
      return;
    }

    setExportingFormat(format);
    setExportError(null);
    setExportResult(null);

    try {
      const calcResult = FormulaEngine.calculate('IL', formData);

      // Susun 5 checklistSections untuk Template_IL-v1.docx:
      // { sectionTitle, items: [{ itemId, no, obyek, hasil, nilaiRujukan, metode }] }
      const checklistSections: any[] = [];
      const componentsForDb: any[] = [];

      config?.checklists.categories.forEach((cat) => {
        const sectionItems: any[] = [];
        let seqNo = 1;
        cat.components.forEach((comp) => {
          const compItems: any[] = [];
          comp.items.forEach((item) => {
            const hasil = checklistResults[item.itemId] ?? '-';
            const row = {
              itemId: item.itemId,
              no: seqNo++,
              obyek: item.description,
              hasil,
              nilaiRujukan: item.standard || '-',
              metode: item.method || 'Penilaian',
              description: item.description,
              result: hasil,
            };
            sectionItems.push(row);
            compItems.push(row);
          });
          componentsForDb.push({
            componentId: comp.componentId,
            componentName: comp.componentName,
            category: cat.categoryName,
            items: compItems,
          });
        });
        checklistSections.push({
          sectionTitle: cat.categoryName,
          items: sectionItems,
        });
      });

      const gridSelected = getOrderedDocPhotos(photos);
      const compressedGrid: Array<{ sourceId: string; fileName?: string; caption: string; dataUrl: string }> = [];
      for (const p of gridSelected) {
        try {
          const rawUrl = await resolveDocPhotoDataUrl(p, apiBase);
          if (rawUrl) {
            compressedGrid.push({
              sourceId: p.id,
              fileName: p.fileName,
              caption: p.caption || '',
              dataUrl: await ImageCompressor.compress(rawUrl, 900, 0.78),
            });
          }
        } catch (photoErr: any) {
          console.warn('[IlReportWizard] Lewati 1 foto bermasalah:', photoErr?.message);
        }
      }

      const jointItem = getJointDocPhoto(photos);
      let jointPhotoDataUrl = '';
      if (jointItem) {
        try {
          const rawJoint = await resolveDocPhotoDataUrl(jointItem, apiBase);
          if (rawJoint) {
            jointPhotoDataUrl = await ImageCompressor.compress(rawJoint, 1200, 0.82);
          }
        } catch (jointErr: any) {
          console.warn('[IlReportWizard] Foto bersama gagal dimuat:', jointErr?.message);
        }
      }

      const cloudId =
        initialReportData?.cloudId ||
        `IL_${selectedInspection?.id || 'manual'}_${Date.now().toString(36)}`;
      const nowIso = new Date().toISOString();
      const allSafe =
        analysis.khaPass &&
        (analysis.kapasitasProteksiNum <= 0 || analysis.proteksiPass) &&
        analysis.unbalancePass &&
        analysis.groundingPass &&
        checklistFaults.length === 0;

      const reportPayload = {
        cloudId,
        inspectionId: selectedInspection?.id || '',
        reportNumber: reportNumber.trim(),
        inspectionTypeCode: 'IL',
        exportFormat: format,
        configVersion: '2.0.0',
        status: initialReportData?.status || 'draft',
        docxDriveFileId: initialReportData?.docxDriveFileId || '',
        pdfDriveFileId: initialReportData?.pdfDriveFileId || '',
        driveFileId: initialReportData?.driveFileId || '',
        createdAt: initialReportData?.createdAt || nowIso,
        generalData: {
          companyName: formData.companyName || '',
          companyAddress: formData.companyAddress || '',
          inspectionDate: formData.inspectionDate || '',
          reportDate: formData.reportDate || '',
          inspectorCompany: 'PT. AKSARA RIKSA PERDANA',
          inspectorName: selectedInspector?.name || '',
          inspectorField: selectedInspector?.field || 'Ahli Keselamatan dan Kesehatan Kerja Bidang Listrik',
          inspectorRegNumber: selectedInspector?.regNumber || '',
          inspectorCertNumber: selectedInspector?.regNumber || '',
          skpAhliImage: selectedInspector?.skpImageDataUrl || '',
          skpPerusahaanImage: companySkpImage || '',
        },
        technicalData: {
          ...formData,
          driveFolderId: selectedInspection?.driveFolderId || '',
          // Computed PUIL 2011 fields (100% synced with Template_IL-v1.docx)
          dayaAktifKw: analysis.dayaAktifKw,
          dayaAktifWatt: analysis.dayaAktifWatt,
          inDenominatorExpr: analysis.inDenominatorExpr,
          inDenominatorVal: analysis.inDenominatorVal,
          arusNominal: analysis.arusNominal,
          khaHitung: analysis.khaHitung,
          khaKabel: analysis.khaKabel,
          khaConclusion: analysis.khaConclusion,
          ratingCbHitung: analysis.ratingCbHitung,
          kapasitasProteksi: analysis.kapasitasProteksi,
          proteksiConclusion: analysis.proteksiConclusion,
          arusR: analysis.arusR,
          arusS: analysis.arusS,
          arusT: analysis.arusT,
          arusTotal: analysis.arusTotal,
          arusRataRata: analysis.arusRataRata,
          rasioA: analysis.rasioA,
          rasioB: analysis.rasioB,
          rasioC: analysis.rasioC,
          devA: analysis.devA,
          devB: analysis.devB,
          devC: analysis.devC,
          devTotal: analysis.devTotal,
          unbalancePercent: analysis.unbalancePercent,
          unbalanceConclusion: analysis.unbalanceConclusion,
        },
        checklistData: {
          configVersion: '2.0.0',
          checklistSections,
          components: componentsForDb,
          overallResult: allSafe ? 'LAIK' : 'PERLU_PERBAIKAN',
        },
        formulaResults: calcResult,
        aiNarrative: {
          sections: {
            visualSummary: visualSummary || '',
            testingSummary: testingSummary || '',
            conclusion: conclusion || '',
            recommendations: recommendations || '',
            closingNote: closingNote || '',
            executiveSummary: visualSummary || '',
            testResultsNarrative: testingSummary || '',
          },
        },
        photoDocumentation: {
          photos: compressedGrid,
          jointPhoto: jointPhotoDataUrl,
          ...buildPhotoSelectionMeta(photos),
        },
        bapAttachments: bapAttachments.map((att) => ({
          image: att.dataUrl,
          sourceFileName: att.sourceFileName,
          pageNumber: att.pageNumber,
        })),
        extraAttachments: extraAttachments.map((att) => ({
          image: att.dataUrl,
          sourceFileName: att.sourceFileName,
          pageNumber: att.pageNumber,
        })),
        updatedAt: nowIso,
      };

      let localId: number;
      if (savedReportId) {
        await db.reports.put({ ...reportPayload, id: savedReportId });
        localId = savedReportId;
      } else {
        localId = Number(await db.reports.add(reportPayload));
        syncSavedReportId(localId);
      }

      const requestBody = { reportId: localId, reportData: reportPayload };
      const payloadBytes = estimateJsonPayloadBytes(requestBody);
      if (payloadBytes > 4.2 * 1024 * 1024) {
        const mb = (payloadBytes / (1024 * 1024)).toFixed(2);
        throw new Error(
          `Ukuran payload laporan (${mb} MB) mendekati batas 4.5 MB server. Kurangi beberapa foto atau halaman lampiran PDF lalu coba lagi.`
        );
      }

      const res = await fetch(`${apiBase}/api/report?action=generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      });

      const data = await parseApiJson(res);
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Gagal membuat dokumen laporan.');
      }

      await db.reports.update(localId, {
        cloudId: data.cloudId || cloudId,
        status: 'completed',
        docxDriveFileId: data.outputDriveFileId || '',
        pdfDriveFileId: data.pdfDriveFileId || '',
        driveFileId: data.pdfDriveFileId || data.outputDriveFileId,
      });

      setExportResult({
        docxFileId: data.outputDriveFileId,
        pdfFileId: data.pdfDriveFileId,
        message: data.message,
      });
    } catch (err: any) {
      setExportError(err.message || 'Terjadi kesalahan saat mengekspor laporan.');
    } finally {
      setExportingFormat(null);
    }
  };

  const checklistBuilt = useMemo(() => {
    const checklistSections: any[] = [];
    const componentsForDb: any[] = [];

    config?.checklists.categories.forEach((cat) => {
      const sectionItems: any[] = [];
      let seqNo = 1;
      cat.components.forEach((comp) => {
        const compItems: any[] = [];
        comp.items.forEach((item) => {
          const hasil = checklistResults[item.itemId] ?? '-';
          const row = {
            itemId: item.itemId,
            no: seqNo++,
            obyek: item.description,
            hasil,
            nilaiRujukan: item.standard || '-',
            metode: item.method || 'Penilaian',
            description: item.description,
            result: hasil,
          };
          sectionItems.push(row);
          compItems.push(row);
        });
        componentsForDb.push({
          componentId: comp.componentId,
          componentName: comp.componentName,
          category: cat.categoryName,
          items: compItems,
        });
      });
      checklistSections.push({
        sectionTitle: cat.categoryName,
        items: sectionItems,
      });
    });

    return { checklistSections, componentsForDb };
  }, [config, checklistResults]);

  const previewData = useMemo<ReportPreviewData>(() => {
    const def = buildDefaultNarratives();
    const vText = visualSummary || def.visualText;
    const tText = testingSummary || def.testingText;
    const cText = conclusion || def.concText;
    const rText = recommendations || def.recText;
    const noteText = closingNote || def.noteText;
    const jointItem = photos.find((p) => p.isJointPhoto);

    return {
      inspectionTypeCode: 'IL',
      reportNumber: reportNumber.trim(),
      generalData: {
        companyName: formData.companyName || '',
        companyAddress: formData.companyAddress || '',
        inspectionDate: formData.inspectionDate || '',
        reportDate: formData.reportDate || '',
        inspectorCompany: 'PT. AKSARA RIKSA PERDANA',
        inspectorName: selectedInspector?.name || '',
        inspectorField:
          selectedInspector?.field || 'Ahli Keselamatan dan Kesehatan Kerja Bidang Listrik',
        inspectorCertNumber: selectedInspector?.regNumber || '',
        skpAhliImage: selectedInspector?.skpImageDataUrl || '',
        skpPerusahaanImage: companySkpImage || '',
      },
      technicalData: {
        ...formData,
        dayaAktifKw: analysis.dayaAktifKw,
        dayaAktifWatt: analysis.dayaAktifWatt,
        inDenominatorExpr: analysis.inDenominatorExpr,
        inDenominatorVal: analysis.inDenominatorVal,
        arusNominal: analysis.arusNominal,
        khaHitung: analysis.khaHitung,
        khaKabel: analysis.khaKabel,
        khaConclusion: analysis.khaConclusion,
        ratingCbHitung: analysis.ratingCbHitung,
        kapasitasProteksi: analysis.kapasitasProteksi,
        proteksiConclusion: analysis.proteksiConclusion,
        arusR: analysis.arusR,
        arusS: analysis.arusS,
        arusT: analysis.arusT,
        arusTotal: analysis.arusTotal,
        arusRataRata: analysis.arusRataRata,
        rasioA: analysis.rasioA,
        rasioB: analysis.rasioB,
        rasioC: analysis.rasioC,
        devA: analysis.devA,
        devB: analysis.devB,
        devC: analysis.devC,
        devTotal: analysis.devTotal,
        unbalancePercent: analysis.unbalancePercent,
        unbalanceConclusion: analysis.unbalanceConclusion,
      },
      checklistSections: checklistBuilt.checklistSections,
      narratives: {
        visualSummary: vText,
        testingSummary: tText,
        conclusion: cText,
        recommendations: rText,
        closingNote: noteText,
        executiveSummary: vText,
        testResultsNarrative: tText,
      },
      gridPhotos: getOrderedDocPhotos(photos).map((p) => ({
        id: p.id,
        caption: p.caption || '',
        dataUrl: p.dataUrl,
        driveFileId: p.driveFileId,
      })),
      jointPhoto: jointItem
        ? {
            id: jointItem.id,
            caption: jointItem.caption || '',
            dataUrl: jointItem.dataUrl,
            driveFileId: jointItem.driveFileId,
          }
        : null,
      bapAttachments: bapAttachments.map((att) => ({
        sourceFileName: att.sourceFileName,
        pageNumber: att.pageNumber,
        dataUrl: att.dataUrl,
      })),
      extraAttachments: extraAttachments.map((att) => ({
        sourceFileName: att.sourceFileName,
        pageNumber: att.pageNumber,
        dataUrl: att.dataUrl,
      })),
    };
  }, [
    formData,
    analysis,
    reportNumber,
    selectedInspector,
    companySkpImage,
    checklistBuilt,
    visualSummary,
    testingSummary,
    conclusion,
    recommendations,
    closingNote,
    photos,
    bapAttachments,
    extraAttachments,
  ]);

  const buildIlDraftPayload = useCallback(() => {
    const calcResult = FormulaEngine.calculate('IL', formData);
    const gridSelected = getOrderedDocPhotos(photos);
    const savedGrid = gridSelected.map((p) => ({
      sourceId: p.id,
      fileName: p.fileName,
      driveFileId: p.driveFileId,
      caption: p.caption || '',
      dataUrl: p.dataUrl || '',
    }));
    const jointItem = getJointDocPhoto(photos);
    const nowIso = new Date().toISOString();
    const allSafe =
      analysis.khaPass &&
      (analysis.kapasitasProteksiNum <= 0 || analysis.proteksiPass) &&
      analysis.unbalancePass &&
      analysis.groundingPass &&
      checklistFaults.length === 0;

    return {
      cloudId: cloudIdRef.current,
      inspectionId: selectedInspection?.id || '',
      reportNumber: reportNumber.trim(),
      inspectionTypeCode: 'IL',
      configVersion: '2.0.0',
      status: initialReportData?.status === 'completed' ? 'completed' : 'draft',
      lastStep: step,
      docxDriveFileId: initialReportData?.docxDriveFileId || '',
      pdfDriveFileId: initialReportData?.pdfDriveFileId || '',
      driveFileId: initialReportData?.driveFileId || '',
      createdAt: initialReportData?.createdAt || nowIso,
      generalData: {
        companyName: formData.companyName || '',
        companyAddress: formData.companyAddress || '',
        inspectionDate: formData.inspectionDate || '',
        reportDate: formData.reportDate || '',
        inspectorCompany: 'PT. AKSARA RIKSA PERDANA',
        inspectorName: selectedInspector?.name || '',
        inspectorField: selectedInspector?.field || 'Ahli Keselamatan dan Kesehatan Kerja Bidang Listrik',
        inspectorRegNumber: selectedInspector?.regNumber || '',
        inspectorCertNumber: selectedInspector?.regNumber || '',
        skpAhliImage: selectedInspector?.skpImageDataUrl || '',
        skpPerusahaanImage: companySkpImage || '',
      },
      technicalData: {
        ...formData,
        driveFolderId: selectedInspection?.driveFolderId || '',
        dayaAktifKw: analysis.dayaAktifKw,
        dayaAktifWatt: analysis.dayaAktifWatt,
        inDenominatorExpr: analysis.inDenominatorExpr,
        inDenominatorVal: analysis.inDenominatorVal,
        arusNominal: analysis.arusNominal,
        khaHitung: analysis.khaHitung,
        khaKabel: analysis.khaKabel,
        khaConclusion: analysis.khaConclusion,
        ratingCbHitung: analysis.ratingCbHitung,
        kapasitasProteksi: analysis.kapasitasProteksi,
        proteksiConclusion: analysis.proteksiConclusion,
        arusR: analysis.arusR,
        arusS: analysis.arusS,
        arusT: analysis.arusT,
        arusTotal: analysis.arusTotal,
        arusRataRata: analysis.arusRataRata,
        rasioA: analysis.rasioA,
        rasioB: analysis.rasioB,
        rasioC: analysis.rasioC,
        devA: analysis.devA,
        devB: analysis.devB,
        devC: analysis.devC,
        devTotal: analysis.devTotal,
        unbalancePercent: analysis.unbalancePercent,
        unbalanceConclusion: analysis.unbalanceConclusion,
      },
      checklistData: {
        configVersion: '2.0.0',
        checklistSections: checklistBuilt.checklistSections,
        components: checklistBuilt.componentsForDb,
        overallResult: allSafe ? 'LAIK' : 'PERLU_PERBAIKAN',
      },
      formulaResults: calcResult,
      aiNarrative: {
        sections: {
          visualSummary: visualSummary || '',
          testingSummary: testingSummary || '',
          conclusion: conclusion || '',
          recommendations: recommendations || '',
          closingNote: closingNote || '',
          executiveSummary: visualSummary || '',
          testResultsNarrative: testingSummary || '',
        },
      },
      photoDocumentation: {
        photos: savedGrid,
        jointPhoto: jointItem?.dataUrl || '',
        ...buildPhotoSelectionMeta(photos),
      },
      bapAttachments: bapAttachments.map((att) => ({
        image: att.dataUrl,
        sourceFileName: att.sourceFileName,
        pageNumber: att.pageNumber,
      })),
      extraAttachments: extraAttachments.map((att) => ({
        image: att.dataUrl,
        sourceFileName: att.sourceFileName,
        pageNumber: att.pageNumber,
      })),
      updatedAt: nowIso,
    };
  }, [
    formData,
    photos,
    analysis,
    checklistFaults.length,
    selectedInspection,
    reportNumber,
    initialReportData,
    step,
    selectedInspector,
    companySkpImage,
    checklistBuilt,
    visualSummary,
    testingSummary,
    conclusion,
    recommendations,
    closingNote,
    bapAttachments,
    extraAttachments,
  ]);

  const autoSaveSignature = useMemo(() => {
    return JSON.stringify({
      step,
      reportNumber,
      formData,
      checklistBuilt: checklistBuilt.componentsForDb,
      inspectorId: selectedInspector?.id || '',
      hasCompanySkp: Boolean(companySkpImage),
      visualSummary,
      testingSummary,
      conclusion,
      recommendations,
      closingNote,
      photosMeta: photos.map((p) => ({
        id: p.id,
        selectionOrder: p.selectionOrder || 0,
        isJointPhoto: Boolean(p.isJointPhoto),
        caption: p.caption || '',
      })),
      bapMeta: bapAttachments.map((a) => `${a.sourceFileName}:${a.pageNumber}`),
      extraMeta: extraAttachments.map((a) => `${a.sourceFileName}:${a.pageNumber}`),
    });
  }, [
    step,
    reportNumber,
    formData,
    checklistBuilt.componentsForDb,
    selectedInspector?.id,
    companySkpImage,
    visualSummary,
    testingSummary,
    conclusion,
    recommendations,
    closingNote,
    photos,
    bapAttachments,
    extraAttachments,
  ]);

  const {
    savedReportId,
    syncSavedReportId,
    autoSaveStatus,
    lastSavedAt,
    saveNow,
  } = useReportAutoSave({
    typeCode: 'IL',
    initialReportId: reportId,
    step,
    companyName: String(formData.companyName || ''),
    changeSignature: autoSaveSignature,
    buildPayload: buildIlDraftPayload,
  });

  const historySignature = useMemo(
    () =>
      JSON.stringify({
        reportNumber,
        formData,
        checklistResults,
        editedTestingRows,
        customCableTextEdited,
        visualSummary,
        testingSummary,
        conclusion,
        recommendations,
        closingNote,
        photoMeta: photos.map((p) => `${p.id}:${p.selectionOrder}:${p.isJointPhoto}:${p.caption}`),
      }),
    [
      reportNumber,
      formData,
      checklistResults,
      editedTestingRows,
      customCableTextEdited,
      visualSummary,
      testingSummary,
      conclusion,
      recommendations,
      closingNote,
      photos,
    ]
  );

  const { canUndo, canRedo, undo, redo } = useReportHistory({
    signature: historySignature,
    disableShortcuts: showOcrModal || showPuilTableModal,
    getSnapshot: () => ({
      reportNumber,
      formData,
      checklistResults,
      editedTestingRows,
      customCableTextEdited,
      visualSummary,
      testingSummary,
      conclusion,
      recommendations,
      closingNote,
      photoMeta: photos.map((p) => ({
        id: p.id,
        selectionOrder: p.selectionOrder || 0,
        isJointPhoto: Boolean(p.isJointPhoto),
        caption: p.caption || '',
      })),
    }),
    applySnapshot: (snap) => {
      setReportNumber(snap.reportNumber);
      setFormData(snap.formData);
      setChecklistResults(snap.checklistResults);
      setEditedTestingRows(snap.editedTestingRows);
      setCustomCableTextEdited(snap.customCableTextEdited);
      setVisualSummary(snap.visualSummary);
      setTestingSummary(snap.testingSummary);
      setConclusion(snap.conclusion);
      setRecommendations(snap.recommendations);
      setClosingNote(snap.closingNote);
      const metaMap = new Map(snap.photoMeta.map((m) => [m.id, m]));
      setPhotos((prev) =>
        prev.map((p) => {
          const m = metaMap.get(p.id);
          return m
            ? {
                ...p,
                selectionOrder: m.selectionOrder,
                isJointPhoto: m.isJointPhoto,
                caption: m.caption,
              }
            : p;
        })
      );
    },
  });

  useEffect(() => {
    const cleanName = String(formData.companyName || '').trim().toLowerCase();
    if (!cleanName || clientCatalog.length === 0) {
      setMatchedPrevIl(null);
      return;
    }
    const found = clientCatalog.find((c) => c.name.toLowerCase() === cleanName);
    if (found?.lastIlReport && found.lastIlReport.id !== savedReportId) {
      setMatchedPrevIl(found.lastIlReport);
    } else {
      setMatchedPrevIl(null);
    }
  }, [formData.companyName, clientCatalog, savedReportId]);

  const handleSaveDraft = async () => {
    setDraftSaving(true);
    try {
      const savedId = await saveNow();
      if (savedId) {
        const timeLabel = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
        showNotice('success', `Draf laporan IL tersimpan (${timeLabel}).`);
      } else {
        showNotice('error', 'Gagal menyimpan draf laporan IL.');
      }
    } catch (err: any) {
      showNotice('error', `Gagal menyimpan draf: ${err.message}`);
    } finally {
      setDraftSaving(false);
    }
  };

  const handleOfflineDocxDownload = async () => {
    setOfflineDocxLoading(true);
    setExportError(null);
    try {
      await saveNow();
      const { downloadOfflineReportDocx } = await import('../../utils/browserDocxRenderer');
      const fileName = await downloadOfflineReportDocx({
        typeCode: 'IL',
        previewData,
        apiBase,
        fileName: `Laporan_IL_${reportNumber.trim() || formData.companyName || 'Baru'}`,
      });
      showNotice('success', `Word (.docx) diunduh lokal: ${fileName}`);
    } catch (err: any) {
      setExportError(err?.message || 'Gagal membuat Word offline.');
    } finally {
      setOfflineDocxLoading(false);
    }
  };

  const handleSafeClose = async () => {
    await saveNow();
    clearActiveReportRecovery();
    onClose();
  };

  handleSafeCloseRef.current = () => {
    void handleSafeClose();
  };

  const stepStatus = useMemo(() => {
    const s1Done = Boolean(reportNumber.trim() && String(formData.companyName || '').trim() && String(formData.lokasiPanel || '').trim());
    const s2Done = Boolean(Number(formData.dayaTerpasangKva || 0) > 0 && analysis.khaKabelNum > 0);
    const s3Done = Boolean((visualSummary || testingSummary) && (getOrderedDocPhotos(photos).length > 0 || photos.length === 0));
    return { 1: s1Done, 2: s2Done, 3: s3Done, 4: Boolean(exportResult) };
  }, [reportNumber, formData.companyName, formData.lokasiPanel, formData.dayaTerpasangKva, analysis.khaKabelNum, visualSummary, testingSummary, photos, exportResult]);

  const stickyHeaderNode = (
    <div>
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="px-2 py-0.5 rounded-md bg-blue-100 text-blue-800 text-[10px] font-extrabold shrink-0">
              IL
            </span>
            {selectedInspection?.isInstant && (
              <span className="px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 text-[9.5px] font-extrabold shrink-0">
                ⚡ Instan
              </span>
            )}
            <h2 className="text-sm font-extrabold text-gray-900 truncate">
              {formData.companyName || 'Laporan Instalasi Listrik'}
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-2 mt-0.5">
            {onChangeSource && (
              <button
                type="button"
                onClick={async () => {
                  await saveNow();
                  clearActiveReportRecovery();
                  onChangeSource();
                }}
                className="text-[11px] font-semibold text-emerald-600 hover:underline"
              >
                ↻ Ganti Sumber
              </button>
            )}
            <button
              type="button"
              onClick={handleSaveDraft}
              disabled={draftSaving || autoSaveStatus === 'saving'}
              title="Ketuk untuk simpan paksa ke draf lokal"
              className="text-left hover:underline disabled:opacity-70"
            >
              {draftSaving || autoSaveStatus === 'saving' || autoSaveStatus === 'pending' ? (
                <span className="text-[10px] font-bold text-amber-600">
                  ⏳ Menyimpan...
                </span>
              ) : autoSaveStatus === 'error' ? (
                <span className="text-[10px] font-bold text-red-600">
                  ⚠️ Gagal • Ketuk simpan
                </span>
              ) : lastSavedAt ? (
                <span className="text-[10px] font-bold text-emerald-700">
                  ☁️ Tersimpan • {lastSavedAt}
                </span>
              ) : (
                <span className="text-[10px] font-semibold text-gray-400">
                  Auto-save aktif
                </span>
              )}
            </button>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <UndoRedoControls
            canUndo={canUndo}
            canRedo={canRedo}
            onUndo={undo}
            onRedo={redo}
          />
          <button
            type="button"
            onClick={handleSaveDraft}
            disabled={draftSaving || autoSaveStatus === 'saving'}
            title="Simpan draf sekarang"
            className="px-2 sm:px-2.5 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-[11px] font-bold hover:bg-emerald-100 disabled:opacity-50"
          >
            {draftSaving || autoSaveStatus === 'saving' ? '⏳' : '💾'}
            <span className="hidden sm:inline ml-1">Draf</span>
          </button>
          <button
            type="button"
            onClick={handleSafeClose}
            className="hidden sm:inline-flex px-3 py-1.5 rounded-lg bg-gray-100 text-gray-600 text-xs font-bold hover:bg-gray-200"
          >
            Tutup
          </button>
        </div>
      </div>

      <div className="grid grid-cols-4 gap-1.5">
        {[
          { id: 1 as const, label: '1. Data Umum' },
          { id: 2 as const, label: '2. Analisis & Cek' },
          { id: 3 as const, label: '3. Narasi & Foto' },
          { id: 4 as const, label: '4. Ekspor' },
        ].map((s) => {
          const isDone = stepStatus[s.id];
          return (
            <button
              key={s.id}
              type="button"
              onClick={() => setStep(s.id)}
              className={`py-1.5 px-1.5 rounded-lg text-[11px] font-bold transition-all truncate flex items-center justify-center gap-1 ${
                step === s.id
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : isDone
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                  : 'bg-gray-100 text-gray-500'
              }`}
            >
              {isDone && step !== s.id && <span className="text-[9px]">✓</span>}
              <span className="truncate">{s.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );

  const renderBottomNav = (navCtx: ReportWorkspaceBottomNavContext) => (
    <div className="flex items-center justify-between gap-2">
      {step === 1 ? (
        <button
          type="button"
          onClick={handleSafeClose}
          className="px-3.5 py-2.5 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold"
        >
          ✕ Tutup
        </button>
      ) : (
        <button
          type="button"
          onClick={() => setStep((s) => (s > 1 ? ((s - 1) as 1 | 2 | 3 | 4) : s))}
          className="px-3.5 py-2.5 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold"
        >
          ← Sebelumnya
        </button>
      )}
      {navCtx.isDesktop ? (
        <button
          type="button"
          onClick={navCtx.toggleDesktopPreview}
          className={`px-3 py-2 rounded-xl text-xs font-bold border inline-flex items-center gap-1.5 transition-all ${
            navCtx.showDesktopPreview
              ? 'bg-slate-100 border-gray-200 text-gray-700 hover:bg-gray-200'
              : 'bg-slate-900 border-slate-900 text-white hover:bg-slate-800'
          }`}
        >
          <span>👁️</span>
          <span>{navCtx.showDesktopPreview ? 'Tutup Preview' : 'Live Preview'}</span>
        </button>
      ) : (
        <button
          type="button"
          onClick={navCtx.openPreview}
          className="px-3.5 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 active:scale-95 text-white text-xs font-extrabold inline-flex items-center gap-1.5 transition-all"
        >
          <span>👁️</span>
          <span>Preview</span>
        </button>
      )}
      {step < 4 ? (
        <button
          type="button"
          onClick={() => setStep((s) => (s < 4 ? ((s + 1) as 1 | 2 | 3 | 4) : s))}
          className="px-5 py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-extrabold hover:bg-emerald-700"
        >
          Lanjut →
        </button>
      ) : (
        <button
          type="button"
          onClick={() => handleExport('pdf')}
          disabled={exportingFormat !== null}
          className="px-5 py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-extrabold hover:bg-emerald-700 disabled:opacity-50"
        >
          {exportingFormat ? 'Memproses...' : 'Ekspor PDF'}
        </button>
      )}
    </div>
  );

  return (
    <>
      <ReportWorkspaceLayout
        previewData={previewData}
        stickyHeader={stickyHeaderNode}
        bottomNav={renderBottomNav}
        stepKey={step}
      >
        {uiNotice && (
          <div
            className={`px-3.5 py-2.5 rounded-xl border text-xs font-bold flex items-center justify-between gap-2 ${
              uiNotice.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : uiNotice.type === 'error'
                ? 'bg-red-50 border-red-200 text-red-700'
                : 'bg-blue-50 border-blue-200 text-blue-800'
            }`}
          >
            <span>
              {uiNotice.type === 'success' ? '✅ ' : uiNotice.type === 'error' ? '⚠️ ' : 'ℹ️ '}
              {uiNotice.text}
            </span>
            <button type="button" onClick={() => setUiNotice(null)} className="text-xs opacity-60 hover:opacity-100 px-1">
              ✕
            </button>
          </div>
        )}

        {/* ================= STEP 1: IDENTITAS & 12 DATA UMUM ================= */}
        {step === 1 && (
          <div className="space-y-4">
            <div className="bg-white rounded-2xl border border-gray-200 p-4 space-y-3">
              <h3 className="text-xs font-extrabold text-gray-800 uppercase tracking-wider">
                Identitas Laporan & Ahli K3 Bidang Listrik
              </h3>

              <div>
                <label className="block text-[11px] font-bold text-gray-600 mb-1">
                  Nomor Laporan Resmi *
                </label>
                <div className="flex flex-wrap gap-1.5">
                  <input
                    type="text"
                    value={reportNumber}
                    onChange={(e) => setReportNumber(e.target.value)}
                    placeholder="Contoh: 117 / ARP / IL / XI / 2026"
                    className={`flex-1 min-w-[180px] px-3 py-2.5 text-xs font-mono bg-gray-50 border rounded-xl focus:outline-none focus:border-emerald-500 ${
                      !reportNumber.trim() ? 'border-amber-300' : 'border-gray-200'
                    }`}
                  />
                  <button
                    type="button"
                    onClick={handleLocalFormatNumber}
                    title="Susun nomor laporan otomatis dari arsip lokal"
                    className="px-2.5 py-2 rounded-xl bg-gray-100 border border-gray-200 text-gray-700 text-[11px] font-bold hover:bg-gray-200 shrink-0"
                  >
                    ⚡ Format
                  </button>
                  <button
                    type="button"
                    onClick={handleAutoNumber}
                    disabled={autoNumberLoading}
                    className="px-3 py-2 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700 text-[11px] font-bold hover:bg-emerald-100 disabled:opacity-50 shrink-0"
                  >
                    {autoNumberLoading ? 'Mengambil...' : 'Auto Nomor'}
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-gray-600 mb-1">Tanggal Periksa</label>
                  <input
                    type="date"
                    value={formData.inspectionDate}
                    onChange={(e) => handleFieldChange('inspectionDate', e.target.value)}
                    className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                  />
                  <p className="text-[10px] text-emerald-700 font-semibold mt-1">
                    Di laporan: {formatTanggalHuruf(formData.inspectionDate)}
                  </p>
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-gray-600 mb-1">Tanggal Terbit Laporan</label>
                  <input
                    type="date"
                    value={formData.reportDate}
                    onChange={(e) => handleFieldChange('reportDate', e.target.value)}
                    className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                  />
                  <p className="text-[10px] text-emerald-700 font-semibold mt-1">
                    Di laporan: {formatTanggalHuruf(formData.reportDate)}
                  </p>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[11px] font-bold text-gray-600">Ahli K3 Pemeriksa (SKP)</label>
                  <button
                    type="button"
                    onClick={handleSyncInspectors}
                    disabled={syncingInspectors}
                    className="text-[11px] font-bold text-emerald-600 hover:underline"
                  >
                    {syncingInspectors ? 'Sinkron...' : '↻ Sync Ahli'}
                  </button>
                </div>
                <select
                  value={selectedInspectorId}
                  onChange={(e) => {
                    setSelectedInspectorId(e.target.value);
                    saveLastInspectorId(e.target.value);
                  }}
                  className="w-full px-3 py-2.5 text-xs bg-gray-50 border border-gray-200 rounded-xl font-semibold"
                >
                  {inspectors.length === 0 ? (
                    <option value="">-- Belum ada Master Ahli K3 (Isi di Panel Admin) --</option>
                  ) : (
                    inspectors.map((insp) => (
                      <option key={insp.id} value={insp.id}>
                        {insp.name} — {insp.regNumber}
                      </option>
                    ))
                  )}
                </select>
                {selectedInspector && (
                  <p className="text-[11px] text-gray-500 mt-1">
                    {selectedInspector.field} • {selectedInspector.skpImageDataUrl ? '✅ Scan SKP Ahli siap dilampirkan' : '⚠️ Scan SKP Ahli belum diunggah'}
                  </p>
                )}
                <p className="text-[11px] text-gray-500 mt-0.5">
                  SKP PJK3 Perusahaan: {companySkpImage ? '✅ Siap dilampirkan otomatis' : '⚠️ Belum diunggah di Panel Admin'}
                </p>
              </div>
            </div>

            {/* Kontrol Buka/Lipat Semua Bagian */}
            <div className="flex items-center justify-between px-1">
              <span className="text-[11px] font-extrabold text-gray-600 uppercase tracking-wider">
                12 Data Umum Instalasi Listrik
              </span>
              <button
                type="button"
                onClick={() => {
                  const allOpen =
                    openSections.umum_identitas && openSections.umum_daya && openSections.umum_listrik;
                  setOpenSections({
                    umum_identitas: !allOpen,
                    umum_daya: !allOpen,
                    umum_listrik: !allOpen,
                  });
                }}
                className="text-[11px] font-bold text-emerald-700 hover:underline"
              >
                {openSections.umum_identitas && openSections.umum_daya && openSections.umum_listrik
                  ? '▲ Lipat Semua'
                  : '▼ Buka Semua Bagian'}
              </button>
            </div>

            {/* Section 1: Pemilik & Lokasi Panel */}
            <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
              <button
                type="button"
                onClick={() => setOpenSections((s) => ({ ...s, umum_identitas: !s.umum_identitas }))}
                className="w-full px-4 py-3 flex items-center justify-between bg-gray-50 hover:bg-gray-100 text-left transition-colors"
              >
                <div className="flex items-center gap-2">
                  <span className="text-xs font-extrabold text-gray-800">
                    1. Pemilik, Instalatir &amp; Lokasi Panel
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                      sectionCompletion.umum_identitas.filled >= 3
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {sectionCompletion.umum_identitas.filled}/{sectionCompletion.umum_identitas.total}
                  </span>
                </div>
                <span className="text-xs text-gray-500">{openSections.umum_identitas ? '▲' : '▼'}</span>
              </button>
              {openSections.umum_identitas && (
                <div className="p-4 space-y-3">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div className="relative">
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">
                        1. Pemilik (Nama Perusahaan) * <span className="text-[10px] font-normal text-emerald-600">(Auto-Fill PT)</span>
                      </label>
                      <input
                        type="text"
                        value={formData.companyName}
                        onFocus={() => setShowClientSuggest(true)}
                        onBlur={() => setTimeout(() => setShowClientSuggest(false), 180)}
                        onChange={(e) => {
                          handleFieldChange('companyName', e.target.value);
                          setShowClientSuggest(true);
                        }}
                        placeholder="Ketik nama PT untuk saran auto-fill..."
                        className={`w-full px-3 py-2 text-xs bg-gray-50 border rounded-xl focus:outline-none focus:border-emerald-500 ${
                          !String(formData.companyName || '').trim() ? 'border-amber-300' : 'border-gray-200'
                        }`}
                      />
                      {showClientSuggest && filteredClientSuggestions.length > 0 && (
                        <div className="absolute left-0 right-0 top-full mt-1 z-30 bg-white border border-gray-200 rounded-xl shadow-lg max-h-48 overflow-y-auto divide-y divide-gray-100">
                          {filteredClientSuggestions.map((c) => (
                            <button
                              key={c.name}
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => handleSelectClientAutoFill(c)}
                              className="w-full px-3 py-2 text-left hover:bg-emerald-50 transition-colors"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-xs font-bold text-gray-900 truncate">{c.name}</span>
                                {c.lastIlReport && (
                                  <span className="text-[9.5px] font-bold px-1.5 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200 shrink-0">
                                    Ada IL
                                  </span>
                                )}
                              </div>
                              {c.address && <p className="text-[10px] text-gray-500 truncate mt-0.5">{c.address}</p>}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">2. Alamat</label>
                      <input
                        type="text"
                        value={formData.companyAddress}
                        onChange={(e) => handleFieldChange('companyAddress', e.target.value)}
                        className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                    </div>
                  </div>

                  {matchedPrevIl && (
                    <div className="p-2.5 rounded-xl bg-blue-50 border border-blue-200 flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-[11px] font-extrabold text-blue-900">
                          ✨ Ditemukan riwayat laporan IL sebelumnya untuk perusahaan ini
                        </p>
                        <p className="text-[10px] text-blue-700 truncate">
                          No: {matchedPrevIl.reportNumber || '-'} • Panel: {matchedPrevIl.technicalData?.lokasiPanel || '-'}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleApplyPreviousIlData(matchedPrevIl)}
                        className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-bold shrink-0"
                      >
                        ⚡ Salin Spesifikasi Panel &amp; Daya
                      </button>
                    </div>
                  )}

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">3. Instalatir Pemasang</label>
                      <input
                        type="text"
                        value={formData.instalatirPemasang}
                        onChange={(e) => handleFieldChange('instalatirPemasang', e.target.value)}
                        placeholder="- atau nama instalatir"
                        className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-bold text-gray-600">12. Lokasi Panel *</label>
                        <div className="flex gap-1">
                          {['Ruang Panel LVMDP', 'Panel MDP Lt. 1', 'Panel SDP'].map((loc) => (
                            <button
                              key={loc}
                              type="button"
                              onClick={() => handleFieldChange('lokasiPanel', loc)}
                              className="px-1.5 py-0.5 rounded bg-gray-100 hover:bg-emerald-100 text-[9.5px] font-bold text-gray-600"
                            >
                              {loc.replace('Ruang Panel ', '')}
                            </button>
                          ))}
                        </div>
                      </div>
                      <input
                        type="text"
                        value={formData.lokasiPanel}
                        onChange={(e) => handleFieldChange('lokasiPanel', e.target.value)}
                        placeholder="Ruang Panel LVMDP / Lantai 1"
                        className={`w-full px-3 py-2 text-xs bg-gray-50 border rounded-xl ${
                          !String(formData.lokasiPanel || '').trim() ? 'border-amber-300' : 'border-gray-200'
                        }`}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Section 2: Sumber & Daya */}
            <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
              <button
                type="button"
                onClick={() => setOpenSections((s) => ({ ...s, umum_daya: !s.umum_daya }))}
                className="w-full px-4 py-3 flex items-center justify-between bg-gray-50 hover:bg-gray-100 text-left transition-colors"
              >
                <div className="flex items-center gap-2">
                  <span className="text-xs font-extrabold text-gray-800">
                    2. Sumber Tegangan &amp; Distribusi Daya
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                      sectionCompletion.umum_daya.filled >= 2
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {sectionCompletion.umum_daya.filled}/{sectionCompletion.umum_daya.total}
                  </span>
                </div>
                <span className="text-xs text-gray-500">{openSections.umum_daya ? '▲' : '▼'}</span>
              </button>
              {openSections.umum_daya && (
                <div className="p-4 space-y-3">
                  <div>
                    <label className="block text-[11px] font-bold text-gray-600 mb-1">4. Sumber Tegangan</label>
                    <div className="flex flex-wrap gap-1.5 mb-1.5">
                      {['PLN', 'Genset', 'PLTS', 'PLN & Genset'].map((chip) => (
                        <button
                          key={chip}
                          type="button"
                          onClick={() => handleFieldChange('sumberTegangan', chip)}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border ${
                            formData.sumberTegangan === chip
                              ? 'bg-emerald-600 text-white border-emerald-600'
                              : 'bg-gray-50 text-gray-600 border-gray-200'
                          }`}
                        >
                          {chip}
                        </button>
                      ))}
                    </div>
                    <input
                      type="text"
                      value={formData.sumberTegangan}
                      onChange={(e) => handleFieldChange('sumberTegangan', e.target.value)}
                      className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                    />
                  </div>

                  {/* Quick-Fill Daya PLN Standar (Otomatis sinkron ke Daya Terpasang & In!) */}
                  <div>
                    <label className="block text-[10px] font-bold text-emerald-700 mb-1">
                      ⚡ Quick-Fill Daya PLN Standar (Otomatis hitung In, KHA &amp; CB):
                    </label>
                    <div className="flex flex-wrap gap-1">
                      {PLN_KVA_PRESETS.map((kva) => (
                        <button
                          key={kva}
                          type="button"
                          onClick={() => {
                            handleFieldChange('sumberDayaListrik', `${kva} kVA`);
                            handleFieldChange('dayaTerpasangKva', kva);
                          }}
                          className={`px-2 py-0.5 rounded-md text-[10px] font-bold border transition-all ${
                            String(formData.dayaTerpasangKva) === kva
                              ? 'bg-emerald-600 text-white border-emerald-600'
                              : 'bg-gray-50 text-gray-600 border-gray-200 hover:border-emerald-400'
                          }`}
                        >
                          {kva} kVA
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">5. Sumber Daya Listrik</label>
                      <input
                        type="text"
                        value={formData.sumberDayaListrik}
                        onChange={(e) => handleFieldChange('sumberDayaListrik', e.target.value)}
                        placeholder="16.5 kVA"
                        className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">6. Daya Untuk Penerangan</label>
                      <input
                        type="text"
                        value={formData.dayaPenerangan}
                        onChange={(e) => handleFieldChange('dayaPenerangan', e.target.value)}
                        placeholder="9.9 kVA"
                        className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">7. Daya Untuk Tenaga</label>
                      <input
                        type="text"
                        value={formData.dayaTenaga}
                        onChange={(e) => handleFieldChange('dayaTenaga', e.target.value)}
                        placeholder="4.9 kVA"
                        className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Section 3: Spesifikasi Kelistrikan */}
            <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
              <button
                type="button"
                onClick={() => setOpenSections((s) => ({ ...s, umum_listrik: !s.umum_listrik }))}
                className="w-full px-4 py-3 flex items-center justify-between bg-gray-50 hover:bg-gray-100 text-left transition-colors"
              >
                <div className="flex items-center gap-2">
                  <span className="text-xs font-extrabold text-gray-800">
                    3. Phasa, Frekuensi, Jenis Arus &amp; Tegangan Kerja
                  </span>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">
                    {sectionCompletion.umum_listrik.filled}/{sectionCompletion.umum_listrik.total}
                  </span>
                </div>
                <span className="text-xs text-gray-500">{openSections.umum_listrik ? '▲' : '▼'}</span>
              </button>
              {openSections.umum_listrik && (
                <div className="p-4 space-y-3">
                  <div>
                    <label className="block text-[11px] font-bold text-gray-600 mb-1">8. Jumlah Phasa</label>
                    <div className="flex gap-2">
                      {['3 Phase', '1 Phase'].map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          onClick={() => handleFieldChange('jumlahPhasa', opt)}
                          className={`flex-1 py-2 rounded-xl text-xs font-bold border ${
                            formData.jumlahPhasa === opt
                              ? 'bg-emerald-600 text-white border-emerald-600'
                              : 'bg-white text-gray-700 border-gray-200'
                          }`}
                        >
                          {opt}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">9. Frekuensi</label>
                      <div className="flex gap-1.5 mb-1.5">
                        {['50 Hz', '60 Hz'].map((chip) => (
                          <button
                            key={chip}
                            type="button"
                            onClick={() => handleFieldChange('frekuensi', chip)}
                            className={`px-2.5 py-1 rounded-lg text-[10px] font-bold border ${
                              formData.frekuensi === chip
                                ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                : 'bg-gray-50 text-gray-600 border-gray-200'
                            }`}
                          >
                            {chip}
                          </button>
                        ))}
                      </div>
                      <input
                        type="text"
                        value={formData.frekuensi}
                        onChange={(e) => handleFieldChange('frekuensi', e.target.value)}
                        className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">10. Jenis Arus</label>
                      <div className="flex gap-1.5 mb-1.5">
                        {['AC (Alternating Current)', 'DC (Direct Current)'].map((chip) => (
                          <button
                            key={chip}
                            type="button"
                            onClick={() => handleFieldChange('jenisArus', chip)}
                            className={`px-2.5 py-1 rounded-lg text-[10px] font-bold border ${
                              formData.jenisArus === chip
                                ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                : 'bg-gray-50 text-gray-600 border-gray-200'
                            }`}
                          >
                            {chip.startsWith('AC') ? 'AC' : 'DC'}
                          </button>
                        ))}
                      </div>
                      <input
                        type="text"
                        value={formData.jenisArus}
                        onChange={(e) => handleFieldChange('jenisArus', e.target.value)}
                        className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-gray-600 mb-1">11. Tegangan Kerja</label>
                    <div className="flex flex-wrap gap-1.5 mb-1.5">
                      {['220 / 380 Volt', '220 Volt', '380 Volt', '20 kV'].map((chip) => (
                        <button
                          key={chip}
                          type="button"
                          onClick={() => handleFieldChange('teganganKerja', chip)}
                          className={`px-2.5 py-1 rounded-lg text-[10px] font-bold border ${
                            formData.teganganKerja === chip
                              ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                              : 'bg-gray-50 text-gray-600 border-gray-200'
                          }`}
                        >
                          {chip}
                        </button>
                      ))}
                    </div>
                    <input
                      type="text"
                      value={formData.teganganKerja}
                      onChange={(e) => handleFieldChange('teganganKerja', e.target.value)}
                      className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ================= STEP 2: ANALISIS PUIL 2011, PENGUKURAN & CHECKLIST ================= */}
        {step === 2 && (
          <div className="space-y-4">
            {/* A. Kalkulator Arus Nominal & KHA Kabel Utama */}
            <div className="bg-white rounded-2xl border border-gray-200 p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-extrabold text-gray-800 uppercase tracking-wider">
                    Analisis PUIL 2011 (Otomatis Real-Time)
                  </h3>
                  <p className="text-[11px] text-gray-500">
                    Menghitung Arus Nominal (In), KHA Penghantar (125%), Rating CB (115%), & Unbalance RST.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowPuilTableModal(true)}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-100 text-slate-700 text-[11px] font-bold hover:bg-slate-200"
                >
                  📖 Tabel 2.5 PUIL
                </button>
              </div>

              {/* 1. Arus Nominal (In) */}
              <div className="p-3 bg-gray-50 rounded-xl border border-gray-200 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-extrabold text-gray-700">1. Arus Nominal (In) — {formData.jumlahPhasa}</span>
                  <span className="px-2.5 py-0.5 rounded-full bg-blue-100 text-blue-800 text-[11px] font-extrabold">
                    In = {analysis.arusNominal} A
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="block text-[10px] font-bold text-gray-600 mb-1">Daya (kVA)</label>
                    <input
                      type="number"
                      step="0.01"
                      value={formData.dayaTerpasangKva}
                      onChange={(e) => handleFieldChange('dayaTerpasangKva', e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs font-bold bg-white border border-gray-200 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-gray-600 mb-1">Tegangan (V)</label>
                    <input
                      type="number"
                      value={formData.teganganVolt}
                      onChange={(e) => handleFieldChange('teganganVolt', e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs font-bold bg-white border border-gray-200 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-gray-600 mb-1">Cos φ</label>
                    <input
                      type="number"
                      step="0.01"
                      value={formData.cosPhi}
                      onChange={(e) => handleFieldChange('cosPhi', e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs font-bold bg-white border border-gray-200 rounded-lg"
                    />
                  </div>
                </div>
                <p className="text-[10px] text-gray-500 font-mono">
                  P = {analysis.dayaAktifKw} kW ({analysis.dayaAktifWatt} W) • In = {analysis.dayaAktifWatt} / ({analysis.inDenominatorExpr}) = {analysis.arusNominal} A
                </p>
              </div>

              {/* 2. KHA Penghantar Utama (Tabel 2.5 PUIL 2011) */}
              <div className="p-3 bg-gray-50 rounded-xl border border-gray-200 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-extrabold text-gray-700">
                    2. KHA Penghantar Utama (1,25 × In = {analysis.khaHitung} A)
                  </span>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[11px] font-extrabold ${
                      analysis.khaKabelNum <= 0
                        ? 'bg-gray-200 text-gray-600'
                        : analysis.khaPass
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-red-100 text-red-700'
                    }`}
                  >
                    {analysis.khaKabelNum <= 0 ? 'BELUM DIISI' : analysis.khaPass ? 'ACC' : 'TIDAK ACC'}
                  </span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  <div>
                    <label className="block text-[10px] font-bold text-gray-600 mb-1">Jenis Kabel</label>
                    <select
                      value={formData.jenisKabel}
                      onChange={(e) => handleFieldChange('jenisKabel', e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-gray-200 rounded-lg font-semibold"
                    >
                      {[
                        'NYY', 'NYBY', 'NYFGbY', 'NYRGbY', 'NYC', 'NYCWY', 'NYSY',
                        'NYCEY', 'NYSEY', 'NYHSY', 'NYKY', 'NYKBY', 'NYKFGbY', 'NYKRGbY',
                      ].map((k) => (
                        <option key={k} value={k}>{k}</option>
                      ))}
                    </select>
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-[10px] font-bold text-gray-600 mb-1">
                      Ukuran Kabel (Teks Laporan — otomatis sinkron saat ganti penampang)
                    </label>
                    <div className="flex gap-1.5">
                      <input
                        type="text"
                        value={formData.ukuranKabel}
                        onChange={(e) => handleFieldChange('ukuranKabel', e.target.value)}
                        placeholder="4 × (1 × 10) mm²"
                        className="flex-1 min-w-0 px-2.5 py-1.5 text-xs bg-white border border-gray-200 rounded-lg"
                      />
                      <button
                        type="button"
                        title="Tambahkan satuan mm²"
                        onClick={() =>
                          handleFieldChange('ukuranKabel', appendUnitIfMissing(formData.ukuranKabel, 'mm²'))
                        }
                        className="px-2 py-1.5 rounded-lg bg-gray-100 hover:bg-emerald-100 border border-gray-200 text-[10.5px] font-bold text-gray-700 shrink-0"
                      >
                        mm²
                      </button>
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <div>
                    <label className="block text-[10px] font-bold text-gray-600 mb-1">Penampang (mm²)</label>
                    <select
                      value={formData.luasPenampangMm2}
                      onChange={(e) => handleFieldChange('luasPenampangMm2', e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-gray-200 rounded-lg font-semibold"
                    >
                      {PUIL_CROSS_SECTIONS.map((s) => (
                        <option key={s} value={s}>{s} mm²</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-gray-600 mb-1">Jumlah Inti</label>
                    <select
                      value={formData.jumlahIntiKabel}
                      onChange={(e) => handleFieldChange('jumlahIntiKabel', e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-gray-200 rounded-lg font-semibold"
                    >
                      <option value="1">Inti Tunggal (1)</option>
                      <option value="2">2-Inti</option>
                      <option value="3-4">3 dan 4 Inti</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-gray-600 mb-1">Instalasi</label>
                    <select
                      value={formData.instalasiKabel}
                      onChange={(e) => handleFieldChange('instalasiKabel', e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-gray-200 rounded-lg font-semibold"
                    >
                      <option value="Di Udara">Di Udara</option>
                      <option value="Di Tanah">Di Tanah</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-emerald-700 mb-1">KHA Kabel (A)</label>
                    <input
                      type="number"
                      step="0.5"
                      value={formData.khaKabel}
                      onChange={(e) => handleFieldChange('khaKabel', e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs font-extrabold bg-white border border-emerald-300 rounded-lg"
                    />
                  </div>
                </div>
                <p className={`text-[10px] font-semibold ${analysis.khaPass ? 'text-emerald-700' : 'text-red-600'}`}>
                  {analysis.khaConclusion}
                </p>
              </div>

              {/* 3. Rating Proteksi Utama (CB) */}
              <div className="p-3 bg-gray-50 rounded-xl border border-gray-200 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-extrabold text-gray-700">
                    3. Rating Proteksi Utama (1,15 × In = {analysis.ratingCbHitung} A)
                  </span>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[11px] font-extrabold ${
                      analysis.kapasitasProteksiNum <= 0
                        ? 'bg-gray-200 text-gray-600'
                        : analysis.proteksiPass
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-red-100 text-red-700'
                    }`}
                  >
                    {analysis.kapasitasProteksiNum <= 0 ? 'BELUM DIISI' : analysis.proteksiPass ? 'ACC' : 'TIDAK ACC'}
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[10px] font-bold text-gray-600 mb-1">Jenis Proteksi</label>
                    <div className="grid grid-cols-4 gap-1">
                      {['MCCB', 'MCB', 'ACB', 'Fuse'].map((p) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => handleFieldChange('jenisProteksi', p)}
                          className={`py-2 rounded-lg text-[10px] font-bold border ${
                            formData.jenisProteksi === p
                              ? 'bg-emerald-600 text-white border-emerald-600'
                              : 'bg-white text-gray-700 border-gray-200'
                          }`}
                        >
                          {p}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-gray-600 mb-1">Kapasitas Terpasang (A)</label>
                    <input
                      type="number"
                      value={formData.kapasitasProteksi}
                      onChange={(e) => handleFieldChange('kapasitasProteksi', e.target.value)}
                      placeholder={recommendedCbRating ? `Rekomendasi ≥ ${recommendedCbRating} A` : 'Contoh: 200'}
                      className="w-full px-2.5 py-2 text-xs font-bold bg-white border border-gray-200 rounded-lg"
                    />
                  </div>
                </div>
                {/* Quick-Fill Rating CB Standar dengan highlight rekomendasi ACC */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-bold text-gray-500">Quick-Fill Rating CB Standar (A):</span>
                    {recommendedCbRating && (
                      <button
                        type="button"
                        onClick={() => handleFieldChange('kapasitasProteksi', recommendedCbRating)}
                        className="text-[10px] font-extrabold text-emerald-700 hover:underline"
                      >
                        ⚡ Pakai Rekomendasi ({recommendedCbRating} A)
                      </button>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {[32, 50, 63, 100, 125, 160, 200, 250, 315, 400, 630, 800, 1000, 1250, 1600].map((amp) => {
                      const isRec = recommendedCbRating === amp;
                      const isSelected = Number(formData.kapasitasProteksi) === amp;
                      return (
                        <button
                          key={amp}
                          type="button"
                          onClick={() => handleFieldChange('kapasitasProteksi', amp)}
                          className={`px-2 py-0.5 rounded-md text-[10px] font-bold border transition-all ${
                            isSelected
                              ? 'bg-emerald-600 text-white border-emerald-600'
                              : isRec
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-400 ring-1 ring-emerald-300'
                              : 'bg-white text-gray-600 border-gray-200 hover:border-emerald-300'
                          }`}
                        >
                          {amp}A{isRec ? ' ★' : ''}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <p className={`text-[10px] font-semibold ${analysis.proteksiPass ? 'text-emerald-700' : 'text-red-600'}`}>
                  {analysis.proteksiConclusion}
                </p>
              </div>
            </div>

            {/* B. Pengukuran Beban RST, Suhu & Pentanahan */}
            <div className="bg-white rounded-2xl border border-gray-200 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-extrabold text-gray-800 uppercase tracking-wider">
                    Pengukuran Beban RST, Suhu & Pentanahan
                  </h3>
                  <p className="text-[11px] text-gray-500">
                    Hasil otomatis masuk ke tabel Analisis Unbalance & Checklist Pengujian (No. 5).
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowOcrModal(true)}
                  className="px-3 py-1.5 rounded-xl bg-indigo-50 border border-indigo-200 text-indigo-700 text-[11px] font-bold hover:bg-indigo-100 shrink-0"
                >
                  📷 OCR Clamp / Thermograf (AI)
                </button>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                {[
                  { key: 'arusR', label: 'IR (A)' },
                  { key: 'arusS', label: 'IS (A)' },
                  { key: 'arusT', label: 'IT (A)' },
                  { key: 'arusNetral', label: 'IN (A)' },
                  { key: 'arusPE', label: 'IPE (A)' },
                ].map((f) => (
                  <div key={f.key}>
                    <label className="block text-[10px] font-bold text-gray-600 mb-1">{f.label}</label>
                    <input
                      type="number"
                      step="0.1"
                      value={formData[f.key]}
                      onChange={(e) => handleFieldChange(f.key, e.target.value)}
                      className="w-full px-2 py-1.5 text-xs font-bold bg-gray-50 border border-gray-200 rounded-lg"
                    />
                  </div>
                ))}
              </div>

              <div
                className={`p-2.5 rounded-xl border text-[11px] space-y-1 ${
                  analysis.unbalancePass
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : 'bg-red-50 border-red-200 text-red-900'
                }`}
              >
                <div className="flex items-center justify-between font-extrabold">
                  <span>I Rata-rata = {analysis.arusRataRata} A • I Unbalance = {analysis.unbalancePercent}%</span>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] ${analysis.unbalancePass ? 'bg-emerald-600 text-white' : 'bg-red-600 text-white'}`}>
                    {analysis.unbalancePass ? 'ACC (< 20%)' : 'TIDAK ACC (>= 20%)'}
                  </span>
                </div>
                <p className="text-[10px]">{analysis.unbalanceConclusion}</p>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {[
                  { key: 'suhuR', label: 'Suhu R (°C)', placeholder: '32.5' },
                  { key: 'suhuS', label: 'Suhu S (°C)', placeholder: '32.1' },
                  { key: 'suhuT', label: 'Suhu T (°C)', placeholder: '33.0' },
                  { key: 'tahananPentanahan', label: 'Pentanahan (Ω)', placeholder: '1.25' },
                ].map((f) => (
                  <div key={f.key}>
                    <label className="block text-[10px] font-bold text-gray-600 mb-1">{f.label}</label>
                    <input
                      type={f.key === 'tahananPentanahan' ? 'text' : 'number'}
                      step="0.01"
                      value={formData[f.key]}
                      onChange={(e) => handleFieldChange(f.key, e.target.value)}
                      placeholder={f.placeholder}
                      className="w-full px-2.5 py-1.5 text-xs bg-gray-50 border border-gray-200 rounded-lg"
                    />
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="block text-[10px] font-bold text-gray-600 mb-1">Daya Penerangan (A)</label>
                  <input
                    type="text"
                    value={formData.dayaPeneranganAmp}
                    onChange={(e) => handleFieldChange('dayaPeneranganAmp', e.target.value)}
                    placeholder="Contoh: 12 A"
                    className="w-full px-2.5 py-1.5 text-xs bg-gray-50 border border-gray-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-gray-600 mb-1">Daya AC (A)</label>
                  <input
                    type="text"
                    value={formData.dayaAcAmp}
                    onChange={(e) => handleFieldChange('dayaAcAmp', e.target.value)}
                    placeholder="Contoh: 15 A"
                    className="w-full px-2.5 py-1.5 text-xs bg-gray-50 border border-gray-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-gray-600 mb-1">Daya Mesin (A)</label>
                  <input
                    type="text"
                    value={formData.dayaMesinAmp}
                    onChange={(e) => handleFieldChange('dayaMesinAmp', e.target.value)}
                    placeholder="Contoh: 25 A"
                    className="w-full px-2.5 py-1.5 text-xs bg-gray-50 border border-gray-200 rounded-lg"
                  />
                </div>
              </div>
            </div>

            {/* C. Checklist 5 Kategori Resmi Disnaker */}
            <div className="bg-white rounded-2xl border border-gray-200 p-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs font-extrabold text-gray-800 uppercase">Checklist (5 Bagian)</span>
                <span
                  className={`px-2 py-0.5 rounded-full border text-[10px] font-bold ${
                    checklistFaults.length > 0
                      ? 'bg-red-50 text-red-700 border-red-200'
                      : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  }`}
                >
                  {checklistFaults.length > 0 ? `⚠️ ${checklistFaults.length} Temuan` : '✓ Semua Baik/Sesuai'}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setChecklistOnlyFaults((v) => !v)}
                  className={`px-2.5 py-1 rounded-lg text-[10.5px] font-bold border ${
                    checklistOnlyFaults
                      ? 'bg-red-600 text-white border-red-600'
                      : 'bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100'
                  }`}
                >
                  {checklistOnlyFaults ? '✕ Hanya Temuan' : 'Filter Temuan'}
                </button>
                <button
                  type="button"
                  onClick={handleSetAllCategoriesGood}
                  className="px-2.5 py-1 rounded-lg bg-emerald-100 text-emerald-800 text-[10.5px] font-extrabold hover:bg-emerald-200"
                >
                  ✓ Semua Baik/Sesuai
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEditedTestingRows({});
                    showNotice('info', 'Baris pengujian (Bagian 5) disinkronkan ulang dari hasil ukur.');
                  }}
                  className="px-2.5 py-1 rounded-lg bg-gray-100 text-gray-700 text-[10.5px] font-bold hover:bg-gray-200"
                >
                  ↻ Sinkron Pengujian
                </button>
              </div>
            </div>

            {config?.checklists.categories.map((cat) => {
              const isTestingCat = cat.categoryId === 'pengujian';
              const allItems = cat.components.flatMap((comp) => comp.items);
              const visibleItems = checklistOnlyFaults && !isTestingCat
                ? allItems.filter((it) => isChecklistItemFaulty(it.itemId, checklistResults[it.itemId] ?? ''))
                : checklistOnlyFaults && isTestingCat
                ? []
                : allItems;
              if (checklistOnlyFaults && visibleItems.length === 0) return null;
              const catFaultCount = isTestingCat
                ? 0
                : allItems.filter((it) => isChecklistItemFaulty(it.itemId, checklistResults[it.itemId] ?? '')).length;
              const isCollapsed = Boolean(collapsedCats[cat.categoryId]);

              return (
                <div key={cat.categoryId} className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
                  <div className="px-4 py-2.5 bg-gray-50 border-b border-gray-200 flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedCats((prev) => ({ ...prev, [cat.categoryId]: !prev[cat.categoryId] }))
                      }
                      className="flex items-center gap-2 text-left min-w-0 flex-1"
                    >
                      <span className="text-[10px] text-gray-400">{isCollapsed ? '▶' : '▼'}</span>
                      <span className="text-xs font-extrabold text-gray-800 truncate">{cat.categoryName}</span>
                      {catFaultCount > 0 && (
                        <span className="px-1.5 py-0.5 rounded-full bg-red-100 text-red-700 text-[9.5px] font-extrabold shrink-0">
                          {catFaultCount} temuan
                        </span>
                      )}
                    </button>
                    {!isTestingCat && (
                      <button
                        type="button"
                        onClick={() => handleSetCategoryAllGood(cat.categoryId)}
                        className="px-2.5 py-1 rounded-lg bg-emerald-100 text-emerald-800 text-[10px] font-extrabold hover:bg-emerald-200 shrink-0"
                      >
                        ✓ Set Semua Baik/Sesuai
                      </button>
                    )}
                  </div>
                  {!isCollapsed && (
                    <div className="divide-y divide-gray-100">
                      {visibleItems.map((item) => {
                        const val = checklistResults[item.itemId] ?? '-';
                        const isFault = isChecklistItemFaulty(item.itemId, val);
                        const isQuickPreset = (CHECKLIST_QUICK_RESULTS as readonly string[]).includes(val);
                        const showCustomInput =
                          isTestingCat || !isQuickPreset || Boolean(expandedCustomIlRows[item.itemId]);
                        return (
                          <div
                            key={item.itemId}
                            className={`p-3 space-y-2 transition-colors ${
                              isFault ? 'bg-red-50/40 border-l-4 border-l-red-500' : ''
                            }`}
                          >
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
                              <div className="min-w-0">
                                <p className="text-xs font-semibold text-gray-800 leading-snug">
                                  <span className="text-gray-400 font-mono mr-1.5">{item.itemId}</span>
                                  {item.description}
                                </p>
                                <p className="text-[10px] text-gray-400 mt-0.5">
                                  Rujukan: {item.standard || '-'} • Metode: {item.method || 'Penilaian'}
                                </p>
                              </div>
                            </div>

                            {!isTestingCat && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                {CHECKLIST_QUICK_RESULTS.map((opt) => (
                                  <button
                                    key={opt}
                                    type="button"
                                    onClick={() =>
                                      setChecklistResults((prev) => ({ ...prev, [item.itemId]: opt }))
                                    }
                                    className={`px-2.5 py-1.5 rounded-lg text-[10.5px] font-bold border transition-colors ${
                                      val === opt
                                        ? isChecklistItemFaulty(item.itemId, opt)
                                          ? 'bg-red-600 text-white border-transparent'
                                          : 'bg-emerald-600 text-white border-transparent'
                                        : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
                                    }`}
                                  >
                                    {opt}
                                  </button>
                                ))}
                                {!showCustomInput && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setExpandedCustomIlRows((prev) => ({ ...prev, [item.itemId]: true }));
                                      requestAnimationFrame(() => {
                                        document.getElementById(`il-check-${item.itemId}`)?.focus();
                                      });
                                    }}
                                    className="px-2 py-1 rounded-lg text-[10.5px] font-bold text-gray-400 hover:text-emerald-700 hover:bg-gray-50 ml-auto"
                                  >
                                    ✎ Teks
                                  </button>
                                )}
                              </div>
                            )}

                            {showCustomInput && (
                              <input
                                id={`il-check-${item.itemId}`}
                                type="text"
                                value={val}
                                onChange={(e) => {
                                  const v = formatTechnicalSymbolsLive(e.target.value);
                                  if (isTestingCat) {
                                    setEditedTestingRows((prev) => ({ ...prev, [item.itemId]: true }));
                                  }
                                  setChecklistResults((prev) => ({ ...prev, [item.itemId]: v }));
                                }}
                                placeholder="Hasil pemeriksaan/pengukuran..."
                                className={`w-full px-2.5 py-1.5 text-[11px] rounded-lg font-medium border focus:outline-none ${
                                  isFault
                                    ? 'bg-white border-red-200 focus:border-red-400'
                                    : 'bg-gray-50 border-gray-200 focus:border-emerald-400'
                                }`}
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* ================= STEP 3: NARASI, FOTO & LAMPIRAN ================= */}
        {step === 3 && (
          <div className="space-y-4">
            {isNarrativeStale && (
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-bold text-amber-900">
                  🔄 Data analisis PUIL / pengukuran / checklist baru diubah. Perbarui narasi agar tetap sinkron.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const def = buildDefaultNarratives();
                    setVisualSummary(def.visualText);
                    setTestingSummary(def.testingText);
                    setConclusion(def.concText);
                    setRecommendations(def.recText);
                    if (!closingNote) setClosingNote(def.noteText);
                    setNarrativeSyncedSnapshot(currentNarrativeDataSnapshot);
                    showNotice('success', 'Narasi baku diperbarui sesuai analisis PUIL terbaru.');
                  }}
                  className="px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-bold shrink-0"
                >
                  ↻ Perbarui Narasi Baku
                </button>
              </div>
            )}

            <div className="bg-white rounded-2xl border border-gray-200 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-extrabold text-gray-800 uppercase tracking-wider">
                  Narasi Pemeriksaan, Kesimpulan & Syarat-Syarat
                </h3>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const def = buildDefaultNarratives();
                      setVisualSummary(def.visualText);
                      setTestingSummary(def.testingText);
                      setConclusion(def.concText);
                      setRecommendations(def.recText);
                      setClosingNote(def.noteText);
                      setNarrativeSyncedSnapshot(currentNarrativeDataSnapshot);
                      showNotice('info', 'Narasi dikembalikan ke template baku terbaru.');
                    }}
                    className="px-2.5 py-1.5 rounded-lg bg-gray-100 text-gray-700 text-[11px] font-bold"
                  >
                    ↻ Reset Baku
                  </button>
                  <button
                    type="button"
                    onClick={handlePolishNarrativeWithAI}
                    disabled={aiNarrativeLoading}
                    className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-[11px] font-bold hover:bg-indigo-700 disabled:opacity-50"
                  >
                    {aiNarrativeLoading ? '⏳ Memoles AI...' : '✨ Poles Narasi AI'}
                  </button>
                </div>
              </div>

              {[
                { label: 'PEMERIKSAAN (Visual PHB & Data Teknis)', val: visualSummary, set: setVisualSummary, rows: 3 },
                { label: 'PENGUJIAN (Arus RST, KHA, Proteksi & Grounding)', val: testingSummary, set: setTestingSummary, rows: 4 },
                { label: 'KESIMPULAN', val: conclusion, set: setConclusion, rows: 3 },
                { label: 'SYARAT - SYARAT (Rekomendasi K3)', val: recommendations, set: setRecommendations, rows: 4 },
                { label: 'Catatan Penutup (closingNote)', val: closingNote, set: setClosingNote, rows: 2 },
              ].map((sec) => (
                <div key={sec.label}>
                  <label className="block text-[11px] font-bold text-gray-600 mb-1">{sec.label}</label>
                  <textarea
                    rows={sec.rows}
                    value={sec.val}
                    onChange={(e) => sec.set(formatTechnicalSymbolsLive(e.target.value))}
                    className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl leading-relaxed"
                  />
                </div>
              ))}
            </div>

            {/* Pemilih Foto Dokumentasi (Gaya TikTok / Instagram + Foto Bersama) */}
            <DocumentationPhotoPicker
              photos={photos}
              onChange={setPhotos}
              apiBase={apiBase}
              onAutoCategorize={handleAutoCategorizePhotos}
              aiLoading={aiPhotoLoading}
            />

            {/* Lampiran BAP (Sebelum Halaman SKP) */}
            <AttachmentSectionCard
              title="Lampiran BAP (Berita Acara Pemeriksaan)"
              badgeText="Sebelum Halaman SKP"
              subtitle="Unggah scan/foto/PDF Berita Acara Pemeriksaan setelah pemeriksaan selesai. Disisipkan sebelum halaman SKP PJK3 & SKP Ahli."
              emptyText="Belum ada lampiran BAP (Berita Acara Pemeriksaan)."
              buttonLabel="+ Unggah BAP (PDF / Foto)"
              accent="indigo"
              items={bapAttachments}
              onChange={setBapAttachments}
            />

            <div className="px-3 py-2 rounded-xl bg-gray-50 border border-dashed border-gray-300 text-[11px] font-semibold text-gray-600 text-center">
              📄 Halaman SKP PJK3 Perusahaan &amp; SKP Ahli K3 disisipkan otomatis di sini ({companySkpImage ? 'SKP Perusahaan ✓' : 'SKP Perusahaan kosong'} • {selectedInspector?.skpImageDataUrl ? 'SKP Ahli ✓' : 'SKP Ahli kosong'})
            </div>

            {/* Lampiran Tambahan Akhir (Setelah Halaman SKP) */}
            <AttachmentSectionCard
              title="Lampiran Tambahan Akhir (PDF / Gambar)"
              badgeText="Setelah Halaman SKP"
              subtitle="Surat Permohonan Evaluasi, Single Line Diagram, sertifikat alat ukur, atau dokumen pendukung di halaman akhir."
              emptyText="Belum ada lampiran tambahan akhir (SLD, sertifikat alat, dll.)."
              buttonLabel="+ Tambah Lampiran (PDF / Foto)"
              accent="emerald"
              items={extraAttachments}
              onChange={setExtraAttachments}
            />

            <PayloadMeterBar
              photos={photos}
              bapAttachments={bapAttachments}
              extraAttachments={extraAttachments}
              skpPerusahaanImage={companySkpImage}
              skpAhliImage={selectedInspector?.skpImageDataUrl}
              onUpdatePhotos={setPhotos}
              onUpdateBap={setBapAttachments}
              onUpdateExtra={setExtraAttachments}
              onNotice={showNotice}
            />
          </div>
        )}

        {/* ================= STEP 4: PREVIEW, QC AI & EXPORT ================= */}
        {step === 4 && (
          <div className="space-y-4">
            <div className="bg-white rounded-2xl border border-gray-200 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-extrabold text-gray-800 uppercase tracking-wider">
                  Ringkasan & Kelengkapan Laporan IL
                </h3>
                <button
                  type="button"
                  onClick={handleRunPreFlightQc}
                  disabled={qcLoading}
                  className="px-3 py-1 rounded-lg bg-indigo-50 text-indigo-700 border border-indigo-200 text-[11px] font-bold"
                >
                  {qcLoading ? 'Memeriksa...' : '🔍 Pre-Flight QC (AI)'}
                </button>
              </div>

              {(missingFields.length > 0 ||
                (photos.length > 0 && (getOrderedDocPhotos(photos).length === 0 || !getJointDocPhoto(photos))) ||
                bapAttachments.length === 0) && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800 space-y-1">
                  {missingFields.length > 0 && (
                    <>
                      <p className="font-bold">⚠️ Beberapa kolom penting masih kosong:</p>
                      <p className="text-[11px]">{missingFields.map((m) => m.label).join(', ')}</p>
                      <button
                        type="button"
                        onClick={() => setStep(1)}
                        className="text-[11px] font-bold underline block"
                      >
                        Lengkapi Data →
                      </button>
                    </>
                  )}
                  {photos.length > 0 && getOrderedDocPhotos(photos).length === 0 && (
                    <div className="pt-1">
                      <p className="font-bold">⚠️ Belum ada Foto Dokumentasi yang dipilih.</p>
                      <button
                        type="button"
                        onClick={() => setStep(3)}
                        className="text-[11px] font-bold underline"
                      >
                        Ketuk foto secara berurutan di Langkah 3 →
                      </button>
                    </div>
                  )}
                  {photos.length > 0 && !getJointDocPhoto(photos) && (
                    <div className="pt-1">
                      <p className="font-bold">⚠️ Foto Bersama Pihak Perusahaan belum dipilih.</p>
                      <button
                        type="button"
                        onClick={() => setStep(3)}
                        className="text-[11px] font-bold underline"
                      >
                        Pilih 1 Foto Bersama di Langkah 3 →
                      </button>
                    </div>
                  )}
                  {bapAttachments.length === 0 && (
                    <div className="pt-1">
                      <p className="font-bold">⚠️ Lampiran BAP (Berita Acara Pemeriksaan) sebelum halaman SKP belum diunggah.</p>
                      <button
                        type="button"
                        onClick={() => setStep(3)}
                        className="text-[11px] font-bold underline"
                      >
                        Unggah BAP di Langkah 3 →
                      </button>
                    </div>
                  )}
                </div>
              )}

              {qcNotes && (
                <div className="p-3 rounded-xl bg-indigo-50 border border-indigo-200 text-xs text-indigo-900 whitespace-pre-line">
                  <p className="font-bold mb-1">Hasil Pre-Flight QC:</p>
                  {qcNotes}
                </div>
              )}

              {/* Ringkasan Analisis ACC/TIDAK ACC */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                <div className="p-3 bg-gray-50 rounded-xl">
                  <p className="text-[10px] text-gray-500">Nomor Laporan & Tanggal</p>
                  <p className="font-bold text-gray-900">{reportNumber || '-'}</p>
                  <p className="text-[10px] text-gray-500 mt-0.5">
                    Periksa: {formatTanggalHuruf(formData.inspectionDate)} • Terbit: {formatTanggalHuruf(formData.reportDate)}
                  </p>
                </div>
                <div className="p-3 bg-gray-50 rounded-xl">
                  <p className="text-[10px] text-gray-500">Ahli K3 & Lokasi Panel</p>
                  <p className="font-bold text-gray-900">{selectedInspector?.name || '-'}</p>
                  <p className="text-[10px] text-gray-500 mt-0.5">{formData.lokasiPanel || '-'}</p>
                </div>
                <div className="p-3 bg-gray-50 rounded-xl space-y-1">
                  <p className="text-[10px] text-gray-500">Status Analisis PUIL 2011</p>
                  <div className="flex flex-wrap gap-1.5">
                    <span className="px-2 py-0.5 rounded-md bg-blue-100 text-blue-800 text-[10px] font-bold">
                      In: {analysis.arusNominal} A
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-md text-[10px] font-bold ${
                        analysis.khaPass ? 'bg-emerald-100 text-emerald-800' : 'bg-red-100 text-red-700'
                      }`}
                    >
                      KHA: {analysis.khaPass ? 'ACC' : 'TIDAK ACC'}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-md text-[10px] font-bold ${
                        analysis.proteksiPass ? 'bg-emerald-100 text-emerald-800' : 'bg-red-100 text-red-700'
                      }`}
                    >
                      CB: {analysis.proteksiPass ? 'ACC' : 'TIDAK ACC'}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-md text-[10px] font-bold ${
                        analysis.unbalancePass ? 'bg-emerald-100 text-emerald-800' : 'bg-red-100 text-red-700'
                      }`}
                    >
                      Unbal {analysis.unbalancePercent}%: {analysis.unbalancePass ? 'ACC' : 'TIDAK ACC'}
                    </span>
                  </div>
                </div>
                <div className="p-3 bg-gray-50 rounded-xl">
                  <p className="text-[10px] text-gray-500">Dokumentasi & Lampiran</p>
                  <p className="font-bold text-gray-900">
                    {getOrderedDocPhotos(photos).length} Foto,{' '}
                    {getJointDocPhoto(photos) ? '1' : '0'} Bersama,{' '}
                    {bapAttachments.length} BAP,{' '}
                    {extraAttachments.length} Akhir
                  </p>
                  <p className="text-[10px] text-gray-500 mt-0.5">
                    SKP Perusahaan: {companySkpImage ? '✅ Ada' : '⚠️ Kosong'} • SKP Ahli:{' '}
                    {selectedInspector?.skpImageDataUrl ? '✅ Ada' : '⚠️ Kosong'}
                  </p>
                </div>
              </div>

              {exportError && (
                <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 font-semibold">
                  ❌ {exportError}
                </div>
              )}

              {exportResult && (
                <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 space-y-2">
                  <p className="text-xs font-extrabold text-emerald-800">
                    ✅ Laporan Instalasi Listrik berhasil dibuat & disimpan di Google Drive!
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {exportResult.docxFileId && (
                      <a
                        href={`https://drive.google.com/file/d/${exportResult.docxFileId}/view`}
                        target="_blank"
                        rel="noreferrer"
                        className="px-3 py-2 rounded-xl bg-white border border-emerald-300 text-emerald-700 text-xs font-bold"
                      >
                        📝 Buka Word (.docx) di Drive
                      </a>
                    )}
                    {exportResult.pdfFileId && (
                      <a
                        href={`https://drive.google.com/file/d/${exportResult.pdfFileId}/view`}
                        target="_blank"
                        rel="noreferrer"
                        className="px-3 py-2 rounded-xl bg-emerald-600 text-white text-xs font-bold"
                      >
                        📄 Buka PDF Identik di Drive
                      </a>
                    )}
                  </div>
                </div>
              )}

              <PayloadMeterBar
                photos={photos}
                bapAttachments={bapAttachments}
                extraAttachments={extraAttachments}
                skpPerusahaanImage={companySkpImage}
                skpAhliImage={selectedInspector?.skpImageDataUrl}
                onUpdatePhotos={setPhotos}
                onUpdateBap={setBapAttachments}
                onUpdateExtra={setExtraAttachments}
                onNotice={showNotice}
              />

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
                <button
                  type="button"
                  disabled={exportingFormat !== null || offlineDocxLoading}
                  onClick={() => handleExport('docx')}
                  className="py-3.5 px-4 rounded-2xl bg-blue-600 text-white text-xs font-extrabold hover:bg-blue-700 disabled:opacity-50"
                >
                  {exportingFormat === 'docx' ? 'Membuat Word...' : '📝 Export Word (.docx) + Drive'}
                </button>
                <button
                  type="button"
                  disabled={exportingFormat !== null || offlineDocxLoading}
                  onClick={() => handleExport('pdf')}
                  className="py-3.5 px-4 rounded-2xl bg-emerald-600 text-white text-xs font-extrabold hover:bg-emerald-700 disabled:opacity-50"
                >
                  {exportingFormat === 'pdf' ? 'Membuat PDF Identik...' : '📄 Export PDF (Identik Word)'}
                </button>
              </div>
              <button
                type="button"
                disabled={exportingFormat !== null || offlineDocxLoading}
                onClick={handleOfflineDocxDownload}
                className="w-full py-2.5 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-200 text-slate-800 text-xs font-bold transition-colors disabled:opacity-50"
              >
                {offlineDocxLoading
                  ? '⏳ Menyusun file .docx langsung di perangkat...'
                  : '📥 Unduh Word (.docx) Langsung (Offline / Tanpa Batas 4.2 MB)'}
              </button>
            </div>
          </div>
        )}
      </ReportWorkspaceLayout>

      {/* Modal Pilih / Upload Foto untuk AI Vision OCR */}
      {showOcrModal && (
        <div
          className="fixed inset-0 z-[70] bg-black/60 flex items-center justify-center p-4"
          onClick={() => setShowOcrModal(false)}
        >
          <div
            className="bg-white text-gray-900 rounded-2xl max-w-lg w-full p-4 space-y-3 max-h-[82vh] overflow-y-auto shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-extrabold text-gray-800">
                Baca Layar Clamp Meter / Thermograf / Earth Tester (AI OCR)
              </h4>
              <button
                type="button"
                onClick={() => setShowOcrModal(false)}
                className="min-w-[32px] min-h-[32px] flex items-center justify-center rounded-lg bg-gray-100 hover:bg-gray-200 text-xs font-bold text-gray-600"
              >
                ✕
              </button>
            </div>

            <input
              ref={ocrFileInputRef}
              type="file"
              accept="image/*,.heic,.heif"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) handleOcrDirectFile(file);
              }}
            />

            {ocrLoading ? (
              <p className="text-xs text-center py-8 font-bold text-indigo-600">
                ⏳ Membaca layar alat ukur dengan Gemini AI...
              </p>
            ) : (
              <div className="space-y-3">
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => ocrFileInputRef.current?.click()}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const file = e.dataTransfer?.files?.[0];
                    if (file) handleOcrDirectFile(file);
                  }}
                  className="p-4 rounded-xl border-2 border-dashed border-indigo-300 bg-indigo-50/50 hover:bg-indigo-50 text-center cursor-pointer transition-colors"
                >
                  <p className="text-xs font-extrabold text-indigo-800">
                    📤 Upload atau Drag &amp; Drop Foto Alat Ukur
                  </p>
                  <p className="text-[10.5px] text-indigo-600 mt-0.5">
                    Otomatis dibaca AI (Arus R/S/T, Suhu °C, Grounding) &amp; masuk galeri laporan
                  </p>
                </div>

                {photos.length > 0 && (
                  <>
                    <p className="text-[11px] font-bold text-gray-500">
                      Atau pilih dari foto yang sudah ada ({photos.length}):
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      {photos.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => handleRunOcrOnPhoto(p)}
                          className="border border-gray-200 rounded-xl overflow-hidden hover:border-indigo-500 text-left"
                        >
                          <img
                            src={p.dataUrl || (p.driveFileId ? `${apiBase}/api/photo-proxy?fileId=${p.driveFileId}` : '')}
                            alt={p.caption}
                            onError={(e) => {
                              e.currentTarget.style.opacity = '0.25';
                            }}
                            className="w-full h-28 object-cover bg-gray-100"
                          />
                          <p className="p-1.5 text-[10px] font-semibold text-gray-600 truncate">{p.caption}</p>
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={() => setShowOcrModal(false)}
              className="w-full py-2 rounded-xl bg-gray-100 text-gray-700 text-xs font-bold hover:bg-gray-200"
            >
              ✕ Tutup
            </button>
          </div>
        </div>
      )}

      {/* Modal Referensi Tabel 2.5 PUIL 2011 (Bisa Klik Baris untuk Auto-Fill!) */}
      {showPuilTableModal && (
        <div
          className="fixed inset-0 z-[70] bg-black/60 flex items-center justify-center p-4"
          onClick={() => setShowPuilTableModal(false)}
        >
          <div
            className="bg-white text-gray-900 rounded-2xl max-w-xl w-full p-4 space-y-3 max-h-[85vh] overflow-y-auto shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div>
                <h4 className="text-xs font-extrabold text-gray-800">
                  Tabel 2.5 Daftar KHA Kabel PUIL 2011 Hal. 524
                </h4>
                <p className="text-[10px] text-emerald-700 font-semibold">
                  Klik salah satu baris penampang untuk langsung menerapkan ke form
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowPuilTableModal(false)}
                className="min-w-[32px] min-h-[32px] flex items-center justify-center rounded-lg bg-gray-100 hover:bg-gray-200 text-xs font-bold text-gray-600"
              >
                ✕
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-[11px] border-collapse border border-gray-200">
                <thead>
                  <tr className="bg-gray-100 text-gray-700">
                    <th rowSpan={2} className="border border-gray-200 p-1.5">mm²</th>
                    <th colSpan={2} className="border border-gray-200 p-1">Inti Tunggal</th>
                    <th colSpan={2} className="border border-gray-200 p-1">2-Inti</th>
                    <th colSpan={2} className="border border-gray-200 p-1">3 &amp; 4 Inti</th>
                  </tr>
                  <tr className="bg-gray-50 text-gray-600">
                    <th className="border border-gray-200 p-1">Tanah</th>
                    <th className="border border-gray-200 p-1">Udara</th>
                    <th className="border border-gray-200 p-1">Tanah</th>
                    <th className="border border-gray-200 p-1">Udara</th>
                    <th className="border border-gray-200 p-1">Tanah</th>
                    <th className="border border-gray-200 p-1">Udara</th>
                  </tr>
                </thead>
                <tbody>
                  {PUIL_2011_KHA_TABLE.map((row) => (
                    <tr
                      key={row.mm2}
                      onClick={() => {
                        handleFieldChange('luasPenampangMm2', row.mm2);
                        setShowPuilTableModal(false);
                        showNotice('info', `Penampang kabel ${row.mm2} mm² & KHA PUIL 2011 diterapkan.`);
                      }}
                      className={`cursor-pointer hover:bg-emerald-50/70 transition-colors ${
                        row.mm2 === String(formData.luasPenampangMm2) ? 'bg-emerald-100/80 font-bold' : ''
                      }`}
                    >
                      <td className="border border-gray-200 p-1 text-center">{row.mm2}</td>
                      <td className="border border-gray-200 p-1 text-center">{row.intiTunggal.diTanah}</td>
                      <td className="border border-gray-200 p-1 text-center">{row.intiTunggal.diUdara}</td>
                      <td className="border border-gray-200 p-1 text-center">{row.duaInti.diTanah ?? '-'}</td>
                      <td className="border border-gray-200 p-1 text-center">{row.duaInti.diUdara ?? '-'}</td>
                      <td className="border border-gray-200 p-1 text-center">{row.tigaEmpatInti.diTanah ?? '-'}</td>
                      <td className="border border-gray-200 p-1 text-center">{row.tigaEmpatInti.diUdara ?? '-'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <button
              type="button"
              onClick={() => setShowPuilTableModal(false)}
              className="w-full py-2 rounded-xl bg-gray-100 text-gray-700 text-xs font-bold hover:bg-gray-200"
            >
              ✕ Tutup
            </button>
          </div>
        </div>
      )}
    </>
  );
}
