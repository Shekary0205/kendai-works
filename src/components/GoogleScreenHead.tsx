import React from 'react';
import { ChevronLeft } from 'lucide-react';
import { usePcLayout } from '../hooks/usePcLayout';
import { PcPageHead } from './PcPageHead';

/**
 * Google 連携の画面(Drive / Gmail / Google 認証)の見出し。
 * スマホでは上のバー(戻る・画面名・右の操作)、PC では大きな画面名と文字つきのボタンを出す。
 * 中身の画面は従来の作りのままなので、見出しだけを .kw の部品で描く。
 */
export function GoogleScreenHead({ title, sub, onBack, pcBackLabel, right, pcRight }: {
  title: string;
  /** 画面名の下に出す1行(連携先など) */
  sub?: React.ReactNode;
  onBack: () => void;
  /** PC で「戻る」を出すときの文字。省くと PC では戻るを出さない(左のメニューで移れるため) */
  pcBackLabel?: string;
  /** スマホの右上に置く操作(アイコンのボタン) */
  right?: React.ReactNode;
  /** PC の見出しの右に置く操作(文字つきのボタン) */
  pcRight?: React.ReactNode;
}) {
  const isPc = usePcLayout();
  const subLine = sub ? <p className="kw-sub kw-ellip" style={{ padding: isPc ? '0 16px 4px' : '0 8px 4px' }}>{sub}</p> : null;
  return (
    <div className="kw kw-skin-head" style={{ background: 'transparent', overflow: 'visible' }}>
      {isPc ? (
        <PcPageHead title={title} backLabel={pcBackLabel} onBack={pcBackLabel ? onBack : undefined}>{pcRight}</PcPageHead>
      ) : (
        <header className="kw-top is-sub" style={{ padding: '0 0 6px' }}>
          <button className="kw-icon-btn" aria-label="戻る" onClick={onBack}><ChevronLeft /></button>
          <h1>{title}</h1>
          {right ?? <span className="kw-top-space" />}
        </header>
      )}
      {subLine}
    </div>
  );
}

/** Google 連携の画面のタブ(.kw の切り替え) */
export function GoogleScreenTabs<T extends string>({ tabs, value, onChange }: {
  tabs: { id: T; label: string }[];
  value: T;
  onChange: (id: T) => void;
}) {
  return (
    <div className="kw" style={{ background: 'transparent', overflow: 'visible' }}>
      <div className="kw-seg" role="tablist" style={{ maxWidth: 560 }}>
        {tabs.map(t => (
          <button key={t.id} type="button" role="tab" aria-selected={value === t.id} className={value === t.id ? 'is-on' : ''} onClick={() => onChange(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
    </div>
  );
}
