/**
 * 年度の切り替え
 * - useFiscalYears: 団体の年度の一覧と「いま見ている年度」を持つ
 * - FiscalYearScreen: 年度を選ぶ画面と、新しい年度を始める画面（管理者のみ）
 *
 * 年度で分かれるのは 会計・案件・議事録・スケジュール・ボード。過去の年度は見るだけ
 * （会計は途中のものを最後まで進められる: 支出伺いは決算まで、予算項目は承認・却下・削除の承認まで、
 *  収入報告は入金確認・取り消し・協賛金領収書の発行と取り消しまで。新しい登録と内容の編集はできない）。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, Loader2, X } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { ConfirmDialog } from './ConfirmDialog';

export interface FiscalYearEntry {
  year: number;
  startedAt: string | null;
  startedByName: string | null;
  current: boolean;
}

export interface FiscalYearState {
  /** 年度の情報を取得できたか（サーバーが未対応のあいだは false で、年度の表示は出さない） */
  available: boolean;
  loading: boolean;
  years: FiscalYearEntry[];
  currentYear: number | null;
  /** いま見ている年度（未取得のときは null = 今の年度） */
  viewYear: number | null;
  /** 過去の年度を見ているか */
  isPast: boolean;
  unsettledExpenseCount: number;
  canStartNext: boolean;
  setViewYear: (year: number) => void;
  reload: () => Promise<void>;
  startNext: (opts: { carryBudgetItems: boolean; carryProjects: boolean }) => Promise<void>;
}

/** 一覧の取得先に、見ている年度を付ける（今の年度のときは何も付けない） */
export function withFiscalYear(url: string, fiscal?: Pick<FiscalYearState, 'isPast' | 'viewYear'> | null): string {
  if (!fiscal || !fiscal.isPast || fiscal.viewYear === null) return url;
  return `${url}${url.includes('?') ? '&' : '?'}fiscalYear=${fiscal.viewYear}`;
}

/**
 * 一覧の取得先とキャッシュのキーに、見ている年度を数字で付ける（今の年度でも付ける）。
 * 今の年度を「年度なし」の URL で取ると、年度が切り替わった前後でキャッシュのキーが同じになり、
 * 前の年度の一覧が「今の年度」として出てしまうため。年度がまだ分からない（サーバーが未対応・取得失敗）ときは付けない。
 */
export function withExplicitFiscalYear(url: string, fiscal?: Pick<FiscalYearState, 'available' | 'viewYear'> | null): string {
  if (!fiscal || !fiscal.available || fiscal.viewYear === null) return url;
  return `${url}${url.includes('?') ? '&' : '?'}fiscalYear=${fiscal.viewYear}`;
}

export function useFiscalYears(organizationId: string): FiscalYearState {
  const [available, setAvailable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [years, setYears] = useState<FiscalYearEntry[]>([]);
  const [currentYear, setCurrentYear] = useState<number | null>(null);
  const [viewYear, setViewYearState] = useState<number | null>(null);
  const [unsettledExpenseCount, setUnsettledExpenseCount] = useState(0);
  const [canStartNext, setCanStartNext] = useState(false);

  const base = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/fiscal-years`;
  // この団体の年度を一度でも取れたか。取れた後の取り直しが一時的に失敗しても、年度の表示（と、年度ごとに
  // 作り直す会計などの画面）を「年度なし」へ戻さない（戻すと開いていた画面や入力途中のフォームが消える）
  const loadedRef = useRef<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(base, { headers: { Authorization: `Bearer ${session.access_token}` } });
      const result = await res.json().catch(() => null);
      if (!res.ok || !result?.success) {
        if (loadedRef.current !== base || res.status === 404) setAvailable(false);
        return;
      }
      setYears(result.years || []);
      setCurrentYear(result.currentYear);
      setUnsettledExpenseCount(result.unsettledExpenseCount || 0);
      setCanStartNext(!!result.canStartNext);
      setAvailable(true);
      loadedRef.current = base;
    } catch {
      if (loadedRef.current !== base) setAvailable(false);
    } finally {
      setLoading(false);
    }
  }, [base]);

  useEffect(() => {
    setViewYearState(null);
    setLoading(true);
    // 団体を切り替えたら、前の団体の年度を出さない
    setAvailable(false);
    setYears([]);
    setCurrentYear(null);
    reload();
  }, [reload]);

  const setViewYear = useCallback((year: number) => {
    setViewYearState(year);
  }, []);

  const startNext = useCallback(async (opts: { carryBudgetItems: boolean; carryProjects: boolean }) => {
    const supabase = createClient();
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('ログインが必要です');
    const res = await fetch(`${base}/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedCurrentYear: currentYear, ...opts }),
    });
    const result = await res.json().catch(() => null);
    if (!res.ok || !result?.success) throw new Error(result?.error || '新しい年度を始められませんでした');
    setViewYearState(null);
    await reload();
  }, [base, currentYear, reload]);

  const effectiveView = viewYear ?? currentYear;
  return {
    available,
    loading,
    years,
    currentYear,
    viewYear: effectiveView,
    isPast: available && currentYear !== null && effectiveView !== null && effectiveView < currentYear,
    unsettledExpenseCount,
    canStartNext,
    setViewYear,
    reload,
    startNext,
  };
}

/** 過去の年度を見ているときに、画面の上に出す 1 行 */
// label: 年度の後ろに付ける説明。会計は途中のもの（承認待ち・入金確認待ちなど）を進められるので「見るだけ」と言わない
export function PastYearNote({ fiscal, onOpen, label = '見るだけ' }: { fiscal?: FiscalYearState | null; onOpen?: () => void; label?: string }) {
  if (!fiscal || !fiscal.isPast) return null;
  return (
    <button type="button" className="kw-note is-info" style={{ width: '100%', textAlign: 'left' }} onClick={onOpen}>
      <span style={{ flex: 1 }}>{fiscal.viewYear}年度（{label}）</span>
      {onOpen && <ChevronRight />}
    </button>
  );
}

interface FiscalYearScreenProps {
  isOpen: boolean;
  onClose: () => void;
  fiscal: FiscalYearState;
  /** 年度を始めたあとに、各画面のデータを取り直してもらう */
  onStarted?: () => void;
}

export function FiscalYearScreen({ isOpen, onClose, fiscal, onStarted }: FiscalYearScreenProps) {
  const m = useAnimatedModal(isOpen, onClose);
  const [page, setPage] = useState<'list' | 'new'>('list');
  const [carryBudgetItems, setCarryBudgetItems] = useState(true);
  const [carryProjects, setCarryProjects] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (isOpen) {
      setPage('list');
      setCarryBudgetItems(true);
      setCarryProjects(true);
      setError('');
      fiscal.reload();
    }
  }, [isOpen]);

  if (!m.render) return null;

  const nextYear = fiscal.currentYear !== null ? fiscal.currentYear + 1 : null;
  const bar: React.CSSProperties = { paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))' };

  const handleStart = async () => {
    setConfirming(false);
    setStarting(true);
    setError('');
    try {
      await fiscal.startNext({ carryBudgetItems, carryProjects });
      onStarted?.();
      setPage('list');
    } catch (e: any) {
      setError(e?.message || '新しい年度を始められませんでした');
    } finally {
      setStarting(false);
    }
  };

  return createPortal(
    <div
      className={`kw kw-full kw-enter${m.closing ? ' is-closing' : ''}`}
      style={{ position: 'fixed', inset: 0, zIndex: 50, paddingTop: 'env(safe-area-inset-top, 0px)' }}
    >
      {page === 'list' ? (
        <>
          <header className="kw-top is-sub" style={{ flex: 'none', maxWidth: 672, width: '100%', margin: '0 auto' }}>
            <button className="kw-icon-btn" aria-label="戻る" onClick={m.requestClose}><ChevronLeft /></button>
            <h1>年度</h1>
            <span className="kw-top-space" />
          </header>
          <main className="kw-body" style={{ gap: 16, flex: 1, minHeight: 0, overflowY: 'auto', maxWidth: 672, width: '100%', margin: '0 auto' }}>
            {fiscal.loading && fiscal.years.length === 0 ? (
              <div style={{ display: 'grid', placeItems: 'center', padding: 40 }}><Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} /></div>
            ) : (
              <div className="kw-group">
                {fiscal.years.map(y => {
                  const on = fiscal.viewYear === y.year;
                  return (
                    <button
                      key={y.year}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      className="kw-row"
                      onClick={() => { fiscal.setViewYear(y.year); m.requestClose(); }}
                    >
                      <span className="kw-row-main"><b>{y.year}年度</b><span>{y.current ? '今の年度' : '見るだけ'}</span></span>
                      <span className={`kw-radio${on ? ' is-on' : ''}`} />
                    </button>
                  );
                })}
              </div>
            )}
          </main>
          {fiscal.canStartNext && nextYear !== null && (
            <div className="kw-actionbar" style={{ ...bar, flex: 'none', maxWidth: 672, width: '100%', margin: '0 auto' }}>
              <button className="kw-btn is-primary" onClick={() => { setError(''); setPage('new'); }}>新しい年度を始める</button>
            </div>
          )}
        </>
      ) : (
        <>
          <header className="kw-top is-sub" style={{ flex: 'none', maxWidth: 672, width: '100%', margin: '0 auto' }}>
            <button className="kw-icon-btn" aria-label="キャンセル" onClick={() => setPage('list')} disabled={starting}><X /></button>
            <h1>新しい年度</h1>
            <span className="kw-top-space" />
          </header>
          <main key="new" className="kw-body kw-swap" style={{ gap: 16, flex: 1, minHeight: 0, overflowY: 'auto', maxWidth: 672, width: '100%', margin: '0 auto' }}>
            <div className="kw-card" style={{ gap: 6 }}>
              <span className="kw-sub">{fiscal.currentYear}年度 →</span>
              <div className="kw-amount">{nextYear}年度</div>
            </div>
            <div className="kw-form">
              <div className="kw-form-row">
                <div style={{ flex: 1, fontSize: 16, fontWeight: 500 }}>予算項目を引き継ぐ</div>
                <button type="button" className={`kw-switch${carryBudgetItems ? ' is-on' : ''}`} aria-label="予算項目を引き継ぐ" aria-pressed={carryBudgetItems} onClick={() => setCarryBudgetItems(v => !v)} />
              </div>
              <div className="kw-form-row">
                <div style={{ flex: 1, fontSize: 16, fontWeight: 500 }}>進行中の案件を引き継ぐ</div>
                <button type="button" className={`kw-switch${carryProjects ? ' is-on' : ''}`} aria-label="進行中の案件を引き継ぐ" aria-pressed={carryProjects} onClick={() => setCarryProjects(v => !v)} />
              </div>
            </div>
            {fiscal.unsettledExpenseCount > 0 && (
              <div className="kw-note"><span style={{ flex: 1 }}>決算が済んでいない支出伺い {fiscal.unsettledExpenseCount}件</span></div>
            )}
            {error && <div className="kw-note" style={{ background: 'var(--kw-ng-soft)', color: 'var(--kw-ng)' }}>{error}</div>}
          </main>
          <div className="kw-actionbar" style={{ ...bar, flex: 'none', maxWidth: 672, width: '100%', margin: '0 auto' }}>
            <button className="kw-btn is-primary" onClick={() => setConfirming(true)} disabled={starting}>
              {starting ? (<><Loader2 className="animate-spin" style={{ width: 18, height: 18 }} />切り替え中...</>) : `${nextYear}年度を始める`}
            </button>
          </div>
        </>
      )}
      <ConfirmDialog
        isOpen={confirming}
        title={`${nextYear}年度を始めますか`}
        message={`${fiscal.currentYear}年度は見るだけになります（途中の支出伺い・承認待ちの予算項目・入金確認待ちの収入は、そのまま最後まで進められます）。元には戻せません。`}
        confirmText="始める"
        danger
        onConfirm={handleStart}
        onCancel={() => setConfirming(false)}
      />
    </div>,
    document.body,
  );
}
