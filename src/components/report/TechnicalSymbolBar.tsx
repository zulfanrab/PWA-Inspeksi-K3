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
}

/**
 * Bar 1-klik sisip simbol teknis K3 (±, mm², m², ², Ω, °C, ≤, ≥, dll.)
 * langsung ke posisi kursor pada kolom teks atau narasi yang sedang diketik.
 */
export function TechnicalSymbolBar({ compact = false }: TechnicalSymbolBarProps) {
  const lastFocusedRef = useRef<EditableElement | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Element | null;
      if (isInsertableTextElement(target)) {
        lastFocusedRef.current = target;
      }
    };
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  const showToast = (msg: string) => {
    setFeedback(msg);
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setFeedback(null), 1800);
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
              // Cegah fokus lepas dari input/textarea yang sedang aktif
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
          Ketik <code className="px-1 bg-white rounded border border-slate-200 text-slate-600">+-</code> → ± •{' '}
          <code className="px-1 bg-white rounded border border-slate-200 text-slate-600">mm2</code> → mm²
        </span>
      )}
    </div>
  );
}
