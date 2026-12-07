// src/components/report/TechnicalSymbolBar.tsx
import { useEffect, useRef, useState } from 'react';

interface SymbolButtonDef {
  symbol: string;
  label: string;
  title: string;
  insertText?: string;
}

const TECHNICAL_SYMBOLS: SymbolButtonDef[] = [
  { symbol: '±', label: '±', title: 'Simbol Plus-Minus Vertikal (ketik +- otomatis jadi ±)', insertText: '± ' },
  { symbol: 'mm²', label: 'mm²', title: 'Milimeter persegi / kuadrat (ketik mm2 otomatis jadi mm²)' },
  { symbol: 'm²', label: 'm²', title: 'Meter persegi / kuadrat (ketik m2 otomatis jadi m²)' },
  { symbol: '²', label: 'x²', title: 'Pangkat dua / kuadrat (ketik ^2 otomatis jadi ²)', insertText: '²' },
  { symbol: '³', label: 'x³', title: 'Pangkat tiga / kubik (ketik ^3 otomatis jadi ³)', insertText: '³' },
  { symbol: 'Ω', label: 'Ω', title: 'Ohm (satuan tahanan pembumian/isolasi)' },
  { symbol: '°C', label: '°C', title: 'Derajat Celcius' },
  { symbol: '≤', label: '≤', title: 'Kurang dari atau sama dengan' },
  { symbol: '≥', label: '≥', title: 'Lebih dari atau sama dengan' },
  { symbol: '×', label: '×', title: 'Simbol kali' },
  { symbol: 'Ø', label: 'Ø', title: 'Diameter' },
  { symbol: 'φ', label: 'φ', title: 'Cos Phi' },
  { symbol: '√', label: '√', title: 'Akar kuadrat (misal √3)' },
];

type EditableElement = HTMLInputElement | HTMLTextAreaElement;

function isInsertableTextElement(el: Element | null): el is EditableElement {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) {
    return !el.readOnly && !el.disabled;
  }
  if (el instanceof HTMLInputElement) {
    const allowedTypes = new Set(['text', 'search', 'url', 'tel', '']);
    return allowedTypes.has((el.type || 'text').toLowerCase()) && !el.readOnly && !el.disabled;
  }
  return false;
}

/**
 * Menyisipkan teks pada posisi kursor aktif dengan memicu setter native agar React controlled input ikut tersinkron.
 */
function insertIntoReactInput(el: EditableElement, text: string): boolean {
  try {
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    const currentVal = el.value;
    const nextVal = currentVal.slice(0, start) + text + currentVal.slice(end);

    const proto =
      el instanceof HTMLTextAreaElement
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (nativeSetter) {
      nativeSetter.call(el, nextVal);
    } else {
      el.value = nextVal;
    }

    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.focus();
    const nextCursor = start + text.length;
    requestAnimationFrame(() => {
      try {
        el.setSelectionRange(nextCursor, nextCursor);
      } catch {
        // ignore if input type doesn't support selectionRange
      }
    });
    return true;
  } catch {
    return false;
  }
}

interface TechnicalSymbolBarProps {
  compact?: boolean;
  /**
   * - `inline`: selalu tampil sebagai kartu statis.
   * - `contextual`: hanya muncul ketika input teks/textarea di dalam workspace laporan sedang fokus.
   */
  mode?: 'inline' | 'contextual';
}

/**
 * Bar 1-klik sisip simbol teknis K3 (±, mm², m², ², Ω, °C, ≤, ≥, dll.)
 * langsung ke posisi kursor pada kolom teks atau narasi yang sedang diketik.
 */
export function TechnicalSymbolBar({
  compact = false,
  mode = 'inline',
}: TechnicalSymbolBarProps) {
  const lastFocusedRef = useRef<EditableElement | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [hasActiveInput, setHasActiveInput] = useState<boolean>(() =>
    mode === 'contextual' ? isInsertableTextElement(document.activeElement) : false
  );
  const [dismissed, setDismissed] = useState(false);
  const feedbackTimerRef = useRef<number | null>(null);
  const blurTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Element | null;
      if (blurTimerRef.current) {
        window.clearTimeout(blurTimerRef.current);
        blurTimerRef.current = null;
      }
      if (isInsertableTextElement(target)) {
        const insideWorkspace = Boolean(target.closest('[data-report-workspace]'));
        if (mode === 'contextual' && !insideWorkspace) return;
        const switchedField = lastFocusedRef.current !== target;
        lastFocusedRef.current = target;
        setHasActiveInput(true);
        if (switchedField) setDismissed(false);
      } else if (mode === 'contextual') {
        setHasActiveInput(false);
      }
    };

    const onFocusOut = () => {
      if (mode !== 'contextual') return;
      if (blurTimerRef.current) window.clearTimeout(blurTimerRef.current);
      blurTimerRef.current = window.setTimeout(() => {
        const active = document.activeElement;
        if (!isInsertableTextElement(active) || !active.closest('[data-report-workspace]')) {
          setHasActiveInput(false);
        }
      }, 120);
    };

    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
      if (blurTimerRef.current) window.clearTimeout(blurTimerRef.current);
    };
  }, [mode]);

  const showToast = (msg: string) => {
    setFeedback(msg);
    if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = window.setTimeout(() => setFeedback(null), 1600);
  };

  const handleInsert = async (def: SymbolButtonDef) => {
    const textToInsert = def.insertText ?? def.symbol;
    const active = isInsertableTextElement(document.activeElement)
      ? document.activeElement
      : lastFocusedRef.current && document.body.contains(lastFocusedRef.current)
      ? lastFocusedRef.current
      : null;

    if (active && insertIntoReactInput(active, textToInsert)) {
      showToast(`Sisip ${def.symbol}`);
      return;
    }

    try {
      await navigator.clipboard.writeText(def.symbol);
      showToast(`${def.symbol} disalin`);
    } catch {
      showToast(`Klik kolom teks lalu pilih ${def.symbol}`);
    }
  };

  if (mode === 'contextual') {
    if (!hasActiveInput || dismissed) return null;

    return (
      <div className="flex items-center gap-1.5 border-b border-gray-100 pb-2 mb-2">
        <span className="text-[10px] font-extrabold text-slate-400 uppercase tracking-wider shrink-0">
          Simbol
        </span>
        <div
          className="flex items-center gap-1 flex-1 min-w-0 overflow-x-auto py-0.5"
          style={{ scrollbarWidth: 'none' }}
        >
          {TECHNICAL_SYMBOLS.map((item) => (
            <button
              key={item.symbol}
              type="button"
              title={item.title}
              onMouseDown={(e) => {
                // Cegah fokus lepas dari input/textarea saat ketuk tombol simbol
                e.preventDefault();
              }}
              onClick={() => handleInsert(item)}
              className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-emerald-50 active:scale-95 border border-slate-200 hover:border-emerald-400 text-[11px] font-bold text-slate-800 hover:text-emerald-800 transition-colors shrink-0"
            >
              {item.label}
            </button>
          ))}
        </div>
        {feedback ? (
          <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full shrink-0">
            ✓ {feedback}
          </span>
        ) : (
          <button
            type="button"
            title="Sembunyikan bar simbol untuk kolom ini"
            aria-label="Sembunyikan bar simbol"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setDismissed(true)}
            className="w-6 h-6 rounded-md text-gray-400 hover:text-gray-700 hover:bg-gray-100 text-[11px] font-bold flex items-center justify-center shrink-0"
          >
            ✕
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      className={`bg-slate-50 border border-slate-200 rounded-xl ${
        compact ? 'px-2.5 py-1.5' : 'px-3 py-2'
      } flex flex-wrap items-center gap-1.5`}
    >
      <span className="text-[10px] font-extrabold text-slate-500 uppercase tracking-wider mr-0.5 shrink-0">
        Simbol:
      </span>
      <div className="flex flex-wrap items-center gap-1 flex-1 min-w-0">
        {TECHNICAL_SYMBOLS.map((item) => (
          <button
            key={item.symbol}
            type="button"
            title={item.title}
            onMouseDown={(e) => {
              e.preventDefault();
            }}
            onClick={() => handleInsert(item)}
            className="px-2 py-0.5 rounded-md bg-white hover:bg-emerald-50 active:scale-95 border border-slate-200 hover:border-emerald-400 text-[11px] font-bold text-slate-800 hover:text-emerald-800 transition-all shadow-2xs"
          >
            {item.label}
          </button>
        ))}
      </div>
      {feedback ? (
        <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full shrink-0">
          ✓ {feedback}
        </span>
      ) : (
        <span className="hidden sm:inline text-[10px] text-slate-400 font-medium shrink-0">
          Ketuk untuk sisip ke kolom aktif
        </span>
      )}
    </div>
  );
}
