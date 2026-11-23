import React from 'react';
import { ChevronLeft } from 'lucide-react';

/** PC 版で .kw の画面の幅を広げるときの外側の指定(スマホ用の指定に重ねて使う) */
export const pcWide = (base: React.CSSProperties, maxWidth = 1240): React.CSSProperties => ({ ...base, maxWidth, padding: '18px 16px 0' });

/**
 * PC 版の画面の見出し。左上に文字つきの「戻る」、大きな画面名、右に操作ボタンを並べる。
 * スマホ版の `.kw-top` の代わりに、.kw の画面の中で使う。
 */
export function PcPageHead({ title, backLabel, onBack, children }: {
  title: React.ReactNode;
  backLabel?: string;
  onBack?: () => void;
  children?: React.ReactNode;
}) {
  return (
    <>
      {onBack && (
        <button type="button" className="pc-acc-back" onClick={onBack}><ChevronLeft />{backLabel ?? '戻る'}</button>
      )}
      <header className="pc-acc-head">
        <h1 style={{ overflowWrap: 'anywhere' }}>{title}</h1>
        {children}
      </header>
    </>
  );
}
