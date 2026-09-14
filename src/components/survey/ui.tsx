/**
 * アンケート機能 共通 UI 部品
 *
 * 制約（必読）:
 *  - src/index.css は静的プリコンパイル済み Tailwind（426 クラスのみ）。ここで使うクラスは
 *    すべて収録済みのものだけ。太字・サイズ・amber 系の色・.5 系余白・絶対位置は inline style。
 *  - テーマ（win98 / kira8bit）は class 文字列で筐体を付ける: ボタンは <button>、白カードは
 *    bg-white + shadow/border/rounded、バッジは span、トグルは w-12 h-6 rounded-full。
 *  - モーダル/シートは useAnimatedModal 経由（戻るボタン・背景スクロール抑止を modalHistory に委譲）。
 *  - 入力欄は fontSize 16px（iOS ズーム防止）。タップターゲットは 44px 以上。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, CheckCircle2, ChevronDown, Info, Loader2, X, XCircle } from 'lucide-react';
import { useAnimatedModal } from '../../hooks/useAnimatedModal';

export const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

// ============================================================
// 色（テーマ非依存のステータス色は hex、それ以外は CSS 変数）
// ============================================================
export const COLORS = {
  primary: 'var(--color-blue-500)',
  primaryDark: 'var(--color-blue-600)',
  primarySoft: 'var(--color-blue-50)',
  secondary: 'var(--color-indigo-600)',
  accent: 'var(--color-purple-600)',
  accentSoft: 'var(--color-purple-100)',
  success: '#16a34a',
  successSoft: '#dcfce7',
  warning: '#b45309',
  warningSoft: '#fef3c7',
  warningBorder: '#fde68a',
  danger: '#dc2626',
  dangerSoft: '#fee2e2',
  muted: '#6b7280',
  mutedLight: '#9ca3af',
  line: 'var(--color-gray-200)',
  ink: 'var(--color-gray-900)',
} as const;

// ============================================================
// カード / 見出し
// ============================================================
export function Card({ children, className, style, onClick }: { children: React.ReactNode; className?: string; style?: React.CSSProperties; onClick?: () => void }) {
  return (
    <div className={cx('bg-white rounded-2xl shadow-lg p-4 sm:p-6', onClick && 'cursor-pointer', className)} style={style} onClick={onClick}>
      {children}
    </div>
  );
}

export function SectionTitle({ children, sub, right }: { children: React.ReactNode; sub?: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 mb-3">
      <div className="min-w-0">
        <h3 className="text-gray-900 truncate" style={{ fontSize: 16, fontWeight: 700 }}>{children}</h3>
        {sub && <p className="text-gray-500 text-xs mt-0.5">{sub}</p>}
      </div>
      {right && <div className="flex-shrink-0">{right}</div>}
    </div>
  );
}

// ============================================================
// ボタン
// ============================================================
type ButtonVariant = 'primary' | 'secondary' | 'subtle' | 'ghost' | 'danger' | 'dangerSubtle';
type ButtonSize = 'sm' | 'md' | 'lg';

const BTN_VARIANT: Record<ButtonVariant, string> = {
  primary: 'bg-gradient-to-r from-blue-500 to-indigo-600 text-white hover:from-blue-600 hover:to-indigo-700 shadow-md',
  secondary: 'border border-gray-300 text-gray-700 bg-white hover:bg-gray-50',
  subtle: 'bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100',
  ghost: 'text-gray-600 hover:bg-gray-100',
  danger: 'bg-red-500 text-white hover:bg-red-100',
  dangerSubtle: 'bg-red-50 text-red-600 border border-red-200 hover:bg-red-100',
};
const BTN_SIZE: Record<ButtonSize, React.CSSProperties> = {
  sm: { minHeight: 36, padding: '0 12px', fontSize: 13 },
  md: { minHeight: 44, padding: '0 16px', fontSize: 14 },
  lg: { minHeight: 48, padding: '0 20px', fontSize: 15 },
};

export interface ButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: React.ReactNode;
  full?: boolean;
  type?: 'button' | 'submit';
  pressed?: boolean;
}

export function Button({ variant = 'secondary', size = 'md', loading, icon, full, type = 'button', pressed, className, style, children, disabled, ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      aria-pressed={pressed}
      disabled={disabled || loading}
      className={cx('inline-flex items-center justify-center gap-2 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex-shrink-0', BTN_VARIANT[variant], full && 'w-full', className)}
      style={{ ...BTN_SIZE[size], fontWeight: 600, whiteSpace: 'nowrap', ...(style || {}) }}
      {...rest}
    >
      {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : icon}
      {children}
    </button>
  );
}

export function IconButton({ tone = 'gray', label, className, style, children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement> & { tone?: 'gray' | 'blue' | 'red' | 'indigo' | 'green'; label: string }) {
  const toneCls = tone === 'blue' ? 'text-gray-500 hover:text-blue-600 hover:bg-blue-50'
    : tone === 'red' ? 'text-gray-500 hover:text-red-600 hover:bg-red-50'
    : tone === 'indigo' ? 'text-gray-500 hover:text-indigo-700 hover:bg-blue-50'
    : tone === 'green' ? 'text-green-600 hover:bg-gray-100'
    : 'text-gray-500 hover:text-gray-900 hover:bg-gray-100';
  return (
    <button type="button" title={label} aria-label={label} className={cx('inline-flex items-center justify-center rounded-lg transition-colors disabled:opacity-50 flex-shrink-0', toneCls, className)} style={{ width: 44, height: 44, ...(style || {}) }} {...rest}>
      {children}
    </button>
  );
}

// ============================================================
// バッジ / チップ
// ============================================================
type BadgeTone = 'gray' | 'blue' | 'green' | 'red' | 'purple' | 'yellow' | 'amber' | 'indigo';
const BADGE_CLS: Record<BadgeTone, string> = {
  gray: 'bg-gray-100 text-gray-700',
  blue: 'bg-blue-100 text-blue-700',
  green: 'bg-green-100 text-green-700',
  red: 'bg-red-100 text-red-600',
  purple: 'bg-purple-100 text-purple-700',
  yellow: 'bg-yellow-100 text-yellow-700',
  amber: '',
  indigo: 'bg-indigo-100 text-indigo-600',
};
export function Badge({ tone = 'gray', icon, children, className }: { tone?: BadgeTone; icon?: React.ReactNode; children: React.ReactNode; className?: string }) {
  const amber = tone === 'amber' ? { backgroundColor: COLORS.warningSoft, color: COLORS.warning } : undefined;
  return (
    <span className={cx('inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs flex-shrink-0 whitespace-nowrap', BADGE_CLS[tone], className)} style={{ fontWeight: 600, ...(amber || {}) }}>
      {icon}
      {children}
    </span>
  );
}

/** 選択可能なピル（フィルタ・選択肢など）。選択状態は aria-pressed でテーマにも伝わる */
export function Chip({ selected, children, className, style, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement> & { selected?: boolean }) {
  return (
    <button
      type="button"
      aria-pressed={!!selected}
      className={cx('inline-flex items-center gap-1 rounded-full border transition-colors whitespace-nowrap flex-shrink-0', selected ? 'bg-blue-500 text-white border-blue-500' : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50', className)}
      style={{ minHeight: 44, padding: '0 12px', fontSize: 13, fontWeight: 600, ...(style || {}) }}
      {...rest}
    >
      {selected && <Check className="w-3 h-3" />}
      {children}
    </button>
  );
}

// ============================================================
// トグル
// ============================================================
/**
 * スイッチ。
 * ON/OFF の色は **inline style** で塗る（`bg-blue-500` / `bg-gray-300` のクラスは使わない）。
 * themes.css の win98 は `button[class*="bg-"]` の背景を面色で `!important` 上書きするため、
 * クラスで塗ると ON と OFF が同じ灰色になり区別できなくなる。トークン参照なので配色はテーマに追従する。
 * つまみも同じ理由で `bg-white` を使わない（`[class*="bg-white"][class*="rounded"]` に拾われる）。
 * 筐体のクラス `w-12 h-6 rounded-full` はテーマ側のセレクタが見ているので変えないこと。
 */
export function Toggle({ on, onChange, label, hint, disabled }: { on: boolean; onChange: (v: boolean) => void; label?: React.ReactNode; hint?: React.ReactNode; disabled?: boolean }) {
  const control = (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className="relative w-12 h-6 rounded-full transition-colors flex-shrink-0 disabled:opacity-50"
      style={{ backgroundColor: on ? 'var(--color-blue-500)' : 'var(--color-gray-300)' }}
    >
      <span className="absolute rounded-full transition-transform" style={{ top: 2, left: 2, width: 20, height: 20, backgroundColor: 'var(--color-white)', transform: on ? 'translateX(24px)' : 'translateX(0)' }} />
    </button>
  );
  if (!label) return control;
  return (
    <label className="flex items-center justify-between gap-3 cursor-pointer" style={{ minHeight: 44 }}>
      <div className="min-w-0">
        <div className="text-sm text-gray-900" style={{ fontWeight: 600 }}>{label}</div>
        {hint && <div className="text-xs text-gray-500 mt-0.5">{hint}</div>}
      </div>
      {control}
    </label>
  );
}

// ============================================================
// 入力欄
// ============================================================
const INPUT_BASE = 'w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent focus:outline-none bg-white text-gray-900';
const INPUT_STYLE: React.CSSProperties = { fontSize: 16, minHeight: 44, minWidth: 0, maxWidth: '100%', boxSizing: 'border-box' };

export function TextInput({ error, className, style, ...rest }: React.InputHTMLAttributes<HTMLInputElement> & { error?: boolean }) {
  return <input className={cx(INPUT_BASE, error && 'border-red-500', className)} style={{ ...INPUT_STYLE, ...(style || {}) }} {...rest} />;
}

export function TextArea({ error, className, style, rows = 3, ...rest }: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { error?: boolean }) {
  return <textarea rows={rows} className={cx(INPUT_BASE, 'resize-none', error && 'border-red-500', className)} style={{ ...INPUT_STYLE, ...(style || {}) }} {...rest} />;
}

export function SelectInput({ error, className, style, children, ...rest }: React.SelectHTMLAttributes<HTMLSelectElement> & { error?: boolean }) {
  return (
    <div className="relative w-full">
      <select className={cx(INPUT_BASE, 'appearance-none', error && 'border-red-500', className)} style={{ ...INPUT_STYLE, WebkitAppearance: 'none', paddingRight: 36, ...(style || {}) }} {...rest}>
        {children}
      </select>
      <ChevronDown className="w-4 h-4 text-gray-400 absolute pointer-events-none" style={{ right: 12, top: '50%', transform: 'translateY(-50%)' }} />
    </div>
  );
}

/** 見出し無しのインライン編集用入力（テーマで箱型にしない: bg-transparent がマーカー） */
export function InlineInput({ className, style, ...rest }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cx('bg-transparent border-b border-gray-200 focus:border-indigo-500 focus:outline-none flex-1 min-w-0 text-gray-900 w-full', className)}
      style={{ fontSize: 16, minHeight: 40, padding: '4px 4px', ...(style || {}) }}
      {...rest}
    />
  );
}

export function Field({ label, hint, error, required, children, className }: { label?: React.ReactNode; hint?: React.ReactNode; error?: string | null; required?: boolean; children: React.ReactNode; className?: string }) {
  return (
    <div className={cx('space-y-1', className)}>
      {label && (
        <label className="block text-sm text-gray-700" style={{ fontWeight: 600 }}>
          {label}
          {required && <span style={{ color: COLORS.danger, marginLeft: 4 }}>*</span>}
        </label>
      )}
      {children}
      {error ? <p className="text-xs" style={{ color: COLORS.danger }}>{error}</p> : hint ? <p className="text-xs text-gray-500">{hint}</p> : null}
    </div>
  );
}

// ============================================================
// セグメント切替
// ============================================================
export function Segmented<T extends string>({ options, value, onChange, className }: { options: { value: T; label: React.ReactNode; badge?: number }[]; value: T; onChange: (v: T) => void; className?: string }) {
  return (
    <div className={cx('bg-white rounded-xl shadow-sm p-1 flex gap-1 overflow-x-auto', className)}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
          className={cx('flex-1 inline-flex items-center justify-center gap-1 rounded-lg text-sm transition-colors whitespace-nowrap', o.value === value ? 'bg-blue-500 text-white' : 'text-gray-600 hover:bg-gray-100')}
          style={{ minHeight: 40, padding: '0 12px', fontWeight: 600 }}
        >
          {o.label}
          {o.badge !== undefined && o.badge > 0 && (
            <span className={cx('rounded-full text-xs px-1.5', o.value === value ? 'bg-white text-blue-700' : 'bg-gray-100 text-gray-600')} style={{ fontWeight: 700 }}>{o.badge}</span>
          )}
        </button>
      ))}
    </div>
  );
}

// ============================================================
// 進捗バー / スピナー / 空状態 / バナー
// ============================================================
export function ProgressBar({ value, color = COLORS.primary, height = 8, label }: { value: number; color?: string; height?: number; label?: string }) {
  const v = Math.max(0, Math.min(100, value));
  return (
    <div className="h-2 bg-gray-100 rounded-full overflow-hidden" style={{ height }} role="progressbar" aria-valuenow={v} aria-label={label}>
      <div className="h-full rounded-full transition-all" style={{ width: `${v}%`, backgroundColor: color }} />
    </div>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <div className={cx('flex items-center justify-center py-12', className)}>
      <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
    </div>
  );
}

export function EmptyState({ icon, title, text, action }: { icon: React.ReactNode; title: string; text?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="text-center py-12 px-4">
      <div className="mx-auto mb-4 text-gray-300 flex items-center justify-center">{icon}</div>
      <p className="text-gray-700" style={{ fontWeight: 600 }}>{title}</p>
      {text && <p className="text-gray-500 text-sm mt-1">{text}</p>}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}

export function Banner({ tone = 'info', children, className, action }: { tone?: 'info' | 'warning' | 'error' | 'success'; children: React.ReactNode; className?: string; action?: React.ReactNode }) {
  const map = {
    info: { cls: 'bg-blue-50 border border-blue-200', style: {} as React.CSSProperties, icon: <Info className="w-4 h-4 flex-shrink-0 text-blue-600" style={{ marginTop: 2 }} />, text: 'text-blue-800' },
    warning: { cls: 'border', style: { backgroundColor: COLORS.warningSoft, borderColor: COLORS.warningBorder } as React.CSSProperties, icon: <AlertTriangle className="w-4 h-4 flex-shrink-0" style={{ color: COLORS.warning, marginTop: 2 }} />, text: '' },
    error: { cls: 'bg-red-50 border border-red-200', style: {} as React.CSSProperties, icon: <XCircle className="w-4 h-4 flex-shrink-0 text-red-600" style={{ marginTop: 2 }} />, text: 'text-red-700' },
    success: { cls: 'bg-green-50 border border-green-200', style: {} as React.CSSProperties, icon: <CheckCircle2 className="w-4 h-4 flex-shrink-0 text-green-600" style={{ marginTop: 2 }} />, text: 'text-green-700' },
  }[tone];
  return (
    <div className={cx('rounded-lg p-3 flex items-start gap-2', map.cls, className)} style={map.style}>
      {map.icon}
      <div className={cx('text-sm flex-1 min-w-0 whitespace-pre-wrap break-words', map.text)} style={tone === 'warning' ? { color: '#92400e' } : undefined}>{children}</div>
      {action && <div className="flex-shrink-0">{action}</div>}
    </div>
  );
}

// ============================================================
// アバター
// ============================================================
export function Avatar({ name, url, size = 36 }: { name: string; url?: string | null; size?: number }) {
  const initial = (name || 'メ').charAt(0);
  if (url) return <img src={url} alt={name} className="rounded-full object-cover flex-shrink-0" style={{ width: size, height: size }} />;
  return (
    <div className="bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center flex-shrink-0" style={{ width: size, height: size }}>
      <span className="text-white" style={{ fontSize: Math.max(11, Math.round(size * 0.4)), fontWeight: 600 }}>{initial}</span>
    </div>
  );
}

// ============================================================
// ボトムシート / 中央ダイアログ（modalHistory 委譲）
// ============================================================
export interface BottomSheetProps {
  open: boolean;
  onClose: () => void;
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  /** 既定 '85vh' */
  maxHeight?: string;
  /** 閉じるボタンを隠す（footer で明示的に閉じる） */
  hideClose?: boolean;
  /** 暗幕クリックで閉じない */
  persistent?: boolean;
  zIndex?: number;
}

export function BottomSheet({ open, onClose, title, subtitle, children, footer, maxHeight = '85vh', hideClose, persistent, zIndex }: BottomSheetProps) {
  const { render, closing, requestClose } = useAnimatedModal(open, onClose);
  if (!render) return null;
  return (
    <div
      className={cx('fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50', closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in')}
      style={zIndex ? { zIndex } : undefined}
      onClick={persistent ? undefined : requestClose}
    >
      <div
        className={cx('bg-white w-full rounded-t-2xl flex flex-col overflow-hidden', closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up')}
        style={{ maxHeight, maxWidth: 560 }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        {(title || !hideClose) && (
          <div className="bg-white flex items-center justify-between gap-3 px-4 py-3 border-b border-gray-200 flex-shrink-0">
            <div className="min-w-0">
              {title && <h3 className="text-gray-900 truncate" style={{ fontSize: 16, fontWeight: 700 }}>{title}</h3>}
              {subtitle && <p className="text-xs text-gray-500 truncate">{subtitle}</p>}
            </div>
            {!hideClose && (
              <IconButton label="閉じる" onClick={requestClose}><X className="w-5 h-5" /></IconButton>
            )}
          </div>
        )}
        <div className="flex-1 overflow-y-auto px-4 py-4" style={{ overscrollBehavior: 'contain', minHeight: 0, WebkitOverflowScrolling: 'touch' as any }}>
          {children}
        </div>
        {footer && (
          <div className="bg-white border-t border-gray-200 px-4 py-3 flex-shrink-0" style={{ paddingBottom: 'calc(12px + env(safe-area-inset-bottom, 0px))' }}>
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

export function CenterDialog({ open, onClose, title, children, footer, maxWidth = 480, zIndex }: { open: boolean; onClose: () => void; title?: React.ReactNode; children: React.ReactNode; footer?: React.ReactNode; maxWidth?: number; zIndex?: number }) {
  const { render, closing, requestClose } = useAnimatedModal(open, onClose);
  if (!render) return null;
  return (
    <div className={cx('fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50', closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in')} style={zIndex ? { zIndex } : undefined} onClick={requestClose}>
      <div className={cx('bg-white rounded-2xl shadow-2xl w-full flex flex-col overflow-hidden', closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up')} style={{ maxWidth, maxHeight: '85vh' }} onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        {title && (
          <div className="bg-white flex items-center justify-between gap-3 px-4 py-3 border-b border-gray-200 flex-shrink-0">
            <h3 className="text-gray-900 truncate" style={{ fontSize: 16, fontWeight: 700 }}>{title}</h3>
            <IconButton label="閉じる" onClick={requestClose}><X className="w-5 h-5" /></IconButton>
          </div>
        )}
        <div className="flex-1 overflow-y-auto px-4 py-4" style={{ overscrollBehavior: 'contain', minHeight: 0 }}>{children}</div>
        {footer && <div className="bg-white border-t border-gray-200 px-4 py-3 flex-shrink-0">{footer}</div>}
      </div>
    </div>
  );
}

// ============================================================
// 全画面ビュー（ビルダー / 回答画面）
//   マウント時の innerHeight で高さを固定し、キーボード表示中はフッターを隠す
// ============================================================
export function useLockedViewport() {
  const [lockedHeight] = useState(() => (typeof window !== 'undefined' ? window.innerHeight : 0));
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!vv) return;
    const onResize = () => {
      const base = lockedHeight || window.innerHeight;
      setKeyboardOpen(base - vv.height > 150);
    };
    onResize();
    vv.addEventListener('resize', onResize);
    return () => vv.removeEventListener('resize', onResize);
  }, [lockedHeight]);
  return { lockedHeight, keyboardOpen };
}

export interface FullScreenViewProps {
  header: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  /** キーボード表示中もフッターを出す */
  keepFooterOnKeyboard?: boolean;
  bodyRef?: React.Ref<HTMLDivElement>;
  bodyClassName?: string;
  zIndex?: number;
  bg?: 'gray' | 'white';
  viewKey?: string;
}

export function FullScreenView({ header, children, footer, keepFooterOnKeyboard, bodyRef, bodyClassName, zIndex = 50, bg = 'gray', viewKey }: FullScreenViewProps) {
  const { lockedHeight, keyboardOpen } = useLockedViewport();
  return (
    <div
      key={viewKey}
      className={cx('fixed inset-0 z-50 flex flex-col animate-view-enter', bg === 'gray' ? 'bg-gray-50' : 'bg-white')}
      style={{ zIndex, height: lockedHeight ? `${lockedHeight}px` : '100dvh', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
    >
      <div className="bg-white flex-shrink-0 border-b border-gray-200">{header}</div>
      <div ref={bodyRef} className={cx('flex-1 overflow-y-auto', bodyClassName)} style={{ overflowX: 'hidden', overscrollBehavior: 'contain', minHeight: 0, WebkitOverflowScrolling: 'touch' as any }}>
        {children}
      </div>
      {footer && (
        <div className="bg-white border-t border-gray-200 flex-shrink-0" style={{ display: keyboardOpen && !keepFooterOnKeyboard ? 'none' : undefined }}>
          {footer}
        </div>
      )}
    </div>
  );
}

/** 全画面ビューの標準ヘッダー（戻る / タイトル / 右アクション） */
export function ViewHeader({ onBack, backLabel = '戻る', title, subtitle, right }: { onBack: () => void; backLabel?: string; title: React.ReactNode; subtitle?: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 px-2 py-2" style={{ minHeight: 56 }}>
      {/* ハードウェア戻るが使えない iOS PWA では唯一の離脱導線。タップ領域は 44px 以上を維持する */}
      <Button variant="ghost" size="md" onClick={onBack} icon={<ChevronLeftIcon />} aria-label={backLabel} style={{ minHeight: 44, padding: '0 10px' }}>
        <span className="text-sm">{backLabel}</span>
      </Button>
      <div className="flex-1 min-w-0 text-center">
        <div className="text-gray-900 truncate" style={{ fontSize: 15, fontWeight: 700 }}>{title}</div>
        {subtitle && <div className="text-xs text-gray-500 truncate">{subtitle}</div>}
      </div>
      <div className="flex items-center gap-1 flex-shrink-0" style={{ minWidth: 40, justifyContent: 'flex-end' }}>{right}</div>
    </div>
  );
}

function ChevronLeftIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m15 18-6-6 6-6" />
    </svg>
  );
}

// ============================================================
// トースト（アプリ全体の sonner は未マウントなので自前。SurveyApp のルートで <ToastHost /> を 1 つ描画）
// ============================================================
type ToastTone = 'info' | 'success' | 'error';
interface ToastEvent { id: number; message: string; tone: ToastTone; actionLabel?: string; onAction?: () => void; duration: number }
const TOAST_EVENT = 'kw-survey-toast';
let _toastId = 0;

export function toast(message: string, opts: { tone?: ToastTone; actionLabel?: string; onAction?: () => void; duration?: number } = {}) {
  if (typeof window === 'undefined') return;
  const ev: ToastEvent = { id: ++_toastId, message, tone: opts.tone || 'info', actionLabel: opts.actionLabel, onAction: opts.onAction, duration: opts.duration ?? (opts.actionLabel ? 5000 : 2800) };
  window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: ev }));
}

/** 全画面ビューのフッター（約 68px）に被らないよう既定は 84px 上に出す */
export function ToastHost({ bottom = 84 }: { bottom?: number }) {
  const [items, setItems] = useState<ToastEvent[]>([]);
  const timers = useRef<Map<number, number>>(new Map());
  useEffect(() => {
    const handler = (e: Event) => {
      const t = (e as CustomEvent<ToastEvent>).detail;
      setItems((prev) => [...prev.slice(-2), t]);
      const timer = window.setTimeout(() => {
        setItems((prev) => prev.filter((x) => x.id !== t.id));
        timers.current.delete(t.id);
      }, t.duration);
      timers.current.set(t.id, timer);
    };
    window.addEventListener(TOAST_EVENT, handler);
    return () => {
      window.removeEventListener(TOAST_EVENT, handler);
      timers.current.forEach((tm) => window.clearTimeout(tm));
      timers.current.clear();
    };
  }, []);
  const dismiss = useCallback((id: number) => {
    setItems((prev) => prev.filter((x) => x.id !== id));
    const tm = timers.current.get(id);
    if (tm) window.clearTimeout(tm);
  }, []);
  if (!items.length) return null;
  return (
    <div className="fixed left-0 right-0 flex flex-col items-center gap-2 pointer-events-none" style={{ zIndex: 70, bottom: `calc(${bottom}px + env(safe-area-inset-bottom, 0px))`, padding: '0 16px' }}>
      {items.map((t) => (
        <div
          key={t.id}
          className="rounded-full shadow-lg flex items-center gap-3 animate-modal-fade-in"
          style={{ pointerEvents: 'auto', maxWidth: 520, padding: '10px 16px', fontSize: 14, fontWeight: 600, color: '#fff', backgroundColor: t.tone === 'error' ? COLORS.danger : t.tone === 'success' ? COLORS.success : '#1f2937' }}
        >
          <span className="min-w-0 break-words">{t.message}</span>
          {t.actionLabel && (
            <button type="button" className="flex-shrink-0 rounded-full" style={{ padding: '4px 10px', backgroundColor: 'rgba(255,255,255,0.2)', color: '#fff', fontWeight: 700 }} onClick={() => { t.onAction?.(); dismiss(t.id); }}>
              {t.actionLabel}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

// ============================================================
// ユーティリティ
// ============================================================
export function formatDateJa(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

export function formatDateTimeJa(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function relativeTimeJa(iso: string | null | undefined): string {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '';
  const diff = Date.now() - t;
  const m = Math.floor(diff / 60000);
  if (m < 1) return 'たった今';
  if (m < 60) return `${m}分前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}時間前`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}日前`;
  return formatDateJa(iso);
}

/** 締切までの残り表示（過ぎていれば null） */
export function deadlineLabel(deadline: string | null | undefined): { text: string; urgent: boolean } | null {
  if (!deadline) return null;
  const t = new Date(deadline).getTime();
  if (Number.isNaN(t)) return null;
  const diff = t - Date.now();
  if (diff <= 0) return { text: '締切済み', urgent: false };
  const h = Math.floor(diff / 3600000);
  if (h < 1) return { text: `あと${Math.max(1, Math.floor(diff / 60000))}分`, urgent: true };
  if (h < 24) return { text: `あと${h}時間`, urgent: true };
  const d = Math.floor(h / 24);
  return { text: `あと${d}日`, urgent: d <= 2 };
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallthrough */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

/** 外部 URL を開く（ネイティブは Capacitor Browser、Web は新しいタブ）。Google フォームの /edit は /viewform に変換 */
export function openExternal(url: string): void {
  const target = url.replace(/\/edit(?=$|[?#])/, '/viewform');
  const w = window as any;
  const isNative = !!(w.Capacitor && ((typeof w.Capacitor.isNativePlatform === 'function' && w.Capacitor.isNativePlatform()) || w.Capacitor.platform === 'android' || w.Capacitor.platform === 'ios'));
  if (isNative) {
    import('@capacitor/browser')
      .then((m) => m.Browser.open({ url: target }))
      .catch(() => { window.location.href = target; });
    return;
  }
  const win = window.open(target, '_blank', 'noopener,noreferrer');
  if (!win) window.location.href = target;
}

/** IME 変換中の Enter を無視する */
export function isComposingEvent(e: React.KeyboardEvent): boolean {
  return (e.nativeEvent as any).isComposing || e.keyCode === 229;
}
