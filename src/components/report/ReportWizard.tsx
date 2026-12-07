// src/components/report/ReportWizard.tsx
import { useState, useEffect, useMemo, useCallback } from 'react';
import { db, SessionRepository } from '../../db/db';
import { pullInspectionsFromDrive } from '../../services/syncService';
import { getConfigByCode, mapObjectTypeToCode } from '../../report-configs/registry';
import { FormulaEngine } from '../../engines/FormulaEngine';
import { ValidationEngine } from '../../engines/ValidationEngine';
import { ImageCompressor } from '../../engines/ImageCompressor';
import { getApiBaseUrl } from '../../config';
import { registerBackInterceptor } from '../../utils/navigationGuard';
import { IppReportWizard } from './IppReportWizard';
import { IlReportWizard } from './IlReportWizard';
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
  buildPhotoSelectionMeta,
  getJointDocPhoto,
  getOrderedDocPhotos,
  initDocPhotos,
  resolveDocPhotoDataUrl,
  type DocPhotoItemState,
} from './DocumentationPhotoPicker';

interface ReportWizardProps {
  reportId: number | null; // null jika buat baru
  initialInstantType?: 'IPP' | 'IL' | null;
  onClose: () => void;
}

function formatRelativeUploadTime(ts?: number): string {
  if (!ts) return '';
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return 'Baru saja';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} mnt lalu`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} jam lalu`;
  const diffDays = Math.floor(diffSec / 86400);
  if (diffDays === 1) return 'Kemarin';
  if (diffDays < 7) return `${diffDays} hari lalu`;
  return new Date(ts).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
}

export function ReportWizard({ reportId, initialInstantType = null, onClose }: ReportWizardProps) {
  const [currentStep, setCurrentStep] = useState(() => (!reportId && initialInstantType ? 2 : 1));
  const [inspectionsList, setInspectionsList] = useState<any[]>([]);
  const [selectedInspection, setSelectedInspection] = useState<any>(() => {
    if (!reportId && initialInstantType) {
      const todayIso = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' });
      return {
        id: '',
        isInstant: true,
        clientName: '',
        objectType: initialInstantType === 'IPP' ? 'Penyalur Petir' : 'Listrik',
        tanggal_inspeksi: todayIso,
        unitData: {},
        photos: [],
      };
    }
    return null;
  });

  // Filter & Search state untuk Step 1 (Riwayat Unit Terupload)
  const [sourceSearch, setSourceSearch] = useState('');
  const [sourceTypeFilter, setSourceTypeFilter] = useState<'all' | 'IPP' | 'IL' | 'OTHER'>('all');
  const [sourceTimeFilter, setSourceTimeFilter] = useState<string>('all'); // 'all' | 'today' | '7d' | '30d' | 'YYYY'
  const [sourceStatusFilter, setSourceStatusFilter] = useState<'all' | 'synced' | 'draft'>('all');
  const [sourceOnlyWithPhotos, setSourceOnlyWithPhotos] = useState(false);
  const [sourceViewMode, setSourceViewMode] = useState<'recent' | 'byClient'>('recent');
  const [sourceVisibleLimit, setSourceVisibleLimit] = useState(15);
  const [openSourceClients, setOpenSourceClients] = useState<Set<string>>(new Set());
  const [pullingSources, setPullingSources] = useState(false);
  const [pullSourceNote, setPullSourceNote] = useState<string | null>(null);
  
  // Wizard State
  const [formData, setFormData] = useState<Record<string, any>>({
    companyName: '',
    companyAddress: '',
    inspectionDate: new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' }),
    reportDate: new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' }),
    
    // Default values for IL / IPP
    sumberTegangan: 'PLN',
    jumlahPhasa: '3 Phase',
    frekuensi: 50,
    jenisArus: 'AC',
    teganganKerja: 380,
    jenisProteksiUtama: 'MCCB',
    ratingProteksiUtama: 0,
    
    jenisPenyalurPetir: 'Konvensional',
    bentukPenerima: 'Runcing',
    jumlahAirTerminal: 1,
    tinggiTiangPenerima: 0,
    tinggiBangunan: 0,
    jumlahDownConductor: 1,
    jenisDownConductor: 'Kabel BC 50 mm²',
    ukuranDownConductor: 50,
    jumlahBoxKontrol: 1,
    jumlahElektrodaPembumian: 1
  });

  const [checklistResponses, setChecklistResponses] = useState<Record<string, 'BAIK' | 'KURANG' | 'TIDAK_ADA' | 'NA'>>({});
  const [checklistRemarks, setChecklistRemarks] = useState<Record<string, string>>({});
  
  const [calculations, setCalculations] = useState<any>(null);
  const [aiNarrative, setAiNarrative] = useState<any>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [selectedPhotos, setSelectedPhotos] = useState<DocPhotoItemState[]>([]);
  const [bapAttachments, setBapAttachments] = useState<AttachmentPageItem[]>([]);
  const [extraAttachments, setExtraAttachments] = useState<AttachmentPageItem[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);
  const [genStatus, setGenStatus] = useState<string>('');
  const [genLink, setGenLink] = useState<string>('');
  const [reportNum, setReportNum] = useState<string>('');
  const [errors, setErrors] = useState<string[]>([]);

  // Tipe inspeksi terdeteksi dari source
  const [typeCode, setTypeCode] = useState<string>(() => (!reportId && initialInstantType ? initialInstantType : 'IL'));
  const [loadedReportData, setLoadedReportData] = useState<any>(null);

  const isDelegatedToSpecialist =
    (typeCode === 'IPP' || typeCode === 'IL') && Boolean(selectedInspection) && currentStep >= 2;

  useEffect(() => {
    if (isDelegatedToSpecialist) return;
    const unregister = registerBackInterceptor(() => {
      if (currentStep > 1) {
        setCurrentStep(prev => prev - 1);
        return true;
      }
      if (confirm('Tutup wizard laporan? Data yang belum di-generate akan dibatalkan.')) {
        onClose();
      }
      return true;
    });
    return unregister;
  }, [currentStep, onClose, isDelegatedToSpecialist]);

  const loadSourceInspections = useCallback(async () => {
    const [synced, drafts] = await Promise.all([
      SessionRepository.getHistory(),
      SessionRepository.getDrafts(),
    ]);
    const merged = [...synced, ...drafts].sort(
      (a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0)
    );
    setInspectionsList(merged);
  }, []);

  const handlePullLatestSources = async () => {
    if (!navigator.onLine) {
      setPullSourceNote('Perangkat sedang offline.');
      return;
    }
    setPullingSources(true);
    setPullSourceNote(null);
    try {
      const res = await pullInspectionsFromDrive();
      await loadSourceInspections();
      setPullSourceNote(
        res.pulled > 0
          ? `✅ ${res.pulled} sesi inspeksi terbaru ditarik dari Google Drive.`
          : '✅ Daftar riwayat unit sudah paling baru.'
      );
    } catch (err: any) {
      setPullSourceNote(`⚠️ Gagal menarik data Drive: ${err?.message || 'error'}`);
    } finally {
      setPullingSources(false);
    }
  };

  const handleStartInstantReport = useCallback((code: 'IPP' | 'IL') => {
    const todayIso = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' });
    setLoadedReportData(null);
    setReportNum('');
    setCalculations(null);
    setAiNarrative(null);
    setBapAttachments([]);
    setExtraAttachments([]);
    setGenLink('');
    setGenStatus('');
    setErrors([]);
    setChecklistRemarks({});
    setTypeCode(code);
    setSelectedInspection({
      id: '',
      isInstant: true,
      clientName: '',
      objectType: code === 'IPP' ? 'Penyalur Petir' : 'Listrik',
      tanggal_inspeksi: todayIso,
      unitData: {},
      photos: [],
    });
    setSelectedPhotos([]);
    setCurrentStep(2);
  }, []);

  useEffect(() => {
    loadSourceInspections();
    if (reportId) {
      loadExistingReport(reportId);
    } else if (initialInstantType) {
      handleStartInstantReport(initialInstantType);
    }
  }, [reportId, initialInstantType, loadSourceInspections, handleStartInstantReport]);

  const loadExistingReport = async (id: number) => {
    try {
      const rep = await db.reports.get(id);
      if (rep) {
        setLoadedReportData(rep);
        setFormData({
          ...rep.generalData,
          ...rep.technicalData,
          ...rep.testingData?.measurements?.reduce((acc: any, curr: any) => {
            acc[curr.measurementId] = curr.value;
            return acc;
          }, {})
        });
        
        setTypeCode(rep.inspectionTypeCode);
        setReportNum(rep.reportNumber);
        
        // Checklist (komponen utama + continuity)
        const checkMap: Record<string, any> = {};
        const remarkMap: Record<string, string> = {};
        rep.checklistData?.components?.forEach((c: any) => {
          c.items?.forEach((item: any) => {
            checkMap[item.itemId] = item.result;
            remarkMap[item.itemId] = item.remarks || '';
          });
        });
        rep.checklistData?.continuity?.forEach((item: any) => {
          checkMap[item.itemId] = item.result;
          remarkMap[item.itemId] = item.remarks || '';
        });
        setChecklistResponses(checkMap);
        setChecklistRemarks(remarkMap);
        
        setCalculations(rep.formulaResults);
        setAiNarrative(rep.aiNarrative?.sections);
        setBapAttachments(mapInitialAttachments(rep.bapAttachments, 'bap'));
        setExtraAttachments(mapInitialAttachments(rep.extraAttachments, 'extra'));
        
        // Photos
        const sourceInsp = rep.inspectionId ? await SessionRepository.getById(rep.inspectionId) : null;
        if (sourceInsp) {
          setSelectedInspection(sourceInsp);
          setSelectedPhotos(initDocPhotos(sourceInsp.photos || [], rep));
        } else {
          // Fallback jika laporan di-sync dari cloud ke device baru yang belum memiliki sesi inspeksi lokal
          setSelectedInspection({
            id: rep.inspectionId || '',
            clientName: rep.generalData?.companyName || '',
            objectType: rep.inspectionTypeCode === 'IPP' ? 'Penyalur Petir' : 'Instalasi Listrik',
            unitData: rep.technicalData || {},
            photos: [],
          });
          setSelectedPhotos(initDocPhotos([], rep));
        }
        
        setCurrentStep(2); // langsung ke data umum jika edit
      }
    } catch (err) {
      console.error('Gagal memuat detail laporan:', err);
    }
  };

  const handleSelectInspection = (insp: any) => {
    setSelectedInspection(insp);
    const resolvedCode = mapObjectTypeToCode(insp.objectType);
    setTypeCode(resolvedCode);

    const todayIso = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' });
    const inspDate = insp.unitData?.tanggal_inspeksi || insp.tanggal_inspeksi || todayIso;

    // Reset state wizard agar tidak ada sisa laporan sebelumnya
    setReportNum('');
    setCalculations(null);
    setAiNarrative(null);
    setBapAttachments([]);
    setExtraAttachments([]);
    setGenLink('');
    setGenStatus('');
    setErrors([]);
    setChecklistRemarks({});

    // Prefill data dari config defaults & data inspeksi
    const nextConfig = getConfigByCode(resolvedCode);
    const configDefaults: Record<string, any> = {};
    nextConfig?.forms.forEach((f) => {
      if (f.defaultValue !== undefined) configDefaults[f.fieldId] = f.defaultValue;
    });

    setFormData({
      ...configDefaults,
      companyName: insp.clientName || '',
      companyAddress: insp.unitData?.alamatPerusahaan || insp.unitData?.lokasiUnit || '',
      inspectionDate: inspDate,
      reportDate: todayIso,
      ...insp.unitData,
    });

    // Reset checklist & photos
    if (nextConfig) {
      const initialCheck: Record<string, any> = {};
      nextConfig.checklists.categories.forEach(cat => {
        cat.components.forEach(comp => {
          comp.items.forEach(item => {
            initialCheck[item.itemId] = 'BAIK';
          });
        });
      });
      setChecklistResponses(initialCheck);
    }

    setSelectedPhotos(initDocPhotos(insp.photos || []));
    setCurrentStep(2);
  };

  const config = getConfigByCode(typeCode);

  const handleInputChange = (fieldId: string, value: any) => {
    setFormData(prev => ({ ...prev, [fieldId]: value }));
  };

  const handleChecklistResult = (itemId: string, result: 'BAIK' | 'KURANG' | 'TIDAK_ADA' | 'NA') => {
    setChecklistResponses(prev => ({ ...prev, [itemId]: result }));
  };

  const handleChecklistRemark = (itemId: string, remark: string) => {
    setChecklistRemarks(prev => ({ ...prev, [itemId]: remark }));
  };

  // Validasi & Hitung Formula di Step 5 -> 6
  const handleProceedToCalculations = () => {
    // 1. Jalankan Validation Engine
    const valResult = ValidationEngine.validate(typeCode, formData);
    if (!valResult.isValid) {
      setErrors(valResult.errors.map(e => e.errorMessage));
      return;
    }
    setErrors([]);

    // 2. Jalankan Formula Engine
    const calcResult = FormulaEngine.calculate(typeCode, formData);
    setCalculations(calcResult);
    setCurrentStep(6);
  };

  // Generate AI Narrative
  const generateNarrative = async () => {
    if (!config) return;
    setAiLoading(true);

    try {
      const apiBase = getApiBaseUrl();
      
      // Temukan temuan visual bermasalah
      const visualFaults: string[] = [];
      config.checklists.categories.forEach(cat => {
        cat.components.forEach(comp => {
          comp.items.forEach(item => {
            const res = checklistResponses[item.itemId];
            if (res === 'KURANG' || res === 'TIDAK_ADA') {
              visualFaults.push(`- ${item.description}: ${res === 'KURANG' ? 'Kurang Baik' : 'Tidak Ada'}. Catatan: ${checklistRemarks[item.itemId] || '-'}`);
            }
          });
        });
      });

      // Format template prompts dengan data riil
      const rawContext = config.aiPrompts.contextTemplate;
      const values: Record<string, any> = {
        companyName: formData.companyName,
        namaPanel: formData.namaPanel || formData.lokasiPemasangan || 'Unit Utama',
        teganganKerja: formData.teganganKerja || 380,
        jenisProteksiUtama: formData.jenisProteksiUtama || 'MCCB',
        ratingProteksiUtama: formData.ratingProteksiUtama || 0,
        bebanR: formData.bebanR || 0,
        bebanS: formData.bebanS || 0,
        bebanT: formData.bebanT || 0,
        avgBeban: calculations?.calculations?.find((c: any) => c.formulaId === 'arus_nominal')?.result || 0,
        unbalancePercent: calculations?.calculations?.find((c: any) => c.formulaId === 'keseimbangan_beban')?.result || 0,
        tahananPembumian: formData.tahananPembumian || formData.tahananPentanahan || 0,
        isolasiRN: formData.isolasiRN || 0,
        isolasiSN: formData.isolasiSN || 0,
        isolasiTN: formData.isolasiTN || 0,
        isolasiRG: formData.isolasiRG || 0,
        isolasiSG: formData.isolasiSG || 0,
        isolasiTG: formData.isolasiTG || 0,
        jenisPenyalurPetir: formData.jenisPenyalurPetir || 'Konvensional',
        lokasiPemasangan: formData.lokasiPemasangan || '',
        bentukPenerima: formData.bentukPenerima || 'Runcing',
        jumlahAirTerminal: formData.jumlahAirTerminal || 1,
        tinggiTiangPenangkal: formData.tinggiTiangPenerima || 0,
        tinggiBangunan: formData.tinggiBangunan || 0,
        jenisDownConductor: formData.jenisDownConductor || '',
        ukuranDownConductor: formData.ukuranDownConductor || 50,
        visualFaults: visualFaults.length > 0 ? visualFaults.join('\n') : 'Tidak ada temuan visual bermasalah.',
        overallSafetyStatus: calculations?.overallSafetyStatus || 'AMAN'
      };

      let systemPrompt = config.aiPrompts.systemPrompt;
      let populatedContext = rawContext;
      const sectionPrompts: Record<string, string> = {};

      // Replace placeholders
      Object.keys(values).forEach(key => {
        const regex = new RegExp(`{${key}}`, 'g');
        populatedContext = populatedContext.replace(regex, String(values[key]));
        systemPrompt = systemPrompt.replace(regex, String(values[key]));
        
        Object.keys(config.aiPrompts.sectionPrompts).forEach(secKey => {
          const rawSecPrompt = (config.aiPrompts.sectionPrompts as any)[secKey];
          sectionPrompts[secKey] = (sectionPrompts[secKey] || rawSecPrompt).replace(regex, String(values[key]));
        });
      });

      // Panggil API Vercel Serverless
      const response = await fetch(`${apiBase}/api/report?action=narrative`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemPrompt: `${systemPrompt}\n\nKonteks Data:\n${populatedContext}`,
          prompts: sectionPrompts
        })
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} dari Narrative Engine`);
      }

      const resData = await response.json();
      setAiNarrative(resData.data);
      setCurrentStep(7);
    } catch (err: any) {
      alert(`Gagal membuat narasi AI: ${err.message}`);
    } finally {
      setAiLoading(false);
    }
  };

  const handleSaveNarrative = (sectionKey: string, text: string) => {
    setAiNarrative((prev: any) => ({ ...prev, [sectionKey]: text }));
  };

  const skipToManualNarrative = () => {
    const safety = calculations?.overallSafetyStatus || 'AMAN';
    const company = formData.companyName || 'Perusahaan';
    const equipLabel = config?.meta?.name || typeCode || 'Instalasi K3';
    setAiNarrative({
      executiveSummary: `Pemeriksaan dan pengujian berkala K3 dilakukan pada tanggal ${formData.inspectionDate} untuk ${equipLabel} ${company} yang berlokasi di ${formData.companyAddress || '-'}.`,
      findingsNarrative: `Berdasarkan pemeriksaan visual secara detail, secara umum kondisi fisik peralatan terpasang dalam kondisi layak, namun ada beberapa temuan minor yang dicatat untuk perbaikan lebih lanjut.`,
      testResultsNarrative: `Hasil pengujian teknis lapangan menunjukkan bahwa semua parameter yang diukur berada dalam batas aman yang diperbolehkan undang-undang dengan status safety: ${safety}.`,
      recommendations: `1. Lakukan perawatan kebersihan secara berkala.\n2. Lakukan pengecekan rutin terminal/komponen dan pengencangan baut.\n3. Pertahankan sistem pengaman sesuai regulasi K3 yang berlaku.`,
      conclusion: `${equipLabel} pada ${company} dinyatakan MEMENUHI persyaratan keselamatan dan kesehatan kerja (K3) serta LAYAK untuk dioperasikan.`
    });
    setCurrentStep(7);
  };

  // Submit Final Generation
  const handleGenerateFinalReport = async () => {
    setIsGenerating(true);
    setGenStatus('Meminta nomor laporan antrean...');
    
    try {
      const apiBase = getApiBaseUrl();

      // 1. Validasi Nomor Laporan Manual
      const currentReportNum = reportNum;
      if (!currentReportNum) {
        throw new Error('Nomor Laporan wajib diisi secara manual pada tahap Data Umum.');
      }

      // 2. Rakit Payload Laporan Lengkap
      setGenStatus('Mempersiapkan data dan kompresi foto...');
      
      const orderedPhotos = getOrderedDocPhotos(selectedPhotos);
      const compressedPhotos: any[] = [];
      for (let i = 0; i < orderedPhotos.length; i++) {
        const p = orderedPhotos[i];
        try {
          const rawSrc = await resolveDocPhotoDataUrl(p, apiBase);
          const compressedUrl = rawSrc ? await ImageCompressor.compress(rawSrc, 1200, 0.75) : '';
          if (compressedUrl) {
            compressedPhotos.push({
              sourceId: p.id,
              dataUrl: compressedUrl,
              caption: p.caption || p.fileName || `Foto Dokumentasi #${i + 1}`,
              category: 'Dokumentasi Lapangan',
              orderIndex: i,
              isCompressed: true
            });
          }
        } catch {
          // Lewati foto rusak agar ekspor tetap berjalan
        }
      }
      const jointItem = getJointDocPhoto(selectedPhotos);
      let jointPhotoDataUrl = '';
      if (jointItem) {
        try {
          const jointRawSrc = await resolveDocPhotoDataUrl(jointItem, apiBase);
          jointPhotoDataUrl = jointRawSrc ? await ImageCompressor.compress(jointRawSrc, 1200, 0.82) : '';
        } catch {
          // ignore
        }
      }

      // Bangun struktur data checklist
      const components: any[] = [];
      const continuity: any[] = [];
      if (config) {
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
        let mainCatIdx = 0;
        config.checklists.categories.forEach((cat) => {
          if (cat.categoryId === 'hubungan_antar_bagian') {
            cat.components.forEach(comp => {
              const items = comp.items.map((item, itemIdx) => ({
                itemId: item.itemId,
                no: itemIdx + 1,
                description: item.description,
                standard: item.standard,
                result: checklistResponses[item.itemId] || 'BAIK',
                remarks: checklistRemarks[item.itemId] || ''
              }));
              continuity.push(...items);
            });
          } else {
            const catLetter = alphabet[mainCatIdx] || String(mainCatIdx + 1);
            mainCatIdx++;
            cat.components.forEach(comp => {
              const items = comp.items.map((item, itemIdx) => ({
                itemId: item.itemId,
                no: itemIdx + 1,
                description: item.description,
                standard: item.standard,
                result: checklistResponses[item.itemId] || 'BAIK',
                remarks: checklistRemarks[item.itemId] || ''
              }));
              components.push({
                componentId: comp.componentId,
                componentName: comp.componentName,
                category: cat.categoryName,
                categoryNo: catLetter,
                items
              });
            });
          }
        });
      }

      const groundingStr = String(formData.tahananPembumian || '0');
      const groundingPoints = groundingStr.split(',').map((val, idx) => ({
        no: idx + 1,
        value: val.trim()
      }));

      const reportPayload = {
        inspectionId: selectedInspection.id,
        reportNumber: currentReportNum,
        inspectionTypeCode: typeCode,
        configVersion: '1.0.0',
        status: 'generating',
        generalData: {
          companyName: formData.companyName,
          companyAddress: formData.companyAddress,
          inspectionDate: formData.inspectionDate,
          reportDate: formData.reportDate,
          inspectorCompany: 'PT. Aksara Riksa Perdana',
          inspectorName: localStorage.getItem('aksara_user_name') || '',
          inspectorCertNumber: ''
        },
        technicalData: {
          ...formData, // include all fields
          groundingPoints
        },
        checklistData: {
          configVersion: '1.0.0',
          components,
          continuity,
          overallResult: calculations?.overallSafetyStatus === 'AMAN' ? 'LAIK' : 'LAIK_BERSYARAT'
        },
        testingData: {
          measurements: config?.forms
            .filter(f => f.section === 'testing')
            .map(f => {
              const rawVal = String(formData[f.fieldId] || '').trim();
              const numVal = Number(rawVal.replace(',', '.'));
              return {
                measurementId: f.fieldId,
                parameter: f.label,
                value: !isNaN(numVal) && rawVal !== '' ? numVal : rawVal,
                unit: f.unit || '',
                result: 'MEMENUHI'
              };
            }) || [],
          instruments: [
            { name: 'Kyoritsu Leakage Clamp Meter', brand: 'Kyoritsu', model: '2433R' }
          ]
        },
        formulaResults: calculations,
        aiNarrative: {
          modelUsed: 'gemini-2.0-flash',
          generatedAt: new Date().toISOString(),
          promptVersion: '1.0.0',
          sections: aiNarrative
        },
        photoDocumentation: {
          photos: compressedPhotos,
          jointPhoto: jointPhotoDataUrl,
          ...buildPhotoSelectionMeta(selectedPhotos),
          compressionQuality: 75,
          maxDimension: 1200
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
        createdBy: localStorage.getItem('aksara_user_email') || 'system',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      // 3. Simpan draf ke local IndexedDB
      let localId: number;
      if (reportId) {
        await db.reports.put({ ...reportPayload, id: reportId });
        localId = reportId;
      } else {
        localId = await db.reports.add(reportPayload);
      }

      // 4. Kirim ke Serverless Generator
      setGenStatus('Mengirim ke Word Generator Server...');
      
      const genResponse = await fetch(`${apiBase}/api/report?action=generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reportId: localId, reportData: reportPayload })
      });

      const genData = await genResponse.json().catch(() => ({}));
      if (!genResponse.ok || !genData.success) {
        throw new Error(genData.error || `Kesalahan server saat membuat dokumen (HTTP ${genResponse.status}).`);
      }

      const targetDriveId = genData.pdfDriveFileId || genData.outputDriveFileId || '';
      if (targetDriveId) {
        setGenLink(`https://drive.google.com/file/d/${targetDriveId}/view`);
      }
      setGenStatus('Dokumen laporan selesai dibuat dan tersimpan di Google Drive.');

      await db.reports.update(localId, {
        cloudId: genData.cloudId || reportPayload.inspectionId,
        status: 'completed',
        docxDriveFileId: genData.outputDriveFileId || '',
        pdfDriveFileId: genData.pdfDriveFileId || '',
        driveFileId: targetDriveId,
      });

    } catch (err: any) {
      alert(`Gagal generate dokumen: ${err.message}`);
      setGenStatus(`Gagal: ${err.message}`);
    } finally {
      setIsGenerating(false);
    }
  };

  const genericPreviewData = useMemo<ReportPreviewData>(() => {
    const checklistSections: any[] = [];
    config?.checklists.categories.forEach((cat) => {
      const items: any[] = [];
      let no = 1;
      cat.components.forEach((comp) => {
        comp.items.forEach((it) => {
          items.push({
            no: no++,
            obyek: it.description,
            description: it.description,
            hasil: checklistResponses[it.itemId] || 'BAIK',
            result: checklistResponses[it.itemId] || 'BAIK',
            nilaiRujukan: it.standard || '-',
            standard: it.standard || '-',
            remarks: checklistRemarks[it.itemId] || '',
          });
        });
      });
      checklistSections.push({
        sectionTitle: cat.categoryName,
        categoryName: cat.categoryName,
        items,
      });
    });

    return {
      inspectionTypeCode: typeCode || 'K3',
      reportNumber: reportNum || '',
      generalData: {
        companyName: formData.companyName || '',
        companyAddress: formData.companyAddress || '',
        inspectionDate: formData.inspectionDate || '',
        reportDate: formData.reportDate || '',
        inspectorCompany: 'PT. AKSARA RIKSA PERDANA',
        inspectorName: '',
        inspectorField: 'Ahli Keselamatan dan Kesehatan Kerja',
        inspectorCertNumber: '',
      },
      technicalData: { ...formData },
      checklistSections,
      calculations,
      narratives: aiNarrative || {},
      gridPhotos: getOrderedDocPhotos(selectedPhotos).map((p) => ({
        id: p.id,
        caption: p.caption || p.fileName || '',
        dataUrl: p.dataUrl,
        driveFileId: p.driveFileId,
      })),
      jointPhoto: (() => {
        const j = getJointDocPhoto(selectedPhotos);
        return j
          ? {
              id: j.id,
              caption: j.caption || j.fileName || 'Foto Bersama Pihak Perusahaan',
              dataUrl: j.dataUrl,
              driveFileId: j.driveFileId,
            }
          : null;
      })(),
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
    typeCode,
    reportNum,
    formData,
    config,
    checklistResponses,
    checklistRemarks,
    calculations,
    aiNarrative,
    selectedPhotos,
    bapAttachments,
    extraAttachments,
  ]);

  // --- FILTER & SEARCH UNTUK STEP 1 (RIWAYAT UNIT TERUPLOAD) ---
  // WAJIB berada di atas semua conditional return agar urutan React Hooks selalu konsisten!
  const sourceAvailableYears = useMemo(() => {
    const yrs = new Set<string>();
    inspectionsList.forEach((insp) => {
      const ts = insp.updatedAt || insp.createdAt;
      if (ts) yrs.add(String(new Date(ts).getFullYear()));
      const tgl = String(insp.unitData?.tanggal_inspeksi || '');
      const ym = tgl.match(/^(\d{4})/);
      if (ym) yrs.add(ym[1]);
    });
    return Array.from(yrs).sort((a, b) => b.localeCompare(a));
  }, [inspectionsList]);

  const sourceTypeCounts = useMemo(() => {
    let ipp = 0;
    let il = 0;
    let other = 0;
    inspectionsList.forEach((insp) => {
      const code = mapObjectTypeToCode(String(insp.objectType || ''));
      if (code === 'IPP') ipp++;
      else if (code === 'IL') il++;
      else other++;
    });
    return { all: inspectionsList.length, ipp, il, other };
  }, [inspectionsList]);

  const filteredInspections = useMemo(() => {
    const q = sourceSearch.toLowerCase().trim();
    const now = Date.now();
    const todayStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' });

    return inspectionsList.filter((insp) => {
      const code = mapObjectTypeToCode(String(insp.objectType || ''));
      if (sourceTypeFilter === 'IPP' && code !== 'IPP') return false;
      if (sourceTypeFilter === 'IL' && code !== 'IL') return false;
      if (sourceTypeFilter === 'OTHER' && (code === 'IPP' || code === 'IL')) return false;

      if (sourceStatusFilter !== 'all' && insp.status !== sourceStatusFilter) return false;

      const photoCount = Math.max(insp.photos?.length || 0, insp.drivePhotoIds?.length || 0, insp.photosUploaded || 0);
      if (sourceOnlyWithPhotos && photoCount === 0) return false;

      const ts = Number(insp.updatedAt || insp.createdAt || 0);
      if (sourceTimeFilter === 'today') {
        const itemDay = ts ? new Date(ts).toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' }) : '';
        if (itemDay !== todayStr) return false;
      } else if (sourceTimeFilter === '7d') {
        if (!ts || now - ts > 7 * 86400 * 1000) return false;
      } else if (sourceTimeFilter === '30d') {
        if (!ts || now - ts > 30 * 86400 * 1000) return false;
      } else if (sourceTimeFilter !== 'all') {
        const yr = ts ? String(new Date(ts).getFullYear()) : '';
        const tglYr = String(insp.unitData?.tanggal_inspeksi || '').slice(0, 4);
        if (yr !== sourceTimeFilter && tglYr !== sourceTimeFilter) return false;
      }

      if (q) {
        const u = insp.unitData || {};
        const hay = [
          insp.clientName,
          insp.objectType,
          code,
          u.namaUnit,
          u.lokasiUnit,
          u.lokasiPemasangan,
          u.lokasiPanel,
          u.nomorSeri,
          u.nomorUnit,
          u.merekModel,
          u.merkType,
          u.tanggal_inspeksi,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    inspectionsList,
    sourceSearch,
    sourceTypeFilter,
    sourceTimeFilter,
    sourceStatusFilter,
    sourceOnlyWithPhotos,
  ]);

  const groupedSourcesByClient = useMemo(() => {
    const map = new Map<string, any[]>();
    filteredInspections.forEach((insp) => {
      const client = String(insp.clientName || 'Klien Tanpa Nama').trim();
      if (!map.has(client)) map.set(client, []);
      map.get(client)!.push(insp);
    });
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [filteredInspections]);

  if (typeCode === 'IPP' && selectedInspection && currentStep >= 2) {
    return (
      <IppReportWizard
        key={`IPP_${selectedInspection?.id || 'none'}_${reportId || 'new'}`}
        selectedInspection={selectedInspection}
        reportId={reportId}
        initialReportData={loadedReportData}
        onChangeSource={() => setCurrentStep(1)}
        onClose={onClose}
      />
    );
  }

  if (typeCode === 'IL' && selectedInspection && currentStep >= 2) {
    return (
      <IlReportWizard
        key={`IL_${selectedInspection?.id || 'none'}_${reportId || 'new'}`}
        selectedInspection={selectedInspection}
        reportId={reportId}
        initialReportData={loadedReportData}
        onChangeSource={() => setCurrentStep(1)}
        onClose={onClose}
      />
    );
  }

  const genericHeaderNode = (
    <div className="flex items-center justify-between gap-2">
      <div className="flex items-center gap-3 min-w-0">
        <button onClick={onClose} className="text-gray-500 hover:text-gray-700 font-bold text-xs">
          ❌ Batal
        </button>
        <span className="h-4 w-[1px] bg-gray-200" />
        <span className="text-xs font-bold text-gray-700 truncate">
          Step {currentStep} / 9:{' '}
          {currentStep === 2
            ? 'Data Umum'
            : currentStep === 3
            ? 'Data Teknis'
            : currentStep === 4
            ? 'Visual Checklist'
            : currentStep === 5
            ? 'Data Pengujian'
            : currentStep === 6
            ? 'Hasil Formula'
            : currentStep === 7
            ? 'AI Narrative'
            : currentStep === 8
            ? 'Foto & Lampiran'
            : 'Review & Generate'}
        </span>
      </div>
    </div>
  );

  const renderGenericFooter = (navCtx: ReportWorkspaceBottomNavContext) =>
    !isGenerating && !genLink ? (
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setCurrentStep((prev) => prev - 1)}
          className="text-xs font-bold text-gray-600 border border-gray-200 bg-white px-3.5 py-2.5 rounded-xl hover:bg-gray-50"
        >
          ← Kembali
        </button>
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
        {currentStep === 5 ? (
          <button
            type="button"
            onClick={handleProceedToCalculations}
            className="text-xs font-bold text-white bg-emerald-600 px-4 py-2.5 rounded-xl hover:bg-emerald-700"
          >
            Uji &amp; Hitung K3 →
          </button>
        ) : currentStep === 6 ? (
          <div className="flex gap-1.5">
            <button
              type="button"
              onClick={skipToManualNarrative}
              className="text-xs font-bold text-gray-700 border border-gray-200 bg-white px-3 py-2 rounded-xl"
            >
              Manual
            </button>
            <button
              type="button"
              onClick={generateNarrative}
              className="text-xs font-bold text-white bg-emerald-600 px-3.5 py-2 rounded-xl"
            >
              AI →
            </button>
          </div>
        ) : currentStep < 9 ? (
          <button
            type="button"
            onClick={() => setCurrentStep((prev) => prev + 1)}
            className="text-xs font-bold text-white bg-emerald-600 px-4 py-2.5 rounded-xl hover:bg-emerald-700"
          >
            Lanjut →
          </button>
        ) : (
          <span />
        )}
      </div>
    ) : null;

  const hasSourceFilters =
    sourceSearch.trim() !== '' ||
    sourceTypeFilter !== 'all' ||
    sourceTimeFilter !== 'all' ||
    sourceStatusFilter !== 'all' ||
    sourceOnlyWithPhotos;

  const resetSourceFilters = () => {
    setSourceSearch('');
    setSourceTypeFilter('all');
    setSourceTimeFilter('all');
    setSourceStatusFilter('all');
    setSourceOnlyWithPhotos(false);
    setSourceVisibleLimit(15);
  };

  if (currentStep === 1) {
    const pagedSources = filteredInspections.slice(0, sourceVisibleLimit);

    const renderSourceCard = (insp: any) => {
      const resolvedCode = mapObjectTypeToCode(String(insp.objectType || ''));
      const ts = Number(insp.updatedAt || insp.createdAt || 0);
      const relTime = formatRelativeUploadTime(ts);
      const photoCount = Math.max(
        insp.photos?.length || 0,
        insp.drivePhotoIds?.length || 0,
        insp.photosUploaded || 0
      );
      const unitLabel = insp.unitData?.namaUnit || insp.unitData?.lokasiPemasangan || insp.unitData?.lokasiPanel || '';
      const lokasi = insp.unitData?.lokasiUnit || insp.unitData?.lokasiPemasangan || '';
      const tglInspeksi = insp.unitData?.tanggal_inspeksi || '';

      return (
        <button
          key={insp.id}
          type="button"
          onClick={() => handleSelectInspection(insp)}
          className="w-full text-left border border-gray-200 p-3.5 rounded-xl hover:border-emerald-500 hover:bg-emerald-50/20 flex items-center justify-between gap-3 transition-all bg-white"
        >
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`px-1.5 py-0.5 rounded text-[10px] font-extrabold border ${
                  resolvedCode === 'IPP'
                    ? 'bg-amber-50 text-amber-800 border-amber-200'
                    : resolvedCode === 'IL'
                    ? 'bg-blue-50 text-blue-800 border-blue-200'
                    : 'bg-gray-100 text-gray-700 border-gray-200'
                }`}
              >
                {resolvedCode === 'IPP' ? '🌩️ IPP' : resolvedCode === 'IL' ? '⚡ IL' : insp.objectType}
              </span>
              <span
                className={`px-1.5 py-0.5 rounded text-[9.5px] font-bold ${
                  insp.status === 'synced'
                    ? 'bg-emerald-50 text-emerald-700'
                    : 'bg-amber-50 text-amber-700'
                }`}
              >
                {insp.status === 'synced' ? '☁️ Synced' : '📝 Draft Lokal'}
              </span>
              <span
                className={`px-1.5 py-0.5 rounded text-[9.5px] font-bold ${
                  photoCount > 0 ? 'bg-slate-100 text-slate-700' : 'bg-gray-50 text-gray-400'
                }`}
              >
                📷 {photoCount} foto
              </span>
              {relTime && (
                <span className="text-[10px] text-gray-400 font-semibold ml-auto">
                  🕐 {relTime}
                </span>
              )}
            </div>
            <p className="text-xs font-extrabold text-gray-900 truncate">
              {insp.clientName || 'Klien Tanpa Nama'}
            </p>
            <p className="text-[11px] text-gray-500 font-medium truncate">
              {[unitLabel, lokasi && lokasi !== unitLabel ? `📍 ${lokasi}` : '', tglInspeksi ? `📅 ${tglInspeksi}` : '']
                .filter(Boolean)
                .join(' • ') || `Tipe: ${insp.objectType}`}
            </p>
          </div>
          <span className="text-xs font-extrabold text-emerald-600 shrink-0 px-2.5 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200">
            Pilih →
          </span>
        </button>
      );
    };

    return (
      <div
        className="p-3 sm:p-0 min-h-screen sm:min-h-0"
        style={{ paddingTop: 'max(12px, env(safe-area-inset-top, 0px))' }}
      >
      <div className="bg-white text-gray-900 rounded-2xl border border-gray-200 shadow-sm max-w-4xl mx-auto overflow-hidden">
        <div className="bg-gray-50 border-b border-gray-100 px-4 py-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-3 min-w-0">
            <button onClick={onClose} className="text-gray-500 hover:text-gray-800 font-extrabold text-xs shrink-0">
              ← Kembali
            </button>
            <span className="h-4 w-[1px] bg-gray-200" />
            <span className="text-xs font-extrabold text-gray-800 truncate">Mulai Laporan Riksa Uji K3</span>
          </div>
          <button
            type="button"
            onClick={handlePullLatestSources}
            disabled={pullingSources}
            className="px-2.5 py-1.5 rounded-lg bg-white border border-gray-200 hover:border-emerald-400 text-[11px] font-bold text-gray-700 disabled:opacity-50 shrink-0"
          >
            {pullingSources ? '⏳ Menarik...' : '🔄 Tarik Terbaru'}
          </button>
        </div>

        <div className="p-4 sm:p-5 space-y-5 max-h-[82vh] overflow-y-auto">
          {/* JALUR A: BUAT LAPORAN INSTAN (BARU DARI NOL TANPA PERLU INPUT UNIT / SYNC) */}
          <div className="rounded-2xl border-2 border-emerald-200 bg-gradient-to-br from-emerald-50/80 via-white to-teal-50/50 p-4 space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded-full bg-emerald-600 text-white text-[10px] font-black uppercase tracking-wider">
                    ⚡ Instan
                  </span>
                  <h3 className="text-sm font-black text-gray-900">
                    Buat Laporan Baru dari Nol (Tanpa Data Unit / Sync)
                  </h3>
                </div>
                <p className="text-[11px] text-gray-600 mt-1 leading-relaxed">
                  Belum pernah input unit di aplikasi? Langsung buat laporan resmi di sini — Anda bisa langsung isi data (dengan auto-fill PT) dan <strong>Drag &amp; Drop foto</strong> di tahap Narasi &amp; Foto.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => handleStartInstantReport('IPP')}
                className="group p-3.5 rounded-xl bg-white border border-amber-200 hover:border-amber-500 hover:shadow-md transition-all text-left flex items-center gap-3 active:scale-[0.99]"
              >
                <div className="w-11 h-11 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center text-xl shrink-0">
                  🌩️
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-black text-gray-900 group-hover:text-amber-800">
                    Penyalur Petir (IPP) Baru
                  </p>
                  <p className="text-[10.5px] text-gray-500 mt-0.5">
                    Permenaker 02/1989 • Kalkulator Sigmat &amp; Grounding
                  </p>
                </div>
                <span className="text-amber-600 font-black text-sm shrink-0">→</span>
              </button>

              <button
                type="button"
                onClick={() => handleStartInstantReport('IL')}
                className="group p-3.5 rounded-xl bg-white border border-blue-200 hover:border-blue-500 hover:shadow-md transition-all text-left flex items-center gap-3 active:scale-[0.99]"
              >
                <div className="w-11 h-11 rounded-xl bg-blue-100 text-blue-700 flex items-center justify-center text-xl shrink-0">
                  ⚡
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-black text-gray-900 group-hover:text-blue-800">
                    Instalasi Listrik (IL) Baru
                  </p>
                  <p className="text-[10.5px] text-gray-500 mt-0.5">
                    PUIL 2011 • Analisis In, KHA, CB &amp; Unbalance RST
                  </p>
                </div>
                <span className="text-blue-600 font-black text-sm shrink-0">→</span>
              </button>
            </div>
          </div>

          {/* PEMISAH */}
          <div className="flex items-center gap-3">
            <div className="flex-1 h-px bg-gray-200" />
            <span className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest">
              Atau Ambil dari Riwayat Unit Terupload
            </span>
            <div className="flex-1 h-px bg-gray-200" />
          </div>

          {pullSourceNote && (
            <div className="px-3 py-2 rounded-xl bg-emerald-50 border border-emerald-200 text-[11px] font-bold text-emerald-800">
              {pullSourceNote}
            </div>
          )}

          {/* JALUR B: SEARCH & FILTER RIWAYAT UNIT TERUPLOAD */}
          <div className="space-y-3">
            {/* Search Box */}
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">🔍</span>
              <input
                type="text"
                value={sourceSearch}
                onChange={(e) => {
                  setSourceSearch(e.target.value);
                  setSourceVisibleLimit(15);
                }}
                placeholder="Cari nama PT, nama unit, lokasi, nomor seri, merek, atau tanggal..."
                className="w-full pl-9 pr-8 py-2.5 text-xs bg-gray-50 text-gray-900 border border-gray-200 rounded-xl focus:outline-none focus:border-emerald-500 focus:bg-white"
              />
              {sourceSearch && (
                <button
                  type="button"
                  onClick={() => setSourceSearch('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700 text-xs font-bold px-1"
                >
                  ✕
                </button>
              )}
            </div>

            {/* Filter Chips Tipe Alat */}
            <div className="flex flex-wrap items-center gap-1.5">
              {[
                { key: 'all', label: `Semua (${sourceTypeCounts.all})` },
                { key: 'IPP', label: `🌩️ Penyalur Petir (${sourceTypeCounts.ipp})` },
                { key: 'IL', label: `⚡ Listrik (${sourceTypeCounts.il})` },
                ...(sourceTypeCounts.other > 0 ? [{ key: 'OTHER', label: `Lainnya (${sourceTypeCounts.other})` }] : []),
              ].map((chip) => (
                <button
                  key={chip.key}
                  type="button"
                  onClick={() => {
                    setSourceTypeFilter(chip.key as any);
                    setSourceVisibleLimit(15);
                  }}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-all ${
                    sourceTypeFilter === chip.key
                      ? 'bg-emerald-600 text-white border-emerald-600'
                      : 'bg-white text-gray-600 border-gray-200 hover:border-emerald-300'
                  }`}
                >
                  {chip.label}
                </button>
              ))}
            </div>

            {/* Bar Filter Waktu, Status, Foto & Mode Tampilan */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <select
                value={sourceTimeFilter}
                onChange={(e) => {
                  setSourceTimeFilter(e.target.value);
                  setSourceVisibleLimit(15);
                }}
                className="px-2.5 py-2 text-xs font-semibold bg-gray-50 text-gray-800 border border-gray-200 rounded-xl"
              >
                <option value="all">Semua Waktu</option>
                <option value="today">Hari Ini</option>
                <option value="7d">7 Hari Terakhir</option>
                <option value="30d">30 Hari Terakhir</option>
                {sourceAvailableYears.map((yr) => (
                  <option key={yr} value={yr}>
                    Tahun {yr}
                  </option>
                ))}
              </select>

              <select
                value={sourceStatusFilter}
                onChange={(e) => {
                  setSourceStatusFilter(e.target.value as any);
                  setSourceVisibleLimit(15);
                }}
                className="px-2.5 py-2 text-xs font-semibold bg-gray-50 text-gray-800 border border-gray-200 rounded-xl"
              >
                <option value="all">Synced &amp; Draft</option>
                <option value="synced">☁️ Synced Saja</option>
                <option value="draft">📝 Draft Lokal</option>
              </select>

              <button
                type="button"
                onClick={() => setSourceOnlyWithPhotos((v) => !v)}
                className={`px-2.5 py-2 text-xs font-bold rounded-xl border transition-all ${
                  sourceOnlyWithPhotos
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-400'
                    : 'bg-gray-50 text-gray-600 border-gray-200'
                }`}
              >
                {sourceOnlyWithPhotos ? '✓ Ada Foto Saja' : '📷 Semua Foto'}
              </button>

              <div className="inline-flex bg-gray-100 p-0.5 rounded-xl">
                <button
                  type="button"
                  onClick={() => setSourceViewMode('recent')}
                  className={`flex-1 py-1.5 rounded-lg text-[11px] font-bold transition-all ${
                    sourceViewMode === 'recent' ? 'bg-white text-emerald-700 shadow-sm' : 'text-gray-500'
                  }`}
                >
                  🕐 Terbaru
                </button>
                <button
                  type="button"
                  onClick={() => setSourceViewMode('byClient')}
                  className={`flex-1 py-1.5 rounded-lg text-[11px] font-bold transition-all ${
                    sourceViewMode === 'byClient' ? 'bg-white text-emerald-700 shadow-sm' : 'text-gray-500'
                  }`}
                >
                  🏢 Per PT
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between text-[11px] text-gray-500 font-semibold px-0.5">
              <span>
                Menampilkan {sourceViewMode === 'recent' ? Math.min(pagedSources.length, filteredInspections.length) : filteredInspections.length} dari {filteredInspections.length} sesi inspeksi
              </span>
              {hasSourceFilters && (
                <button
                  type="button"
                  onClick={resetSourceFilters}
                  className="text-emerald-700 font-bold hover:underline"
                >
                  ↺ Reset Filter
                </button>
              )}
            </div>

            {/* Daftar Hasil Unit Terupload */}
            {filteredInspections.length === 0 ? (
              <div className="text-center py-8 px-4 bg-gray-50 rounded-xl border border-dashed border-gray-200 space-y-2">
                <p className="text-xs font-bold text-gray-600">
                  {hasSourceFilters
                    ? 'Tidak ada unit yang cocok dengan pencarian / filter Anda.'
                    : 'Belum ada riwayat inspeksi yang tersimpan.'}
                </p>
                <p className="text-[11px] text-gray-500">
                  {hasSourceFilters
                    ? 'Coba ubah kata kunci, tekan Reset Filter, atau langsung buat Laporan Instan di atas.'
                    : 'Anda tetap bisa langsung membuat laporan baru menggunakan tombol Laporan Instan (IPP / IL) di atas!'}
                </p>
                {hasSourceFilters && (
                  <button
                    type="button"
                    onClick={resetSourceFilters}
                    className="px-3 py-1.5 rounded-lg bg-white border border-gray-300 text-xs font-bold text-gray-700 hover:bg-gray-100"
                  >
                    Reset Semua Filter
                  </button>
                )}
              </div>
            ) : sourceViewMode === 'recent' ? (
              <div className="space-y-2">
                {pagedSources.map(renderSourceCard)}
                {filteredInspections.length > sourceVisibleLimit && (
                  <div className="flex justify-center pt-2">
                    <button
                      type="button"
                      onClick={() => setSourceVisibleLimit((prev) => prev + 20)}
                      className="px-4 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 text-xs font-bold text-gray-700"
                    >
                      Tampilkan Lebih Banyak ({filteredInspections.length - sourceVisibleLimit} lagi)
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                {groupedSourcesByClient.map(([clientName, items]) => {
                  const isOpen = openSourceClients.has(clientName);
                  return (
                    <div key={clientName} className="border border-gray-200 rounded-xl overflow-hidden">
                      <button
                        type="button"
                        onClick={() =>
                          setOpenSourceClients((prev) => {
                            const next = new Set(prev);
                            if (next.has(clientName)) next.delete(clientName);
                            else next.add(clientName);
                            return next;
                          })
                        }
                        className="w-full px-3.5 py-2.5 bg-gray-50 hover:bg-gray-100 flex items-center justify-between gap-2 text-left"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-sm">🏢</span>
                          <span className="text-xs font-extrabold text-gray-900 truncate">{clientName}</span>
                          <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-bold shrink-0">
                            {items.length} unit
                          </span>
                        </div>
                        <span className="text-xs text-gray-500">{isOpen ? '▲' : '▼'}</span>
                      </button>
                      {isOpen && (
                        <div className="p-2.5 space-y-2 bg-white border-t border-gray-100">
                          {items.map(renderSourceCard)}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Footer Bawah Thumb-Friendly */}
        <div className="bg-gray-50 border-t border-gray-100 px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            className="w-full py-2.5 rounded-xl bg-white border border-gray-200 text-gray-700 text-xs font-bold hover:bg-gray-100"
          >
            ✕ Batalkan &amp; Tutup Wizard
          </button>
        </div>
      </div>
      </div>
    );
  }

  return (
    <ReportWorkspaceLayout
      previewData={genericPreviewData}
      stickyHeader={genericHeaderNode}
      bottomNav={renderGenericFooter}
      stepKey={currentStep}
    >
      {errors.length > 0 && (
        <div className="bg-rose-50 border border-rose-200 p-4 rounded-xl text-xs text-rose-700 font-semibold space-y-1">
          <p className="font-bold">Perbaiki kesalahan berikut sebelum melanjutkan:</p>
          {errors.map((e, i) => (
            <p key={i}>• {e}</p>
          ))}
        </div>
      )}

      <div className="bg-white text-gray-900 rounded-2xl border border-gray-200 p-4 space-y-3">
        {/* STEP 2: DATA UMUM */}
        {currentStep === 2 && (
          <div className="space-y-4">
            <h3 className="text-sm font-black text-gray-900">2. Review Data Umum</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-bold text-gray-700 mb-1">Nama Perusahaan Klien *</label>
                <input
                  type="text"
                  value={formData.companyName}
                  onChange={e => handleInputChange('companyName', e.target.value)}
                  className="w-full text-xs border border-gray-200 p-2.5 rounded-lg focus:ring-1 focus:ring-emerald-500"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-gray-700 mb-1">Alamat Perusahaan Klien</label>
                <input
                  type="text"
                  value={formData.companyAddress}
                  onChange={e => handleInputChange('companyAddress', e.target.value)}
                  className="w-full text-xs border border-gray-200 p-2.5 rounded-lg focus:ring-1 focus:ring-emerald-500"
                />
              </div>
              <div className="w-full min-w-0">
                <label className="block text-xs font-bold text-gray-700 mb-1">Tanggal Inspeksi *</label>
                <input
                  type="date"
                  value={formData.inspectionDate}
                  onChange={e => handleInputChange('inspectionDate', e.target.value)}
                  style={{ WebkitAppearance: 'none', appearance: 'none', width: '100%', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box' }}
                  className="block w-full min-w-0 max-w-full box-border appearance-none text-xs text-left border border-gray-200 p-2.5 rounded-lg focus:ring-1 focus:ring-emerald-500"
                />
              </div>
              <div className="w-full min-w-0">
                <label className="block text-xs font-bold text-gray-700 mb-1">Tanggal Laporan *</label>
                <input
                  type="date"
                  value={formData.reportDate}
                  onChange={e => handleInputChange('reportDate', e.target.value)}
                  style={{ WebkitAppearance: 'none', appearance: 'none', width: '100%', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box' }}
                  className="block w-full min-w-0 max-w-full box-border appearance-none text-xs text-left border border-gray-200 p-2.5 rounded-lg focus:ring-1 focus:ring-emerald-500"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-gray-700 mb-1">Nomor Laporan *</label>
                <input
                  type="text"
                  placeholder="Contoh: 001/ARP/IPP/VII/2026"
                  value={reportNum}
                  onChange={e => setReportNum(e.target.value)}
                  className="w-full text-xs border border-gray-200 p-2.5 rounded-lg focus:ring-1 focus:ring-emerald-500"
                />
              </div>
              
              {/* Render field custom general dari config */}
              {config?.forms.filter(f => f.section === 'general').map(f => (
                <div key={f.fieldId}>
                  <label className="block text-xs font-bold text-gray-700 mb-1">{f.label} {f.required && '*'}</label>
                  {f.type === 'select' ? (
                    <select
                      value={formData[f.fieldId] || f.defaultValue}
                      onChange={e => handleInputChange(f.fieldId, e.target.value)}
                      className="w-full text-xs border border-gray-200 p-2.5 rounded-lg"
                    >
                      {f.options?.map(o => <option key={o} value={o}>{o}</option>)}
                    </select>
                  ) : (
                    <input
                      type={f.type}
                      value={formData[f.fieldId] ?? f.defaultValue ?? ''}
                      onChange={e => handleInputChange(f.fieldId, e.target.value)}
                      placeholder={f.placeholder}
                      className="w-full text-xs border border-gray-200 p-2.5 rounded-lg"
                    />
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* STEP 3: DATA TEKNIS */}
        {currentStep === 3 && (
          <div className="space-y-4">
            <h3 className="text-sm font-black text-gray-900">3. Isi Data Teknis Spesifikasi Unit</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {config?.forms.filter(f => f.section === 'technical').map(f => (
                <div key={f.fieldId}>
                  <label className="block text-xs font-bold text-gray-700 mb-1">{f.label} {f.required && '*'}</label>
                  {f.type === 'select' ? (
                    <select
                      value={formData[f.fieldId] || f.defaultValue}
                      onChange={e => handleInputChange(f.fieldId, e.target.value)}
                      className="w-full text-xs border border-gray-200 p-2.5 rounded-lg"
                    >
                      {f.options?.map(o => <option key={o} value={o}>{o}</option>)}
                    </select>
                  ) : (
                    <input
                      type={f.type}
                      value={formData[f.fieldId] ?? f.defaultValue ?? ''}
                      onChange={e => handleInputChange(f.fieldId, e.target.value)}
                      placeholder={f.placeholder}
                      className="w-full text-xs border border-gray-200 p-2.5 rounded-lg"
                    />
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* STEP 4: VISUAL CHECKLIST BUILDER */}
        {currentStep === 4 && (
          <div className="space-y-5">
            <h3 className="text-sm font-black text-gray-900">4. Pemeriksaan Visual / Checklist K3</h3>
            {config?.checklists.categories.map(cat => (
              <div key={cat.categoryId} className="space-y-3 bg-gray-50/50 p-4 rounded-xl border border-gray-150">
                <h4 className="text-xs font-black text-emerald-800 uppercase tracking-wide">{cat.categoryName}</h4>
                {cat.components.map(comp => (
                  <div key={comp.componentId} className="space-y-2">
                    {comp.items.map(item => (
                      <div key={item.itemId} className="flex flex-col md:flex-row md:items-center justify-between border-b border-gray-100 pb-2.5 gap-2 bg-white p-3 rounded-lg border border-gray-100">
                        <div className="md:w-3/5">
                          <p className="text-xs font-bold text-gray-800">{item.description}</p>
                          {item.standard && <span className="text-[10px] text-gray-400 font-semibold">{item.standard}</span>}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {['BAIK', 'KURANG', 'TIDAK_ADA', 'NA'].map(res => (
                            <button
                              key={res}
                              onClick={() => handleChecklistResult(item.itemId, res as any)}
                              className={`text-[9.5px] font-black px-2.5 py-1.5 rounded-lg border transition-all ${
                                checklistResponses[item.itemId] === res
                                  ? res === 'BAIK' ? 'bg-emerald-600 border-emerald-600 text-white' :
                                    res === 'KURANG' ? 'bg-amber-500 border-amber-500 text-white' :
                                    res === 'TIDAK_ADA' ? 'bg-rose-500 border-rose-500 text-white' : 'bg-slate-500 border-slate-500 text-white'
                                  : 'bg-white text-gray-600 border-gray-250 hover:bg-gray-50'
                              }`}
                            >
                              {res === 'TIDAK_ADA' ? 'TIDAK ADA' : res}
                            </button>
                          ))}
                        </div>
                        <input
                          type="text"
                          placeholder="Catatan..."
                          value={checklistRemarks[item.itemId] || ''}
                          onChange={e => handleChecklistRemark(item.itemId, e.target.value)}
                          className="text-[10px] border border-gray-200 p-1.5 rounded-lg md:w-1/4 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                        />
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}

        {/* STEP 5: DATA PENGUJIAN */}
        {currentStep === 5 && (
          <div className="space-y-4">
            <h3 className="text-sm font-black text-gray-900">5. Input Hasil Pengukuran / Pengujian Alat</h3>
            <p className="text-xs text-gray-500 font-medium">Input parameter pengukuran riil dari instrumen uji lapangan.</p>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {config?.forms.filter(f => f.section === 'testing').map(f => (
                <div key={f.fieldId} className="bg-white p-3.5 rounded-xl border border-gray-150 flex flex-col justify-between">
                  <div>
                    <label className="block text-xs font-bold text-gray-800 mb-1">{f.label} {f.required && '*'}</label>
                    <input
                      type="number"
                      value={formData[f.fieldId] ?? ''}
                      onChange={e => handleInputChange(f.fieldId, e.target.value)}
                      placeholder="0"
                      className="w-full text-xs border border-gray-200 p-2.5 rounded-lg focus:ring-1 focus:ring-emerald-500 font-mono"
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* STEP 6: HASIL FORMULA */}
        {currentStep === 6 && calculations && (
          <div className="space-y-5">
            <div className="flex items-center justify-between bg-emerald-50 border border-emerald-100 p-4 rounded-xl">
              <div>
                <h4 className="text-xs font-black text-emerald-800">Determinasi Formula Engine Selesai</h4>
                <p className="text-[10px] text-emerald-600 font-medium mt-0.5">Perhitungan aman & balance beban berhasil diuji secara lokal.</p>
              </div>
              <span className={`text-xs font-black uppercase tracking-wider px-3 py-1 rounded-lg border ${
                calculations.overallSafetyStatus === 'AMAN' ? 'bg-emerald-600 text-white border-emerald-600' :
                calculations.overallSafetyStatus === 'PERLU_PERBAIKAN' ? 'bg-amber-500 text-white border-amber-500' :
                'bg-rose-600 text-white border-rose-600'
              }`}>
                Safety: {calculations.overallSafetyStatus}
              </span>
            </div>

            <div className="space-y-3">
              {calculations.calculations.map((c: any) => (
                <div key={c.formulaId} className="border border-gray-150 p-4 rounded-xl flex flex-col md:flex-row justify-between md:items-center gap-3">
                  <div>
                    <p className="text-xs font-bold text-gray-800">{c.formulaName}</p>
                    <p className="text-[10px] text-gray-400 font-bold mt-0.5">{c.description}</p>
                    <p className="text-[11px] font-mono text-emerald-700 bg-emerald-50/50 px-2 py-1 rounded border border-emerald-100/50 mt-2 inline-block">
                      {c.details}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-xs font-black text-gray-900">{c.result} {c.unit}</p>
                    <span className={`text-[10px] font-bold ${c.pass ? 'text-emerald-600' : 'text-rose-600'}`}>
                      {c.pass ? '✓ MEMENUHI' : '✗ TIDAK MEMENUHI'}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* STEP 7: AI NARRATIVE REVIEW */}
        {currentStep === 7 && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-black text-gray-900">7. AI Narrative Editor</h3>
                <p className="text-xs text-gray-500 font-medium mt-0.5">Tinjau narasi teknis kelistrikan formal dari Gemini AI dan edit jika diperlukan.</p>
              </div>
              <button
                onClick={generateNarrative}
                disabled={aiLoading}
                className="text-xs font-bold text-emerald-600 bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded-lg hover:bg-emerald-100"
              >
                {aiLoading ? 'Menyusun...' : 'Generate Ulang'}
              </button>
            </div>

            {aiLoading ? (
              <div className="flex flex-col items-center justify-center py-20 text-center space-y-3">
                <div className="w-10 h-10 border-4 border-emerald-500 border-t-transparent rounded-full animate-spin"></div>
                <p className="text-xs text-gray-500 font-bold">Gemini AI sedang menulis analisis teknis formal...</p>
              </div>
            ) : aiNarrative ? (
              <div className="space-y-4">
                {Object.keys(aiNarrative).map((secKey) => (
                  <div key={secKey} className="space-y-2 border border-gray-150 p-4 rounded-xl">
                    <label className="block text-xs font-bold text-gray-700 capitalize">
                      {secKey.replace(/([A-Z])/g, ' $1')}
                    </label>
                    <textarea
                      value={aiNarrative[secKey] || ''}
                      onChange={e => handleSaveNarrative(secKey, e.target.value)}
                      className="w-full text-xs font-medium text-gray-700 border border-gray-200 p-2.5 rounded-lg focus:ring-1 focus:ring-emerald-500 min-h-[120px] focus:outline-none"
                    />
                  </div>
                ))}
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center py-20 text-center bg-gray-50 rounded-xl border border-dashed border-gray-200 p-6 space-y-3">
                <p className="text-xs font-bold text-gray-500">Belum ada narasi untuk bagian Kesimpulan & Rekomendasi.</p>
                <div className="flex flex-col sm:flex-row gap-2.5">
                  <button
                    onClick={generateNarrative}
                    className="bg-emerald-600 text-white font-bold text-xs px-4 py-2.5 rounded-lg hover:bg-emerald-700 active:scale-95 transition-all"
                  >
                    Generate Narasi via Gemini AI (Otomatis)
                  </button>
                  <button
                    onClick={skipToManualNarrative}
                    className="bg-white border border-gray-300 text-gray-700 font-bold text-xs px-4 py-2.5 rounded-lg hover:bg-gray-50 active:scale-95 transition-all"
                  >
                    Tulis Manual (Tanpa AI)
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* STEP 8: PHOTO DOCUMENTATION */}
        {currentStep === 8 && (
          <div className="space-y-4">
            <DocumentationPhotoPicker
              photos={selectedPhotos}
              onChange={setSelectedPhotos}
              apiBase={getApiBaseUrl()}
            />

            <div className="space-y-3 pt-2">
              <AttachmentSectionCard
                title="Lampiran BAP (Berita Acara Pemeriksaan)"
                badgeText="Sebelum Halaman SKP"
                subtitle="Unggah scan/foto/PDF Berita Acara Pemeriksaan setelah riksa uji selesai. Otomatis disisipkan sebelum halaman SKP PJK3 & SKP Ahli."
                emptyText="Belum ada lampiran BAP (Berita Acara Pemeriksaan)."
                buttonLabel="+ Unggah BAP (PDF / Foto)"
                accent="indigo"
                items={bapAttachments}
                onChange={setBapAttachments}
              />

              <div className="px-3 py-2 rounded-xl bg-gray-50 border border-dashed border-gray-300 text-[11px] font-semibold text-gray-600 text-center">
                📄 Halaman SKP PJK3 Perusahaan &amp; SKP Ahli K3 disisipkan otomatis di sini
              </div>

              <AttachmentSectionCard
                title="Lampiran Tambahan Akhir (PDF / Gambar)"
                badgeText="Setelah Halaman SKP"
                subtitle="Sertifikat kalibrasi, surat tugas, denah, atau dokumen pendukung lain di halaman paling akhir."
                emptyText="Belum ada lampiran tambahan akhir."
                buttonLabel="+ Tambah Lampiran (PDF / Foto)"
                accent="emerald"
                items={extraAttachments}
                onChange={setExtraAttachments}
              />

              <PayloadMeterBar
                photos={selectedPhotos}
                bapAttachments={bapAttachments}
                extraAttachments={extraAttachments}
                onUpdatePhotos={setSelectedPhotos}
                onUpdateBap={setBapAttachments}
                onUpdateExtra={setExtraAttachments}
              />
            </div>
          </div>
        )}

        {/* STEP 9: REVIEW & GENERATE */}
        {currentStep === 9 && (
          <div className="space-y-6">
            <div className="bg-gray-50 p-5 rounded-2xl border border-gray-150 space-y-3">
              <h4 className="text-sm font-black text-gray-900">Tinjau Detail Sebelum Generate</h4>
              <div className="text-xs space-y-1.5 font-medium text-gray-600">
                <p>⚡ <span className="font-bold text-gray-800">Klien:</span> {formData.companyName}</p>
                <p>⚡ <span className="font-bold text-gray-800">Tanggal:</span> {formData.inspectionDate}</p>
                <p>⚡ <span className="font-bold text-gray-800">Alamat:</span> {formData.companyAddress}</p>
                <p>⚡ <span className="font-bold text-gray-800">Nomor Laporan:</span> {reportNum || 'Dibuat otomatis oleh antrean server'}</p>
                <p>⚡ <span className="font-bold text-gray-800">Status Proteksi:</span> {calculations?.overallSafetyStatus}</p>
                <p>⚡ <span className="font-bold text-gray-800">Foto Terpilih:</span> {getOrderedDocPhotos(selectedPhotos).length} Foto Dokumentasi • {getJointDocPhoto(selectedPhotos) ? '1' : '0'} Foto Bersama</p>
                <p>⚡ <span className="font-bold text-gray-800">Lampiran BAP (Sebelum SKP):</span> {bapAttachments.length} halaman</p>
                <p>⚡ <span className="font-bold text-gray-800">Lampiran Tambahan Akhir:</span> {extraAttachments.length} halaman</p>
              </div>
            </div>

            {isGenerating ? (
              <div className="flex flex-col items-center justify-center bg-gray-50/50 border border-gray-150 p-6 rounded-2xl space-y-4">
                <div className="w-10 h-10 border-4 border-emerald-500 border-t-transparent rounded-full animate-spin"></div>
                <div className="text-center space-y-1">
                  <p className="text-xs font-black text-gray-800">Sedang Membuat Dokumen Laporan K3...</p>
                  <p className="text-[10px] text-gray-400 font-bold">{genStatus}</p>
                </div>
              </div>
            ) : genLink ? (
              <div className="bg-emerald-50 border border-emerald-200 p-6 rounded-2xl text-center space-y-4">
                <div className="text-4xl">🎉</div>
                <div className="space-y-1">
                  <h4 className="text-sm font-black text-emerald-800">Laporan Berhasil Dibuat!</h4>
                  <p className="text-[11px] text-emerald-600 font-medium">Laporan sudah di-generate dalam format Word `.docx` dan diupload ke Google Drive.</p>
                </div>
                <div className="flex flex-col gap-2 max-w-xs mx-auto">
                  <a
                    href={genLink}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="bg-emerald-600 text-white font-bold text-xs py-3 rounded-xl hover:bg-emerald-700 active:scale-95 transition-all shadow-md shadow-emerald-500/10"
                  >
                    Buka Laporan di Google Docs ↗
                  </a>
                  <button
                    onClick={onClose}
                    className="border border-emerald-200 text-emerald-700 font-bold text-xs py-2.5 rounded-xl hover:bg-emerald-100/50 transition-all"
                  >
                    Kembali Ke Dashboard
                  </button>
                </div>
              </div>
            ) : (
              <button
                onClick={handleGenerateFinalReport}
                className="w-full bg-gradient-to-r from-emerald-600 to-teal-700 text-white font-bold text-sm py-4 rounded-xl hover:shadow-lg active:scale-[0.99] transition-all shadow-md shadow-emerald-600/10"
              >
                Mulai Generate Laporan Akhir (.docx)
              </button>
            )}
          </div>
        )}
      </div>
    </ReportWorkspaceLayout>
  );
}
