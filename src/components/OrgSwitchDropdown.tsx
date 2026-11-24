import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Check, Plus } from 'lucide-react';
import { OrgIcon } from './OrgIcon';

interface OrgSwitchDropdownProps {
  organizationName: string;
  organizationId: string;
  /** 所属している団体。開いたメニューに並べる */
  organizations: { id: string; name: string }[];
  /** 別の団体を選んだとき。その場で切り替える */
  onSwitchOrganization: (organizationId: string) => void;
  /** 団体選択の画面へ進む(参加・作成はそこで行う) */
  onOpenOrganizationSelector: () => void;
}

/**
 * スマホ版のヘッダーの団体名。押すとすぐ下に所属団体の一覧が開き、その場で切り替える
 * (PC 版の左上の団体メニューと同じ中身)。外側を押すか Esc で閉じる。
 * ヘッダーの中に置くので、ヘッダーを包む .kw は overflow を visible にしておくこと。
 */
export function OrgSwitchDropdown({ organizationName, organizationId, organizations, onSwitchOrganization, onOpenOrganizationSelector }: OrgSwitchDropdownProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setOpen(false); } };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  // 一覧にいまの団体が無い(読み込み前など)ときも、いまの団体は必ず出す
  const orgList = organizations.some(o => o.id === organizationId)
    ? organizations
    : [{ id: organizationId, name: organizationName }, ...organizations];
  return (
    <div className="kw-org-drop-wrap" ref={wrapRef}>
      <button
        className="kw-org-drop-btn"
        onClick={() => setOpen(o => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`団体を切り替える（いまは${organizationName}）`}
      >
        <h1>{organizationName}</h1>
        <ChevronDown aria-hidden="true" className={open ? 'is-open' : undefined} />
      </button>
      {open && (
        <div className="kw-drop kw-org-drop" role="menu">
          {orgList.map(o => {
            const on = o.id === organizationId;
            return (
              <button
                key={o.id}
                role="menuitemradio"
                aria-checked={on}
                className={on ? 'is-on' : undefined}
                onClick={() => { setOpen(false); if (!on) onSwitchOrganization(o.id); }}
              >
                <OrgIcon className="kw-avatar kw-org-drop-ic" organizationId={o.id} organizationName={o.name} />
                <span className="kw-org-drop-name">{o.name}</span>
                {on && <Check aria-hidden="true" className="kw-org-drop-check" />}
              </button>
            );
          })}
          <div className="kw-org-drop-sep" role="separator" />
          <button role="menuitem" onClick={() => { setOpen(false); onOpenOrganizationSelector(); }}>
            <span className="kw-org-drop-ic is-plain" aria-hidden="true"><Plus /></span>
            <span className="kw-org-drop-name">団体に参加・作成</span>
          </button>
        </div>
      )}
    </div>
  );
}
