// src/components/report/IppReportWizard.tsx
import { useState, useEffect, useMemo, useRef } from 'react';
import {
  db,
  InspectorRepository,
  CompanySkpRepository,
  type InspectorProfile,
} from '../../db/db';
import { getConfigByCode } from '../../report-configs/registry';
import { calculateCrossSectionFromSigmat } from '../../report-configs/penyalur-petir/formulas';
import { FormulaEngine } from '../../engines/FormulaEngine';
import { ImageCompressor } from '../../engines/ImageCompressor';
import { compressFileToDataUrl } from '../../utils/photoCompressor';
import { getApiBaseUrl } from '../../config';
import { registerBackInterceptor } from '../../utils/navigationGuard';
import {
  parseApiJson,
  formatTanggalHuruf,
  parseGroundingResistanceList,
  estimateJsonPayloadBytes,
} from '../../utils/reportHelpers';
import {
  formatTechnicalSymbolsLive,
  togglePlusMinusPrefix,
  appendUnitIfMissing,
} from '../../utils/symbolFormatter';
import {
  useReportAutoSave,
  clearActiveReportRecovery,
} from '../../utils/reportAutoSave';
import { useReportHistory } from '../../utils/reportHistory';
import { UndoRedoControls } from './UndoRedoControls';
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

interface IppReportWizardProps {
  selectedInspection: any;
  reportId: number | null;
  initialReportData?: any;
  onChangeSource?: () => void;
  onClose: () => void;
}

interface GroundingPointInput {
  pointName: string;
  resistanceValue: string;
  pointRemarks: string;
}

function parseGroundingPointsFromStr(str: string): GroundingPointInput[] {
  const raw = String(str || '').trim();
  if (!raw) {
    return [{ pointName: 'Titik 1 (Bak Kontrol 1)', resistanceValue: '', pointRemarks: 'Memenuhi (≤ 5 Ω)' }];
  }
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    return [{ pointName: 'Titik 1 (Bak Kontrol 1)', resistanceValue: '', pointRemarks: 'Memenuhi (≤ 5 Ω)' }];
  }
  return parts.map((val, idx) => {
    const num = Number(val.replace(',', '.'));
    const pass = !isNaN(num) && num <= 5.0;
    return {
      pointName: `Titik ${idx + 1}`,
      resistanceValue: val,
      pointRemarks: !isNaN(num) ? (pass ? 'Memenuhi (≤ 5 Ω)' : 'Tidak Memenuhi (> 5 Ω)') : '',
    };
  });
}

export function IppReportWizard({
  selectedInspection,
  reportId,
  initialReportData,
  onChangeSource,
  onClose,
}: IppReportWizardProps) {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(() => {
    const ls = Number(initialReportData?.lastStep);
    return ls === 2 || ls === 3 || ls === 4 ? (ls as 1 | 2 | 3 | 4) : 1;
  });
  const [showOcrModal, setShowOcrModal] = useState(false);
  const config = getConfigByCode('IPP');
  const apiBase = getApiBaseUrl();

  useEffect(() => {
    const unregister = registerBackInterceptor(() => {
      if (showOcrModal) {
        setShowOcrModal(false);
        return true;
      }
      if (step > 1) {
        setStep((prev) => (prev > 1 ? ((prev - 1) as 1 | 2 | 3 | 4) : prev));
        return true;
      }
      clearActiveReportRecovery();
      onClose();
      return true;
    });
    return unregister;
  }, [step, showOcrModal, onClose]);

  useEffect(() => {
    if (!showOcrModal) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowOcrModal(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [showOcrModal]);

  // --- INSPECTORS & COMPANY SKP ---
  const [inspectors, setInspectors] = useState<InspectorProfile[]>([]);
  const [selectedInspectorId, setSelectedInspectorId] = useState<string>('');
  const [syncingInspectors, setSyncingInspectors] = useState(false);
  const [companySkpImage, setCompanySkpImage] = useState<string>(
    initialReportData?.generalData?.skpPerusahaanImage || ''
  );

  // --- STEP 1: DATA UMUM, MULTI-ACCORDION & AUTO-FILL ---
  const [openSections, setOpenSections] = useState<{ identitas: boolean; dimensi: boolean; konstruksi: boolean }>({
    identitas: true,
    dimensi: false,
    konstruksi: false,
  });
  const [reportNumber, setReportNumber] = useState<string>(
    initialReportData?.reportNumber || ''
  );
  const [autoNumberLoading, setAutoNumberLoading] = useState(false);
  const [draftSaving, setDraftSaving] = useState(false);
  const [uiNotice, setUiNotice] = useState<{ type: 'success' | 'info' | 'error'; text: string } | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const showNotice = (type: 'success' | 'info' | 'error', text: string) => {
    setUiNotice({ type, text });
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setUiNotice(null), 4500);
  };
  useEffect(() => () => { if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current); }, []);

  // Katalog Auto-Fill Perusahaan & Laporan Sebelumnya
  const [clientCatalog, setClientCatalog] = useState<ClientAutoFillEntry[]>([]);
  const [showClientSuggest, setShowClientSuggest] = useState(false);
  const [matchedPrevIpp, setMatchedPrevIpp] = useState<any>(null);

  // Filter & Collapse Checklist Step 2
  const [checklistOnlyFaults, setChecklistOnlyFaults] = useState(false);
  const [collapsedCats, setCollapsedCats] = useState<Record<string, boolean>>({});
  const [expandedRemarks, setExpandedRemarks] = useState<Record<string, boolean>>({});
  const [narrativeSyncedSnapshot, setNarrativeSyncedSnapshot] = useState<string>('');
  const ocrFileInputRef = useRef<HTMLInputElement>(null);

  const unitData = selectedInspection?.unitData || {};
  const [formData, setFormData] = useState<Record<string, any>>(() => {
    const todayIso = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' });
    const inspDate = unitData.tanggal_inspeksi || selectedInspection?.tanggal_inspeksi || todayIso;
    const base: Record<string, any> = {
      companyName: selectedInspection?.clientName || '',
      companyAddress: unitData.alamatPerusahaan || unitData.lokasiUnit || '',
      inspectionDate: inspDate,
      reportDate: todayIso,
      jenisAlat: 'Instalasi Penyalur Petir',
      jenisPenyalurPetir: unitData.jenisPenyalurPetir || 'Elektrostatis',
      bentukPenerima: unitData.bentukPenerima || 'Bulat Runcing',
      merkType: unitData.merkType || '-',
      tahunPemasangan: unitData.tahunPemasangan || '-',
      tinggiTiangPenerima: unitData.tinggiTiangPenerima || unitData.tinggiTiangPenangkal || '',
      tinggiBangunan: unitData.tinggiBangunan || '',
      jumlahAirTerminal: unitData.jumlahAirTerminal || '1 unit',
      jumlahBoxKontrol: unitData.jumlahBoxKontrol || '1 unit',
      jumlahElektrodaPembumian: unitData.jumlahElektrodaPembumian || unitData.jumlahTitikGrounding || '1 buah',
      radiusPerlindungan: unitData.radiusPerlindungan || '',
      jumlahDownConductor: unitData.jumlahDownConductor || '1 buah',
      jenisDownConductor: unitData.jenisDownConductor || 'BC 50 mm²',
      diameterTiangPenerima: unitData.diameterTiangPenerima || '2 Inch',
      luasBangunan: unitData.luasBangunan || '-',
      jenisKonstruksi: unitData.jenisKonstruksi || 'Coran',
      atapBangunan: unitData.atapBangunan || 'Coran',
      dindingBangunan: unitData.dindingBangunan || 'Tembokan',
      lantaiBangunan: unitData.lantaiBangunan || 'Coran',
      lokasiPemasangan: unitData.lokasiPemasangan || unitData.lokasiUnit || '',
      hasilUkurSigmat: unitData.hasilUkurSigmat || '',
      luasPenampangHitung: unitData.luasPenampangHitung || (unitData.hasilUkurSigmat ? calculateCrossSectionFromSigmat(Number(unitData.hasilUkurSigmat)) : 50),
      tahananPembumian: unitData.tahananPembumian || '',
      measuringTool: unitData.measuringTool || 'Earth Tester Merk Kyoritsu',
    };
    if (initialReportData) {
      return {
        ...base,
        ...(initialReportData.generalData || {}),
        ...(initialReportData.technicalData || {}),
      };
    }
    return base;
  });

  // --- STEP 2: GROUNDING POINTS & CHECKLIST ---
  const [groundingPoints, setGroundingPoints] = useState<GroundingPointInput[]>(() => {
    const rawPts = initialReportData?.technicalData?.groundingPoints;
    if (Array.isArray(rawPts) && rawPts.length > 0) {
      return rawPts.map((g: any, idx: number) => {
        const resVal = String(g?.resistanceValue ?? g?.value ?? '').trim();
        const num = Number(resVal.replace(',', '.'));
        return {
          pointName: g?.pointName || `Titik ${g?.no ?? idx + 1}`,
          resistanceValue: resVal,
          pointRemarks:
            g?.pointRemarks ||
            (resVal && !isNaN(num) ? (num <= 5.0 ? 'Memenuhi (<= 5 Ω)' : 'Tidak Memenuhi (> 5 Ω)') : ''),
        };
      });
    }
    return parseGroundingPointsFromStr(formData.tahananPembumian);
  });

  const [checklistResults, setChecklistResults] = useState<Record<string, 'BAIK' | 'TIDAK_BAIK' | 'NA'>>(() => {
    const map: Record<string, 'BAIK' | 'TIDAK_BAIK' | 'NA'> = {};
    if (config) {
      config.checklists.categories.forEach((cat) =>
        cat.components.forEach((comp) =>
          comp.items.forEach((item) => {
            map[item.itemId] = 'BAIK';
          })
        )
      );
    }
    if (initialReportData?.checklistData) {
      initialReportData.checklistData.components?.forEach((c: any) =>
        c.items?.forEach((it: any) => {
          map[it.itemId] = it.result === 'KURANG' || it.result === 'TIDAK_ADA' || it.result === 'TIDAK_BAIK' ? 'TIDAK_BAIK' : it.result === 'NA' ? 'NA' : 'BAIK';
        })
      );
      initialReportData.checklistData.continuity?.forEach((it: any) => {
        map[it.itemId] = it.result === 'KURANG' || it.result === 'TIDAK_ADA' || it.result === 'TIDAK_BAIK' ? 'TIDAK_BAIK' : it.result === 'NA' ? 'NA' : 'BAIK';
      });
    }
    return map;
  });

  const [checklistRemarks, setChecklistRemarks] = useState<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    if (initialReportData?.checklistData) {
      initialReportData.checklistData.components?.forEach((c: any) =>
        c.items?.forEach((it: any) => {
          if (it.remarks) map[it.itemId] = it.remarks;
        })
      );
      initialReportData.checklistData.continuity?.forEach((it: any) => {
        if (it.remarks) map[it.itemId] = it.remarks;
      });
    }
    return map;
  });
  const [editedRemarks, setEditedRemarks] = useState<Record<string, boolean>>(() => {
    const edited: Record<string, boolean> = {};
    if (initialReportData?.checklistData) {
      initialReportData.checklistData.components?.forEach((c: any) =>
        c.items?.forEach((it: any) => {
          if (it.itemId && it.remarks) edited[it.itemId] = true;
        })
      );
      initialReportData.checklistData.continuity?.forEach((it: any) => {
        if (it.itemId && it.remarks) edited[it.itemId] = true;
      });
    }
    return edited;
  });

  // --- STEP 3: NARASI & FOTO ---
  const [visualSummary, setVisualSummary] = useState<string>(initialReportData?.aiNarrative?.sections?.visualSummary || '');
  const [measurementSummary, setMeasurementSummary] = useState<string>(initialReportData?.aiNarrative?.sections?.measurementSummary || '');
  const [conclusion, setConclusion] = useState<string>(initialReportData?.aiNarrative?.sections?.conclusion || '');
  const [recommendations, setRecommendations] = useState<string>(initialReportData?.aiNarrative?.sections?.recommendations || '');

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
  const [exportResult, setExportResult] = useState<{ docxFileId?: string; pdfFileId?: string; message?: string } | null>(null);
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

  // Deteksi otomatis bila PT yang diketik punya laporan IPP sebelumnya (untuk 1-klik Auto-Fill)
  useEffect(() => {
    const cleanName = String(formData.companyName || '').trim().toLowerCase();
    if (!cleanName || clientCatalog.length === 0) {
      setMatchedPrevIpp(null);
      return;
    }
    const found = clientCatalog.find((c) => c.name.toLowerCase() === cleanName);
    if (found?.lastIppReport && found.lastIppReport.id !== reportId) {
      setMatchedPrevIpp(found.lastIppReport);
    } else {
      setMatchedPrevIpp(null);
    }
  }, [formData.companyName, clientCatalog, reportId]);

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

  const handleApplyPreviousIppData = (prevRep: any) => {
    const tech = prevRep?.technicalData || {};
    const gen = prevRep?.generalData || {};
    setFormData((prev) => ({
      ...prev,
      companyAddress: gen.companyAddress || prev.companyAddress,
      jenisAlat: tech.jenisAlat || prev.jenisAlat,
      jenisPenyalurPetir: tech.jenisPenyalurPetir || prev.jenisPenyalurPetir,
      bentukPenerima: tech.bentukPenerima || prev.bentukPenerima,
      merkType: tech.merkType || prev.merkType,
      tahunPemasangan: tech.tahunPemasangan || prev.tahunPemasangan,
      tinggiTiangPenerima: tech.tinggiTiangPenerima || prev.tinggiTiangPenerima,
      tinggiBangunan: tech.tinggiBangunan || prev.tinggiBangunan,
      jumlahAirTerminal: tech.jumlahAirTerminal || prev.jumlahAirTerminal,
      jumlahBoxKontrol: tech.jumlahBoxKontrol || prev.jumlahBoxKontrol,
      jumlahElektrodaPembumian: tech.jumlahElektrodaPembumian || prev.jumlahElektrodaPembumian,
      radiusPerlindungan: tech.radiusPerlindungan || prev.radiusPerlindungan,
      jumlahDownConductor: tech.jumlahDownConductor || prev.jumlahDownConductor,
      jenisDownConductor: tech.jenisDownConductor || prev.jenisDownConductor,
      diameterTiangPenerima: tech.diameterTiangPenerima || prev.diameterTiangPenerima,
      luasBangunan: tech.luasBangunan || prev.luasBangunan,
      jenisKonstruksi: tech.jenisKonstruksi || prev.jenisKonstruksi,
      atapBangunan: tech.atapBangunan || prev.atapBangunan,
      dindingBangunan: tech.dindingBangunan || prev.dindingBangunan,
      lantaiBangunan: tech.lantaiBangunan || prev.lantaiBangunan,
      lokasiPemasangan: tech.lokasiPemasangan || prev.lokasiPemasangan,
      measuringTool: tech.measuringTool || prev.measuringTool,
    }));
    showNotice('success', `Spesifikasi teknis & konstruksi berhasil disalin dari laporan ${prevRep.reportNumber || 'sebelumnya'}.`);
  };

  const handleApplyIppPreset = (preset: 'elektrostatis' | 'konvensional') => {
    if (preset === 'elektrostatis') {
      setFormData((prev) => ({
        ...prev,
        jenisPenyalurPetir: 'Elektrostatis',
        bentukPenerima: 'Bulat Runcing',
        radiusPerlindungan: prev.radiusPerlindungan || '70 Meter',
        tinggiTiangPenerima: prev.tinggiTiangPenerima || '± 5 meter',
        jumlahAirTerminal: '1 unit',
        jumlahBoxKontrol: '1 unit',
        jumlahElektrodaPembumian: '1 buah',
        jumlahDownConductor: '1 buah',
        jenisDownConductor: 'BC 50 mm²',
        diameterTiangPenerima: '2 Inch',
        jenisKonstruksi: 'Coran',
        atapBangunan: 'Coran',
        dindingBangunan: 'Tembokan',
        lantaiBangunan: 'Coran',
        measuringTool: 'Earth Tester Merk Kyoritsu',
      }));
      showNotice('success', 'Preset Gedung Elektrostatis diterapkan.');
    } else {
      setFormData((prev) => ({
        ...prev,
        jenisPenyalurPetir: 'Konvensional',
        bentukPenerima: 'Runcing',
        merkType: 'Splitzen Tembaga',
        radiusPerlindungan: prev.radiusPerlindungan || 'Sudut Proteksi 112°',
        tinggiTiangPenerima: prev.tinggiTiangPenerima || '± 3 meter',
        jumlahAirTerminal: '2 unit',
        jumlahBoxKontrol: '1 unit',
        jumlahElektrodaPembumian: '1 buah',
        jumlahDownConductor: '1 buah',
        jenisDownConductor: 'BC 50 mm²',
        diameterTiangPenerima: '1.5 Inch',
        jenisKonstruksi: 'Baja',
        atapBangunan: 'Spandek',
        dindingBangunan: 'Tembokan',
        lantaiBangunan: 'Coran',
        measuringTool: 'Earth Tester Merk Kyoritsu',
      }));
      showNotice('success', 'Preset Pabrik / Gudang Konvensional diterapkan.');
    }
  };

  const handleLocalFormatNumber = async () => {
    const suggested = await suggestLocalReportNumber('IPP', formData.reportDate);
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
        body: JSON.stringify({ inspectionTypeCode: 'IPP', year, month }),
      });
      const data = await res.json();
      if (!res.ok || !data.success || !data.fullReportNumber) {
        throw new Error(data.error || 'Gagal mengambil nomor urut otomatis.');
      }
      setReportNumber(data.fullReportNumber);
      showNotice('success', `Nomor laporan dialokasikan: ${data.fullReportNumber}`);
    } catch (err: any) {
      const localFallback = await suggestLocalReportNumber('IPP', formData.reportDate);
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

  // Sync groundingPoints -> formData.tahananPembumian
  useEffect(() => {
    const joined = groundingPoints
      .map((g) => g.resistanceValue.trim())
      .filter(Boolean)
      .join(', ');
    setFormData((prev) => (prev.tahananPembumian === joined ? prev : { ...prev, tahananPembumian: joined }));
  }, [groundingPoints]);

  // Evaluasi status Grounding real-time (kosong tidak dianggap 0 Ohm memenuhi)
  const groundingEval = useMemo(() => {
    const nums = groundingPoints
      .map((g) => String(g.resistanceValue ?? '').trim())
      .filter((s) => s !== '')
      .flatMap((s) => parseGroundingResistanceList(s));
    if (nums.length === 0) return { hasValue: false, pass: false, maxVal: 0 };
    const maxVal = Math.max(...nums);
    return { hasValue: true, pass: maxVal <= 5.0, maxVal };
  }, [groundingPoints]);

  // --- AUTO-MIRROR DATA UMUM -> CHECKLIST REMARKS ---
  const buildAutoMirrorMap = (fd: Record<string, any>): Record<string, string> => ({
    'A.1': fd.bentukPenerima ? `${fd.bentukPenerima}` : '',
    'A.2': fd.radiusPerlindungan ? `${fd.radiusPerlindungan}${String(fd.radiusPerlindungan).toLowerCase().includes('meter') || String(fd.radiusPerlindungan).includes('°') ? '' : ' Meter'}` : '',
    'A.3': fd.tinggiTiangPenerima ? (String(fd.tinggiTiangPenerima).includes('±') ? String(fd.tinggiTiangPenerima) : `± ${fd.tinggiTiangPenerima}${String(fd.tinggiTiangPenerima).toLowerCase().includes('meter') ? '' : ' meter'}`) : '',
    'A.4': fd.jumlahAirTerminal ? `${fd.jumlahAirTerminal}` : '',
    'B.1': fd.jumlahDownConductor ? `${fd.jumlahDownConductor}` : '',
    'B.3': fd.luasPenampangHitung ? `${fd.luasPenampangHitung} mm²` : '',
    'B.4': fd.hasilUkurSigmat ? `${fd.hasilUkurSigmat} mm` : '',
    'B.6': fd.tinggiBangunan ? (String(fd.tinggiBangunan).includes('±') ? String(fd.tinggiBangunan) : `± ${fd.tinggiBangunan}${String(fd.tinggiBangunan).toLowerCase().includes('meter') ? '' : ' Meter'}`) : '',
    'B.7': fd.luasBangunan ? `${fd.luasBangunan}` : '',
    'D.3': fd.jumlahBoxKontrol ? `${fd.jumlahBoxKontrol}` : '',
    'E.4': fd.jumlahElektrodaPembumian ? `${fd.jumlahElektrodaPembumian} titik pembumian` : '',
  });

  const applyAutoMirror = (force = false) => {
    const mirror = buildAutoMirrorMap(formData);
    setChecklistRemarks((prev) => {
      const next = { ...prev };
      Object.entries(mirror).forEach(([itemId, val]) => {
        if (val && (force || !editedRemarks[itemId])) {
          next[itemId] = val;
        }
      });
      return next;
    });
  };

  useEffect(() => {
    if (step === 2) {
      applyAutoMirror(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  // --- TEMPLATE NARASI BAKU HUKUM ---
  const buildDefaultNarratives = () => {
    const company = formData.companyName || 'Perusahaan';
    const lokasi = formData.lokasiPemasangan || 'area bangunan';
    const jenis = formData.jenisPenyalurPetir || 'Elektrostatis';
    const tool = formData.measuringTool || 'Earth Tester Merk Kyoritsu';
    const groundingListText = groundingPoints
      .filter((g) => g.resistanceValue.trim() !== '')
      .map((g) => `${g.pointName} sebesar ${g.resistanceValue} Ω`)
      .join(', ') || `${formData.tahananPembumian || '-'} Ω`;

    const isPass = groundingEval.hasValue ? groundingEval.pass : true;

    const badItems: string[] = [];
    config?.checklists.categories.forEach((cat) =>
      cat.components.forEach((comp) =>
        comp.items.forEach((it) => {
          if (checklistResults[it.itemId] === 'TIDAK_BAIK') {
            badItems.push(`${it.description}${checklistRemarks[it.itemId] ? ` (${checklistRemarks[it.itemId]})` : ''}`);
          }
        })
      )
    );

    const visualText =
      badItems.length === 0
        ? `Pemeriksaan dokumen teknis dan pemeriksaan visual terhadap komponen Instalasi Penyalur Petir jenis ${jenis} yang terpasang di ${lokasi}, ${company} meliputi Air Terminal (Penerima), Down Conductor (Penghantar Penurunan), Box Kontrol (Test Joint), serta Elektroda Pembumian secara umum dalam kondisi baik, terpasang kokoh, dan sesuai dengan ketentuan keselamatan kerja.`
        : `Pemeriksaan visual terhadap Instalasi Penyalur Petir jenis ${jenis} di ${lokasi}, ${company} menunjukkan sebagian besar komponen terpasang dengan baik, namun ditemukan ketidaksesuaian pada item berikut: ${badItems.join('; ')}.`;

    const measText = `Pengujian tahanan pembumian (grounding) dilakukan menggunakan alat ukur ${tool} dengan hasil pengukuran pada ${groundingListText}. Berdasarkan Permenaker No. Per.02/MEN/1989 Pasal 54 Ayat (1) dan (2), nilai tahanan pembumian maksimal yang dipersyaratkan adalah 5 Ω. Dengan demikian hasil pengukuran tahanan pembumian ${isPass ? 'MEMENUHI' : 'TIDAK MEMENUHI'} persyaratan keselamatan K3.`;

    const concText =
      isPass && badItems.length === 0
        ? `Berdasarkan hasil pemeriksaan visual dan pengujian teknis yang telah dilaksanakan pada Instalasi Penyalur Petir di ${company} (${lokasi}), instalasi dinyatakan MEMENUHI SYARAT KESELAMATAN DAN KESEHATAN KERJA (LAYAK OPERASI) sesuai Permenaker No. Per.02/MEN/1989 dan Permenaker RI No. 31 Tahun 2015.`
        : `Berdasarkan hasil pemeriksaan visual dan pengujian teknis di ${company} (${lokasi}), Instalasi Penyalur Petir dinyatakan BELUM SEPENUHNYA MEMENUHI SYARAT K3 dan memerlukan tindakan perbaikan sebelum dinyatakan laik operasi penuh sesuai Permenaker No. Per.02/MEN/1989.`;

    const recText =
      isPass && badItems.length === 0
        ? `1. Lakukan pemeriksaan dan perawatan berkala pada sambungan test joint di box kontrol agar tetap bersih dan bebas korosi.\n2. Lakukan pemeriksaan dan pengujian ulang (riksa uji berkala) secara periodik setiap 1 (satu) tahun sekali sesuai ketentuan peraturan perundang-undangan K3 yang berlaku.`
        : `1. Segera lakukan perbaikan pada komponen yang tidak memenuhi standar (${!isPass ? 'perbaikan sistem pembumian agar tahanan ≤ 5 Ω; ' : ''}${badItems.join(', ')}).\n2. Lakukan pengujian ulang setelah perbaikan selesai untuk memastikan pemenuhan batas aman Permenaker No. 02/1989.`;

    return { visualText, measText, concText, recText };
  };

  const currentNarrativeDataSnapshot = useMemo(
    () =>
      JSON.stringify({
        companyName: formData.companyName,
        lokasiPemasangan: formData.lokasiPemasangan,
        jenisPenyalurPetir: formData.jenisPenyalurPetir,
        measuringTool: formData.measuringTool,
        groundingPoints: groundingPoints.map((g) => [g.pointName, g.resistanceValue]),
        badChecklist: Object.entries(checklistResults)
          .filter(([, v]) => v === 'TIDAK_BAIK')
          .map(([k]) => k)
          .sort(),
      }),
    [
      formData.companyName,
      formData.lokasiPemasangan,
      formData.jenisPenyalurPetir,
      formData.measuringTool,
      groundingPoints,
      checklistResults,
    ]
  );

  const isNarrativeStale = Boolean(
    narrativeSyncedSnapshot &&
      narrativeSyncedSnapshot !== currentNarrativeDataSnapshot &&
      (visualSummary || measurementSummary || conclusion || recommendations)
  );

  useEffect(() => {
    if (step === 3 && !visualSummary && !measurementSummary && !conclusion && !recommendations) {
      const def = buildDefaultNarratives();
      setVisualSummary(def.visualText);
      setMeasurementSummary(def.measText);
      setConclusion(def.concText);
      setRecommendations(def.recText);
      setNarrativeSyncedSnapshot(currentNarrativeDataSnapshot);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  const handleFieldChange = (fieldId: string, value: any) => {
    const formattedVal =
      typeof value === 'string' &&
      fieldId !== 'inspectionDate' &&
      fieldId !== 'reportDate' &&
      fieldId !== 'hasilUkurSigmat' &&
      fieldId !== 'luasPenampangHitung'
        ? formatTechnicalSymbolsLive(value)
        : value;

    setFormData((prev) => {
      const next = { ...prev, [fieldId]: formattedVal };
      if (fieldId === 'hasilUkurSigmat') {
        const trimmed = String(formattedVal ?? '').trim();
        const d = Number(trimmed);
        if (!trimmed) {
          next.luasPenampangHitung = '';
        } else if (!isNaN(d) && d > 0) {
          next.luasPenampangHitung = calculateCrossSectionFromSigmat(d);
        }
      }
      return next;
    });
  };

  const handleSetCategoryAllGood = (categoryId: string) => {
    const cat = config?.checklists.categories.find((c) => c.categoryId === categoryId);
    if (!cat) return;
    setChecklistResults((prev) => {
      const next = { ...prev };
      cat.components.forEach((comp) =>
        comp.items.forEach((item) => {
          next[item.itemId] = 'BAIK';
        })
      );
      return next;
    });
  };

  const handleSetAllCategoriesGood = () => {
    if (!config) return;
    setChecklistResults((prev) => {
      const next = { ...prev };
      config.checklists.categories.forEach((cat) =>
        cat.components.forEach((comp) =>
          comp.items.forEach((item) => {
            next[item.itemId] = 'BAIK';
          })
        )
      );
      return next;
    });
    showNotice('success', 'Seluruh item checklist disetel ke Baik (√).');
  };

  const checklistStats = useMemo(() => {
    let baik = 0;
    let tidakBaik = 0;
    let na = 0;
    config?.checklists.categories.forEach((cat) =>
      cat.components.forEach((comp) =>
        comp.items.forEach((it) => {
          const r = checklistResults[it.itemId] || 'BAIK';
          if (r === 'TIDAK_BAIK') tidakBaik++;
          else if (r === 'NA') na++;
          else baik++;
        })
      )
    );
    return { baik, tidakBaik, na, total: baik + tidakBaik + na };
  }, [config, checklistResults]);

  const sectionCompletion = useMemo(() => {
    const isFilled = (k: string) => {
      const v = String(formData[k] ?? '').trim();
      return v !== '' && v !== '-';
    };
    return {
      identitas: {
        filled: ['jenisAlat', 'jenisPenyalurPetir', 'bentukPenerima', 'merkType', 'tahunPemasangan', 'radiusPerlindungan'].filter(isFilled).length,
        total: 6,
      },
      dimensi: {
        filled: ['tinggiTiangPenerima', 'tinggiBangunan', 'jumlahAirTerminal', 'diameterTiangPenerima', 'jumlahBoxKontrol', 'jumlahElektrodaPembumian', 'jumlahDownConductor', 'jenisDownConductor'].filter(isFilled).length,
        total: 8,
      },
      konstruksi: {
        filled: ['luasBangunan', 'jenisKonstruksi', 'atapBangunan', 'dindingBangunan', 'lantaiBangunan', 'lokasiPemasangan'].filter(isFilled).length,
        total: 6,
      },
    };
  }, [formData]);

  // --- HELPER AMBIL DATAURL FOTO ---
  const resolvePhotoDataUrl = async (p: DocPhotoItemState): Promise<string> =>
    resolveDocPhotoDataUrl(p, apiBase);

  // --- AI VISION OCR ALAT UKUR ---
  const runOcrFromDataUrl = async (rawUrl: string) => {
    setOcrLoading(true);
    try {
      const compressed = await ImageCompressor.compress(rawUrl, 1024, 0.85);
      const res = await fetch(`${apiBase}/api/report?action=vision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'ocr_meter', imageDataUrl: compressed }),
      });
      const data = await parseApiJson(res);
      if (!res.ok || !data.success) throw new Error(data.error || 'Gagal membaca foto alat ukur.');

      const { resistanceValue, toolBrand } = data.data || {};
      const applied: string[] = [];
      if (resistanceValue !== undefined && resistanceValue !== null && String(resistanceValue).trim() !== '') {
        const valStr = String(resistanceValue).trim();
        const num = Number(valStr.replace(',', '.'));
        applied.push(`Tahanan ${valStr} Ω`);
        setGroundingPoints((prev) => {
          if (prev.length === 1 && !prev[0].resistanceValue.trim()) {
            return [{
              ...prev[0],
              resistanceValue: valStr,
              pointRemarks: !isNaN(num) ? (num <= 5.0 ? 'Memenuhi (≤ 5 Ω)' : 'Tidak Memenuhi (> 5 Ω)') : prev[0].pointRemarks,
            }];
          }
          return [
            ...prev,
            {
              pointName: `Titik ${prev.length + 1}`,
              resistanceValue: valStr,
              pointRemarks: !isNaN(num) ? (num <= 5.0 ? 'Memenuhi (≤ 5 Ω)' : 'Tidak Memenuhi (> 5 Ω)') : '',
            },
          ];
        });
      }
      if (toolBrand) {
        handleFieldChange('measuringTool', toolBrand);
        applied.push(`Alat: ${toolBrand}`);
      }
      setShowOcrModal(false);
      if (applied.length > 0) {
        showNotice('success', `AI OCR berhasil mengisi: ${applied.join(' • ')}`);
      } else {
        showNotice('info', 'Angka layar Earth Tester tidak terbaca jelas dari foto.');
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
      // Ikut tambahkan ke galeri foto laporan agar siap dipakai di dokumentasi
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
            caption: 'Pengukuran Tahanan Pembumian (Earth Tester)',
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

  // --- AI POLES NARASI (GEMINI) ---
  const handlePolishNarrativeWithAI = async () => {
    if (!config) return;
    setAiNarrativeLoading(true);
    try {
      const groundingListText = groundingPoints
        .filter((g) => g.resistanceValue.trim())
        .map((g) => `${g.pointName}: ${g.resistanceValue} Ω`)
        .join(', ');
      const badItems: string[] = [];
      config.checklists.categories.forEach((cat) =>
        cat.components.forEach((comp) =>
          comp.items.forEach((it) => {
            if (checklistResults[it.itemId] === 'TIDAK_BAIK') {
              badItems.push(`- ${it.description} (${checklistRemarks[it.itemId] || 'Tidak Baik'})`);
            }
          })
        )
      );

      const contextText = `DATA LAPORAN IPP:
- Perusahaan: ${formData.companyName}
- Lokasi: ${formData.lokasiPemasangan}
- Jenis Penyalur Petir: ${formData.jenisPenyalurPetir} (${formData.bentukPenerima})
- Alat Ukur: ${formData.measuringTool}
- Hasil Grounding: ${groundingListText || formData.tahananPembumian} (Status: ${groundingEval.pass ? 'MEMENUHI ≤ 5 Ω' : 'TIDAK MEMENUHI > 5 Ω'})
- Luas Penampang Down Conductor: ${formData.luasPenampangHitung} mm² (Sigmat: ${formData.hasilUkurSigmat || '-'} mm)
- Temuan Checklist Tidak Baik: ${badItems.length > 0 ? badItems.join('\n') : 'Tidak ada (Semua Baik)'}
- Draf Catatan Ahli saat ini:
  Visual: ${visualSummary}
  Pengukuran: ${measurementSummary}
  Kesimpulan: ${conclusion}
  Saran: ${recommendations}`;

      const res = await fetch(`${apiBase}/api/report?action=narrative`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelTier: 'pro',
          systemPrompt: `${config.aiPrompts.systemPrompt}\n\n${contextText}`,
          prompts: {
            executiveSummary: 'Poles narasi pemeriksaan dokumen & visual secara umum agar padat, objektif, dan formal.',
            findings: 'Ringkas temuan visual checklist bila ada.',
            testResults: 'Poles narasi hasil pengukuran tahanan pembumian beserta rujukan Permenaker 02/1989 Pasal 54.',
            recommendations: 'Poles poin saran dan rekomendasi K3.',
            conclusion: 'Poles kesimpulan akhir kelayakan K3 sesuai data status.',
          },
        }),
      });
      const data = await parseApiJson(res);
      if (!res.ok || !data.success) throw new Error(data.error || 'Gagal memoles narasi AI.');
      const d = data.data || {};
      if (d.executiveSummary) setVisualSummary(d.executiveSummary);
      if (d.testResultsNarrative) setMeasurementSummary(d.testResultsNarrative);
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
            tahananPembumian: formData.tahananPembumian,
            measuringTool: formData.measuringTool,
            lokasiPemasangan: formData.lokasiPemasangan,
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

  // --- PRE-FLIGHT QC KELENGKAPAN ---
  const missingFields = useMemo(() => {
    const keys: Array<{ key: string; label: string }> = [
      { key: 'companyName', label: 'Nama Perusahaan' },
      { key: 'companyAddress', label: 'Alamat Perusahaan' },
      { key: 'tinggiTiangPenerima', label: 'Tinggi Tiang Penerima' },
      { key: 'tinggiBangunan', label: 'Tinggi Bangunan' },
      { key: 'radiusPerlindungan', label: 'Radius Perlindungan' },
      { key: 'lokasiPemasangan', label: 'Lokasi Pemasangan' },
      { key: 'tahananPembumian', label: 'Nilai Tahanan Pembumian' },
    ];
    return keys.filter((k) => !String(formData[k.key] || '').trim());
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
            formData,
            groundingPoints,
            visualSummary,
            measurementSummary,
            conclusion,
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

  const buildIppDraftPayload = () => {
    const calcResult = FormulaEngine.calculate('IPP', formData);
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
    const cloudId =
      initialReportData?.cloudId ||
      `IPP_${selectedInspection?.id || 'instant'}_${Date.now().toString(36)}`;

    return {
      cloudId,
      inspectionId: selectedInspection?.id || '',
      reportNumber: reportNumber.trim(),
      inspectionTypeCode: 'IPP',
      configVersion: '2.0.0',
      lastStep: step,
      status: initialReportData?.status === 'completed' ? 'completed' : 'draft',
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
        groundingPoints: groundingPoints.map((g, idx) => ({
          no: idx + 1,
          pointName: g.pointName?.trim() || `Titik ${idx + 1}`,
          resistanceValue: g.resistanceValue?.trim() || '-',
          pointRemarks: g.pointRemarks?.trim() || '-',
        })),
      },
      checklistData: {
        configVersion: '2.0.0',
        checklistSections: checklistBuilt.checklistSections,
        continuityItems: checklistBuilt.continuityItems,
        components: checklistBuilt.componentsForDb,
        continuity: checklistBuilt.continuityItems,
        overallResult: groundingEval.pass ? 'LAIK' : 'PERLU_PERBAIKAN',
      },
      formulaResults: calcResult,
      aiNarrative: {
        sections: {
          visualSummary: visualSummary || '',
          measurementSummary: measurementSummary || '',
          conclusion: conclusion || '',
          recommendations: recommendations || '',
          executiveSummary: visualSummary || '',
          findingsNarrative: visualSummary || '',
          testResultsNarrative: measurementSummary || '',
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
  };

  const autoSaveSignature = useMemo(
    () =>
      JSON.stringify({
        step,
        reportNumber,
        selectedInspectorId,
        hasCompanySkp: companySkpImage.length,
        formData,
        groundingPoints,
        checklistResults,
        checklistRemarks,
        visualSummary,
        measurementSummary,
        conclusion,
        recommendations,
        photosMeta: photos.map((p) => `${p.id}:${p.selectionOrder}:${p.isJointPhoto}:${p.caption}`),
        bapMeta: bapAttachments.map((a) => `${a.id}:${a.pageNumber}`),
        extraMeta: extraAttachments.map((a) => `${a.id}:${a.pageNumber}`),
      }),
    [
      step,
      reportNumber,
      selectedInspectorId,
      companySkpImage.length,
      formData,
      groundingPoints,
      checklistResults,
      checklistRemarks,
      visualSummary,
      measurementSummary,
      conclusion,
      recommendations,
      photos,
      bapAttachments,
      extraAttachments,
    ]
  );

  const {
    savedReportId,
    syncSavedReportId,
    autoSaveStatus,
    lastSavedAt,
    saveNow,
  } = useReportAutoSave({
    typeCode: 'IPP',
    initialReportId: reportId,
    step,
    companyName: formData.companyName || '',
    changeSignature: autoSaveSignature,
    buildPayload: buildIppDraftPayload,
    disabled: exportingFormat !== null,
  });

  const historySignature = useMemo(() => {
    const { tahananPembumian: _tp, ...restForm } = formData;
    return JSON.stringify({
      reportNumber,
      formData: restForm,
      groundingPoints,
      checklistResults,
      checklistRemarks,
      visualSummary,
      measurementSummary,
      conclusion,
      recommendations,
      photoMeta: photos.map((p) => `${p.id}:${p.selectionOrder}:${p.isJointPhoto}:${p.caption}`),
    });
  }, [
    reportNumber,
    formData,
    groundingPoints,
    checklistResults,
    checklistRemarks,
    visualSummary,
    measurementSummary,
    conclusion,
    recommendations,
    photos,
  ]);

  const { canUndo, canRedo, undo, redo } = useReportHistory({
    signature: historySignature,
    disableShortcuts: showOcrModal,
    getSnapshot: () => ({
      reportNumber,
      formData,
      groundingPoints,
      checklistResults,
      checklistRemarks,
      editedRemarks,
      visualSummary,
      measurementSummary,
      conclusion,
      recommendations,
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
      setGroundingPoints(snap.groundingPoints);
      setChecklistResults(snap.checklistResults);
      setChecklistRemarks(snap.checklistRemarks);
      setEditedRemarks(snap.editedRemarks);
      setVisualSummary(snap.visualSummary);
      setMeasurementSummary(snap.measurementSummary);
      setConclusion(snap.conclusion);
      setRecommendations(snap.recommendations);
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

  // --- SIMPAN DRAF LOKAL MANUAL ---
  const handleSaveDraft = async () => {
    setDraftSaving(true);
    try {
      const id = await saveNow();
      if (id) {
        showNotice('success', `Draf laporan tersimpan (${new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}).`);
      }
    } catch (err: any) {
      showNotice('error', `Gagal menyimpan draf: ${err.message}`);
    } finally {
      setDraftSaving(false);
    }
  };

  // --- EXPORT WORD / PDF ---
  const handleExport = async (format: 'docx' | 'pdf') => {
    if (!reportNumber.trim()) {
      showNotice('error', 'Mohon isi Nomor Laporan terlebih dahulu di Langkah 1 (ketik manual atau tekan Format Cepat / Auto Nomor).');
      setStep(1);
      return;
    }

    setExportingFormat(format);
    setExportError(null);
    setExportResult(null);

    try {
      const calcResult = FormulaEngine.calculate('IPP', formData);

      // Siapkan checklistSections (A-E) & continuityItems
      const checklistSections: any[] = [];
      const continuityItems: any[] = [];
      const componentsForDb: any[] = [];

      config?.checklists.categories.forEach((cat) => {
        if (cat.categoryId === 'hubungan_antar_bagian') {
          cat.components.forEach((comp) => {
            comp.items.forEach((item, idx) => {
              const res = checklistResults[item.itemId] || 'BAIK';
              continuityItems.push({
                itemId: item.itemId,
                no: idx + 1,
                description: item.description,
                result: res,
                checkBaik: res === 'BAIK' ? '√' : '-',
                checkTidakBaik: res === 'TIDAK_BAIK' ? '√' : '-',
                remarks: checklistRemarks[item.itemId] || '',
              });
            });
          });
        } else {
          const [letterPart, ...titleParts] = cat.categoryName.split('. ');
          const sectionLetter = letterPart || '';
          const sectionTitle = titleParts.join('. ') || cat.categoryName;
          const items: any[] = [];
          cat.components.forEach((comp) => {
            comp.items.forEach((item, idx) => {
              const res = checklistResults[item.itemId] || 'BAIK';
              items.push({
                itemId: item.itemId,
                no: idx + 1,
                description: item.description,
                result: res,
                checkBaik: res === 'BAIK' ? '√' : '-',
                checkTidakBaik: res === 'TIDAK_BAIK' ? '√' : '-',
                remarks: checklistRemarks[item.itemId] || '',
              });
            });
            componentsForDb.push({
              componentId: comp.componentId,
              componentName: comp.componentName,
              category: cat.categoryName,
              items,
            });
          });
          checklistSections.push({ sectionLetter, sectionTitle, items });
        }
      });

      // Kompresi foto dokumentasi berurut (#1, #2, #3...) & foto bersama (resilient per foto)
      const gridSelected = getOrderedDocPhotos(photos);
      const compressedGrid: Array<{ sourceId: string; fileName?: string; caption: string; dataUrl: string }> = [];
      for (const p of gridSelected) {
        try {
          const rawUrl = await resolvePhotoDataUrl(p);
          if (rawUrl) {
            compressedGrid.push({
              sourceId: p.id,
              fileName: p.fileName,
              caption: p.caption || '',
              dataUrl: await ImageCompressor.compress(rawUrl, 900, 0.78),
            });
          }
        } catch (photoErr: any) {
          console.warn('[IppReportWizard] Lewati 1 foto bermasalah:', photoErr?.message);
        }
      }

      const jointItem = getJointDocPhoto(photos);
      let jointPhotoDataUrl = '';
      if (jointItem) {
        try {
          const rawJoint = await resolvePhotoDataUrl(jointItem);
          if (rawJoint) {
            jointPhotoDataUrl = await ImageCompressor.compress(rawJoint, 1200, 0.82);
          }
        } catch (jointErr: any) {
          console.warn('[IppReportWizard] Foto bersama gagal dimuat:', jointErr?.message);
        }
      }

      const cloudId =
        initialReportData?.cloudId ||
        `IPP_${selectedInspection?.id || 'manual'}_${Date.now().toString(36)}`;
      const nowIso = new Date().toISOString();

      const reportPayload = {
        cloudId,
        inspectionId: selectedInspection?.id || '',
        reportNumber: reportNumber.trim(),
        inspectionTypeCode: 'IPP',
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
          groundingPoints: groundingPoints.map((g, idx) => ({
            no: idx + 1,
            pointName: g.pointName?.trim() || `Titik ${idx + 1}`,
            resistanceValue: g.resistanceValue?.trim() || '-',
            pointRemarks: g.pointRemarks?.trim() || '-',
          })),
        },
        checklistData: {
          configVersion: '2.0.0',
          checklistSections,
          continuityItems,
          components: componentsForDb,
          continuity: continuityItems,
          overallResult: groundingEval.pass ? 'LAIK' : 'PERLU_PERBAIKAN',
        },
        formulaResults: calcResult,
        aiNarrative: {
          sections: {
            visualSummary: visualSummary || '',
            measurementSummary: measurementSummary || '',
            conclusion: conclusion || '',
            recommendations: recommendations || '',
            executiveSummary: visualSummary || '',
            findingsNarrative: visualSummary || '',
            testResultsNarrative: measurementSummary || '',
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

  // Checklist & Preview payload (reused 1:1 untuk Live Preview & Export Word/PDF)
  const checklistBuilt = useMemo(() => {
    const checklistSections: any[] = [];
    const continuityItems: any[] = [];
    const componentsForDb: any[] = [];

    config?.checklists.categories.forEach((cat) => {
      if (cat.categoryId === 'hubungan_antar_bagian') {
        cat.components.forEach((comp) => {
          comp.items.forEach((item, idx) => {
            const res = checklistResults[item.itemId] || 'BAIK';
            continuityItems.push({
              itemId: item.itemId,
              no: idx + 1,
              description: item.description,
              result: res,
              checkBaik: res === 'BAIK' ? '√' : '-',
              checkTidakBaik: res === 'TIDAK_BAIK' ? '√' : '-',
              remarks: checklistRemarks[item.itemId] || '',
            });
          });
        });
      } else {
        const [letterPart, ...titleParts] = cat.categoryName.split('. ');
        const sectionLetter = letterPart || '';
        const sectionTitle = titleParts.join('. ') || cat.categoryName;
        const items: any[] = [];
        cat.components.forEach((comp) => {
          comp.items.forEach((item, idx) => {
            const res = checklistResults[item.itemId] || 'BAIK';
            items.push({
              itemId: item.itemId,
              no: idx + 1,
              description: item.description,
              result: res,
              checkBaik: res === 'BAIK' ? '√' : '-',
              checkTidakBaik: res === 'TIDAK_BAIK' ? '√' : '-',
              remarks: checklistRemarks[item.itemId] || '',
            });
          });
          componentsForDb.push({
            componentId: comp.componentId,
            componentName: comp.componentName,
            category: cat.categoryName,
            items,
          });
        });
        checklistSections.push({ sectionLetter, sectionTitle, items });
      }
    });

    return { checklistSections, continuityItems, componentsForDb };
  }, [config, checklistResults, checklistRemarks]);

  const previewData = useMemo<ReportPreviewData>(() => {
    const def = buildDefaultNarratives();
    const vText = visualSummary || def.visualText;
    const mText = measurementSummary || def.measText;
    const cText = conclusion || def.concText;
    const rText = recommendations || def.recText;

    const jointItem = photos.find((p) => p.isJointPhoto);
    return {
      inspectionTypeCode: 'IPP',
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
        groundingPoints: groundingPoints.map((g, idx) => ({
          no: idx + 1,
          pointName: g.pointName?.trim() || `Titik ${idx + 1}`,
          resistanceValue: g.resistanceValue?.trim() || '-',
          pointRemarks: g.pointRemarks?.trim() || '-',
        })),
      },
      checklistSections: checklistBuilt.checklistSections,
      continuityItems: checklistBuilt.continuityItems,
      narratives: {
        visualSummary: vText,
        measurementSummary: mText,
        conclusion: cText,
        recommendations: rText,
        executiveSummary: vText,
        findingsNarrative: vText,
        testResultsNarrative: mText,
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
    reportNumber,
    selectedInspector,
    companySkpImage,
    groundingPoints,
    checklistBuilt,
    visualSummary,
    measurementSummary,
    conclusion,
    recommendations,
    photos,
    bapAttachments,
    extraAttachments,
  ]);

  const handleOfflineDocxDownload = async () => {
    setOfflineDocxLoading(true);
    setExportError(null);
    try {
      await saveNow();
      const { downloadOfflineReportDocx } = await import('../../utils/browserDocxRenderer');
      const fileName = await downloadOfflineReportDocx({
        typeCode: 'IPP',
        previewData,
        apiBase,
        fileName: `Laporan_IPP_${reportNumber.trim() || formData.companyName || 'Baru'}`,
      });
      showNotice('success', `Word (.docx) diunduh lokal: ${fileName}`);
    } catch (err: any) {
      setExportError(err?.message || 'Gagal membuat Word offline.');
    } finally {
      setOfflineDocxLoading(false);
    }
  };

  const handleSafeClose = async () => {
    if (autoSaveStatus === 'pending') {
      await saveNow();
    }
    clearActiveReportRecovery();
    onClose();
  };

  const stepStatus = useMemo(() => {
    const s1Done = Boolean(reportNumber.trim() && String(formData.companyName || '').trim() && String(formData.lokasiPemasangan || '').trim());
    const s2Done = groundingEval.hasValue;
    const s3Done = Boolean((visualSummary || measurementSummary) && (getOrderedDocPhotos(photos).length > 0 || photos.length === 0));
    return { 1: s1Done, 2: s2Done, 3: s3Done, 4: Boolean(exportResult) };
  }, [reportNumber, formData.companyName, formData.lokasiPemasangan, groundingEval.hasValue, visualSummary, measurementSummary, photos, exportResult]);

  const stickyHeaderNode = (
    <div>
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="px-2 py-0.5 rounded-md bg-amber-100 text-amber-800 text-[10px] font-extrabold shrink-0">
              IPP
            </span>
            {selectedInspection?.isInstant && (
              <span className="px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 text-[9.5px] font-extrabold shrink-0">
                ⚡ Instan
              </span>
            )}
            <h2 className="text-sm font-extrabold text-gray-900 truncate">
              {formData.companyName || 'Laporan Penyalur Petir'}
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
              disabled={draftSaving}
              title="Ketuk untuk simpan paksa ke draf lokal"
              className="text-left hover:underline disabled:opacity-70"
            >
              {draftSaving || autoSaveStatus === 'saving' || autoSaveStatus === 'pending' ? (
                <span className="text-[10px] font-bold text-amber-600">⏳ Menyimpan...</span>
              ) : autoSaveStatus === 'error' ? (
                <span className="text-[10px] font-bold text-red-600">⚠️ Gagal • Ketuk simpan</span>
              ) : lastSavedAt ? (
                <span className="text-[10px] font-bold text-emerald-700">☁️ Tersimpan • {lastSavedAt}</span>
              ) : (
                <span className="text-[10px] font-semibold text-gray-400">Auto-save aktif</span>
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
            disabled={draftSaving}
            title="Simpan draf sekarang"
            className="px-2 sm:px-2.5 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-[11px] font-bold hover:bg-emerald-100 disabled:opacity-50"
          >
            {draftSaving ? '⏳' : '💾'}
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
          { id: 2 as const, label: '2. Ukur & Cek' },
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

        {/* ================= STEP 1 ================= */}
        {step === 1 && (
          <div className="space-y-4">
            {/* Bar Auto-Fill Preset Cepat */}
            <div className="bg-emerald-50/60 border border-emerald-200 rounded-2xl p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-extrabold text-emerald-900">
                  ⚡ Auto-Fill Cepat Profil IPP:
                </span>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => handleApplyIppPreset('elektrostatis')}
                    className="px-2.5 py-1 rounded-lg bg-white hover:bg-emerald-100 border border-emerald-300 text-emerald-800 text-[10.5px] font-bold transition-all"
                  >
                    🏢 Gedung Elektrostatis
                  </button>
                  <button
                    type="button"
                    onClick={() => handleApplyIppPreset('konvensional')}
                    className="px-2.5 py-1 rounded-lg bg-white hover:bg-amber-50 border border-amber-300 text-amber-800 text-[10.5px] font-bold transition-all"
                  >
                    🏭 Pabrik Konvensional
                  </button>
                </div>
              </div>
            </div>

            {/* Nomor Laporan & Tanggal */}
            <div className="bg-white rounded-2xl border border-gray-200 p-4 space-y-3">
              <h3 className="text-xs font-extrabold text-gray-800 uppercase tracking-wider">
                Identitas Laporan & Ahli K3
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
                    placeholder="Contoh: 116 / ARP / IPP / XI / 2026"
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

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="relative">
                  <label className="block text-[11px] font-bold text-gray-600 mb-1">
                    Nama Perusahaan * <span className="text-[10px] font-normal text-emerald-600">(Auto-Fill PT &amp; Alamat)</span>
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
                            {c.lastIppReport && (
                              <span className="text-[9.5px] font-bold px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 shrink-0">
                                Ada IPP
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
                  <label className="block text-[11px] font-bold text-gray-600 mb-1">Alamat Perusahaan</label>
                  <input
                    type="text"
                    value={formData.companyAddress}
                    onChange={(e) => handleFieldChange('companyAddress', e.target.value)}
                    placeholder="Jl. ..."
                    className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                  />
                </div>
              </div>

              {/* Banner Auto-Fill 1-Klik dari Laporan IPP Terakhir PT Ini */}
              {matchedPrevIpp && (
                <div className="p-2.5 rounded-xl bg-blue-50 border border-blue-200 flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[11px] font-extrabold text-blue-900">
                      ✨ Ditemukan riwayat laporan IPP sebelumnya untuk perusahaan ini
                    </p>
                    <p className="text-[10px] text-blue-700 truncate">
                      No: {matchedPrevIpp.reportNumber || '-'} • Lokasi: {matchedPrevIpp.technicalData?.lokasiPemasangan || '-'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleApplyPreviousIppData(matchedPrevIpp)}
                    className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-bold shrink-0"
                  >
                    ⚡ Salin Data Teknis &amp; Konstruksi
                  </button>
                </div>
              )}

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

            {/* Kontrol Buka/Lipat Semua Bagian Data Umum */}
            <div className="flex items-center justify-between px-1">
              <span className="text-[11px] font-extrabold text-gray-600 uppercase tracking-wider">
                20 Data Umum &amp; Spesifikasi IPP
              </span>
              <button
                type="button"
                onClick={() => {
                  const allOpen = openSections.identitas && openSections.dimensi && openSections.konstruksi;
                  setOpenSections({ identitas: !allOpen, dimensi: !allOpen, konstruksi: !allOpen });
                }}
                className="text-[11px] font-bold text-emerald-700 hover:underline"
              >
                {openSections.identitas && openSections.dimensi && openSections.konstruksi
                  ? '▲ Lipat Semua'
                  : '▼ Buka Semua Bagian'}
              </button>
            </div>

            {/* Section 1: Identitas Penyalur Petir */}
            <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
              <button
                type="button"
                onClick={() => setOpenSections((s) => ({ ...s, identitas: !s.identitas }))}
                className="w-full px-4 py-3 flex items-center justify-between bg-gray-50 hover:bg-gray-100 text-left transition-colors"
              >
                <div className="flex items-center gap-2">
                  <span className="text-xs font-extrabold text-gray-800">
                    1. Identitas Penyalur Petir
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                      sectionCompletion.identitas.filled >= 4
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {sectionCompletion.identitas.filled}/{sectionCompletion.identitas.total}
                  </span>
                </div>
                <span className="text-xs text-gray-500">{openSections.identitas ? '▲' : '▼'}</span>
              </button>
              {openSections.identitas && (
                <div className="p-4 space-y-3">
                  <div>
                    <label className="block text-[11px] font-bold text-gray-600 mb-1">Jenis Alat</label>
                    <input
                      type="text"
                      value={formData.jenisAlat}
                      onChange={(e) => handleFieldChange('jenisAlat', e.target.value)}
                      className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-gray-600 mb-1">Jenis Penyalur Petir</label>
                    <div className="flex gap-2">
                      {['Elektrostatis', 'Konvensional'].map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          onClick={() => {
                            handleFieldChange('jenisPenyalurPetir', opt);
                            if (opt === 'Konvensional' && formData.bentukPenerima === 'Bulat Runcing') {
                              handleFieldChange('bentukPenerima', 'Runcing');
                            } else if (opt === 'Elektrostatis' && formData.bentukPenerima === 'Runcing') {
                              handleFieldChange('bentukPenerima', 'Bulat Runcing');
                            }
                          }}
                          className={`flex-1 py-2 rounded-xl text-xs font-bold border ${
                            formData.jenisPenyalurPetir === opt
                              ? 'bg-emerald-600 text-white border-emerald-600'
                              : 'bg-white text-gray-700 border-gray-200'
                          }`}
                        >
                          {opt}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-gray-600 mb-1">Bentuk Penerima</label>
                    <div className="flex flex-wrap gap-1.5 mb-1.5">
                      {['Bulat Runcing', 'Runcing', 'Multi-point', 'Splitzen Tembaga'].map((chip) => (
                        <button
                          key={chip}
                          type="button"
                          onClick={() => handleFieldChange('bentukPenerima', chip)}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border ${
                            formData.bentukPenerima === chip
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
                      value={formData.bentukPenerima}
                      onChange={(e) => handleFieldChange('bentukPenerima', e.target.value)}
                      className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">Merk / Type</label>
                      <div className="flex flex-wrap gap-1 mb-1">
                        {['Kurn R-85', 'Thomas', 'Viking', 'Prevectron'].map((chip) => (
                          <button
                            key={chip}
                            type="button"
                            onClick={() => handleFieldChange('merkType', chip)}
                            className="px-1.5 py-0.5 rounded bg-gray-100 hover:bg-emerald-100 text-[9.5px] font-bold text-gray-600"
                          >
                            {chip}
                          </button>
                        ))}
                      </div>
                      <input
                        type="text"
                        value={formData.merkType}
                        onChange={(e) => handleFieldChange('merkType', e.target.value)}
                        className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">Tahun Pemasangan</label>
                      <input
                        type="text"
                        value={formData.tahunPemasangan}
                        onChange={(e) => handleFieldChange('tahunPemasangan', e.target.value)}
                        className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-gray-600 mb-1">Radius Perlindungan</label>
                    <div className="flex flex-wrap gap-1.5 mb-1.5">
                      {['70 Meter', '85 Meter', '120 Meter', '150 Meter'].map((chip) => (
                        <button
                          key={chip}
                          type="button"
                          onClick={() => handleFieldChange('radiusPerlindungan', chip)}
                          className={`px-2 py-0.5 rounded-lg text-[10px] font-bold border ${
                            formData.radiusPerlindungan === chip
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
                      value={formData.radiusPerlindungan}
                      onChange={(e) => handleFieldChange('radiusPerlindungan', e.target.value)}
                      placeholder="Contoh: 70 Meter"
                      className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Section 2: Dimensi & Penghantar + Kalkulator Sigmat */}
            <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
              <button
                type="button"
                onClick={() => setOpenSections((s) => ({ ...s, dimensi: !s.dimensi }))}
                className="w-full px-4 py-3 flex items-center justify-between bg-gray-50 hover:bg-gray-100 text-left transition-colors"
              >
                <div className="flex items-center gap-2">
                  <span className="text-xs font-extrabold text-gray-800">
                    2. Dimensi, Penghantar &amp; Kalkulator Sigmat
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                      sectionCompletion.dimensi.filled === sectionCompletion.dimensi.total
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {sectionCompletion.dimensi.filled}/{sectionCompletion.dimensi.total}
                  </span>
                </div>
                <span className="text-xs text-gray-500">{openSections.dimensi ? '▲' : '▼'}</span>
              </button>
              {openSections.dimensi && (
                <div className="p-4 space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-bold text-gray-600">Tinggi Tiang Penerima</label>
                        <div className="flex gap-1">
                          {['± 3 meter', '± 5 meter', '± 6 meter'].map((p) => (
                            <button
                              key={p}
                              type="button"
                              onClick={() => handleFieldChange('tinggiTiangPenerima', p)}
                              className="px-1.5 py-0.5 rounded bg-gray-100 hover:bg-emerald-100 text-[9.5px] font-bold text-gray-600"
                            >
                              {p}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          title="Toggle simbol ± (plus-minus vertikal)"
                          onClick={() =>
                            handleFieldChange('tinggiTiangPenerima', togglePlusMinusPrefix(formData.tinggiTiangPenerima))
                          }
                          className={`px-2.5 py-2 rounded-xl border text-xs font-black shrink-0 ${
                            String(formData.tinggiTiangPenerima || '').startsWith('±')
                              ? 'bg-emerald-600 text-white border-emerald-600'
                              : 'bg-gray-100 text-gray-700 border-gray-200 hover:bg-emerald-50'
                          }`}
                        >
                          ±
                        </button>
                        <input
                          type="text"
                          value={formData.tinggiTiangPenerima}
                          onChange={(e) => handleFieldChange('tinggiTiangPenerima', e.target.value)}
                          placeholder="± 5 meter"
                          className="flex-1 min-w-0 px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">Tinggi Bangunan</label>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          title="Toggle simbol ± (plus-minus vertikal)"
                          onClick={() =>
                            handleFieldChange('tinggiBangunan', togglePlusMinusPrefix(formData.tinggiBangunan))
                          }
                          className={`px-2.5 py-2 rounded-xl border text-xs font-black shrink-0 ${
                            String(formData.tinggiBangunan || '').startsWith('±')
                              ? 'bg-emerald-600 text-white border-emerald-600'
                              : 'bg-gray-100 text-gray-700 border-gray-200 hover:bg-emerald-50'
                          }`}
                        >
                          ±
                        </button>
                        <input
                          type="text"
                          value={formData.tinggiBangunan}
                          onChange={(e) => handleFieldChange('tinggiBangunan', e.target.value)}
                          placeholder="± 25 Meter"
                          className="flex-1 min-w-0 px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">Jumlah Air Terminal</label>
                      <input
                        type="text"
                        value={formData.jumlahAirTerminal}
                        onChange={(e) => handleFieldChange('jumlahAirTerminal', e.target.value)}
                        className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-bold text-gray-600">Diameter Tiang Penerima</label>
                        <div className="flex gap-1">
                          {['1.5 Inch', '2 Inch', '2.5 Inch'].map((d) => (
                            <button
                              key={d}
                              type="button"
                              onClick={() => handleFieldChange('diameterTiangPenerima', d)}
                              className="px-1.5 py-0.5 rounded bg-gray-100 hover:bg-emerald-100 text-[9.5px] font-bold text-gray-600"
                            >
                              {d}
                            </button>
                          ))}
                        </div>
                      </div>
                      <input
                        type="text"
                        value={formData.diameterTiangPenerima}
                        onChange={(e) => handleFieldChange('diameterTiangPenerima', e.target.value)}
                        className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">Jumlah Box Kontrol</label>
                      <input
                        type="text"
                        value={formData.jumlahBoxKontrol}
                        onChange={(e) => handleFieldChange('jumlahBoxKontrol', e.target.value)}
                        className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">Jumlah Elektroda Bumi</label>
                      <input
                        type="text"
                        value={formData.jumlahElektrodaPembumian}
                        onChange={(e) => handleFieldChange('jumlahElektrodaPembumian', e.target.value)}
                        className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">Jumlah Penghantar Penurunan</label>
                      <input
                        type="text"
                        value={formData.jumlahDownConductor}
                        onChange={(e) => handleFieldChange('jumlahDownConductor', e.target.value)}
                        className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-bold text-gray-600">Jenis Penghantar Penurunan</label>
                        <div className="flex gap-1">
                          {['BC 50 mm²', 'BC 70 mm²', 'NYMHY 50 mm²'].map((c) => (
                            <button
                              key={c}
                              type="button"
                              onClick={() => handleFieldChange('jenisDownConductor', c)}
                              className="px-1.5 py-0.5 rounded bg-gray-100 hover:bg-emerald-100 text-[9.5px] font-bold text-gray-600"
                            >
                              {c}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          value={formData.jenisDownConductor}
                          onChange={(e) => handleFieldChange('jenisDownConductor', e.target.value)}
                          placeholder="BC 50 mm²"
                          className="flex-1 min-w-0 px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                        />
                        <button
                          type="button"
                          title="Tambahkan satuan mm²"
                          onClick={() =>
                            handleFieldChange('jenisDownConductor', appendUnitIfMissing(formData.jenisDownConductor, 'mm²'))
                          }
                          className="px-2.5 py-2 rounded-xl bg-gray-100 hover:bg-emerald-100 border border-gray-200 text-[11px] font-bold text-gray-700 shrink-0"
                        >
                          mm²
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Kalkulator Sigmat */}
                  <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-[11px] font-extrabold text-emerald-900">
                        Kalkulator Sigmat (A = ¼ × 3.14 × d²)
                      </p>
                      {Number(formData.luasPenampangHitung || 0) > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            const val = `BC ${formData.luasPenampangHitung} mm²`;
                            handleFieldChange('jenisDownConductor', val);
                            showNotice('info', `Jenis penghantar disinkronkan ke "${val}".`);
                          }}
                          className="text-[10px] font-bold text-emerald-800 bg-white border border-emerald-300 px-2 py-0.5 rounded-lg hover:bg-emerald-100"
                        >
                          ↗ Terapkan ke Jenis Penghantar
                        </button>
                      )}
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[10px] font-bold text-emerald-800 mb-1">
                          Diameter Sigmat (mm)
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          value={formData.hasilUkurSigmat}
                          onChange={(e) => handleFieldChange('hasilUkurSigmat', e.target.value)}
                          placeholder="8.24"
                          className="w-full px-3 py-2 text-xs bg-white border border-emerald-300 rounded-xl"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-bold text-emerald-800 mb-1">
                          Luas Penampang (mm²) — Editable
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          value={formData.luasPenampangHitung}
                          onChange={(e) => handleFieldChange('luasPenampangHitung', e.target.value)}
                          className="w-full px-3 py-2 text-xs font-bold bg-white border border-emerald-300 rounded-xl"
                        />
                      </div>
                    </div>
                    <p className="text-[10px] text-emerald-700">
                      Standar min. Permenaker 02/1989: 50 mm² — Status:{' '}
                      <strong>{Number(formData.luasPenampangHitung || 0) >= 50 ? 'MEMENUHI' : 'DI BAWAH 50 mm²'}</strong>
                    </p>
                  </div>
                </div>
              )}
            </div>

            {/* Section 3: Konstruksi & Lokasi Bangunan */}
            <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
              <button
                type="button"
                onClick={() => setOpenSections((s) => ({ ...s, konstruksi: !s.konstruksi }))}
                className="w-full px-4 py-3 flex items-center justify-between bg-gray-50 hover:bg-gray-100 text-left transition-colors"
              >
                <div className="flex items-center gap-2">
                  <span className="text-xs font-extrabold text-gray-800">
                    3. Konstruksi &amp; Lokasi Bangunan
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                      sectionCompletion.konstruksi.filled >= 5
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {sectionCompletion.konstruksi.filled}/{sectionCompletion.konstruksi.total}
                  </span>
                  {!String(formData.lokasiPemasangan || '').trim() && (
                    <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold">
                      Lokasi kosong
                    </span>
                  )}
                </div>
                <span className="text-xs text-gray-500">{openSections.konstruksi ? '▲' : '▼'}</span>
              </button>
              {openSections.konstruksi && (
                <div className="p-4 space-y-3">
                  <div>
                    <label className="block text-[11px] font-bold text-gray-600 mb-1">Luas Bangunan</label>
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        title="Toggle simbol ±"
                        onClick={() =>
                          handleFieldChange('luasBangunan', togglePlusMinusPrefix(formData.luasBangunan === '-' ? '' : formData.luasBangunan))
                        }
                        className="px-2.5 py-2 rounded-xl bg-gray-100 hover:bg-emerald-100 border border-gray-200 text-xs font-black text-gray-700 shrink-0"
                      >
                        ±
                      </button>
                      <input
                        type="text"
                        value={formData.luasBangunan}
                        onChange={(e) => handleFieldChange('luasBangunan', e.target.value)}
                        placeholder="- atau ± 2500 m²"
                        className="flex-1 min-w-0 px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                      <button
                        type="button"
                        title="Tambahkan satuan m²"
                        onClick={() =>
                          handleFieldChange('luasBangunan', appendUnitIfMissing(formData.luasBangunan === '-' ? '' : formData.luasBangunan, 'm²'))
                        }
                        className="px-2.5 py-2 rounded-xl bg-gray-100 hover:bg-emerald-100 border border-gray-200 text-[11px] font-bold text-gray-700 shrink-0"
                      >
                        m²
                      </button>
                    </div>
                  </div>

                  {[
                    { key: 'jenisKonstruksi', label: 'Jenis Konstruksi Bangunan', chips: ['Coran', 'Baja', 'Beton Bertulang'] },
                    { key: 'atapBangunan', label: 'Atap Bangunan', chips: ['Coran', 'Seng', 'Spandek', 'Genteng'] },
                    { key: 'dindingBangunan', label: 'Dinding Bangunan', chips: ['Tembokan', 'Beton', 'Seng', 'Kaca'] },
                    { key: 'lantaiBangunan', label: 'Lantai Bangunan', chips: ['Coran', 'Keramik', 'Epoxy'] },
                  ].map((item) => (
                    <div key={item.key}>
                      <label className="block text-[11px] font-bold text-gray-600 mb-1">{item.label}</label>
                      <div className="flex flex-wrap gap-1.5 mb-1">
                        {item.chips.map((c) => (
                          <button
                            key={c}
                            type="button"
                            onClick={() => handleFieldChange(item.key, c)}
                            className={`px-2 py-0.5 rounded-lg text-[10px] font-bold border ${
                              formData[item.key] === c
                                ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                : 'bg-gray-50 text-gray-600 border-gray-200'
                            }`}
                          >
                            {c}
                          </button>
                        ))}
                      </div>
                      <input
                        type="text"
                        value={formData[item.key]}
                        onChange={(e) => handleFieldChange(item.key, e.target.value)}
                        className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                      />
                    </div>
                  ))}

                  <div>
                    <label className="block text-[11px] font-bold text-gray-600 mb-1">Lokasi Pemasangan *</label>
                    <input
                      type="text"
                      value={formData.lokasiPemasangan}
                      onChange={(e) => handleFieldChange('lokasiPemasangan', e.target.value)}
                      placeholder="Rooftop Apartemen Tower A"
                      className={`w-full px-3 py-2 text-xs bg-gray-50 border rounded-xl ${
                        !String(formData.lokasiPemasangan || '').trim() ? 'border-amber-300' : 'border-gray-200'
                      }`}
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ================= STEP 2 ================= */}
        {step === 2 && (
          <div className="space-y-4">
            {/* Pengukuran Tahanan Pembumian */}
            <div className="bg-white rounded-2xl border border-gray-200 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-extrabold text-gray-800 uppercase tracking-wider">
                  Pengukuran Tahanan Pembumian
                </h3>
                <span
                  className={`px-2.5 py-1 rounded-full text-[11px] font-extrabold ${
                    !groundingEval.hasValue
                      ? 'bg-gray-100 text-gray-600'
                      : groundingEval.pass
                      ? 'bg-emerald-100 text-emerald-800'
                      : 'bg-red-100 text-red-700'
                  }`}
                >
                  {!groundingEval.hasValue
                    ? 'BELUM DIISI'
                    : groundingEval.pass
                    ? `MEMENUHI (${groundingEval.maxVal} Ω ≤ 5 Ω)`
                    : `TIDAK MEMENUHI (${groundingEval.maxVal} Ω > 5 Ω)`}
                </span>
              </div>

              <div className="flex flex-wrap items-end gap-2">
                <div className="flex-1 min-w-[200px]">
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[11px] font-bold text-gray-600">Alat Ukur</label>
                    <div className="flex gap-1">
                      {['Earth Tester Merk Kyoritsu 4105A', 'Fluke 1625', 'Hioki FT6031'].map((tool) => (
                        <button
                          key={tool}
                          type="button"
                          onClick={() => handleFieldChange('measuringTool', tool)}
                          className="px-1.5 py-0.5 rounded bg-gray-100 hover:bg-emerald-100 text-[9.5px] font-bold text-gray-600"
                        >
                          {tool.includes('Kyoritsu') ? 'Kyoritsu 4105A' : tool}
                        </button>
                      ))}
                    </div>
                  </div>
                  <input
                    type="text"
                    value={formData.measuringTool}
                    onChange={(e) => handleFieldChange('measuringTool', e.target.value)}
                    className="w-full px-3 py-2 text-xs bg-gray-50 border border-gray-200 rounded-xl"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setShowOcrModal(true)}
                  className="px-3 py-2 rounded-xl bg-indigo-50 border border-indigo-200 text-indigo-700 text-xs font-bold hover:bg-indigo-100 shrink-0"
                >
                  📷 Baca Foto Alat Ukur (AI OCR)
                </button>
              </div>

              <div className="space-y-2">
                {groundingPoints.map((pt, idx) => (
                  <div key={idx} className="grid grid-cols-12 gap-2 items-center bg-gray-50 p-2.5 rounded-xl border border-gray-200">
                    <div className="col-span-7 sm:col-span-4">
                      <input
                        type="text"
                        value={pt.pointName}
                        onChange={(e) => {
                          const val = e.target.value;
                          setGroundingPoints((prev) => prev.map((p, i) => (i === idx ? { ...p, pointName: val } : p)));
                        }}
                        placeholder="Titik 1"
                        className="w-full px-2.5 py-2 text-xs bg-white border border-gray-200 rounded-lg"
                      />
                    </div>
                    <div className="col-span-5 sm:col-span-3">
                      <input
                        type="text"
                        value={pt.resistanceValue}
                        onChange={(e) => {
                          const val = e.target.value;
                          const num = Number(val.replace(',', '.'));
                          setGroundingPoints((prev) =>
                            prev.map((p, i) =>
                              i === idx
                                ? {
                                    ...p,
                                    resistanceValue: val,
                                    pointRemarks: !isNaN(num) && val.trim() !== ''
                                      ? num <= 5.0
                                        ? 'Memenuhi (≤ 5 Ω)'
                                        : 'Tidak Memenuhi (> 5 Ω)'
                                      : p.pointRemarks,
                                  }
                                : p
                            )
                          );
                        }}
                        placeholder="1.39"
                        className="w-full px-2.5 py-2 text-xs font-bold bg-white border border-gray-200 rounded-lg"
                      />
                    </div>
                    <div className="col-span-10 sm:col-span-4">
                      <input
                        type="text"
                        value={pt.pointRemarks}
                        onChange={(e) => {
                          const val = formatTechnicalSymbolsLive(e.target.value);
                          setGroundingPoints((prev) => prev.map((p, i) => (i === idx ? { ...p, pointRemarks: val } : p)));
                        }}
                        placeholder="Keterangan"
                        className="w-full px-2.5 py-2 text-xs bg-white border border-gray-200 rounded-lg"
                      />
                    </div>
                    <div className="col-span-2 sm:col-span-1 flex justify-end">
                      {groundingPoints.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setGroundingPoints((prev) => prev.filter((_, i) => i !== idx))}
                          title="Hapus titik pengukuran"
                          aria-label="Hapus titik pengukuran"
                          className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-lg bg-red-50 text-red-600 hover:bg-red-100 text-xs font-bold"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  </div>
                ))}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <button
                    type="button"
                    onClick={() =>
                      setGroundingPoints((prev) => [
                        ...prev,
                        { pointName: `Titik ${prev.length + 1}`, resistanceValue: '', pointRemarks: 'Memenuhi (≤ 5 Ω)' },
                      ])
                    }
                    className="px-3 py-1.5 rounded-xl bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-bold hover:bg-emerald-100"
                  >
                    + Tambah Titik Pengukuran
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const cnt = groundingPoints.length;
                      handleFieldChange('jumlahElektrodaPembumian', `${cnt} buah`);
                      handleFieldChange('jumlahBoxKontrol', `${cnt} unit`);
                      showNotice('info', `Jumlah Elektroda (${cnt} buah) & Box Kontrol (${cnt} unit) disinkronkan.`);
                    }}
                    className="text-[11px] font-bold text-gray-600 hover:text-emerald-700 underline"
                  >
                    ↗ Sinkron {groundingPoints.length} Titik ke Jumlah Elektroda/Box
                  </button>
                </div>
              </div>
            </div>

            {/* Ringkasan & Filter Checklist A-E & Kontinuitas */}
            <div className="bg-white rounded-2xl border border-gray-200 p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs font-extrabold text-gray-800 uppercase">Checklist Fisik</span>
                  <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold">
                    ✓ Baik: {checklistStats.baik}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full border text-[10px] font-bold ${
                      checklistStats.tidakBaik > 0
                        ? 'bg-red-50 text-red-700 border-red-200'
                        : 'bg-gray-50 text-gray-500 border-gray-200'
                    }`}
                  >
                    ✕ Temuan: {checklistStats.tidakBaik}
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
                    ✓ Semua Kategori Baik
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      applyAutoMirror(true);
                      showNotice('info', 'Keterangan checklist disinkronkan dari Data Umum.');
                    }}
                    className="px-2.5 py-1 rounded-lg bg-gray-100 text-gray-700 text-[10.5px] font-bold hover:bg-gray-200"
                  >
                    ↻ Sinkron Data Umum
                  </button>
                </div>
              </div>
            </div>

            {config?.checklists.categories.map((cat) => {
              const allItems = cat.components.flatMap((comp) => comp.items);
              const visibleItems = checklistOnlyFaults
                ? allItems.filter((it) => checklistResults[it.itemId] === 'TIDAK_BAIK')
                : allItems;
              if (checklistOnlyFaults && visibleItems.length === 0) return null;
              const faultCount = allItems.filter((it) => checklistResults[it.itemId] === 'TIDAK_BAIK').length;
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
                      {faultCount > 0 && (
                        <span className="px-1.5 py-0.5 rounded-full bg-red-100 text-red-700 text-[9.5px] font-extrabold shrink-0">
                          {faultCount} temuan
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSetCategoryAllGood(cat.categoryId)}
                      className="px-2.5 py-1 rounded-lg bg-emerald-100 text-emerald-800 text-[10px] font-extrabold hover:bg-emerald-200 shrink-0"
                    >
                      ✓ Set Semua Baik
                    </button>
                  </div>
                  {!isCollapsed && (
                    <div className="divide-y divide-gray-100">
                      {visibleItems.map((item) => {
                        const val = checklistResults[item.itemId] || 'BAIK';
                        const isFault = val === 'TIDAK_BAIK';
                        const hasRemarkText = Boolean(checklistRemarks[item.itemId]);
                        const showRemarkInput = isFault || hasRemarkText || Boolean(expandedRemarks[item.itemId]);
                        return (
                          <div
                            key={item.itemId}
                            className={`p-3 space-y-2 transition-colors ${
                              isFault ? 'bg-red-50/40 border-l-4 border-l-red-500' : ''
                            }`}
                          >
                            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
                              <p className="text-xs font-semibold text-gray-800 leading-snug">
                                <span className="text-gray-400 font-mono mr-1.5">{item.itemId}</span>
                                {item.description}
                              </p>
                              <div className="grid grid-cols-3 sm:inline-flex gap-1.5 w-full sm:w-auto shrink-0">
                                {[
                                  { k: 'BAIK', label: '✓ Baik', cls: 'bg-emerald-600 text-white' },
                                  { k: 'TIDAK_BAIK', label: '✕ Temuan', cls: 'bg-red-600 text-white' },
                                  { k: 'NA', label: '— N/A', cls: 'bg-gray-600 text-white' },
                                ].map((btn) => (
                                  <button
                                    key={btn.k}
                                    type="button"
                                    onClick={() => {
                                      setChecklistResults((prev) => ({ ...prev, [item.itemId]: btn.k as any }));
                                      if (btn.k === 'TIDAK_BAIK') {
                                        setExpandedRemarks((prev) => ({ ...prev, [item.itemId]: true }));
                                        requestAnimationFrame(() => {
                                          document.getElementById(`remark-ipp-${item.itemId}`)?.focus();
                                        });
                                      }
                                    }}
                                    className={`px-2.5 py-1.5 rounded-lg text-[10.5px] font-bold border text-center transition-colors ${
                                      val === btn.k
                                        ? `${btn.cls} border-transparent`
                                        : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
                                    }`}
                                  >
                                    {btn.label}
                                  </button>
                                ))}
                              </div>
                            </div>
                            {showRemarkInput ? (
                              <input
                                id={`remark-ipp-${item.itemId}`}
                                type="text"
                                value={checklistRemarks[item.itemId] || ''}
                                onChange={(e) => {
                                  const v = formatTechnicalSymbolsLive(e.target.value);
                                  setEditedRemarks((prev) => ({ ...prev, [item.itemId]: true }));
                                  setChecklistRemarks((prev) => ({ ...prev, [item.itemId]: v }));
                                }}
                                placeholder={
                                  isFault
                                    ? 'Jelaskan temuan / perbaikan yang diperlukan...'
                                    : 'Keterangan tambahan (opsional)...'
                                }
                                className={`w-full px-2.5 py-1.5 text-[11px] rounded-lg border focus:outline-none ${
                                  isFault
                                    ? 'bg-white border-red-200 focus:border-red-400'
                                    : 'bg-gray-50 border-gray-200 focus:border-emerald-400'
                                }`}
                              />
                            ) : (
                              <div className="flex justify-end">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setExpandedRemarks((prev) => ({ ...prev, [item.itemId]: true }));
                                    requestAnimationFrame(() => {
                                      document.getElementById(`remark-ipp-${item.itemId}`)?.focus();
                                    });
                                  }}
                                  className="text-[10.5px] font-bold text-gray-400 hover:text-emerald-700 px-1.5 py-0.5 rounded"
                                >
                                  + Catatan
                                </button>
                              </div>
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

        {/* ================= STEP 3 ================= */}
        {step === 3 && (
          <div className="space-y-4">
            {isNarrativeStale && (
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-bold text-amber-900">
                  🔄 Data pengukuran / checklist baru saja diubah. Perbarui narasi agar angkanya tetap sinkron.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const def = buildDefaultNarratives();
                    setVisualSummary(def.visualText);
                    setMeasurementSummary(def.measText);
                    setConclusion(def.concText);
                    setRecommendations(def.recText);
                    setNarrativeSyncedSnapshot(currentNarrativeDataSnapshot);
                    showNotice('success', 'Narasi baku diperbarui sesuai data terbaru.');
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
                  Narasi Laporan (Bisa Edit Manual)
                </h3>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const def = buildDefaultNarratives();
                      setVisualSummary(def.visualText);
                      setMeasurementSummary(def.measText);
                      setConclusion(def.concText);
                      setRecommendations(def.recText);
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
                { label: 'Pemeriksaan Dokumen & Visual', val: visualSummary, set: setVisualSummary, rows: 3 },
                { label: 'Hasil Pengukuran Pembumian', val: measurementSummary, set: setMeasurementSummary, rows: 3 },
                { label: 'Kesimpulan Kelayakan K3', val: conclusion, set: setConclusion, rows: 3 },
                { label: 'Saran & Rekomendasi', val: recommendations, set: setRecommendations, rows: 4 },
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
              subtitle="Sertifikat alat ukur, surat tugas, denah, atau dokumen tambahan di halaman paling akhir laporan."
              emptyText="Belum ada lampiran tambahan akhir (sertifikat alat, surat tugas, denah, dll.)."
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

        {/* ================= STEP 4 ================= */}
        {step === 4 && (
          <div className="space-y-4">
            <div className="bg-white rounded-2xl border border-gray-200 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-extrabold text-gray-800 uppercase tracking-wider">
                  Ringkasan & Kelengkapan Laporan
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
                      <p className="font-bold">⚠️ Beberapa kolom Data Umum masih kosong:</p>
                      <p className="text-[11px]">{missingFields.map((m) => m.label).join(', ')}</p>
                      <button
                        type="button"
                        onClick={() => setStep(1)}
                        className="text-[11px] font-bold underline block"
                      >
                        Lengkapi di Langkah 1 →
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

              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="p-3 bg-gray-50 rounded-xl">
                  <p className="text-[10px] text-gray-500">Nomor Laporan</p>
                  <p className="font-bold text-gray-900">{reportNumber || '-'}</p>
                  <p className="text-[10px] text-gray-500 mt-0.5">
                    Periksa: {formatTanggalHuruf(formData.inspectionDate)} • Terbit: {formatTanggalHuruf(formData.reportDate)}
                  </p>
                </div>
                <div className="p-3 bg-gray-50 rounded-xl">
                  <p className="text-[10px] text-gray-500">Ahli K3 Pemeriksa</p>
                  <p className="font-bold text-gray-900">{selectedInspector?.name || '-'}</p>
                </div>
                <div className="p-3 bg-gray-50 rounded-xl">
                  <p className="text-[10px] text-gray-500">Tahanan Pembumian</p>
                  <p className={`font-bold ${groundingEval.pass ? 'text-emerald-700' : 'text-red-600'}`}>
                    {formData.tahananPembumian || '-'} Ω ({groundingEval.pass ? 'MEMENUHI' : 'TIDAK MEMENUHI'})
                  </p>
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
                    ✅ Laporan berhasil dibuat & disimpan di Google Drive!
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
                Baca Layar Earth Tester dengan AI Vision OCR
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
                ⏳ Membaca angka alat ukur dengan Gemini AI...
              </p>
            ) : (
              <div className="space-y-3">
                {/* Upload / Drag & Drop Langsung Foto Alat Ukur */}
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
                    📤 Upload atau Drag &amp; Drop Foto Layar Earth Tester
                  </p>
                  <p className="text-[10.5px] text-indigo-600 mt-0.5">
                    Otomatis dibaca AI &amp; ditambahkan ke galeri dokumentasi laporan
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
    </>
  );
}
