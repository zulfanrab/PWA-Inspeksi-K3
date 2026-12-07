// src/components/report/UndoRedoControls.tsx
interface UndoRedoControlsProps {
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
}

export function UndoRedoControls({
  canUndo,
  canRedo,
  onUndo,
  onRedo,
}: UndoRedoControlsProps) {
  return (
    <div
      className="inline-flex items-center rounded-lg border border-gray-200 bg-gray-50 p-0.5 shrink-0"
      role="group"
      aria-label="Urungkan atau ulangi perubahan"
    >
      <button
        type="button"
        onClick={onUndo}
        disabled={!canUndo}
        title="Urungkan perubahan (Ctrl+Z)"
        aria-label="Urungkan perubahan"
        className="w-7 h-6 inline-flex items-center justify-center rounded-md text-gray-700 hover:bg-white hover:text-gray-900 active:scale-95 transition-all disabled:opacity-30 disabled:pointer-events-none"
      >
        <svg
          className="w-3.5 h-3.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2.2}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M9 14 4 9l5-5" />
          <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11" />
        </svg>
      </button>
      <span className="w-px h-3.5 bg-gray-200 mx-0.5" aria-hidden="true" />
      <button
        type="button"
        onClick={onRedo}
        disabled={!canRedo}
        title="Ulangi perubahan (Ctrl+Y)"
        aria-label="Ulangi perubahan"
        className="w-7 h-6 inline-flex items-center justify-center rounded-md text-gray-700 hover:bg-white hover:text-gray-900 active:scale-95 transition-all disabled:opacity-30 disabled:pointer-events-none"
      >
        <svg
          className="w-3.5 h-3.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2.2}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m15 14 5-5-5-5" />
          <path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13" />
        </svg>
      </button>
    </div>
  );
}
