import React, { useEffect, useRef, useState } from 'react';

export interface PcMenuItem {
  label: string;
  icon?: React.ReactNode;
  /** 削除など、取り消せない操作は赤で出す */
  danger?: boolean;
  onSelect: () => void;
}

interface PcMenuButtonProps {
  /** ボタンの文字 */
  label: string;
  items: PcMenuItem[];
  className?: string;
  style?: React.CSSProperties;
  disabled?: boolean;
}

/**
 * PC 版で、押すとボタンのすぐ下に操作の一覧が開くメニュー。
 * 外側を押すか Esc で閉じる。スマホ版では使わない(下から出る窓のまま)。
 */
export function PcMenuButton({ label, items, className = 'kw-btn is-secondary is-sm', style, disabled }: PcMenuButtonProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); } };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey, true); };
  }, [open]);
  if (items.length === 0) return null;
  return (
    <div className="kw-drop-wrap" ref={wrapRef}>
      <button type="button" className={className} style={style} disabled={disabled} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(o => !o)}>
        {label}
      </button>
      {open && (
        <div className="kw-drop" role="menu">
          {items.map(it => (
            <button key={it.label} type="button" role="menuitem" className={it.danger ? 'is-danger' : undefined} onClick={() => { setOpen(false); it.onSelect(); }}>
              {it.icon}{it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
