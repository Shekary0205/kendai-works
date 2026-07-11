/**
 * 部門別メンバー一覧 (藤龍祭実行委員会専用)
 * - 8 部門のボタンを表示し、タップで該当部門のメンバー一覧を表示
 * - メンバーのアイコン、名前、学年、学部学科を表示
 * - メンバータップで UserProfile (詳細画面) を開く
 * - 「出席状況」ボタンでメンバーごとの出席履歴一覧を表示
 */
import { useState, useEffect, useCallback } from 'react';
import {
  ArrowLeft, Users, Loader2, ChevronRight, CheckCircle2, XCircle, ListChecks, Calendar,
} from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { UserProfile } from './UserProfile';
import { useScrollMemory } from '../hooks/useScrollMemory';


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
}

export function DepartmentMembers({ organizationId, onBack, onModalOpenChange }: DepartmentMembersProps) {
  // ビュー: 'select'(部門選択) | 'list'(メンバー一覧) | 'profile'(詳細) | 'attendance'(出席状況)
  const [view, setView] = useState<'select' | 'list' | 'profile' | 'attendance'>('select');
  const [selectedDept, setSelectedDept] = useState<string>('');
  const [selectedMember, setSelectedMember] = useState<{ id: string; name: string } | null>(null);

  // 団体に登録された部門名リスト（順序保持）
  const [departments, setDepartments] = useState<string[]>([]);

  const [members, setMembers] = useState<Member[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);

  const [attendanceData, setAttendanceData] = useState<AttendanceMember[]>([]);
  const [loadingAttendance, setLoadingAttendance] = useState(false);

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
  const fetchMembers = useCallback(async (dept: string) => {
    setLoadingMembers(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        `${apiBase}/organizations/${organizationId}/departments/${encodeURIComponent(dept)}/members`,
        { headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      const r = await res.json();
      if (res.ok && r.success) {
        setMembers(r.members || []);
      } else {
        setMembers([]);
      }
    } catch (e) {
      console.error('[DeptMembers] fetch members error:', e);
      setMembers([]);
    } finally {
      setLoadingMembers(false);
    }
  }, [organizationId]);

  // 出席状況取得
  const fetchAttendance = useCallback(async (dept: string) => {
    setLoadingAttendance(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        `${apiBase}/organizations/${organizationId}/departments/${encodeURIComponent(dept)}/attendance-history`,
        { headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      const r = await res.json();
      if (res.ok && r.success) {
        setAttendanceData(r.members || []);
      } else {
        setAttendanceData([]);
      }
    } catch (e) {
      console.error('[DeptMembers] fetch attendance error:', e);
      setAttendanceData([]);
    } finally {
      setLoadingAttendance(false);
    }
  }, [organizationId]);

  const handleSelectDept = (dept: string) => {
    setSelectedDept(dept);
    navTo('list');
    fetchMembers(dept);
  };

  // 更新ボタン/プルダウン更新で、選択中の部門メンバーを再取得
  useEffect(() => {
    const onRefresh = () => { if (selectedDept) fetchMembers(selectedDept); };
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [selectedDept, fetchMembers]);

  // ===================== 部門選択画面 =====================
  if (view === 'select') {
    return (
      <div key="dept-select" className="max-w-4xl mx-auto space-y-4 animate-view-enter">
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <button
            onClick={onBack}
            className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors text-sm"
          >
            <ArrowLeft className="w-4 h-4" />
            ホームに戻る
          </button>
          <div className="flex items-center gap-3 mb-2">
            <div className="w-10 h-10 bg-blue-50 rounded-lg flex items-center justify-center border border-blue-200">
              <Users className="w-5 h-5 text-blue-500" />
            </div>
            <div>
              <h2 className="text-gray-900 font-bold text-lg">部門別メンバー一覧</h2>
              <p className="text-gray-500 text-xs">部門を選択して所属メンバーを確認</p>
            </div>
          </div>
        </div>

        <div className="bg-white rounded-2xl shadow-lg p-4">
          {departments.length === 0 ? (
            <p className="text-center text-gray-400 text-sm py-8">部門が登録されていません</p>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {departments.map(d => (
                <button
                  key={d}
                  onClick={() => handleSelectDept(d)}
                  className="flex items-center justify-between gap-2 px-4 py-3 bg-gradient-to-br from-blue-50 to-indigo-50 hover:from-blue-100 hover:to-indigo-100 border-2 border-blue-200 hover:border-blue-300 text-blue-800 rounded-xl transition-all font-bold text-sm shadow-sm hover:shadow-md"
                >
                  <span>{d}</span>
                  <ChevronRight className="w-4 h-4 text-blue-500" />
                </button>
              ))}
            </div>
          )}
        </div>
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
          onBack={() => window.history.back()}
        />
      </div>
    );
  }

  // ===================== 出席状況画面 =====================
  if (view === 'attendance') {
    return (
      <AttendanceView
        department={selectedDept}
        loading={loadingAttendance}
        data={attendanceData}
        onBack={() => window.history.back()}
      />
    );
  }

  // ===================== メンバー一覧画面 =====================
  return (
    <div ref={scrollMemoryRef} key="dept-list" className="max-w-4xl mx-auto space-y-4 animate-view-enter">
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <button
          onClick={() => window.history.back()}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors text-sm"
        >
          <ArrowLeft className="w-4 h-4" />
          部門選択に戻る
        </button>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-blue-50 rounded-lg flex items-center justify-center border border-blue-200">
              <Users className="w-5 h-5 text-blue-500" />
            </div>
            <div>
              <h2 className="text-gray-900 font-bold text-lg">{selectedDept}</h2>
              <p className="text-gray-500 text-xs">{members.length}名のメンバー</p>
            </div>
          </div>
          <button
            onClick={() => {
              navTo('attendance');
              fetchAttendance(selectedDept);
            }}
            className="flex items-center justify-center gap-2 px-4 py-2 bg-blue-50 hover:bg-blue-100 text-blue-700 border-2 border-blue-200 rounded-lg transition-colors font-bold text-sm"
          >
            <ListChecks className="w-4 h-4" />
            出席状況
          </button>
        </div>
      </div>

      <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
        {loadingMembers ? (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
          </div>
        ) : members.length === 0 ? (
          <div className="text-center py-12 px-4 bg-blue-50/40">
            <div className="w-16 h-16 bg-blue-50 rounded-2xl flex items-center justify-center mx-auto mb-3 border border-blue-100">
              <Users className="w-8 h-8 text-blue-300" />
            </div>
            <p className="text-gray-700 font-medium text-sm">メンバーがまだいません</p>
            <p className="text-gray-500 text-xs mt-1">部門管理から部門所属を設定してください</p>
          </div>
        ) : (
          <ul className="divide-y divide-gray-100">
            {members.map(m => (
              <li
                key={m.id}
                onClick={() => {
                  setSelectedMember({ id: m.id, name: m.name });
                  navTo('profile');
                }}
                className="flex items-center gap-3 p-4 hover:bg-blue-50/50 active:bg-blue-100/50 cursor-pointer transition-colors"
              >
                {/* アイコン */}
                {m.profileImageUrl ? (
                  <img
                    src={m.profileImageUrl}
                    alt={m.name}
                    className="w-12 h-12 rounded-full object-cover border border-gray-200 flex-shrink-0"
                  />
                ) : (
                  <div className="w-12 h-12 rounded-full bg-gradient-to-br from-blue-400 to-indigo-500 flex items-center justify-center text-white font-bold text-base flex-shrink-0">
                    {m.name.charAt(0)}
                  </div>
                )}
                {/* 名前 / 学年 / 学部学科 */}
                <div className="flex-1 min-w-0">
                  <div className="flex items-baseline gap-2 flex-wrap">
                    <p className="text-gray-900 font-bold text-sm sm:text-base truncate">{m.name}</p>
                    {m.grade && (
                      <span className="px-2 py-0.5 text-[10px] bg-blue-50 text-blue-700 rounded-full font-bold border border-blue-200 flex-shrink-0">
                        {m.grade}年
                      </span>
                    )}
                  </div>
                  {(m.faculty || m.department) && (
                    <p className="text-xs text-gray-500 mt-0.5 truncate">
                      {[m.faculty, m.department].filter(Boolean).join(' / ')}
                    </p>
                  )}
                </div>
                <ChevronRight className="w-4 h-4 text-gray-400 flex-shrink-0" />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

// ===================== 出席状況詳細ビュー =====================
function AttendanceView({ department, loading, data, onBack }: {
  department: string;
  loading: boolean;
  data: AttendanceMember[];
  onBack: () => void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const formatDate = (iso: string) => {
    const d = new Date(iso);
    return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
  };

  return (
    <div key="dept-attendance" className="max-w-4xl mx-auto space-y-4 animate-view-enter">
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <button
          onClick={onBack}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors text-sm"
        >
          <ArrowLeft className="w-4 h-4" />
          メンバー一覧に戻る
        </button>
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-blue-50 rounded-lg flex items-center justify-center border border-blue-200">
            <ListChecks className="w-5 h-5 text-blue-500" />
          </div>
          <div>
            <h2 className="text-gray-900 font-bold text-lg">{department} の出席状況</h2>
            <p className="text-gray-500 text-xs">メンバーをタップして詳細を確認</p>
          </div>
        </div>
      </div>

      <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
          </div>
        ) : data.length === 0 ? (
          <div className="text-center py-12 px-4 bg-blue-50/40">
            <div className="w-16 h-16 bg-blue-50 rounded-2xl flex items-center justify-center mx-auto mb-3 border border-blue-100">
              <Calendar className="w-8 h-8 text-blue-300" />
            </div>
            <p className="text-gray-700 font-medium text-sm">出席状況のデータがまだありません</p>
            <p className="text-gray-500 text-xs mt-1">過去のイベントが記録されると表示されます</p>
          </div>
        ) : (
          <ul className="divide-y divide-gray-100">
            {data.map(m => {
              const isOpen = expandedId === m.id;
              const rate = m.totalCount > 0 ? Math.round((m.attendedCount / m.totalCount) * 100) : 0;
              return (
                <li key={m.id}>
                  {/* メンバーヘッダー (タップで展開) */}
                  <button
                    onClick={() => setExpandedId(isOpen ? null : m.id)}
                    className="w-full flex items-center gap-3 p-4 hover:bg-blue-50/50 active:bg-blue-100/50 transition-colors text-left"
                  >
                    {m.profileImageUrl ? (
                      <img
                        src={m.profileImageUrl}
                        alt={m.name}
                        className="w-10 h-10 rounded-full object-cover border border-gray-200 flex-shrink-0"
                      />
                    ) : (
                      <div className="w-10 h-10 rounded-full bg-gradient-to-br from-blue-400 to-indigo-500 flex items-center justify-center text-white font-bold text-sm flex-shrink-0">
                        {m.name.charAt(0)}
                      </div>
                    )}
                    <div className="flex-1 min-w-0">
                      <p className="text-gray-900 font-bold text-sm truncate">{m.name}</p>
                      {m.totalCount > 0 ? (
                        <div className="flex items-center gap-2 mt-0.5 text-xs">
                          <span className="text-emerald-700 font-medium">出席 {m.attendedCount}</span>
                          <span className="text-gray-300">/</span>
                          <span className="text-rose-700 font-medium">欠席 {m.absentCount}</span>
                          <span className="text-gray-400">({rate}%)</span>
                        </div>
                      ) : (
                        <p className="text-xs text-gray-400 mt-0.5">参加対象イベントなし</p>
                      )}
                    </div>
                    <ChevronRight
                      className={`w-4 h-4 text-gray-400 flex-shrink-0 transition-transform ${isOpen ? 'rotate-90' : ''}`}
                    />
                  </button>

                  {/* 展開: イベント別出席状況 */}
                  {isOpen && (
                    <div className="px-4 pb-3 bg-gray-50/40">
                      {m.events.length === 0 ? (
                        <p className="text-xs text-gray-500 py-2">参加対象のイベントがありません</p>
                      ) : (
                        <ul className="space-y-1.5">
                          {m.events.map(ev => (
                            <li
                              key={ev.id}
                              className={`flex items-center justify-between gap-3 px-3 py-2 rounded-lg border ${
                                ev.attended
                                  ? 'bg-emerald-50 border-emerald-200'
                                  : 'bg-rose-50 border-rose-200'
                              }`}
                            >
                              <div className="flex items-center gap-2 min-w-0 flex-1">
                                {ev.attended ? (
                                  <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0" />
                                ) : (
                                  <XCircle className="w-4 h-4 text-rose-600 flex-shrink-0" />
                                )}
                                <span className="text-sm text-gray-900 font-medium truncate">{ev.title}</span>
                              </div>
                              <div className="flex items-center gap-1 flex-shrink-0">
                                <Calendar className="w-3 h-3 text-gray-400" />
                                <span className="text-xs text-gray-600">{formatDate(ev.eventDate)}</span>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
