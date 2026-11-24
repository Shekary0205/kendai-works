import React from 'react';
import { useOrgIcon } from '../utils/orgIcon';

interface OrgIconProps {
  organizationId: string | null | undefined;
  organizationName: string;
  /** 外枠のクラス (kw-avatar / pc-logo など、今の頭文字の表示と同じもの) */
  className?: string;
  style?: React.CSSProperties;
}

/**
 * 団体アイコン。管理者が画像を設定していればその画像、無ければこれまでどおり団体名の頭文字を出す。
 * 外枠 (丸・角丸・テーマごとの形) は className のまま使い、画像はその枠いっぱいに切り抜いて表示する。
 */
export function OrgIcon({ organizationId, organizationName, className = 'kw-avatar', style }: OrgIconProps) {
  const icon = useOrgIcon(organizationId);
  const initial = Array.from((organizationName || '').trim())[0] ?? '';
  return (
    <span className={className} style={icon ? { overflow: 'hidden', ...style } : style} aria-hidden="true">
      {icon ? (
        <img src={icon} alt="" draggable={false} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
      ) : initial}
    </span>
  );
}
