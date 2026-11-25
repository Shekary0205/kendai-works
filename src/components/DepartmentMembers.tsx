/**
 * 部門別メンバー一覧 (藤龍祭実行委員会専用)
 * - 8 部門のボタンを表示し、タップで該当部門のメンバー一覧を表示
 * - メンバーのアイコン、名前、学年、学部学科を表示
 * - メンバータップで UserProfile (詳細画面) を開く
 * - 「出席状況」ボタンでメンバーごとの出席履歴一覧を表示
 */
import { useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronLeft, Users, Loader2, ChevronRight, CheckCircle2, XCircle, ListChecks, Calendar, X,
} from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { UserProfile } from './UserProfile';
import { MemberSearchInput, useMemberSearch } from './MemberSearchInput';
import { useScrollMemory } from '../hooks/useScrollMemory';
import { PastYearNote, withExplicitFiscalYear, type FiscalYearState } from './FiscalYear';


interface Member {
  id: string;
  name: string;
  email: string;
  profileImageUrl?: string | null;
  faculty?: string;
  department?: string;
  course?: string;
  grade?: string;
  role?: string;
  position?: string;
}

interface AttendanceMember {
  id: string;
  name: string;
  profileImageUrl?: string | null;
  totalCount: number;
  attendedCount: number;
  absentCount: number;
  events: { id: string; title: string; eventDate: string; attended: boolean }[];
}

interface DepartmentMembersProps {
  organizationId: string;
  onBack: () => void;
  onModalOpenChange?: (open: boolean) => void;
  /** いま見ている年度。出席状況はこの年度の予定だけで集計する */
  fiscal?: FiscalYearState | null;
  onOpenFiscalYear?: () => void;
}

type PickedMember = { id: string; name: string; profileImageUrl?: string | null };

const Avatar = ({ name, url }: { name: string; url?: string | null }) => url ? (
  <img src={url} alt="" style={{ width: 40, height: 40, borderRadius: '50%', objectFit: 'cover', flex: 'none' }} />
) : (
  <span className="kw-avatar">{(name || '?').charAt(0)}</span>
);

const formatDate = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
};

import { usePcLayout } from '../hooks/usePcLayout';
import { PcPageHead, pcWide } from './PcPageHead';

export function DepartmentMembers({ organizationId, onBack, onModalOpenChange, fiscal, onOpenFiscalYear }: DepartmentMembersProps) {
  const isPc = usePcLayout();
  const pcRoot = pcWide(rootStyle);
  // ビュー: 'select'(部門選択) | 'list'(メンバー一覧) | 'profile'(詳細) | 'attendance'(出席状況)
  const [view, setView] = useState<'select' | 'list' | 'profile' | 'attendance'>('select');
  const [selectedDept, setSelectedDept] = useState<string>('');
  const [selectedMember, setSelectedMember] = useState<{ id: string; name: string; profileImageUrl?: string | null } | null>(null);

  // 団体に登録された部門名リスト（順序保持）
  const [departments, setDepartments] = useState<string[]>([]);

  const [members, setMembers] = useState<Member[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const memberSearch = useMemberSearch(organizationId);
  const shownMembers = members.filter(memberSearch.matches);

  const [attendanceData, setAttendanceData] = useState<AttendanceMember[]>([]);
  const [loadingAttendance, setLoadingAttendance] = useState(false);
  // 出席状況で集計する年度 (年度を取れないあいだは null = サーバーの今の年度)
  const attYear = fiscal?.available ? fiscal.viewYear : null;

  const supabase = createClient();
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;
  // 内部ビューごとにスクロール位置を保存／復元
  const scrollMemoryRef = useScrollMemory<HTMLDivElement>(view);

  // タブバー非表示制御
  useEffect(() => {
    onModalOpenChange?.(view !== 'select');
  }, [view, onModalOpenChange]);
  useEffect(() => {
    return () => onModalOpenChange?.(false);
  }, [onModalOpenChange]);

  // 内部ビューの戻る処理（実 history エントリで1段ずつ管理）。
  //
  // この画面はホームから開くフルスクリーンオーバーレイで、Dashboard が
  // {homeOverlay:'deptMembers'} の実 history エントリで表示を管理している。
  // その上に各内部ビュー(list/profile/attendance)を deptView 付きの実エントリとして
  // 積み、専用 popstate で1段ずつ戻す。modalHistory のマーカー共有に依存しないため、
  // 多段(select→list→profile)でも「戻る→ホーム」に飛ばず確実に1つ前へ戻る。
  const navTo = useCallback((next: 'list' | 'profile' | 'attendance') => {
    try {
      window.history.pushState({ ...(window.history.state || {}), deptView: next }, '', window.location.href);
    } catch { /* ignore */ }
    setView(next);
  }, []);
  useEffect(() => {
    const handler = (e: PopStateEvent) => {
      const st = e.state as { homeOverlay?: string; deptView?: string } | null;
      // オーバーレイ外（homeOverlay が deptMembers でない）への戻りは Dashboard が処理。
      if (st?.homeOverlay !== 'deptMembers') return;
      const dv = st?.deptView;
      // 着地先の deptView に応じて内部ビューを復元（無ければ select）。
      setView(dv === 'profile' ? 'profile' : dv === 'attendance' ? 'attendance' : dv === 'list' ? 'list' : 'select');
    };
    window.addEventListener('popstate', handler);
    return () => window.removeEventListener('popstate', handler);
  }, []);

  // 団体の部門リストを取得
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { data } = await supabase
          .from('organization_departments')
          .select('name, created_at')
          .eq('organization_id', organizationId)
          .order('created_at', { ascending: true });
        if (!cancelled) setDepartments((data || []).map((r: any) => r.name as string));
      } catch (e) {
        console.error('[DepartmentMembers] fetch dept list error:', e);
      }
    })();
    return () => { cancelled = true; };
  }, [organizationId]);

  // 部門メンバー取得
  const membersReq = useRef(0);
  const attendanceReq = useRef(0);
  const fetchMembers = useCallback(async (dept: string) => {
    const req = ++membersReq.current;
    setLoadingMembers(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        `${apiBase}/organizations/${organizationId}/departments/${encodeURIComponent(dept)}/members`,
        { headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      const r = await res.json();
      if (req !== membersReq.current) return;
      if (res.ok && r.success) {
        setMembers(r.members || []);
      } else {
        setMembers([]);
      }
    } catch (e) {
      console.error('[DeptMembers] fetch members error:', e);
      if (req === membersReq.current) setMembers([]);
    } finally {
      if (req === membersReq.current) setLoadingMembers(false);
    }
  }, [organizationId]);

  // 出席状況取得
  const fetchAttendance = useCallback(async (dept: string) => {
    const req = ++attendanceReq.current;
    setLoadingAttendance(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        withExplicitFiscalYear(`${apiBase}/organizations/${organizationId}/departments/${encodeURIComponent(dept)}/attendance-history`,
          attYear !== null ? { available: true, viewYear: attYear } : null),
        { headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      const r = await res.json();
      if (req !== attendanceReq.current) return;
      if (res.ok && r.success) {
        setAttendanceData(r.members || []);
      } else {
        setAttendanceData([]);
      }
    } catch (e) {
      console.error('[DeptMembers] fetch attendance error:', e);
      if (req === attendanceReq.current) setAttendanceData([]);
    } finally {
      if (req === attendanceReq.current) setLoadingAttendance(false);
    }
  }, [organizationId, attYear]);

  // 出席状況を開いているあいだに年度が変わったら (年度の読み込み完了・切り替え) 取り直す
  const attYearRef = useRef(attYear);
  useEffect(() => {
    if (attYearRef.current === attYear) return;
    attYearRef.current = attYear;
    if (view === 'attendance' && selectedDept) fetchAttendance(selectedDept);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attYear]);

  const handleSelectDept = (dept: string) => {
    setSelectedDept(dept);
    memberSearch.setQuery('');
    navTo('list');
    fetchMembers(dept);
  };

  // 更新ボタン/プルダウン更新で、選択中の部門メンバーを再取得
  useEffect(() => {
    const onRefresh = () => { if (selectedDept) fetchMembers(selectedDept); };
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [selectedDept, fetchMembers]);

  // ===================== PC: 1画面 (左に部門とメンバー、右に詳細) =====================
  // PC では部門を選ぶ画面を挟まず、最初の部門を開いておき、上の部門の切り替えで移る。
  useEffect(() => {
    if (!isPc || selectedDept || departments.length === 0) return;
    setSelectedDept(departments[0]);
    fetchMembers(departments[0]);
  }, [isPc, selectedDept, departments, fetchMembers]);

  const [pcAttSel, setPcAttSel] = useState<string | null>(null);
  const attSearch = useMemberSearch(organizationId);

  const switchDept = (dept: string) => {
    if (dept === selectedDept) return;
    setSelectedDept(dept);
    setSelectedMember(null);
    setPcAttSel(null);
    memberSearch.setQuery('');
    attSearch.setQuery('');
    fetchMembers(dept);
    if (view === 'attendance') fetchAttendance(dept);
  };

  if (isPc) {
    const isAtt = view === 'attendance';
    const deptChips = departments.length > 1 && (
      <div className="kw-chips is-white" style={{ flexWrap: 'wrap' }} aria-label="部門を選ぶ">
        {departments.map(d => (
          <button key={d} type="button" className={`kw-chip${d === selectedDept ? ' is-on' : ''}`} aria-pressed={d === selectedDept} onClick={() => switchDept(d)}>{d}</button>
        ))}
      </div>
    );
    const spinner = (
      <div style={{ display: 'flex', justifyContent: 'center', padding: 40 }}>
        <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
      </div>
    );
    const rowStyle = (sel: boolean): React.CSSProperties => ({
      cursor: 'pointer', textAlign: 'left',
      ...(sel ? { background: 'var(--kw-p-soft)', boxShadow: 'inset 3px 0 0 var(--kw-p)' } : null),
    });

    // ---- 右側 ----
    let pane: React.ReactNode;
    if (!isAtt) {
      pane = !selectedMember ? (
        <div className="kw pc-pane is-empty">メンバーを選ぶと、ここに詳しい情報が出ます</div>
      ) : (
        <div className="kw pc-pane" key={selectedMember.id} style={{ display: 'flex', flexDirection: 'column' }}>
          <div className="pc-pane-head">
            <button type="button" className="pc-acc-back" style={{ margin: 0 }} onClick={() => setSelectedMember(null)}><X />閉じる</button>
          </div>
          <div style={{ overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0, flex: 1 }}>
            <UserProfile
              embedded
              userId={selectedMember.id}
              userName={selectedMember.name}
              imageUrl={selectedMember.profileImageUrl}
              onBack={() => setSelectedMember(null)}
            />
          </div>
        </div>
      );
    } else {
      const m = attendanceData.find(a => a.id === pcAttSel);
      pane = !m ? (
        <div className="kw pc-pane is-empty">メンバーを選ぶと、ここに出席の記録が出ます</div>
      ) : (
        <div className="kw pc-pane" key={m.id} style={{ display: 'flex', flexDirection: 'column' }}>
          <div className="pc-pane-head">
            <button type="button" className="pc-acc-back" style={{ margin: 0 }} onClick={() => setPcAttSel(null)}><X />閉じる</button>
          </div>
          <div className="kw-swap" style={{ overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0, flex: 1, padding: '0 16px 24px', display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 820, width: '100%', margin: '0 auto' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
              <Avatar name={m.name} url={m.profileImageUrl} />
              <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                <b style={{ fontSize: 20 }} className="kw-ellip">{m.name}</b>
                <span className="kw-sub">{selectedDept}</span>
              </span>
            </div>
            <div style={{ display: 'flex', gap: 12 }}>
              <div className="kw-card" style={{ flex: 1, gap: 2 }}><span className="kw-sub">出席</span><b className="kw-num" style={{ fontSize: 24, color: 'var(--kw-ok)' }}>{m.attendedCount}</b></div>
              <div className="kw-card" style={{ flex: 1, gap: 2 }}><span className="kw-sub">欠席</span><b className="kw-num" style={{ fontSize: 24, color: 'var(--kw-ng)' }}>{m.absentCount}</b></div>
              <div className="kw-card" style={{ flex: 1, gap: 2 }}><span className="kw-sub">対象の予定</span><b className="kw-num" style={{ fontSize: 24 }}>{m.totalCount}</b></div>
            </div>
            {m.events.length === 0 ? (
              <p className="kw-sub" style={{ padding: '4px 2px' }}>参加対象のイベントがありません</p>
            ) : (
              <div className="kw-card" style={{ padding: 0, overflow: 'hidden' }}>
                <table className="pc-tbl">
                  <thead><tr><th>予定</th><th>日付</th><th>出欠</th></tr></thead>
                  <tbody>
                    {m.events.map(ev => (
                      <tr key={ev.id} style={{ cursor: 'default' }}>
                        <td className="is-grow"><b className="kw-ellip" style={{ fontWeight: 600 }}>{ev.title}</b></td>
                        <td className="is-nowrap kw-num">{formatDate(ev.eventDate)}</td>
                        <td className="is-nowrap">
                          {ev.attended ? (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--kw-ok)', fontWeight: 600 }}><CheckCircle2 style={{ width: 18, height: 18 }} />出席</span>
                          ) : (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--kw-ng)', fontWeight: 600 }}><XCircle style={{ width: 18, height: 18 }} />欠席</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      );
    }

    // ---- 左側 ----
    const shownAtt = attendanceData.filter(attSearch.matches);
    const list = !isAtt ? (
      loadingMembers ? spinner
      : members.length === 0 ? (
        <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center' }}>
          <span className="kw-ic"><Users /></span>
          <p style={{ fontWeight: 600 }}>メンバーがまだいません</p>
          <p className="kw-sub">メンバー管理の「部門管理」から所属を設定してください</p>
        </div>
      ) : (
        <>
          <MemberSearchInput value={memberSearch.query} onChange={memberSearch.setQuery} />
          <div className="kw-sub" style={{ fontSize: 13, padding: '0 4px', marginTop: -4 }}>
            <b className="kw-num" style={{ fontSize: 15, color: 'var(--kw-text)' }}>{shownMembers.length}</b>人
            {memberSearch.isActive && <span>（全{members.length}人）</span>}
          </div>
          <div className="kw-group kw-swap" key={`${selectedDept}|${memberSearch.query}`}>
            {shownMembers.length === 0 && (
              <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
            )}
            {shownMembers.map(m => {
              const sel = selectedMember?.id === m.id;
              const sub = [m.position, [m.faculty, m.department].filter(Boolean).join(' / '), m.grade ? `${m.grade}年` : ''].filter(Boolean).join(' ・ ');
              return (
                <button key={m.id} type="button" className="kw-row kw-press" aria-current={sel ? 'true' : undefined} style={rowStyle(sel)}
                  onClick={() => setSelectedMember({ id: m.id, name: m.name, profileImageUrl: m.profileImageUrl })}>
                  <Avatar name={m.name} url={m.profileImageUrl} />
                  <span className="kw-row-main">
                    <b className="kw-ellip">{m.name}</b>
                    {sub && <span className="kw-ellip">{sub}</span>}
                  </span>
                  <ChevronRight className="kw-chev" />
                </button>
              );
            })}
          </div>
        </>
      )
    ) : (
      loadingAttendance ? spinner
      : attendanceData.length === 0 ? (
        <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center' }}>
          <span className="kw-ic"><Calendar /></span>
          <p style={{ fontWeight: 600 }}>出席状況のデータがまだありません</p>
          <p className="kw-sub">{attYear !== null ? `${attYear}年度の` : ''}開催済みのイベントが記録されると表示されます</p>
        </div>
      ) : (
        <>
          <MemberSearchInput value={attSearch.query} onChange={attSearch.setQuery} />
          <div className="kw-group kw-swap" key={`${selectedDept}|att|${attSearch.query}`}>
            {shownAtt.length === 0 && (
              <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
            )}
            {shownAtt.map(m => {
              const sel = pcAttSel === m.id;
              return (
                <button key={m.id} type="button" className="kw-row kw-press" aria-current={sel ? 'true' : undefined} style={rowStyle(sel)} onClick={() => setPcAttSel(m.id)}>
                  <Avatar name={m.name} url={m.profileImageUrl} />
                  <span className="kw-row-main">
                    <b className="kw-ellip">{m.name}</b>
                    <span>{m.totalCount > 0 ? `出席 ${m.attendedCount} / 欠席 ${m.absentCount}` : '参加対象イベントなし'}</span>
                  </span>
                  <ChevronRight className="kw-chev" />
                </button>
              );
            })}
          </div>
        </>
      )
    );

    return (
      <div key={isAtt ? 'dept-pc-att' : 'dept-pc'} className="kw kw-enter pc-split" style={{ ...pcWide(rootStyle), margin: 0 }}>
        {createPortal(pane, document.body)}
        {isAtt ? (
          <PcPageHead title="出席状況" backLabel="部門別メンバー" onBack={() => window.history.back()} />
        ) : (
          <PcPageHead title="部門別メンバー">
            {selectedDept && (
              <button className="kw-btn is-secondary" style={{ background: 'var(--kw-surface)' }} onClick={() => { setPcAttSel(null); attSearch.setQuery(''); navTo('attendance'); fetchAttendance(selectedDept); }}>
                <ListChecks />出席状況
              </button>
            )}
          </PcPageHead>
        )}
        <main className="kw-body" style={{ gap: 14 }}>
          {isAtt && <PastYearNote fiscal={fiscal} onOpen={onOpenFiscalYear} />}
          {departments.length === 0 ? (
            <p className="kw-sub" style={{ textAlign: 'center', padding: 32 }}>部門が登録されていません</p>
          ) : (
            <>
              {deptChips}
              {departments.length === 1 && <p className="kw-sub" style={{ padding: '0 4px', fontWeight: 600 }}>{selectedDept}</p>}
              {list}
            </>
          )}
        </main>
      </div>
    );
  }

  // ===================== 部門選択画面 =====================
  if (view === 'select') {
    return (
      <div key="dept-select" className="kw kw-enter" style={isPc ? pcRoot : rootStyle}>
        {isPc ? <PcPageHead title="部門別メンバー一覧" /> : (
        <header className="kw-top is-sub">
          <button className="kw-icon-btn" aria-label="戻る" onClick={onBack}><ChevronLeft /></button>
          <h1>部門別メンバー一覧</h1>
          <span className="kw-top-space" />
        </header>
        )}
        <main className="kw-body" style={{ gap: 16 }}>
          {departments.length === 0 ? (
            <p className="kw-sub" style={{ textAlign: 'center', padding: 32 }}>部門が登録されていません</p>
          ) : (
            <div className="kw-group">
              {departments.map(d => (
                <button key={d} className="kw-row" onClick={() => handleSelectDept(d)} style={{ textAlign: 'left' }}>
                  <span className="kw-ic is-p"><Users /></span>
                  <span className="kw-row-main"><b className="kw-ellip">{d}</b></span>
                  <ChevronRight className="kw-chev" />
                </button>
              ))}
            </div>
          )}
        </main>
      </div>
    );
  }

  // ===================== メンバー詳細 (UserProfile) =====================
  // animate-view-fade は opacity のみで transform を使わないため
  // containing block を生成せず、UserProfile 内の position:fixed 要素も
  // 正しく viewport 基準で表示される (animate-view-enter は transform を
  // 使うので避ける)
  if (view === 'profile' && selectedMember) {
    return (
      <div ref={scrollMemoryRef} key="dept-profile" className="animate-view-fade">
        <UserProfile
          userId={selectedMember.id}
          userName={selectedMember.name}
          imageUrl={selectedMember.profileImageUrl}
          onBack={() => window.history.back()}
        />
      </div>
    );
  }

  // ===================== 出席状況画面 =====================
  if (view === 'attendance') {
    return (
      <AttendanceView
        organizationId={organizationId}
        department={selectedDept}
        loading={loadingAttendance}
        data={attendanceData}
        year={attYear}
        yearNote={<PastYearNote fiscal={fiscal} onOpen={onOpenFiscalYear} />}
        onBack={() => window.history.back()}
      />
    );
  }

  // ===================== メンバー一覧画面 =====================
  return (
    <div ref={scrollMemoryRef} key="dept-list" className="kw kw-enter" style={isPc ? pcRoot : rootStyle}>
      {isPc ? (
        <PcPageHead title={selectedDept} backLabel="部門別メンバー一覧" onBack={() => window.history.back()}>
          <button
            className="kw-btn is-tonal"
            onClick={() => {
              navTo('attendance');
              fetchAttendance(selectedDept);
            }}
          >
            <ListChecks />
            出席状況
          </button>
        </PcPageHead>
      ) : (
      <header className="kw-top is-sub">
        <button className="kw-icon-btn" aria-label="戻る" onClick={() => window.history.back()}><ChevronLeft /></button>
        <h1>{selectedDept}</h1>
        <span className="kw-top-space" />
      </header>
      )}
      <main className="kw-body" style={{ gap: 16 }}>
        <div style={{ display: isPc ? 'none' : 'flex', alignItems: 'center', gap: 12 }}>
          <span className="kw-pill is-info">{members.length}名のメンバー</span>
          <span style={{ flex: 1 }} />
          <button
            className="kw-btn is-tonal is-sm"
            onClick={() => {
              navTo('attendance');
              fetchAttendance(selectedDept);
            }}
          >
            <ListChecks />
            出席状況
          </button>
        </div>

        {!loadingMembers && members.length > 0 && (
          <MemberSearchInput value={memberSearch.query} onChange={memberSearch.setQuery} />
        )}

        {loadingMembers ? (
          <div style={{ display: 'flex', justifyContent: 'center', padding: 40 }}>
            <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
          </div>
        ) : members.length === 0 ? (
          <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center' }}>
            <span className="kw-ic"><Users /></span>
            <p style={{ fontWeight: 600 }}>メンバーがまだいません</p>
            <p className="kw-sub">部門管理から部門所属を設定してください</p>
          </div>
        ) : shownMembers.length === 0 ? (
          <div className="kw-group">
            <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
          </div>
        ) : isPc ? (
          <div className="kw-card" style={{ padding: 0, overflow: 'hidden' }}>
            <table className="pc-tbl">
              <thead>
                <tr><th>名前（{memberSearch.isActive ? `${shownMembers.length} / ` : ''}{members.length}名）</th><th>学部・学科</th><th>学年</th></tr>
              </thead>
              <tbody>
                {shownMembers.map(m => (
                  <tr key={m.id} onClick={() => { setSelectedMember({ id: m.id, name: m.name, profileImageUrl: m.profileImageUrl }); navTo('profile'); }}>
                    <td className="is-grow">
                      <span style={{ display: 'flex', alignItems: 'center', gap: 14, minWidth: 0 }}>
                        {m.profileImageUrl ? (
                          <img src={m.profileImageUrl} alt="" style={{ width: 40, height: 40, borderRadius: '50%', objectFit: 'cover', flex: 'none' }} />
                        ) : (
                          <span className="kw-avatar">{m.name.charAt(0)}</span>
                        )}
                        <b className="kw-ellip" style={{ fontWeight: 600 }}>{m.name}</b>
                      </span>
                    </td>
                    <td className="is-nowrap">{[m.faculty, m.department].filter(Boolean).join(' / ')}</td>
                    <td className="is-nowrap">{m.grade ? `${m.grade}年` : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="kw-group">
            {shownMembers.map(m => (
              <button
                key={m.id}
                className="kw-row"
                style={{ textAlign: 'left' }}
                onClick={() => {
                  setSelectedMember({ id: m.id, name: m.name, profileImageUrl: m.profileImageUrl });
                  navTo('profile');
                }}
              >
                {m.profileImageUrl ? (
                  <img src={m.profileImageUrl} alt={m.name} style={{ width: 40, height: 40, borderRadius: '50%', objectFit: 'cover', flex: 'none' }} />
                ) : (
                  <span className="kw-avatar">{m.name.charAt(0)}</span>
                )}
                <span className="kw-row-main">
                  <b className="kw-ellip">{m.name}</b>
                  {(m.faculty || m.department) && (
                    <span className="kw-ellip">{[m.faculty, m.department].filter(Boolean).join(' / ')}</span>
                  )}
                </span>
                {m.grade && <span className="kw-pill is-info">{m.grade}年</span>}
                <ChevronRight className="kw-chev" />
              </button>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}

const rootStyle: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };

// ===================== 出席状況詳細ビュー =====================
function AttendanceView({ organizationId, department, loading, data, year, yearNote, onBack }: {
  organizationId: string;
  department: string;
  loading: boolean;
  data: AttendanceMember[];
  year: number | null;
  yearNote?: React.ReactNode;
  onBack: () => void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const search = useMemberSearch(organizationId);
  const shownData = data.filter(search.matches);

  return (
    <div key="dept-attendance" className="kw kw-enter" style={rootStyle}>
      <header className="kw-top is-sub">
        <button className="kw-icon-btn" aria-label="戻る" onClick={onBack}><ChevronLeft /></button>
        <h1>{department} の出席状況</h1>
        <span className="kw-top-space" />
      </header>
      <main className="kw-body" style={{ gap: 16 }}>
        {yearNote}
        {loading ? (
          <div style={{ display: 'flex', justifyContent: 'center', padding: 40 }}>
            <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
          </div>
        ) : data.length === 0 ? (
          <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center' }}>
            <span className="kw-ic"><Calendar /></span>
            <p style={{ fontWeight: 600 }}>出席状況のデータがまだありません</p>
            <p className="kw-sub">{year !== null ? `${year}年度の` : ''}開催済みのイベントが記録されると表示されます</p>
          </div>
        ) : (
          <>
          <MemberSearchInput value={search.query} onChange={search.setQuery} />
          <div className="kw-group">
            {shownData.length === 0 && (
              <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
            )}
            {shownData.map(m => {
              const isOpen = expandedId === m.id;
              return (
                <div key={m.id} style={{ display: 'flex', flexDirection: 'column' }}>
                  <button
                    className="kw-row"
                    style={{ textAlign: 'left' }}
                    onClick={() => setExpandedId(isOpen ? null : m.id)}
                  >
                    {m.profileImageUrl ? (
                      <img src={m.profileImageUrl} alt={m.name} style={{ width: 40, height: 40, borderRadius: '50%', objectFit: 'cover', flex: 'none' }} />
                    ) : (
                      <span className="kw-avatar">{m.name.charAt(0)}</span>
                    )}
                    <span className="kw-row-main">
                      <b className="kw-ellip">{m.name}</b>
                      {m.totalCount > 0 ? (
                        <span>出席 {m.attendedCount} / 欠席 {m.absentCount}</span>
                      ) : (
                        <span>参加対象イベントなし</span>
                      )}
                    </span>
                    <ChevronRight className="kw-chev" style={{ transform: isOpen ? 'rotate(90deg)' : undefined }} />
                  </button>

                  {isOpen && (
                    <div className="kw-swap" style={{ padding: '0 16px 14px' }}>
                      {m.events.length === 0 ? (
                        <p className="kw-sub" style={{ padding: '4px 2px' }}>参加対象のイベントがありません</p>
                      ) : (
                        <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
                          {m.events.map(ev => (
                            <div key={ev.id} className="kw-row" style={{ minHeight: 52, gap: 10 }}>
                              {ev.attended ? (
                                <CheckCircle2 style={{ width: 20, height: 20, color: 'var(--kw-ok)' }} />
                              ) : (
                                <XCircle style={{ width: 20, height: 20, color: 'var(--kw-ng)' }} />
                              )}
                              <span className="kw-row-main"><b className="kw-ellip" style={{ fontSize: 14 }}>{ev.title}</b></span>
                              <span className="kw-sub kw-num">{formatDate(ev.eventDate)}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          </>
        )}
      </main>
    </div>
  );
}
