/**
 * ボード機能（投稿型情報共有）
 * - チャットを廃止し、その枠に新設した機能
 * - 投稿(テキスト＋画像)、コメント、公開範囲(団体全体/部門)、一覧・検索
 * - 一覧・コメントの読み取りは負荷軽減のため直接Supabase/最小限のEdge呼び出し
 */
import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
  Plus, Loader2, X, Search, MessageSquare, Trash2, Pencil, ImagePlus,
  Send, Globe, Users, User, ArrowLeft, Calendar, AlertCircle, Pin,
  EyeOff, BarChart3,
} from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { ConfirmDialog } from './ConfirmDialog';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { useIOSPWA } from '../hooks/useIOSPWA';

interface BoardMember { id: string; name: string }

interface BoardProps {
  organizationId: string;
  organizationName: string;
  currentUserId: string;
  currentUserName: string;
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary';
  organizationMembers?: BoardMember[];
  initialPostId?: string;
  onClearInitialPost?: () => void;
  onMessagesRead?: () => void;
  onDetailChange?: (open: boolean) => void;
}

type BoardVisibility = 'organization' | 'department' | 'members';

// ---- 投票（2択ポール） ----
interface BoardPollOption { label: string; color: string }
interface BoardPoll { options: BoardPollOption[] }
// 集計: counts=[選択肢1の票数, 選択肢2の票数], mine=自分の票(0=未投票)
interface PollStat { counts: [number, number]; mine: 0 | 1 | 2 }

// ---- 匿名お題箱 ----
// created_by はサーバー側にのみ保存され、API応答には含まれない（匿名保証）
interface AnonTopic { id: string; title: string; created_at: string; answerCount: number; isMine: boolean; canDelete: boolean }
interface AnonAnswer { id: string; content: string; created_at: string; isMine: boolean; canDelete: boolean }

interface BoardPost {
  id: string;
  organization_id: string;
  title: string;
  content: string;
  visibility: BoardVisibility;
  department: string | null;
  departments?: string[] | null;
  member_ids?: string[] | null;
  pinned?: boolean;
  pinned_at?: string | null;
  image_paths: string[];
  poll?: BoardPoll | null;
  created_by: string;
  created_by_name?: string;
  created_at: string;
  updated_at: string;
  image_urls?: string[];
}

interface BoardComment {
  id: string;
  board_post_id: string;
  user_id: string;
  content: string;
  created_at: string;
  userName: string;
  isOwn: boolean;
}

// 投稿の公開対象部門リスト（新: departments 配列 / 旧: 単一 department）
const getPostDepartments = (p: BoardPost): string[] =>
  (p.departments && p.departments.length > 0)
    ? p.departments
    : (p.department ? [p.department] : []);

// 投稿の個別共有メンバーID
const getPostMemberIds = (p: BoardPost): string[] => p.member_ids || [];

// 投票の色パレット（main: バー/枠の色, dark: 文字色。白背景でも読める濃色をペアで持ち、
// 「白文字×薄い背景」のような見えない組み合わせを避ける）
const POLL_COLORS: { main: string; dark: string }[] = [
  { main: '#3b82f6', dark: '#1d4ed8' }, // 青
  { main: '#f97316', dark: '#c2410c' }, // オレンジ
  { main: '#22c55e', dark: '#15803d' }, // 緑
  { main: '#ef4444', dark: '#b91c1c' }, // 赤
  { main: '#8b5cf6', dark: '#6d28d9' }, // 紫
  { main: '#ec4899', dark: '#be185d' }, // ピンク
  { main: '#14b8a6', dark: '#0f766e' }, // ティール
  { main: '#f59e0b', dark: '#b45309' }, // アンバー
];
const pollDark = (color: string) => POLL_COLORS.find(c => c.main === color)?.dark || color;
const EMPTY_POLL_STAT: PollStat = { counts: [0, 0], mine: 0 };

// poll の防御的サニタイズ。label は文字列のみ許可（オブジェクト等が混入すると
// React の子要素描画でクラッシュするため）、color は #rrggbb のみ許可。
// 2つの有効な選択肢が揃わなければ「投票なし」として null を返す。
const sanitizePoll = (raw: any): BoardPoll | null => {
  if (!raw || !Array.isArray(raw.options) || raw.options.length < 2) return null;
  const opts = raw.options.slice(0, 2).map((o: any) => ({
    label: typeof o?.label === 'string' ? o.label : '',
    color: (typeof o?.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(o.color)) ? o.color : POLL_COLORS[0].main,
  }));
  if (!opts[0].label.trim() || !opts[1].label.trim()) return null;
  return { options: opts };
};

// 投票バー（一覧・詳細で共用の純粋コンポーネント）
// - 未投票: 2択ボタン（色つき枠＋薄い色地＋濃色文字）。タップで即投票
// - 投票済み: 選択肢ごとの割合バー（色で比率を表示）。タップで票を変更できる
// 一覧カード全体のクリック(詳細遷移)と分離するため、ルートで stopPropagation する
export function BoardPollBar({ poll, stat, onVote, disabled }: {
  poll: BoardPoll;
  stat: PollStat;
  onVote: (choice: 1 | 2) => void;
  disabled?: boolean;
}) {
  const options = poll.options.slice(0, 2);
  if (options.length < 2) return null;
  const total = stat.counts[0] + stat.counts[1];
  const voted = stat.mine !== 0;

  if (!voted) {
    return (
      <div
        className="rounded-lg border border-gray-200 bg-gray-50"
        style={{ padding: '10px' }}
        onClick={e => e.stopPropagation()}
      >
        <p className="flex items-center gap-1 text-[11px] font-medium text-gray-500 mb-1.5">
          <BarChart3 className="w-3.5 h-3.5" />投票{total > 0 ? `・${total}票` : ''}
        </p>
        <div className="grid grid-cols-2 gap-2">
          {options.map((o, i) => (
            <button
              key={i}
              type="button"
              disabled={disabled}
              onClick={(e) => { e.stopPropagation(); onVote((i + 1) as 1 | 2); }}
              className="px-2 py-2 rounded-lg text-sm font-bold border-2 text-center break-words disabled:opacity-50"
              style={{
                borderColor: o.color,
                color: pollDark(o.color),
                backgroundColor: `${o.color}14`,
                transition: 'background-color 0.15s ease',
              }}
            >
              {o.label}
            </button>
          ))}
        </div>
        <p className="text-[10px] text-gray-400 mt-2 text-center">投票すると結果が表示されます</p>
      </div>
    );
  }

  return (
    <div
      className="rounded-lg border border-gray-200 bg-gray-50 space-y-2"
      style={{ padding: '10px' }}
      onClick={e => e.stopPropagation()}
    >
      <p className="flex items-center gap-1 text-[11px] font-medium text-gray-500">
        <BarChart3 className="w-3.5 h-3.5" />投票・{total}票
      </p>
      {options.map((o, i) => {
        const count = stat.counts[i];
        const pct = total > 0 ? Math.round((count / total) * 100) : 0;
        const isMine = stat.mine === i + 1;
        return (
          <button
            key={i}
            type="button"
            disabled={disabled}
            onClick={(e) => { e.stopPropagation(); onVote((i + 1) as 1 | 2); }}
            className="relative w-full rounded-lg overflow-hidden text-left disabled:opacity-50"
            style={{
              border: isMine ? `2px solid ${o.color}` : '2px solid #e5e7eb',
              backgroundColor: '#ffffff',
            }}
            title="タップで票を変更"
          >
            {/* 比率を色で表示する塗りバー */}
            <div
              className="absolute inset-y-0 left-0"
              style={{ width: `${pct}%`, backgroundColor: `${o.color}3d`, transition: 'width 0.35s ease' }}
            />
            <div className="relative flex items-center justify-between gap-2" style={{ padding: '0.45rem 0.65rem' }}>
              <span className="text-sm font-bold break-words" style={{ color: pollDark(o.color), minWidth: 0 }}>
                {isMine ? '✓ ' : ''}{o.label}
              </span>
              <span className="text-xs font-bold flex-shrink-0" style={{ color: pollDark(o.color) }}>
                {pct}%<span className="text-gray-400 font-normal">（{count}票）</span>
              </span>
            </div>
          </button>
        );
      })}
      <p className="text-[10px] text-gray-400 text-center">タップで票を変更できます</p>
    </div>
  );
}

export function Board({
  organizationId,
  organizationName,
  currentUserId,
  currentUserName,
  currentUserRole,
  organizationMembers = [],
  initialPostId,
  onClearInitialPost,
  onMessagesRead,
  onDetailChange,
}: BoardProps) {
  const isAdmin = currentUserRole === 'admin';
  // 個別共有用: 自分以外のメンバー、ID→名前マップ
  const memberNameById = useMemo(() => {
    const m = new Map<string, string>();
    organizationMembers.forEach(mem => m.set(mem.id, mem.name));
    return m;
  }, [organizationMembers]);
  const selectableMembers = useMemo(
    () => organizationMembers.filter(m => m.id !== currentUserId),
    [organizationMembers, currentUserId],
  );
  const supabase = useMemo(() => createClient(), []);
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/board/${organizationId}`;
  const { viewportHeight } = useIOSPWA();

  const [posts, setPosts] = useState<BoardPost[]>([]);
  const [loading, setLoading] = useState(true);
  // 自分の所属部門など「閲覧可否の判定材料」が揃ったか。揃うまで一覧を描画せず、
  // 非対象の投稿が一瞬でも表示されるのを防ぐ。
  const [accessReady, setAccessReady] = useState(false);
  const [search, setSearch] = useState('');
  const [myDepartments, setMyDepartments] = useState<string[]>([]);
  const [departments, setDepartments] = useState<string[]>([]);
  // メンバーID → 所属部門名[] (個別共有のメンバー絞り込み用)
  const [memberDeptMap, setMemberDeptMap] = useState<Map<string, string[]>>(new Map());
  // 絞り込み: 'all'(すべて) / 'organization'(全体公開) / 部門名
  const [deptFilter, setDeptFilter] = useState<string>('all');
  // ボード内タブ: 通常投稿 / 匿名お題箱
  const [boardTab, setBoardTab] = useState<'posts' | 'anon'>('posts');
  // 投稿ID → 投票集計（票数と自分の票）
  const [pollStats, setPollStats] = useState<Map<string, PollStat>>(new Map());
  // 送信中の投票（同一投稿への並行リクエストを防ぎ、失敗時ロールバックの取り違えを避ける）
  const [votingPostIds, setVotingPostIds] = useState<Set<string>>(new Set());

  // 詳細表示
  const [detailPost, setDetailPost] = useState<BoardPost | null>(null);
  const [comments, setComments] = useState<BoardComment[]>([]);
  const [loadingComments, setLoadingComments] = useState(false);
  const [newComment, setNewComment] = useState('');
  const [sendingComment, setSendingComment] = useState(false);
  const commentsEndRef = useRef<HTMLDivElement>(null);
  const formBodyRef = useRef<HTMLDivElement>(null);
  const detailContainerRef = useRef<HTMLDivElement>(null);

  // ---- 匿名お題箱 ----
  // 注: topicDetail は直下の visualViewport 同期 effect から参照されるため、
  // 必ずその effect より前で宣言する（後置すると TDZ で実行時エラー）
  const [topics, setTopics] = useState<AnonTopic[]>([]);
  const [loadingTopics, setLoadingTopics] = useState(false);
  const [topicsLoaded, setTopicsLoaded] = useState(false); // 初回読込済みか（再読込時のちらつき防止）
  const [topicsError, setTopicsError] = useState(false); // 取得失敗（空とエラーを区別）
  const [topicDetail, setTopicDetail] = useState<AnonTopic | null>(null);
  const [topicAnswers, setTopicAnswers] = useState<AnonAnswer[]>([]);
  const [loadingAnswers, setLoadingAnswers] = useState(false);
  const [answersError, setAnswersError] = useState(false);
  const [newAnswer, setNewAnswer] = useState('');
  const [sendingAnswer, setSendingAnswer] = useState(false);
  const [showTopicForm, setShowTopicForm] = useState(false);
  const [topicTitle, setTopicTitle] = useState('');
  const [submittingTopic, setSubmittingTopic] = useState(false);
  const [deleteTopicTarget, setDeleteTopicTarget] = useState<AnonTopic | null>(null);
  const [deleteAnswerTarget, setDeleteAnswerTarget] = useState<AnonAnswer | null>(null);
  const answersEndRef = useRef<HTMLDivElement>(null);

  // 詳細(コメント)画面の高さを visualViewport に直接同期する。
  // React state(viewportHeight)経由だと再レンダーが1フレーム遅れ、キーボード
  // 表示時に入力欄が一瞬キーボードの裏へ隠れる/ズームしたように見える。
  // ここでは resize/scroll ハンドラ内で DOM の style.height を直接書き換え、
  // ブラウザのキーボード表示と同じフレームで高さを反映させる(iPadでも有効)。
  useEffect(() => {
    if (!detailPost && !topicDetail) return;
    const vv = window.visualViewport;
    const apply = () => {
      const el = detailContainerRef.current;
      if (!el) return;
      if (vv) {
        // visualViewport にぴったり重ねる。offsetTop を反映しないと、iOS が
        // フォーカス時にビューポートを上へずらした分だけ入力欄が上に行きすぎる。
        el.style.top = `${Math.round(vv.offsetTop)}px`;
        el.style.height = `${Math.round(vv.height)}px`;
      } else {
        el.style.top = '0px';
        el.style.height = `${window.innerHeight}px`;
      }
    };
    apply();
    if (vv) {
      vv.addEventListener('resize', apply);
      vv.addEventListener('scroll', apply);
    }
    window.addEventListener('resize', apply);
    return () => {
      if (vv) {
        vv.removeEventListener('resize', apply);
        vv.removeEventListener('scroll', apply);
      }
      window.removeEventListener('resize', apply);
    };
  }, [detailPost, topicDetail]);

  // 作成 / 編集
  const [showForm, setShowForm] = useState(false);
  const [editingPost, setEditingPost] = useState<BoardPost | null>(null);
  const [formTitle, setFormTitle] = useState('');
  const [formContent, setFormContent] = useState('');
  const [formVisibility, setFormVisibility] = useState<BoardVisibility>('organization');
  const [formDepts, setFormDepts] = useState<string[]>([]);
  const [formMemberIds, setFormMemberIds] = useState<string[]>([]);
  const [formNotify, setFormNotify] = useState(true); // 新規投稿時に通知を送るか
  // 個別共有のメンバー選択時の絞り込み（名前検索 / 部門）
  const [memberSearch, setMemberSearch] = useState('');
  const [memberDeptFilter, setMemberDeptFilter] = useState<string>('all');
  const [formNewImages, setFormNewImages] = useState<File[]>([]);
  const [formKeepPaths, setFormKeepPaths] = useState<string[]>([]); // 編集時に保持する既存パス
  // 投票（2択ポール）: 新規投稿時のみ設定可能（作成後の変更は不可）
  const [formPollEnabled, setFormPollEnabled] = useState(false);
  const [formPollOptions, setFormPollOptions] = useState<BoardPollOption[]>([
    { label: '', color: POLL_COLORS[0].main },
    { label: '', color: POLL_COLORS[1].main },
  ]);
  const [submitting, setSubmitting] = useState(false);
  // フォームを開いた時点の画面高さを固定。キーボード表示でコンテナを縮めず、
  // フッター(キャンセル/投稿)を画面下端に留めて本文だけスクロールさせる。
  const [lockedFormHeight, setLockedFormHeight] = useState<number | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<BoardPost | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteCommentTarget, setDeleteCommentTarget] = useState<BoardComment | null>(null);

  // モーダル/詳細が開いているか親に通知（タブバー非表示用）
  useEffect(() => {
    onDetailChange?.(!!detailPost || showForm || !!topicDetail || showTopicForm);
  }, [detailPost, showForm, topicDetail, showTopicForm, onDetailChange]);
  useEffect(() => () => onDetailChange?.(false), [onDetailChange]);

  // 戻るボタン
  useBackButtonClose(showForm, () => closeForm());
  useBackButtonClose(!!detailPost && !showForm, () => setDetailPost(null));
  useBackButtonClose(showTopicForm, () => { if (!submittingTopic) setShowTopicForm(false); });
  useBackButtonClose(!!topicDetail && !showTopicForm, () => setTopicDetail(null));

  // ボードを開いたら通知を既読化
  useEffect(() => { onMessagesRead?.(); }, [onMessagesRead]);

  // 自分の所属部門 + 団体の部門一覧
  const fetchDepartments = useCallback(async () => {
    try {
      const [listRes, assignRes] = await Promise.all([
        supabase
          .from('organization_departments')
          .select('name, created_at')
          .eq('organization_id', organizationId)
          .order('created_at', { ascending: true }),
        supabase
          .from('organization_member_departments')
          .select('user_id, department')
          .eq('organization_id', organizationId),
      ]);
      setDepartments((listRes.data || []).map((r: any) => r.name as string));
      // 全メンバーの所属部門マップ＋自分の所属部門を構築
      const map = new Map<string, string[]>();
      const mine: string[] = [];
      (assignRes.data || []).forEach((r: any) => {
        const arr = map.get(r.user_id) || [];
        arr.push(r.department);
        map.set(r.user_id, arr);
        if (r.user_id === currentUserId) mine.push(r.department);
      });
      setMemberDeptMap(map);
      setMyDepartments(mine);
    } catch (e) {
      console.error('[Board] fetch departments error:', e);
    } finally {
      // 失敗しても所属部門は空のまま判定する（非対象は表示しない側に倒す）
      setAccessReady(true);
    }
  }, [organizationId, currentUserId, supabase]);

  // 投稿一覧取得（直接Supabase）＋画像署名URL
  const fetchPosts = useCallback(async () => {
    try {
      setLoading(true);
      const { data, error } = await supabase
        .from('board_posts')
        .select('*')
        .eq('organization_id', organizationId)
        .order('created_at', { ascending: false });
      if (error) throw error;

      const rows = (data || []) as BoardPost[];
      const allPaths = rows.flatMap(p => p.image_paths || []).filter(Boolean);
      const urlMap = new Map<string, string>();
      if (allPaths.length > 0) {
        const { data: signed } = await supabase.storage
          .from('meeting-minutes')
          .createSignedUrls(allPaths, 3600);
        (signed || []).forEach(s => { if (s.path && s.signedUrl) urlMap.set(s.path, s.signedUrl); });
      }
      const enriched = rows.map(p => ({
        ...p,
        // poll は他経路(直接更新等)で不正な形が混入してもUIを壊さないようサニタイズする
        poll: sanitizePoll(p.poll),
        image_urls: (p.image_paths || []).map(pp => urlMap.get(pp)).filter((u): u is string => !!u),
      }));
      setPosts(enriched);

      // 投票つき投稿の集計。票数はDB側でGROUP BY(RPC)し1000行上限を回避。
      // 自分の票は「自分の行のみ」を取得（他人の投票先はRLSで読めない＝匿名性）。
      const pollIds = enriched
        .filter(p => p.poll && p.poll.options.length >= 2)
        .map(p => p.id);
      const stats = new Map<string, PollStat>();
      if (pollIds.length > 0) {
        const [countsRes, mineRes] = await Promise.all([
          supabase.rpc('board_poll_counts', { p_post_ids: pollIds }),
          supabase.from('board_poll_votes').select('post_id, choice').eq('user_id', currentUserId).in('post_id', pollIds),
        ]);
        const ensure = (id: string) => {
          let s = stats.get(id);
          if (!s) { s = { counts: [0, 0], mine: 0 }; stats.set(id, s); }
          return s;
        };
        (countsRes.data || []).forEach((r: any) => {
          const s = ensure(r.post_id);
          if (Number(r.choice) === 1) s.counts[0] = Number(r.cnt);
          else if (Number(r.choice) === 2) s.counts[1] = Number(r.cnt);
        });
        (mineRes.data || []).forEach((v: any) => { ensure(v.post_id).mine = v.choice as 1 | 2; });
      }
      setPollStats(stats);
    } catch (e) {
      console.error('[Board] fetch posts error:', e);
    } finally {
      setLoading(false);
    }
  }, [organizationId, supabase, currentUserId]);

  // ---- 匿名お題箱: 取得（読み書きすべてEdge経由。匿名性はサーバー側で保証） ----
  const fetchTopics = useCallback(async () => {
    try {
      setLoadingTopics(true);
      const res = await fetch(`${apiBase}/anon-topics`, { headers: { 'Authorization': await authHeader() } });
      const r = await res.json();
      if (res.ok && r.success) { setTopics(r.topics || []); setTopicsError(false); }
      else setTopicsError(true);
    } catch (e) {
      console.error('[Board] fetch anon topics error:', e);
      setTopicsError(true);
    } finally {
      setLoadingTopics(false);
      setTopicsLoaded(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiBase]);

  const fetchAnswers = useCallback(async (topicId: string) => {
    try {
      setLoadingAnswers(true);
      const res = await fetch(`${apiBase}/anon-topics/${topicId}/answers`, { headers: { 'Authorization': await authHeader() } });
      const r = await res.json();
      if (res.ok && r.success) { setTopicAnswers(r.answers || []); setAnswersError(false); }
      else setAnswersError(true);
    } catch (e) {
      console.error('[Board] fetch anon answers error:', e);
      setAnswersError(true);
    } finally {
      setLoadingAnswers(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiBase]);

  // お題箱タブを開いたら読み込み
  useEffect(() => {
    if (boardTab === 'anon') fetchTopics();
  }, [boardTab, fetchTopics]);

  useEffect(() => { fetchDepartments(); fetchPosts(); }, [fetchDepartments, fetchPosts]);

  // ヘッダー更新ボタン
  useEffect(() => {
    const onRefresh = () => {
      fetchPosts();
      if (boardTab === 'anon') fetchTopics();
    };
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [fetchPosts, fetchTopics, boardTab]);

  // 閲覧可能な投稿のみ。管理者は部門・個別を含む全ての投稿を閲覧できる。
  const visiblePosts = useMemo(() => {
    return posts.filter(p => {
      if (isAdmin) return true; // 管理者は全投稿を閲覧可
      if (p.visibility === 'organization') return true;
      if (p.created_by === currentUserId) return true; // 自分の投稿は常に表示
      if (p.visibility === 'members') {
        // 個別宛: 自分が対象に含まれていれば閲覧可
        return getPostMemberIds(p).includes(currentUserId);
      }
      // 部門公開: 自分が公開対象部門のいずれかに所属していれば閲覧可
      return getPostDepartments(p).some(d => myDepartments.includes(d));
    });
  }, [posts, currentUserId, myDepartments, isAdmin]);

  const filteredPosts = useMemo(() => {
    let list = visiblePosts;
    // 絞り込みタブ
    if (deptFilter === 'organization') {
      list = list.filter(p => p.visibility === 'organization');
    } else if (deptFilter === 'members') {
      // 個別: 管理者は全ての個別投稿、その他は自分宛(対象に自分が含まれる)のみ
      list = list.filter(p => p.visibility === 'members' && (isAdmin || getPostMemberIds(p).includes(currentUserId)));
    } else if (deptFilter !== 'all') {
      list = list.filter(p => p.visibility === 'department' && getPostDepartments(p).includes(deptFilter));
    }
    // 検索
    const q = search.trim().toLowerCase();
    if (q) {
      list = list.filter(p =>
        p.title.toLowerCase().includes(q)
        || (p.content || '').toLowerCase().includes(q)
        || (p.created_by_name || '').toLowerCase().includes(q),
      );
    }
    // ピン留めを最上部に（ピン同士は pinned_at の新しい順、それ以外は元の作成日順を維持）
    const score = (p: BoardPost) => (p.pinned ? 1 : 0);
    return [...list].sort((a, b) => {
      const d = score(b) - score(a);
      if (d !== 0) return d;
      if (a.pinned && b.pinned) {
        return new Date(b.pinned_at || 0).getTime() - new Date(a.pinned_at || 0).getTime();
      }
      return 0; // 非ピンは元の順序（作成日降順）を維持
    });
  }, [visiblePosts, search, deptFilter, currentUserId, isAdmin]);

  // 初回: 通知からの遷移で特定投稿を開く
  useEffect(() => {
    if (!initialPostId || loading) return;
    const target = posts.find(p => p.id === initialPostId);
    if (target) {
      openDetail(target);
      onClearInitialPost?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPostId, loading, posts]);

  const formatDate = (iso: string) => {
    const d = new Date(iso);
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  const authHeader = async () => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('未ログイン');
    return `Bearer ${session.access_token}`;
  };

  // ---- コメント ----
  const fetchComments = useCallback(async (postId: string) => {
    try {
      setLoadingComments(true);
      const res = await fetch(`${apiBase}/${postId}/comments`, {
        headers: { 'Authorization': await authHeader() },
      });
      const r = await res.json();
      if (res.ok && r.success) setComments(r.comments || []);
    } catch (e) {
      console.error('[Board] fetch comments error:', e);
    } finally {
      setLoadingComments(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiBase]);

  const openDetail = (post: BoardPost) => {
    setDetailPost(post);
    setComments([]);
    fetchComments(post.id);
  };

  useEffect(() => {
    if (comments.length > 0) {
      commentsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [comments.length]);

  const handleSendComment = async () => {
    if (!detailPost || !newComment.trim() || sendingComment) return;
    setSendingComment(true);
    try {
      const res = await fetch(`${apiBase}/${detailPost.id}/comments`, {
        method: 'POST',
        headers: { 'Authorization': await authHeader(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: newComment.trim() }),
      });
      const r = await res.json();
      if (res.ok && r.success) {
        setComments(prev => [...prev, r.comment]);
        setNewComment('');
      } else {
        alert(r.error || 'コメントの送信に失敗しました');
      }
    } catch (e: any) {
      alert(`送信に失敗しました: ${e?.message || ''}`);
    } finally {
      setSendingComment(false);
    }
  };

  const handleDeleteComment = async () => {
    if (!deleteCommentTarget || !detailPost) return;
    const target = deleteCommentTarget;
    setDeleteCommentTarget(null);
    try {
      const res = await fetch(`${apiBase}/${detailPost.id}/comments/${target.id}`, {
        method: 'DELETE',
        headers: { 'Authorization': await authHeader() },
      });
      if (res.ok) setComments(prev => prev.filter(c => c.id !== target.id));
      else { const r = await res.json(); alert(r.error || '削除に失敗しました'); }
    } catch (e: any) {
      alert(`削除に失敗しました: ${e?.message || ''}`);
    }
  };

  // ---- 投稿作成/編集 ----
  const openCreate = () => {
    setEditingPost(null);
    setFormTitle('');
    setFormContent('');
    setFormVisibility('organization');
    setFormDepts([]);
    setFormMemberIds([]);
    setFormNotify(true);
    setMemberSearch('');
    setMemberDeptFilter('all');
    setFormNewImages([]);
    setFormKeepPaths([]);
    setFormPollEnabled(false);
    setFormPollOptions([
      { label: '', color: POLL_COLORS[0].main },
      { label: '', color: POLL_COLORS[1].main },
    ]);
    setLockedFormHeight(window.innerHeight);
    setShowForm(true);
  };

  const openEdit = (post: BoardPost) => {
    setEditingPost(post);
    setFormTitle(post.title);
    setFormContent(post.content || '');
    setFormVisibility(post.visibility);
    setFormDepts(getPostDepartments(post));
    setFormMemberIds(getPostMemberIds(post));
    setMemberSearch('');
    setMemberDeptFilter('all');
    setFormNewImages([]);
    setFormKeepPaths(post.image_paths || []);
    setLockedFormHeight(window.innerHeight);
    setShowForm(true);
  };

  const closeForm = () => {
    if (submitting) return;
    setShowForm(false);
    setEditingPost(null);
  };

  const canEdit = (post: BoardPost) => post.created_by === currentUserId || isAdmin;

  const handleSubmitForm = async () => {
    if (submitting) return;
    if (!formTitle.trim()) { alert('タイトルを入力してください'); return; }
    if (formVisibility === 'department' && formDepts.length === 0) { alert('公開する部門を選択してください'); return; }
    if (formVisibility === 'members' && formMemberIds.length === 0) { alert('共有するメンバーを選択してください'); return; }
    if (!editingPost && formPollEnabled) {
      if (!formPollOptions[0].label.trim() || !formPollOptions[1].label.trim()) {
        alert('投票の選択肢を2つとも入力してください'); return;
      }
      if (formPollOptions[0].color === formPollOptions[1].color) {
        alert('投票の2つの選択肢には別々の色を選んでください'); return;
      }
    }
    setSubmitting(true);
    try {
      const fd = new FormData();
      fd.append('title', formTitle.trim());
      fd.append('content', formContent.trim());
      fd.append('visibility', formVisibility);
      if (formVisibility === 'department') fd.append('departments', JSON.stringify(formDepts));
      if (formVisibility === 'members') fd.append('memberIds', JSON.stringify(formMemberIds));
      if (!editingPost) fd.append('notify', formNotify ? 'true' : 'false'); // 通知ON/OFF(新規時のみ)
      // 投票（2択ポール）: 新規投稿時のみ
      if (!editingPost && formPollEnabled) {
        fd.append('poll', JSON.stringify({
          options: formPollOptions.map(o => ({ label: o.label.trim(), color: o.color })),
        }));
      }
      formNewImages.forEach((f, i) => fd.append(`image${i}`, f, f.name));
      if (editingPost) fd.append('keepImagePaths', JSON.stringify(formKeepPaths));

      const url = editingPost ? `${apiBase}/${editingPost.id}` : apiBase;
      const method = editingPost ? 'PUT' : 'POST';
      const res = await fetch(url, {
        method,
        headers: { 'Authorization': await authHeader() },
        body: fd,
      });
      const r = await res.json();
      if (res.ok && r.success) {
        setShowForm(false);
        setEditingPost(null);
        await fetchPosts();
        // 詳細を開いていた投稿を更新
        if (detailPost && r.post && detailPost.id === r.post.id) {
          setDetailPost(prev => prev ? { ...prev, ...r.post } : prev);
        }
      } else {
        alert(r.error || '投稿に失敗しました');
      }
    } catch (e: any) {
      alert(`投稿に失敗しました: ${e?.message || ''}`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeletePost = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const res = await fetch(`${apiBase}/${deleteTarget.id}`, {
        method: 'DELETE',
        headers: { 'Authorization': await authHeader() },
      });
      if (res.ok) {
        setPosts(prev => prev.filter(p => p.id !== deleteTarget.id));
        if (detailPost?.id === deleteTarget.id) setDetailPost(null);
      } else {
        const r = await res.json();
        alert(r.error || '削除に失敗しました');
      }
    } catch (e: any) {
      alert(`削除に失敗しました: ${e?.message || ''}`);
    } finally {
      setDeleting(false);
      setDeleteTarget(null);
    }
  };

  // タップ直後のパルス対象（即時フィードバック用）
  const [pulsedPinId, setPulsedPinId] = useState<string | null>(null);
  // ピン留め切替（管理者のみ）。ドライブと同様、即時パルス＋楽観的更新で素早く反映。
  const handleTogglePin = async (post: BoardPost) => {
    if (!isAdmin) return;
    const newPinned = !post.pinned;
    const nowIso = new Date().toISOString();

    // 即時フィードバック（パルス）
    setPulsedPinId(post.id);
    setTimeout(() => setPulsedPinId(prev => (prev === post.id ? null : prev)), 360);

    // 楽観的更新（即座に最上部へ移動・バッジ表示）
    const apply = (pinned: boolean, pinnedAt: string | null) => {
      setPosts(prev => prev.map(p => p.id === post.id ? { ...p, pinned, pinned_at: pinnedAt } : p));
      setDetailPost(prev => (prev && prev.id === post.id) ? { ...prev, pinned, pinned_at: pinnedAt } : prev);
    };
    apply(newPinned, newPinned ? nowIso : null);

    try {
      const res = await fetch(`${apiBase}/${post.id}/pin`, {
        method: 'PUT',
        headers: { 'Authorization': await authHeader(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned: newPinned }),
      });
      const r = await res.json();
      if (res.ok && r.success) {
        // サーバの正確な pinned_at に同期
        apply(!!r.post.pinned, r.post.pinned_at ?? null);
      } else {
        apply(!!post.pinned, post.pinned_at ?? null); // ロールバック
        alert(r.error || 'ピン留めの更新に失敗しました');
      }
    } catch (e: any) {
      apply(!!post.pinned, post.pinned_at ?? null); // ロールバック
      alert(`ピン留めに失敗しました: ${e?.message || ''}`);
    }
  };

  const onPickImages = (files: FileList | null) => {
    if (!files) return;
    const arr = Array.from(files).filter(f => f.type.startsWith('image/'));
    const total = formKeepPaths.length + formNewImages.length + arr.length;
    if (total > 10) { alert('画像は最大10枚までです'); return; }
    setFormNewImages(prev => [...prev, ...arr]);
  };

  // ---- 投票（一覧から直接タップ。楽観的更新＋失敗時ロールバック） ----
  const handleVote = async (post: BoardPost, choice: 1 | 2) => {
    const prev = pollStats.get(post.id) || EMPTY_POLL_STAT;
    if (prev.mine === choice) return; // 同じ選択肢への再タップは何もしない
    if (votingPostIds.has(post.id)) return; // 送信中の並行投票を抑止（ロールバックの取り違え防止）
    const next: PollStat = { counts: [prev.counts[0], prev.counts[1]], mine: choice };
    if (prev.mine === 1) next.counts[0] -= 1;
    else if (prev.mine === 2) next.counts[1] -= 1;
    next.counts[choice - 1] += 1;
    setPollStats(m => new Map(m).set(post.id, next));
    setVotingPostIds(s => new Set(s).add(post.id));
    try {
      const res = await fetch(`${apiBase}/${post.id}/vote`, {
        method: 'POST',
        headers: { 'Authorization': await authHeader(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ choice }),
      });
      const r = await res.json();
      if (!res.ok || !r.success) throw new Error(r.error || '投票に失敗しました');
    } catch (e: any) {
      setPollStats(m => new Map(m).set(post.id, prev)); // ロールバック（並行送信は上で抑止済み）
      alert(e?.message || '投票に失敗しました');
    } finally {
      setVotingPostIds(s => { const n = new Set(s); n.delete(post.id); return n; });
    }
  };

  // ---- 匿名お題箱: 操作 ----
  const openTopic = (t: AnonTopic) => {
    setTopicDetail(t);
    setTopicAnswers([]);
    setAnswersError(false);
    setNewAnswer('');
    fetchAnswers(t.id);
  };

  const handleCreateTopic = async () => {
    const title = topicTitle.trim();
    if (!title || submittingTopic) return;
    setSubmittingTopic(true);
    try {
      const res = await fetch(`${apiBase}/anon-topics`, {
        method: 'POST',
        headers: { 'Authorization': await authHeader(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      });
      const r = await res.json();
      if (res.ok && r.success) {
        setTopics(prev => [r.topic, ...prev]);
        setTopicTitle('');
        setShowTopicForm(false);
      } else {
        alert(r.error || 'お題の投稿に失敗しました');
      }
    } catch (e: any) {
      alert(`お題の投稿に失敗しました: ${e?.message || ''}`);
    } finally {
      setSubmittingTopic(false);
    }
  };

  const handleDeleteTopic = async () => {
    if (!deleteTopicTarget) return;
    const t = deleteTopicTarget;
    setDeleteTopicTarget(null);
    try {
      const res = await fetch(`${apiBase}/anon-topics/${t.id}`, {
        method: 'DELETE',
        headers: { 'Authorization': await authHeader() },
      });
      if (res.ok) {
        setTopics(prev => prev.filter(x => x.id !== t.id));
        if (topicDetail?.id === t.id) setTopicDetail(null);
      } else {
        const r = await res.json();
        alert(r.error || '削除に失敗しました');
      }
    } catch (e: any) {
      alert(`削除に失敗しました: ${e?.message || ''}`);
    }
  };

  const handleSendAnswer = async () => {
    if (!topicDetail || !newAnswer.trim() || sendingAnswer) return;
    setSendingAnswer(true);
    try {
      const res = await fetch(`${apiBase}/anon-topics/${topicDetail.id}/answers`, {
        method: 'POST',
        headers: { 'Authorization': await authHeader(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: newAnswer.trim() }),
      });
      const r = await res.json();
      if (res.ok && r.success) {
        setTopicAnswers(prev => [...prev, r.answer]);
        setNewAnswer('');
        setTopics(prev => prev.map(t => t.id === topicDetail.id ? { ...t, answerCount: t.answerCount + 1 } : t));
      } else {
        alert(r.error || '回答の送信に失敗しました');
      }
    } catch (e: any) {
      alert(`送信に失敗しました: ${e?.message || ''}`);
    } finally {
      setSendingAnswer(false);
    }
  };

  const handleDeleteAnswer = async () => {
    if (!deleteAnswerTarget || !topicDetail) return;
    const target = deleteAnswerTarget;
    setDeleteAnswerTarget(null);
    try {
      const res = await fetch(`${apiBase}/anon-topics/${topicDetail.id}/answers/${target.id}`, {
        method: 'DELETE',
        headers: { 'Authorization': await authHeader() },
      });
      if (res.ok) {
        setTopicAnswers(prev => prev.filter(a => a.id !== target.id));
        setTopics(prev => prev.map(t => t.id === topicDetail.id ? { ...t, answerCount: Math.max(0, t.answerCount - 1) } : t));
      } else {
        const r = await res.json();
        alert(r.error || '削除に失敗しました');
      }
    } catch (e: any) {
      alert(`削除に失敗しました: ${e?.message || ''}`);
    }
  };

  // 回答が増えたら最下部へスクロール
  useEffect(() => {
    if (topicAnswers.length > 0) {
      answersEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [topicAnswers.length]);

  // ============ 匿名お題箱: お題詳細（回答一覧）画面 ============
  if (topicDetail) {
    const t = topicDetail;
    return createPortal((
      <div
        ref={detailContainerRef}
        className="fixed inset-0 z-50 bg-gray-50 flex flex-col animate-view-fade"
        style={{
          height: '100dvh',
          paddingTop: 'env(safe-area-inset-top, 0px)',
          paddingBottom: 'env(safe-area-inset-bottom, 0px)',
        }}
      >
        {/* ヘッダー */}
        <div className="flex-shrink-0 bg-white border-b border-gray-200 px-3 py-3">
          <div className="max-w-2xl mx-auto w-full flex items-center gap-2">
            <button onClick={() => setTopicDetail(null)} className="p-2 hover:bg-gray-100 rounded-lg">
              <ArrowLeft className="w-5 h-5 text-gray-700" />
            </button>
            <h2 className="flex-1 text-gray-900 font-bold truncate">匿名お題</h2>
            {t.canDelete && (
              <button onClick={() => setDeleteTopicTarget(t)} className="p-2 text-red-500 hover:bg-red-50 rounded-lg" title="お題を削除">
                <Trash2 className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* お題＋回答一覧（スクロール領域） */}
        <div className="flex-1 overflow-y-auto">
          <div className="max-w-2xl mx-auto">
            <div className="bg-white px-4 py-4 border-b border-gray-200">
              <div className="flex items-center gap-1.5 flex-wrap mb-2">
                <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] bg-purple-100 text-purple-700 rounded-full">
                  <EyeOff className="w-3 h-3" />匿名お題
                </span>
                {t.isMine && (
                  <span className="inline-flex items-center px-2 py-0.5 text-[11px] bg-gray-100 text-gray-500 rounded-full">自分の投稿（他の人には匿名）</span>
                )}
              </div>
              <h1 className="text-lg font-bold text-gray-900 mb-1 break-words">{t.title}</h1>
              <div className="flex items-center gap-3 text-xs text-gray-500">
                <span className="flex items-center gap-1"><Calendar className="w-3 h-3" />{formatDate(t.created_at)}</span>
                <span className="flex items-center gap-1"><MessageSquare className="w-3 h-3" />回答 {topicAnswers.length}件</span>
              </div>
            </div>

            <div className="px-4 py-4 space-y-3">
              <p className="text-xs font-medium text-gray-500">匿名の回答</p>
              {loadingAnswers ? (
                <div className="flex justify-center py-6"><Loader2 className="w-5 h-5 animate-spin" style={{ color: '#7c3aed' }} /></div>
              ) : (answersError && topicAnswers.length === 0) ? (
                <div className="text-center py-6">
                  <p className="text-sm text-gray-600 flex items-center justify-center gap-1.5"><AlertCircle className="w-4 h-4 text-red-500" />読み込みに失敗しました</p>
                  <button
                    onClick={() => topicDetail && fetchAnswers(topicDetail.id)}
                    className="mt-2 px-4 py-1.5 rounded-lg text-white text-sm font-bold"
                    style={{ backgroundColor: '#7c3aed' }}
                  >
                    再試行
                  </button>
                </div>
              ) : topicAnswers.length === 0 ? (
                <p className="text-center text-sm text-gray-400 py-6">まだ回答はありません。最初の匿名回答を送ってみましょう</p>
              ) : (
                topicAnswers.map(a => (
                  <div key={a.id} className="flex gap-2">
                    <div className="flex-shrink-0 rounded-full flex items-center justify-center" style={{ width: '32px', height: '32px', backgroundColor: '#ede9fe' }}>
                      <EyeOff style={{ width: '15px', height: '15px', color: '#7c3aed' }} />
                    </div>
                    <div className="flex flex-col items-start" style={{ maxWidth: '75%', minWidth: 0 }}>
                      <span className="text-[11px] text-gray-400 mb-0.5 px-1">匿名{a.isMine ? '（自分）' : ''}</span>
                      <div className="flex items-end gap-1" style={{ minWidth: 0 }}>
                        <div className="px-3 py-2 rounded-2xl text-sm break-words whitespace-pre-wrap bg-white text-gray-900 border border-gray-200" style={{ minWidth: 0 }}>
                          {a.content}
                        </div>
                        {a.canDelete && (
                          <button
                            onClick={() => setDeleteAnswerTarget(a)}
                            className="flex-shrink-0 rounded-full hover:bg-gray-200 active:bg-gray-300"
                            style={{ padding: '4px', lineHeight: 0 }}
                            title="削除"
                          >
                            <Trash2 style={{ width: '14px', height: '14px', color: '#9ca3af' }} />
                          </button>
                        )}
                      </div>
                      <span className="text-[10px] text-gray-300 mt-0.5 px-1">{formatDate(a.created_at)}</span>
                    </div>
                  </div>
                ))
              )}
              <div ref={answersEndRef} />
            </div>
          </div>
        </div>

        {/* 回答入力欄（キーボード上に固定） */}
        <div className="flex-shrink-0 bg-white border-t border-gray-200 px-3 py-3">
          <div className="max-w-2xl mx-auto flex gap-2 items-end">
            <textarea
              value={newAnswer}
              onChange={(e) => setNewAnswer(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !(e.nativeEvent as any).isComposing) {
                  e.preventDefault();
                  handleSendAnswer();
                }
              }}
              placeholder="匿名で回答する..."
              rows={1}
              className="flex-1 px-3 py-2 border-2 border-gray-300 rounded-2xl focus:border-blue-500 focus:outline-none text-gray-900 resize-none max-h-32"
              style={{ fontSize: '16px' }}
            />
            <button
              onClick={handleSendAnswer}
              disabled={!newAnswer.trim() || sendingAnswer}
              className="flex items-center justify-center text-white rounded-full flex-shrink-0"
              style={{
                width: '48px',
                height: '48px',
                backgroundColor: (!newAnswer.trim() || sendingAnswer) ? '#c4b5fd' : '#7c3aed',
              }}
            >
              {sendingAnswer ? <Loader2 className="w-6 h-6 animate-spin" /> : <Send className="w-6 h-6" />}
            </button>
          </div>
          <p className="max-w-2xl mx-auto text-[10px] text-gray-400 mt-1 px-1">回答は匿名で表示されます</p>
        </div>

        {/* お題削除確認 */}
        <ConfirmDialog
          isOpen={!!deleteTopicTarget}
          title="お題を削除"
          message={`「${deleteTopicTarget?.title}」と、その回答をすべて削除します。よろしいですか？`}
          confirmText="削除"
          cancelText="キャンセル"
          onConfirm={handleDeleteTopic}
          onCancel={() => setDeleteTopicTarget(null)}
        />
        {/* 回答削除確認 */}
        <ConfirmDialog
          isOpen={!!deleteAnswerTarget}
          title="回答を削除"
          message="この回答を削除します。よろしいですか？"
          confirmText="削除"
          cancelText="キャンセル"
          onConfirm={handleDeleteAnswer}
          onCancel={() => setDeleteAnswerTarget(null)}
        />
      </div>
    ), document.body);
  }

  // ============ 詳細（コメント）画面 ============
  if (detailPost) {
    const p = detailPost;
    // 祖先の overflow/スタッキングの影響を受けず確実に全画面オーバーレイに
    // するため body 直下にポータル描画する（戻るボタンが共通ヘッダーに
    // 隠れる問題への対処）
    return createPortal((
      <div
        ref={detailContainerRef}
        className="fixed inset-0 z-50 bg-gray-50 flex flex-col animate-view-fade"
        style={{
          // 高さは上の useEffect が visualViewport から直接 px を書き込む。
          // 100dvh は初回ペイント用のフォールバック(キーボード非表示時=全画面)。
          height: '100dvh',
          paddingTop: 'env(safe-area-inset-top, 0px)',
          paddingBottom: 'env(safe-area-inset-bottom, 0px)',
        }}
      >
        {/* ヘッダー（本文・入力欄と同じ max-w-2xl で中央寄せし、PCで
            戻る/編集/削除ボタンが画面端に張り付かないようにする） */}
        <div className="flex-shrink-0 bg-white border-b border-gray-200 px-3 py-3">
          <div className="max-w-2xl mx-auto w-full flex items-center gap-2">
            <button onClick={() => setDetailPost(null)} className="p-2 hover:bg-gray-100 rounded-lg">
              <ArrowLeft className="w-5 h-5 text-gray-700" />
            </button>
            <h2 className="flex-1 text-gray-900 font-bold truncate">投稿</h2>
            {isAdmin && (
              <button
                onClick={() => handleTogglePin(p)}
                className={`p-2 rounded-lg ${p.pinned ? 'text-amber-600 bg-amber-50 hover:bg-amber-100' : 'text-gray-500 hover:bg-gray-100'}`}
                title={p.pinned ? 'ピン留めを解除' : 'ピン留め'}
              >
                <Pin className={`w-4 h-4 ${pulsedPinId === p.id ? 'animate-pin-pulse' : ''}`} style={p.pinned ? { fill: 'currentColor' } : undefined} />
              </button>
            )}
            {canEdit(p) && (
              <>
                <button onClick={() => openEdit(p)} className="p-2 text-blue-500 hover:bg-blue-50 rounded-lg" title="編集">
                  <Pencil className="w-4 h-4" />
                </button>
                <button onClick={() => setDeleteTarget(p)} className="p-2 text-red-500 hover:bg-red-50 rounded-lg" title="削除">
                  <Trash2 className="w-4 h-4" />
                </button>
              </>
            )}
          </div>
        </div>

        {/* 本文＋コメント（スクロール領域） */}
        <div className="flex-1 overflow-y-auto">
          <div className="max-w-2xl mx-auto">
            {/* 投稿本文 */}
            <div className="bg-white px-4 py-4 border-b border-gray-200">
              <div className="flex items-center gap-1.5 flex-wrap mb-2">
                {p.visibility === 'department'
                  ? getPostDepartments(p).map(d => (
                      <span key={d} className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] bg-amber-100 text-amber-700 rounded-full"><Users className="w-3 h-3" />{d}</span>
                    ))
                  : p.visibility === 'members'
                    ? getPostMemberIds(p).map(id => (
                        <span key={id} className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] bg-purple-100 text-purple-700 rounded-full"><User className="w-3 h-3" />{memberNameById.get(id) || 'メンバー'}</span>
                      ))
                    : <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] bg-blue-100 text-blue-700 rounded-full"><Globe className="w-3 h-3" />全体</span>}
              </div>
              <h1 className="text-lg font-bold text-gray-900 mb-1 break-words">{p.title}</h1>
              <div className="flex items-center gap-3 text-xs text-gray-500 mb-3">
                <span>{p.created_by_name || 'メンバー'}</span>
                <span className="flex items-center gap-1"><Calendar className="w-3 h-3" />{formatDate(p.created_at)}</span>
              </div>
              {p.content && (
                <p className="text-sm text-gray-800 whitespace-pre-wrap break-words">{p.content}</p>
              )}
              {p.image_urls && p.image_urls.length > 0 && (
                <div className="mt-3 grid grid-cols-2 gap-2">
                  {p.image_urls.map((u, i) => (
                    <a key={i} href={u} target="_blank" rel="noopener noreferrer" className="block">
                      <img src={u} alt="" className="w-full h-32 object-cover rounded-lg border border-gray-200" />
                    </a>
                  ))}
                </div>
              )}
              {/* 投票バー（詳細でも投票・票の変更ができる） */}
              {p.poll && Array.isArray(p.poll.options) && p.poll.options.length >= 2 && (
                <div className="mt-3">
                  <BoardPollBar
                    poll={p.poll}
                    stat={pollStats.get(p.id) || EMPTY_POLL_STAT}
                    onVote={(choice) => handleVote(p, choice)}
                    disabled={votingPostIds.has(p.id)}
                  />
                </div>
              )}
            </div>

            {/* コメント */}
            <div className="px-4 py-4 space-y-3">
              <p className="text-xs font-medium text-gray-500">コメント</p>
              {loadingComments ? (
                <div className="flex justify-center py-6"><Loader2 className="w-5 h-5 animate-spin text-blue-500" /></div>
              ) : comments.length === 0 ? (
                <p className="text-center text-sm text-gray-400 py-6">まだコメントはありません</p>
              ) : (
                comments.map(c => (
                  <div key={c.id} className="flex gap-2" style={{ flexDirection: c.isOwn ? 'row-reverse' : 'row' }}>
                    {/* メンバーアイコン（イニシャル） */}
                    <div
                      className="flex-shrink-0 rounded-full flex items-center justify-center text-white font-bold"
                      style={{ width: '32px', height: '32px', backgroundColor: c.isOwn ? '#2563eb' : '#9ca3af', fontSize: '13px' }}
                    >
                      {(c.userName || 'メ').charAt(0)}
                    </div>
                    <div className="flex flex-col" style={{ maxWidth: '75%', minWidth: 0, alignItems: c.isOwn ? 'flex-end' : 'flex-start' }}>
                      <span className="text-[11px] text-gray-400 mb-0.5 px-1">{c.userName}</span>
                      {/* 吹き出しと削除ボタンを横並びにし、削除ボタンは吹き出しの外に置く */}
                      <div className="flex items-end gap-1" style={{ flexDirection: c.isOwn ? 'row-reverse' : 'row', minWidth: 0 }}>
                        <div
                          className={`px-3 py-2 rounded-2xl text-sm break-words whitespace-pre-wrap ${c.isOwn ? 'text-white' : 'bg-white text-gray-900 border border-gray-200'}`}
                          style={{ backgroundColor: c.isOwn ? '#3b82f6' : undefined, minWidth: 0 }}
                        >
                          {c.content}
                        </div>
                        {/* 削除ボタン: 吹き出しの外（横）に小さく表示 */}
                        {(c.isOwn || isAdmin) && (
                          <button
                            onClick={() => setDeleteCommentTarget(c)}
                            className="flex-shrink-0 rounded-full hover:bg-gray-200 active:bg-gray-300"
                            style={{ padding: '4px', lineHeight: 0 }}
                            title="削除"
                          >
                            <Trash2 style={{ width: '14px', height: '14px', color: '#9ca3af' }} />
                          </button>
                        )}
                      </div>
                      <span className="text-[10px] text-gray-300 mt-0.5 px-1">{formatDate(c.created_at)}</span>
                    </div>
                  </div>
                ))
              )}
              <div ref={commentsEndRef} />
            </div>
          </div>
        </div>

        {/* 入力欄（キーボード上に固定） */}
        <div className="flex-shrink-0 bg-white border-t border-gray-200 px-3 py-3">
          <div className="max-w-2xl mx-auto flex gap-2 items-end">
            <textarea
              value={newComment}
              onChange={(e) => setNewComment(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !(e.nativeEvent as any).isComposing) {
                  e.preventDefault();
                  handleSendComment();
                }
              }}
              placeholder="コメントを入力..."
              rows={1}
              className="flex-1 px-3 py-2 border-2 border-gray-300 rounded-2xl focus:border-blue-500 focus:outline-none text-gray-900 resize-none max-h-32"
              style={{ fontSize: '16px' }}
            />
            <button
              onClick={handleSendComment}
              disabled={!newComment.trim() || sendingComment}
              className="flex items-center justify-center text-white rounded-full flex-shrink-0"
              style={{
                width: '48px',
                height: '48px',
                backgroundColor: (!newComment.trim() || sendingComment) ? '#93c5fd' : '#2563eb',
              }}
            >
              {sendingComment ? <Loader2 className="w-6 h-6 animate-spin" /> : <Send className="w-6 h-6" />}
            </button>
          </div>
        </div>

        {/* 投稿削除確認 */}
        <ConfirmDialog
          isOpen={!!deleteTarget}
          title="投稿を削除"
          message={`「${deleteTarget?.title}」を削除します。よろしいですか？`}
          confirmText={deleting ? '削除中...' : '削除'}
          cancelText="キャンセル"
          onConfirm={handleDeletePost}
          onCancel={() => setDeleteTarget(null)}
        />
        <ConfirmDialog
          isOpen={!!deleteCommentTarget}
          title="コメントを削除"
          message="このコメントを削除します。よろしいですか？"
          confirmText="削除"
          cancelText="キャンセル"
          onConfirm={handleDeleteComment}
          onCancel={() => setDeleteCommentTarget(null)}
        />

        {/* 作成/編集フォーム（詳細からも開ける） */}
        {showForm && renderForm()}
      </div>
    ), document.body);
  }

  // ============ 一覧画面 ============
  function renderForm() {
    // 送信ボタンの無効条件（フッターの disabled と見た目の両方で使う）
    const formInvalid = submitting || !formTitle.trim()
      || (formVisibility === 'department' && formDepts.length === 0)
      || (formVisibility === 'members' && formMemberIds.length === 0)
      || (!editingPost && formPollEnabled && (!formPollOptions[0].label.trim() || !formPollOptions[1].label.trim()));
    // body 直下にポータル描画（詳細画面のスタッキング/オーバーフローの影響を
    // 受けず確実に最前面に出すため）。height は iPad でも isMobile が false に
    // なる(iPadOSはデスクトップUA)ため、isMobile に依らず常に visualViewport の
    // viewportHeight に連動させ、キーボード表示時の白抜けを防ぐ。
    return createPortal((
      // 全画面レイアウト(議事録フォーム/詳細画面と同方式)。中央寄せモーダルだと
      // キーボード表示で表示領域が縮んだ際にモーダルが再センタリングされて
      // 上方向に動き、先頭のタイトル入力が隠れてしまうため、上端固定の
      // 全画面にして header/body/footer を flex で固定する。
      <div
        className="fixed inset-0 bg-gray-50 flex flex-col animate-view-fade"
        style={{
          // 開いた時点の画面高さで固定し、キーボードが出ても縮めない。
          // これでフッターは画面下端(キーボードの裏)に留まり、本文だけが
          // スクロールしてフォーカス中の入力欄がキーボード上に表示される。
          height: `${lockedFormHeight ?? viewportHeight}px`,
          zIndex: 60,
          paddingTop: 'env(safe-area-inset-top, 0px)',
          paddingBottom: 'env(safe-area-inset-bottom, 0px)',
        }}
      >
        <div className="max-w-2xl mx-auto w-full flex flex-col flex-1 bg-white" style={{ minHeight: 0 }}>
          <div className="flex-shrink-0 flex items-center justify-between p-4 border-b border-gray-200">
            <h3 className="text-gray-900 font-bold flex items-center gap-2">
              {editingPost ? <Pencil className="w-4 h-4 text-blue-500" /> : <Plus className="w-4 h-4 text-blue-500" />}
              {editingPost ? '投稿を編集' : '新しい投稿'}
            </h3>
            <button onClick={() => closeForm()} className="p-1.5 hover:bg-gray-100 rounded-lg">
              <X className="w-5 h-5 text-gray-600" />
            </button>
          </div>

          <div ref={formBodyRef} className="flex-1 overflow-y-auto p-4 space-y-4" style={{ minHeight: 0 }}>
            {/* タイトル */}
            <div>
              <label className="block text-gray-700 font-medium text-sm mb-1.5">タイトル<span className="ml-1 text-red-500">*</span></label>
              <input
                type="text"
                value={formTitle}
                onChange={e => setFormTitle(e.target.value)}
                placeholder="例: お昼ご飯食べてます。"
                maxLength={100}
                className="w-full px-3 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none text-gray-900"
                style={{ fontSize: '16px' }}
              />
            </div>
            {/* 本文 */}
            <div>
              <label className="block text-gray-700 font-medium text-sm mb-1.5">本文</label>
              <textarea
                value={formContent}
                onChange={e => setFormContent(e.target.value)}
                placeholder="内容を入力..."
                rows={5}
                className="w-full px-3 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none text-gray-900 resize-y"
                style={{ fontSize: '16px' }}
              />
            </div>
            {/* 投票（2択ポール）: 新規作成時のみ設定できる */}
            {!editingPost ? (
              <div>
                <label className="flex items-center justify-between gap-3 px-3 py-2 rounded-lg border-2 border-gray-200 bg-gray-50 cursor-pointer">
                  <span className="text-sm text-gray-800">
                    <span className="flex items-center gap-1.5"><BarChart3 className="w-4 h-4 text-blue-500" />投票をつける（2択）</span>
                    <span className="block text-xs text-gray-400 mt-0.5">一覧から誰でもワンタップで投票できます</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setFormPollEnabled(v => !v)}
                    className="relative w-12 h-6 rounded-full flex-shrink-0 transition-colors"
                    style={{ backgroundColor: formPollEnabled ? '#2563eb' : '#d1d5db' }}
                    aria-pressed={formPollEnabled}
                  >
                    <span
                      className="absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full transition-transform"
                      style={{ transform: formPollEnabled ? 'translateX(24px)' : 'translateX(0)' }}
                    />
                  </button>
                </label>
                <div
                  style={{
                    overflow: 'hidden',
                    maxHeight: formPollEnabled ? '600px' : '0px',
                    opacity: formPollEnabled ? 1 : 0,
                    marginTop: formPollEnabled ? '0.5rem' : '0px',
                    transform: formPollEnabled ? 'translateY(0)' : 'translateY(-4px)',
                    transition: 'max-height 0.3s ease, opacity 0.25s ease, margin-top 0.3s ease, transform 0.3s ease',
                  }}
                >
                  <div className="rounded-lg border-2 border-gray-200 p-3 space-y-3">
                    {formPollOptions.map((opt, i) => (
                      <div key={i}>
                        <label className="block text-gray-700 text-xs font-medium mb-1">
                          選択肢{i + 1}<span className="ml-1 text-red-500">*</span>
                        </label>
                        <input
                          type="text"
                          value={opt.label}
                          maxLength={30}
                          tabIndex={formPollEnabled ? 0 : -1}
                          onChange={e => setFormPollOptions(prev => prev.map((o, idx) => idx === i ? { ...o, label: e.target.value } : o))}
                          placeholder={i === 0 ? '例: 参加する' : '例: 参加しない'}
                          className="w-full px-3 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none text-gray-900"
                          style={{ fontSize: '16px' }}
                        />
                        {/* 色の選択（選択肢ごと） */}
                        <div className="flex items-center gap-2 mt-2 flex-wrap">
                          <span className="text-xs text-gray-400 flex-shrink-0">色:</span>
                          {POLL_COLORS.map(cdef => {
                            const selected = opt.color === cdef.main;
                            return (
                              <button
                                key={cdef.main}
                                type="button"
                                tabIndex={formPollEnabled ? 0 : -1}
                                onClick={() => setFormPollOptions(prev => prev.map((o, idx) => idx === i ? { ...o, color: cdef.main } : o))}
                                className="rounded-full flex-shrink-0 flex items-center justify-center"
                                style={{
                                  width: '26px',
                                  height: '26px',
                                  backgroundColor: cdef.main,
                                  border: selected ? '2px solid #111827' : '2px solid #ffffff',
                                  boxShadow: '0 0 0 1px #d1d5db',
                                }}
                                aria-label={`選択肢${i + 1}の色を選択`}
                              >
                                {selected && <span className="text-white text-[11px] font-bold" style={{ lineHeight: 1 }}>✓</span>}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                    <p className="text-xs text-gray-400">投票は投稿後に変更・削除できません。1人1票（票の変更は可能）です。</p>
                  </div>
                </div>
              </div>
            ) : editingPost.poll && Array.isArray(editingPost.poll.options) && editingPost.poll.options.length >= 2 ? (
              <div className="rounded-lg border-2 border-gray-200 bg-gray-50 px-3 py-2">
                <p className="text-sm text-gray-700 font-medium flex items-center gap-1.5">
                  <BarChart3 className="w-4 h-4 text-gray-500" />投票つきの投稿
                </p>
                <p className="text-xs text-gray-400 mt-0.5">
                  「{editingPost.poll.options[0].label}」と「{editingPost.poll.options[1].label}」の投票がついています（投票の内容は編集できません）
                </p>
              </div>
            ) : null}
            {/* 公開範囲 */}
            <div>
              <label className="block text-gray-700 font-medium text-sm mb-1.5">公開範囲</label>
              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => setFormVisibility('organization')}
                  className={`flex items-center justify-center gap-1 px-1 py-2 text-sm font-medium rounded-lg border-2 ${formVisibility === 'organization' ? 'bg-blue-50 text-blue-700 border-blue-500' : 'bg-gray-50 text-gray-700 border-gray-200'}`}
                  style={{ transition: 'background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease' }}
                >
                  <Globe className="w-4 h-4" />全体
                </button>
                <button
                  type="button"
                  onClick={() => setFormVisibility('department')}
                  disabled={departments.length === 0}
                  className={`flex items-center justify-center gap-1 px-1 py-2 text-sm font-medium rounded-lg border-2 disabled:opacity-40 ${formVisibility === 'department' ? 'bg-amber-50 text-amber-700 border-amber-300' : 'bg-gray-50 text-gray-700 border-gray-200'}`}
                  style={{ transition: 'background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease' }}
                >
                  <Users className="w-4 h-4" />部門
                </button>
                <button
                  type="button"
                  onClick={() => setFormVisibility('members')}
                  disabled={selectableMembers.length === 0}
                  className={`flex items-center justify-center gap-1 px-1 py-2 text-sm font-medium rounded-lg border-2 disabled:opacity-40 ${formVisibility === 'members' ? 'bg-purple-50 text-purple-700 border-purple-400' : 'bg-gray-50 text-gray-700 border-gray-200'}`}
                  style={{ transition: 'background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease' }}
                >
                  <User className="w-4 h-4" />個別
                </button>
              </div>
              {/* 部門セレクタ: 公開範囲切替時に高さ＋フェードで自然に開閉する */}
              <div
                style={{
                  overflow: 'hidden',
                  maxHeight: formVisibility === 'department' ? '600px' : '0px',
                  opacity: formVisibility === 'department' ? 1 : 0,
                  marginTop: formVisibility === 'department' ? '0.5rem' : '0px',
                  transform: formVisibility === 'department' ? 'translateY(0)' : 'translateY(-4px)',
                  transition: 'max-height 0.3s ease, opacity 0.25s ease, margin-top 0.3s ease, transform 0.3s ease',
                }}
              >
                <p className="text-xs text-gray-400 mb-1.5">複数選択できます（選んだ部門すべてに共有されます）</p>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {departments.map(d => {
                    const selected = formDepts.includes(d);
                    return (
                      <button
                        key={d}
                        type="button"
                        tabIndex={formVisibility === 'department' ? 0 : -1}
                        onClick={() => setFormDepts(prev => prev.includes(d) ? prev.filter(x => x !== d) : [...prev, d])}
                        className={`px-2 py-2 text-sm font-medium rounded-lg border-2 ${selected ? 'bg-amber-50 text-amber-700 border-amber-300' : 'bg-gray-50 text-gray-700 border-gray-200'}`}
                        style={{ transition: 'background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease' }}
                      >
                        {selected ? '✓ ' : ''}{d}
                      </button>
                    );
                  })}
                </div>
              </div>
              {/* 個別メンバーセレクタ */}
              <div
                style={{
                  overflow: 'hidden',
                  maxHeight: formVisibility === 'members' ? '3000px' : '0px',
                  opacity: formVisibility === 'members' ? 1 : 0,
                  marginTop: formVisibility === 'members' ? '0.5rem' : '0px',
                  transform: formVisibility === 'members' ? 'translateY(0)' : 'translateY(-4px)',
                  transition: 'max-height 0.3s ease, opacity 0.25s ease, margin-top 0.3s ease, transform 0.3s ease',
                }}
              >
                <p className="text-xs text-gray-400 mb-1.5">複数選択できます（選んだメンバーにのみ共有されます）{formMemberIds.length > 0 ? ` ・選択中 ${formMemberIds.length}名` : ''}</p>
                {/* 名前検索 */}
                <div className="relative mb-2">
                  <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={memberSearch}
                    onChange={e => setMemberSearch(e.target.value)}
                    placeholder="メンバーを検索..."
                    tabIndex={formVisibility === 'members' ? 0 : -1}
                    className="w-full pl-10 bg-gray-100 rounded-lg text-gray-900 focus:outline-none focus:ring-2 focus:ring-purple-200"
                    style={{ paddingTop: '0.4rem', paddingBottom: '0.4rem', paddingRight: '0.75rem', fontSize: '16px' }}
                  />
                </div>
                {/* 部門で絞り込み（部門が設定されている場合のみ） */}
                {departments.length > 0 && (
                  <div className="flex gap-1.5 overflow-x-auto mb-2" style={{ WebkitOverflowScrolling: 'touch', paddingBottom: '0.25rem' }}>
                    {['all', ...departments].map(key => {
                      const active = memberDeptFilter === key;
                      return (
                        <button
                          key={key}
                          type="button"
                          tabIndex={formVisibility === 'members' ? 0 : -1}
                          onClick={() => setMemberDeptFilter(key)}
                          className="flex-shrink-0 px-2.5 py-1 rounded-full text-xs font-medium whitespace-nowrap"
                          style={{
                            border: active ? '1px solid #7c3aed' : '1px solid #e5e7eb',
                            backgroundColor: active ? '#7c3aed' : '#f3f4f6',
                            color: active ? '#ffffff' : '#374151',
                          }}
                        >
                          {key === 'all' ? 'すべて' : key}
                        </button>
                      );
                    })}
                  </div>
                )}
                {(() => {
                  const q = memberSearch.trim().toLowerCase();
                  const filtered = selectableMembers.filter(m =>
                    (!q || m.name.toLowerCase().includes(q))
                    && (memberDeptFilter === 'all' || (memberDeptMap.get(m.id) || []).includes(memberDeptFilter))
                  );
                  if (filtered.length === 0) {
                    return <p className="text-center text-xs text-gray-400 py-4">該当するメンバーがいません</p>;
                  }
                  return (
                    <div className="grid grid-cols-2 gap-2">
                      {filtered.map(m => {
                        const selected = formMemberIds.includes(m.id);
                        return (
                          <button
                            key={m.id}
                            type="button"
                            tabIndex={formVisibility === 'members' ? 0 : -1}
                            onClick={() => setFormMemberIds(prev => prev.includes(m.id) ? prev.filter(x => x !== m.id) : [...prev, m.id])}
                            className={`flex items-center gap-1.5 px-2 py-2 text-sm font-medium rounded-lg border-2 text-left ${selected ? 'bg-purple-50 text-purple-700 border-purple-400' : 'bg-gray-50 text-gray-700 border-gray-200'}`}
                            style={{ transition: 'background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease' }}
                          >
                            <span className="flex-shrink-0 w-6 h-6 rounded-full flex items-center justify-center text-white text-[11px] font-bold" style={{ backgroundColor: selected ? '#7c3aed' : '#9ca3af' }}>
                              {(m.name || 'メ').charAt(0)}
                            </span>
                            <span className="truncate">{m.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>
            </div>
            {/* 画像 */}
            <div>
              <label className="block text-gray-700 font-medium text-sm mb-1.5">画像<span className="ml-1 text-gray-400 text-xs">(任意・最大10枚)</span></label>
              <div className="grid grid-cols-3 gap-2">
                {editingPost && formKeepPaths.map((path, i) => (
                  <div key={`keep-${i}`} className="relative">
                    <div className="w-full h-20 bg-gray-100 rounded-lg flex items-center justify-center text-[10px] text-gray-400 border border-gray-200 overflow-hidden">
                      {(editingPost.image_urls && editingPost.image_paths.indexOf(path) >= 0 && editingPost.image_urls[editingPost.image_paths.indexOf(path)])
                        ? <img src={editingPost.image_urls[editingPost.image_paths.indexOf(path)]} alt="" className="w-full h-full object-cover" />
                        : '既存画像'}
                    </div>
                    <button type="button" onClick={() => setFormKeepPaths(prev => prev.filter(pp => pp !== path))} className="absolute -top-1.5 -right-1.5 p-0.5 bg-white border border-gray-300 rounded-full text-red-500 shadow">
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
                {formNewImages.map((f, i) => (
                  <div key={`new-${i}`} className="relative">
                    <img src={URL.createObjectURL(f)} alt="" className="w-full h-20 object-cover rounded-lg border border-gray-200" />
                    <button type="button" onClick={() => setFormNewImages(prev => prev.filter((_, idx) => idx !== i))} className="absolute -top-1.5 -right-1.5 p-0.5 bg-white border border-gray-300 rounded-full text-red-500 shadow">
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
                {(formKeepPaths.length + formNewImages.length) < 10 && (
                  <label className="w-full h-20 flex flex-col items-center justify-center gap-1 border-2 border-dashed border-gray-300 rounded-lg cursor-pointer hover:border-blue-500 hover:bg-blue-50 text-gray-400">
                    <ImagePlus className="w-5 h-5" />
                    <span className="text-[10px]">追加</span>
                    <input type="file" accept="image/*" multiple className="hidden" onChange={e => { onPickImages(e.target.files); e.target.value = ''; }} />
                  </label>
                )}
              </div>
            </div>

            {/* 通知の送信ON/OFF（新規投稿時のみ） */}
            {!editingPost && (
              <div>
                <label className="flex items-center justify-between gap-3 px-3 py-2 rounded-lg border-2 border-gray-200 bg-gray-50 cursor-pointer">
                  <span className="text-sm text-gray-800">
                    {formPollEnabled ? '投票開始の通知を送る' : '通知を送る'}
                    <span className="block text-xs text-gray-400 mt-0.5">
                      {formPollEnabled ? '公開相手に「投票がはじまりました」とプッシュ通知します' : '公開相手に新着のプッシュ通知を送ります'}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setFormNotify(v => !v)}
                    className="relative w-12 h-6 rounded-full flex-shrink-0 transition-colors"
                    style={{ backgroundColor: formNotify ? '#2563eb' : '#d1d5db' }}
                    aria-pressed={formNotify}
                  >
                    <span
                      className="absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full transition-transform"
                      style={{ transform: formNotify ? 'translateX(24px)' : 'translateX(0)' }}
                    />
                  </button>
                </label>
              </div>
            )}
          </div>

          <div className="flex-shrink-0 p-4 border-t border-gray-200 flex gap-3">
            <button type="button" onClick={() => closeForm()} disabled={submitting} className="flex-1 py-2 border-2 border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 font-medium disabled:opacity-50 text-sm">
              キャンセル
            </button>
            <button
              type="button"
              onClick={handleSubmitForm}
              disabled={formInvalid}
              className={`flex-1 py-2 rounded-lg font-bold flex items-center justify-center gap-2 border-2 text-sm ${formInvalid ? 'bg-gray-100 text-gray-400 border-gray-200 cursor-not-allowed' : 'bg-blue-50 text-blue-700 border-blue-500 hover:bg-blue-100'}`}
            >
              {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
              {submitting ? (editingPost ? '更新中...' : '投稿中...') : (editingPost ? '更新' : '投稿')}
            </button>
          </div>
        </div>
      </div>
    ), document.body);
  }

  return (
    <div className="h-full flex flex-col bg-gray-50">
      {/* ヘッダー: 検索ボックスと「投稿」ボタンを1行に並べる。
         注:
         - 共通ヘッダー(団体名)が上に表示されるため、ボード独自のタイトル行は
           設けない(重複・干渉を避ける)。タブ名は下部ナビで分かる。
         - 検索 input のフォントは 16px。16px 未満だと iOS Safari がフォーカス時に
           自動ズームしてレイアウトが崩れるため。
         - pl-9 はプリコンパイル済み CSS に無いので pl-10 を使う。 */}
      <div className="flex-shrink-0 bg-white border-b border-gray-200 px-4 py-3">
        {/* 上段: 検索＋投稿ボタン（投稿タブ）/ お題ヘッダー＋投稿ボタン（お題箱タブ） */}
        {boardTab === 'posts' ? (
          <div className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="投稿を検索..."
                className="w-full pl-10 bg-gray-100 rounded-lg text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-200"
                style={{ paddingTop: '0.5rem', paddingBottom: '0.5rem', paddingRight: '0.75rem', fontSize: '16px' }}
              />
            </div>
            <button
              onClick={openCreate}
              className="flex items-center gap-1.5 px-3 py-2 bg-blue-600 text-white rounded-lg text-sm font-bold hover:bg-blue-700 flex-shrink-0"
              style={{ backgroundColor: '#2563eb' }}
            >
              <Plus className="w-4 h-4" />投稿
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <div className="flex-1 min-w-0">
              <p className="text-sm font-bold text-gray-900">匿名お題箱</p>
              <p className="text-[11px] text-gray-500 mt-0.5">お題も回答も、誰が書いたかは表示されません</p>
            </div>
            <button
              onClick={() => { setTopicTitle(''); setShowTopicForm(true); }}
              className="flex items-center gap-1.5 px-3 py-2 text-white rounded-lg text-sm font-bold flex-shrink-0"
              style={{ backgroundColor: '#7c3aed' }}
            >
              <Plus className="w-4 h-4" />お題を投稿
            </button>
          </div>
        )}

        {/* タブ: 投稿 / 匿名お題箱（検索ボックス・投稿ボタンの下に配置） */}
        <div className="flex gap-1 bg-gray-100 rounded-xl p-1" style={{ marginTop: '0.75rem' }}>
          {([
            { key: 'posts', label: '投稿', icon: MessageSquare },
            { key: 'anon', label: '匿名お題箱', icon: EyeOff },
          ] as const).map(t => {
            const active = boardTab === t.key;
            const Icon = t.icon;
            return (
              <button
                key={t.key}
                type="button"
                onClick={() => setBoardTab(t.key)}
                className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg text-sm font-bold"
                style={active
                  ? { backgroundColor: '#ffffff', color: t.key === 'anon' ? '#7c3aed' : '#2563eb', boxShadow: '0 1px 2px rgba(0,0,0,0.08)', transition: 'color 0.15s ease' }
                  : { color: '#6b7280', transition: 'color 0.15s ease' }}
              >
                <Icon className="w-4 h-4" />{t.label}
              </button>
            );
          })}
        </div>

        {/* 絞り込みチップ（投稿タブのみ・タブの下） */}
        {boardTab === 'posts' && (
          <div className="flex gap-2 overflow-x-auto" style={{ WebkitOverflowScrolling: 'touch', marginTop: '0.75rem', paddingBottom: '0.25rem' }}>
            {[{ key: 'all', label: 'すべて' }, { key: 'organization', label: '全体' }, { key: 'members', label: '個別' }, ...departments.map(d => ({ key: d, label: d }))].map(opt => {
              const active = deptFilter === opt.key;
              return (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => setDeptFilter(opt.key)}
                  className="flex-shrink-0 px-3 py-1.5 rounded-full text-xs font-medium whitespace-nowrap"
                  style={{
                    border: active ? '1px solid #2563eb' : '1px solid #e5e7eb',
                    backgroundColor: active ? '#2563eb' : '#f3f4f6',
                    color: active ? '#ffffff' : '#374151',
                    transition: 'background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease',
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* 一覧 */}
      <div className="flex-1 overflow-y-auto flex flex-col">
        {boardTab === 'anon' ? (
          (loadingTopics && !topicsLoaded) ? (
            <div className="flex-1 flex items-center justify-center"><Loader2 className="w-6 h-6 animate-spin" style={{ color: '#7c3aed' }} /></div>
          ) : (topicsError && topics.length === 0) ? (
            <div className="flex-1 flex flex-col items-center justify-center text-center px-4">
              <div className="w-16 h-16 bg-red-50 rounded-2xl flex items-center justify-center mb-3">
                <AlertCircle className="w-8 h-8 text-red-500" />
              </div>
              <p className="text-gray-700 font-medium text-sm">読み込みに失敗しました</p>
              <button
                onClick={() => fetchTopics()}
                className="mt-3 px-4 py-2 rounded-lg text-white text-sm font-bold"
                style={{ backgroundColor: '#7c3aed' }}
              >
                再試行
              </button>
            </div>
          ) : topics.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center text-center px-4">
              <div className="w-16 h-16 bg-purple-50 rounded-2xl flex items-center justify-center mb-3">
                <EyeOff className="w-8 h-8" style={{ color: '#7c3aed' }} />
              </div>
              <p className="text-gray-700 font-medium text-sm">まだお題がありません</p>
              <p className="text-gray-500 text-xs mt-1">「お題を投稿」から匿名でお題を出してみましょう</p>
            </div>
          ) : (
            <div className="p-3 space-y-3">
              {topics.map(t => (
                <div
                  key={t.id}
                  onClick={() => openTopic(t)}
                  className="bg-white rounded-xl p-4 shadow-sm cursor-pointer active:bg-gray-50 transition-colors"
                >
                  <div className="flex items-center gap-1.5 flex-wrap mb-1.5">
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] bg-purple-100 text-purple-700 rounded-full">
                      <EyeOff style={{ width: '11px', height: '11px' }} />匿名お題
                    </span>
                    {t.isMine && (
                      <span className="inline-flex items-center px-2 py-0.5 text-[10px] bg-gray-100 text-gray-500 rounded-full">自分の投稿（他の人には匿名）</span>
                    )}
                  </div>
                  <h3 className="text-gray-900 font-bold text-sm mb-1 break-words">{t.title}</h3>
                  <div className="flex items-center gap-3 text-[11px] text-gray-400">
                    <span className="flex items-center gap-1"><MessageSquare className="w-3 h-3" />回答 {t.answerCount}件</span>
                    <span className="flex items-center gap-1"><Calendar className="w-3 h-3" />{formatDate(t.created_at)}</span>
                  </div>
                </div>
              ))}
            </div>
          )
        ) : (loading || !accessReady) ? (
          <div className="flex-1 flex items-center justify-center"><Loader2 className="w-6 h-6 animate-spin text-blue-500" /></div>
        ) : filteredPosts.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center text-center px-4">
            <div className="w-16 h-16 bg-blue-50 rounded-2xl flex items-center justify-center mb-3">
              <MessageSquare className="w-8 h-8 text-blue-500" />
            </div>
            <p className="text-gray-700 font-medium text-sm">{(search || deptFilter !== 'all') ? '該当する投稿がありません' : 'まだ投稿はありません'}</p>
            {!search && deptFilter === 'all' && <p className="text-gray-500 text-xs mt-1">「投稿」から最初の投稿を作成できます</p>}
          </div>
        ) : (
          <div className="p-3 space-y-3">
            {filteredPosts.map(p => (
              <div
                key={p.id}
                onClick={() => openDetail(p)}
                className={`rounded-xl p-4 shadow-sm cursor-pointer active:bg-gray-50 transition-colors ${p.pinned ? 'bg-amber-50/60 ring-1 ring-amber-200' : 'bg-white'}`}
              >
                <div className="flex items-start justify-between gap-2 mb-1.5">
                  <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                    {p.visibility === 'department'
                      ? getPostDepartments(p).map(d => (
                          <span key={d} className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] bg-amber-100 text-amber-700 rounded-full"><Users style={{ width: '11px', height: '11px' }} />{d}</span>
                        ))
                      : p.visibility === 'members'
                        ? (() => {
                            const ids = getPostMemberIds(p);
                            const first = ids.length > 0 ? (memberNameById.get(ids[0]) || 'メンバー') : '';
                            return (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] bg-purple-100 text-purple-700 rounded-full">
                                <User style={{ width: '11px', height: '11px' }} />個別: {first}{ids.length > 1 ? ` 他${ids.length - 1}名` : ''}
                              </span>
                            );
                          })()
                        : <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] bg-blue-100 text-blue-700 rounded-full"><Globe style={{ width: '11px', height: '11px' }} />全体</span>}
                  </div>
                  {isAdmin && (
                    <button
                      onClick={(e) => { e.stopPropagation(); handleTogglePin(p); }}
                      className={`flex-shrink-0 p-1 rounded-full ${p.pinned ? 'text-amber-600' : 'text-gray-300 hover:text-gray-500'}`}
                      title={p.pinned ? 'ピン留めを解除' : 'ピン留め'}
                    >
                      <Pin className={`w-4 h-4 ${pulsedPinId === p.id ? 'animate-pin-pulse' : ''}`} style={p.pinned ? { fill: 'currentColor' } : undefined} />
                    </button>
                  )}
                </div>
                <h3 className="text-gray-900 font-bold text-sm mb-1 break-words line-clamp-1">{p.title}</h3>
                {p.content && <p className="text-xs text-gray-600 mb-2 break-words line-clamp-2 whitespace-pre-wrap">{p.content}</p>}
                {/* 投票バー: 詳細を開かなくても一覧から直接投票できる */}
                {p.poll && Array.isArray(p.poll.options) && p.poll.options.length >= 2 && (
                  <div className="mb-2">
                    <BoardPollBar
                      poll={p.poll}
                      stat={pollStats.get(p.id) || EMPTY_POLL_STAT}
                      onVote={(choice) => handleVote(p, choice)}
                      disabled={votingPostIds.has(p.id)}
                    />
                  </div>
                )}
                <div className="flex items-center gap-3 text-[11px] text-gray-400">
                  {p.image_paths && p.image_paths.length > 0 && (
                    <span className="flex items-center gap-1"><ImagePlus className="w-3 h-3" />{p.image_paths.length}</span>
                  )}
                  <span>{p.created_by_name || 'メンバー'}</span>
                  <span className="flex items-center gap-1"><Calendar className="w-3 h-3" />{formatDate(p.created_at)}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {showForm && renderForm()}

      {/* お題投稿モーダル（匿名・ボトムシート） */}
      {showTopicForm && createPortal((
        <div
          className="fixed inset-0 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/50 animate-modal-fade-in"
          style={{ zIndex: 60 }}
          onClick={() => { if (!submittingTopic) setShowTopicForm(false); }}
          onTouchMove={(e) => e.preventDefault()}
        >
          <div
            className="bg-white w-full max-w-md sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden animate-modal-slide-up"
            style={{ maxHeight: '85vh' }}
            onClick={e => e.stopPropagation()}
            onTouchMove={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between p-4 border-b border-gray-200">
              <h3 className="text-gray-900 font-bold flex items-center gap-2">
                <EyeOff className="w-4 h-4" style={{ color: '#7c3aed' }} />
                匿名でお題を投稿
              </h3>
              <button onClick={() => { if (!submittingTopic) setShowTopicForm(false); }} className="p-1.5 hover:bg-gray-100 rounded-lg">
                <X className="w-5 h-5 text-gray-600" />
              </button>
            </div>
            <div className="p-4 space-y-3" style={{ overscrollBehavior: 'contain' }}>
              <div>
                <label className="block text-gray-700 font-medium text-sm mb-1.5">お題<span className="ml-1 text-red-500">*</span></label>
                <textarea
                  value={topicTitle}
                  onChange={e => setTopicTitle(e.target.value)}
                  placeholder="例: 打ち上げでやってほしい企画は？"
                  rows={3}
                  maxLength={200}
                  className="w-full px-3 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none text-gray-900 resize-none"
                  style={{ fontSize: '16px' }}
                  autoFocus
                />
              </div>
              <div className="rounded-lg px-3 py-2" style={{ backgroundColor: '#f5f3ff', border: '1px solid #ddd6fe' }}>
                <p className="text-xs" style={{ color: '#6d28d9' }}>お題は匿名で投稿されます。集まる回答もすべて匿名です。</p>
              </div>
            </div>
            <div className="p-4 border-t border-gray-200 flex gap-3">
              <button
                type="button"
                onClick={() => { if (!submittingTopic) setShowTopicForm(false); }}
                disabled={submittingTopic}
                className="flex-1 py-2 border-2 border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 font-medium disabled:opacity-50 text-sm"
              >
                キャンセル
              </button>
              <button
                type="button"
                onClick={handleCreateTopic}
                disabled={submittingTopic || !topicTitle.trim()}
                className="flex-1 py-2 rounded-lg font-bold flex items-center justify-center gap-2 text-sm text-white"
                style={{ backgroundColor: (submittingTopic || !topicTitle.trim()) ? '#c4b5fd' : '#7c3aed' }}
              >
                {submittingTopic && <Loader2 className="w-4 h-4 animate-spin" />}
                {submittingTopic ? '投稿中...' : '匿名で投稿'}
              </button>
            </div>
          </div>
        </div>
      ), document.body)}

      <ConfirmDialog
        isOpen={!!deleteTarget && !detailPost}
        title="投稿を削除"
        message={`「${deleteTarget?.title}」を削除します。よろしいですか？`}
        confirmText={deleting ? '削除中...' : '削除'}
        cancelText="キャンセル"
        onConfirm={handleDeletePost}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}
