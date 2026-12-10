/**
 * ボード機能（投稿型情報共有）
 * - チャットを廃止し、その枠に新設した機能
 * - 投稿(テキスト＋画像)、絵文字リアクション(匿名)、公開範囲(団体全体/部門)、一覧・検索
 * - 一覧・リアクション集計の読み取りは負荷軽減のため直接Supabase/RPCを利用
 */
import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from 'react';
import { getSignedUrls } from '../utils/signedUrlCache';
import { compressImages } from '../utils/imageCompress';
import { createPortal } from 'react-dom';
import {
  Plus, Loader2, X, Search, Trash2, Pencil, ImagePlus, Image as ImageIcon,
  ChevronLeft, MoreHorizontal, SmilePlus, Check, Pin, Camera,
} from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { MemberSearchInput } from './MemberSearchInput';
import { memberMatchesQuery, useMemberStudentIds } from '../utils/memberSearch';
import { ConfirmDialog } from './ConfirmDialog';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { useIOSPWA } from '../hooks/useIOSPWA';
import { usePcLayout } from '../hooks/usePcLayout';
import { PcMenuButton } from './PcMenuButton';
import { EmojiPickerSheet } from './EmojiPickerSheet';
import { MAX_REACTIONS_PER_USER, isReactionEmoji, orderReactionEmojis, rememberEmoji } from '../utils/emoji';
import { PastYearNote, type FiscalYearState } from './FiscalYear';

interface BoardMember { id: string; name: string }

interface BoardProps {
  organizationId: string;
  organizationName: string;
  currentUserId: string;
  currentUserName: string;
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  organizationMembers?: BoardMember[];
  initialPostId?: string;
  onClearInitialPost?: () => void;
  onMessagesRead?: () => void;
  onDetailChange?: (open: boolean) => void;
  /** ボードがいま表に出ているか(PC 版で別の機能へ移ったとき、開いていた投稿を重ねたままにしない) */
  isActive?: boolean;
  /** 年度の切り替え。過去の年度を見ているあいだは見るだけ */
  fiscal?: FiscalYearState | null;
  onOpenFiscalYear?: () => void;
}

type BoardVisibility = 'organization' | 'department' | 'members';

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
  created_by: string;
  created_by_name?: string;
  created_at: string;
  updated_at: string;
  image_urls?: string[];
}

// ボードのリアクション絵文字（匿名）。好きな絵文字を選べる（よく使うものは utils/emoji の QUICK_REACTION_EMOJIS）。

// 投稿の公開対象部門リスト（新: departments 配列 / 旧: 単一 department）
const getPostDepartments = (p: BoardPost): string[] =>
  (p.departments && p.departments.length > 0)
    ? p.departments
    : (p.department ? [p.department] : []);

// 投稿の個別共有メンバーID
const getPostMemberIds = (p: BoardPost): string[] => p.member_ids || [];

// 一覧の上のほうの投稿の画像を、裏で先に読み込んでおく。
// 詳細を開いたときにはもう端末にあるので、すぐに表示される。
const PRELOAD_POSTS = 6;
const preloadedUrls = new Set<string>();
const preloadImages = (posts: BoardPost[]) => {
  const urls = posts.slice(0, PRELOAD_POSTS).flatMap(p => p.image_urls || []).filter(u => !preloadedUrls.has(u));
  if (urls.length === 0) return;
  const run = () => urls.forEach(u => {
    preloadedUrls.add(u);
    const img = new Image();
    img.decoding = 'async';
    img.src = u;
  });
  const ric = (window as any).requestIdleCallback as ((cb: () => void, o?: { timeout: number }) => number) | undefined;
  if (ric) ric(run, { timeout: 1500 }); else setTimeout(run, 300);
};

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
  isActive = true,
  fiscal,
  onOpenFiscalYear,
}: BoardProps) {
  const isAdmin = currentUserRole === 'admin';
  // 幅 1024px 以上では、左に一覧・右に選んだ投稿の本文を並べる
  const isPc = usePcLayout();
  const readOnlyYear = !!fiscal?.isPast;
  // サーバーが年度に対応しているときだけ、見ている年度の投稿に絞る
  const listFiscalYear = fiscal?.available ? fiscal.viewYear : null;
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

  // 詳細表示
  const [detailPost, setDetailPost] = useState<BoardPost | null>(null);
  // 絵文字リアクション（匿名）: 絵文字→件数 / 自分が押した絵文字の集合
  const [reactionCounts, setReactionCounts] = useState<Record<string, number>>({});
  const [myReactions, setMyReactions] = useState<Set<string>>(new Set());
  const [loadingReactions, setLoadingReactions] = useState(false);
  // 付いた絵文字の並び（投稿を開いたときに件数順で決め、押しても位置が動かないようにする）
  const [reactionOrder, setReactionOrder] = useState<string[]>([]);
  const [reactingEmoji, setReactingEmoji] = useState<string | null>(null);
  const formBodyRef = useRef<HTMLDivElement>(null);
  const detailContainerRef = useRef<HTMLDivElement>(null);
  // 一覧のスクロール位置。詳細を開くと一覧は一旦アンマウントされる(詳細は早期
  // return でポータル描画される)ため、開く直前の scrollTop を保存し、戻った際に
  // 復元して「毎回先頭に戻る」のを防ぐ。
  const listScrollRef = useRef<HTMLDivElement>(null);
  const savedListScrollRef = useRef(0);

  // 詳細(コメント)画面の高さを visualViewport に直接同期する。
  // React state(viewportHeight)経由だと再レンダーが1フレーム遅れ、キーボード
  // 表示時に入力欄が一瞬キーボードの裏へ隠れる/ズームしたように見える。
  // ここでは resize/scroll ハンドラ内で DOM の style.height を直接書き換え、
  // ブラウザのキーボード表示と同じフレームで高さを反映させる(iPadでも有効)。
  useEffect(() => {
    // PC 版は一覧の右に並べるので、全画面用の高さ合わせとスクロール止めはしない
    if (!detailPost || isPc) return;
    const vv = window.visualViewport;
    // 高さのみを visualViewport に合わせる（キーボード表示時の縮小に追従）。
    // top は常に 0 に固定する。以前は top=vv.offsetTop も反映していたが、
    // スクロール時に背景(一覧)へ伝播した分だけ visualViewport がずれ、コンテナが
    // 上下に動いて「背景が隙間から見える／スクロールが逆に感じる」不具合になっていた。
    const apply = () => {
      const el = detailContainerRef.current;
      if (!el) return;
      el.style.top = '0px';
      el.style.height = `${Math.round(vv ? vv.height : window.innerHeight)}px`;
    };
    apply();
    if (vv) vv.addEventListener('resize', apply);
    window.addEventListener('resize', apply);
    // 詳細を開いている間は背景のスクロールを止める（伝播による visualViewport の
    // ずれと「前の画面が見える」を根本から防ぐ）。
    const prevBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      if (vv) vv.removeEventListener('resize', apply);
      window.removeEventListener('resize', apply);
      document.body.style.overflow = prevBodyOverflow;
    };
  }, [detailPost, isPc]);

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
  const studentIds = useMemberStudentIds(organizationId);
  const [memberDeptFilter, setMemberDeptFilter] = useState<string>('all');
  const [formNewImages, setFormNewImages] = useState<File[]>([]);
  const [formKeepPaths, setFormKeepPaths] = useState<string[]>([]); // 編集時に保持する既存パス
  const [submitting, setSubmitting] = useState(false);
  // フォームを開いた時点の画面高さを固定。キーボード表示でコンテナを縮めず、
  // フッター(キャンセル/投稿)を画面下端に留めて本文だけスクロールさせる。
  const [lockedFormHeight, setLockedFormHeight] = useState<number | null>(null);

  // 詳細画面の「この投稿の操作」と「リアクションを選ぶ」の窓
  const [showActions, setShowActions] = useState(false);
  const [showEmoji, setShowEmoji] = useState(false);
  const actionsModal = useAnimatedModal(showActions, () => setShowActions(false));
  // 別のタブに移ったら、投稿の操作・リアクションの窓は閉じる
  useEffect(() => {
    if (!isActive) { setShowActions(false); setShowEmoji(false); }
  }, [isActive]);

  const [deleteTarget, setDeleteTarget] = useState<BoardPost | null>(null);
  const [deleting, setDeleting] = useState(false);

  // モーダル/詳細が開いているか親に通知（タブバー非表示用）
  useEffect(() => {
    onDetailChange?.(!!detailPost || showForm);
  }, [detailPost, showForm, onDetailChange]);
  useEffect(() => () => onDetailChange?.(false), [onDetailChange]);

  // 戻るボタン
  useBackButtonClose(showForm, () => closeForm());
  useBackButtonClose(!!detailPost && !showForm, () => setDetailPost(null));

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
  // fetchGenRef: 古い呼び出し（年度の読み込み前の全年度取得など）の遅い応答が、最新の一覧を上書きしないための世代番号
  const fetchGenRef = useRef(0);
  const fetchPosts = useCallback(async () => {
    const gen = ++fetchGenRef.current;
    try {
      setLoading(true);
      const base = () => supabase
        .from('board_posts')
        .select('*')
        .eq('organization_id', organizationId);
      let { data, error } = listFiscalYear !== null
        ? await base().eq('fiscal_year', listFiscalYear).order('created_at', { ascending: false })
        : await base().order('created_at', { ascending: false });
      // データベースがまだ年度の列を持たないあいだ (列が無いというエラー) は、絞り込まずに取り直す
      if (error && listFiscalYear !== null && error.code === '42703') {
        ({ data, error } = await base().order('created_at', { ascending: false }));
      }
      if (error) throw error;
      if (gen !== fetchGenRef.current) return;

      const rows = (data || []) as BoardPost[];
      const allPaths = rows.flatMap(p => p.image_paths || []).filter(Boolean);
      // 期限内の URL は端末に覚えたものを使い回す (URL が変わらなければ、ブラウザに残った画像がすぐ出る)
      const urlMap = allPaths.length > 0
        ? await getSignedUrls('meeting-minutes', allPaths, (ps, exp) => supabase.storage.from('meeting-minutes').createSignedUrls(ps, exp))
        : new Map<string, string>();
      const enriched = rows.map(p => ({
        ...p,
        image_urls: (p.image_paths || []).map(pp => urlMap.get(pp)).filter((u): u is string => !!u),
      }));
      if (gen !== fetchGenRef.current) return;
      setPosts(enriched);
      preloadImages(enriched);
    } catch (e) {
      console.error('[Board] fetch posts error:', e);
    } finally {
      if (gen === fetchGenRef.current) setLoading(false);
    }
  }, [organizationId, supabase, listFiscalYear]);

  useEffect(() => { fetchDepartments(); fetchPosts(); }, [fetchDepartments, fetchPosts]);

  // ヘッダー更新ボタン
  useEffect(() => {
    const onRefresh = () => { fetchPosts(); };
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [fetchPosts]);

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

  // 一覧用の短い日時（今日は「◯分前/◯時間前」、それより前は日付）
  const formatWhen = (iso: string) => {
    const d = new Date(iso);
    const now = new Date();
    const min = Math.floor((now.getTime() - d.getTime()) / 60000);
    if (min < 1) return 'たった今';
    if (min < 60) return `${min}分前`;
    if (min < 60 * 24 && d.getDate() === now.getDate()) return `${Math.floor(min / 60)}時間前`;
    const y = new Date(now); y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return '昨日';
    return d.getFullYear() === now.getFullYear()
      ? `${d.getMonth() + 1}月${d.getDate()}日`
      : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  };

  const authHeader = async () => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('未ログイン');
    return `Bearer ${session.access_token}`;
  };

  // ---- 絵文字リアクション（匿名） ----
  // 集計は SECURITY DEFINER RPC(件数のみ)で取得し、誰が押したかは自分の行しか
  // 取得できない(RLS: user_id=auth.uid())ため匿名性が保たれる。
  const fetchReactions = useCallback(async (postId: string) => {
    try {
      setLoadingReactions(true);
      const [countsRes, mineRes] = await Promise.all([
        supabase.rpc('board_reaction_counts', { p_post_ids: [postId] }),
        supabase.from('board_reactions').select('emoji').eq('post_id', postId).eq('user_id', currentUserId),
      ]);
      const counts: Record<string, number> = {};
      (countsRes.data || []).forEach((r: any) => { counts[r.emoji] = Number(r.cnt); });
      const mine = new Set<string>((mineRes.data || []).map((r: any) => r.emoji as string));
      setReactionCounts(counts);
      setMyReactions(mine);
      setReactionOrder(orderReactionEmojis(counts, mine));
    } catch (e) {
      console.error('[Board] fetch reactions error:', e);
    } finally {
      setLoadingReactions(false);
    }
  }, [supabase, currentUserId]);

  const openDetail = (post: BoardPost) => {
    // 一覧がアンマウントされる前に現在のスクロール位置を控える
    savedListScrollRef.current = listScrollRef.current?.scrollTop ?? 0;
    setDetailPost(post);
    setReactionCounts({});
    setMyReactions(new Set());
    setReactionOrder([]);
    fetchReactions(post.id);
  };

  // 詳細から一覧へ戻ったとき、開く前のスクロール位置を復元する。
  // useLayoutEffect でペイント前に scrollTop を戻すことで先頭への一瞬のジャンプを防ぐ。
  useLayoutEffect(() => {
    const el = listScrollRef.current;
    if (detailPost || !el) return;
    // 詳細を開いている間に投稿が削除/並び替えされて一覧が短くなっている場合、
    // 保存した scrollTop が新しいスクロール範囲を超えることがある。新しい最大値に
    // 丸めてから復元する（ブラウザも自動でクランプするが、意図を明示しておく）。
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = Math.min(savedListScrollRef.current, max);
  }, [detailPost]);

  const toggleReaction = async (emoji: string) => {
    if (!detailPost || reactingEmoji || readOnlyYear || !isReactionEmoji(emoji)) return;
    const willReact = !myReactions.has(emoji);
    if (willReact && myReactions.size >= MAX_REACTIONS_PER_USER) {
      alert(`1つの投稿に付けられるリアクションは${MAX_REACTIONS_PER_USER}種類までです`);
      return;
    }
    if (willReact) rememberEmoji(emoji);
    setReactingEmoji(emoji);
    // 楽観的更新（自分の集合＋件数を即時反映）
    setMyReactions(prev => {
      const next = new Set(prev);
      if (willReact) next.add(emoji); else next.delete(emoji);
      return next;
    });
    setReactionCounts(prev => ({
      ...prev,
      [emoji]: Math.max(0, (prev[emoji] || 0) + (willReact ? 1 : -1)),
    }));
    try {
      const res = await fetch(`${apiBase}/${detailPost.id}/react`, {
        method: 'POST',
        headers: { 'Authorization': await authHeader(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ emoji, reacted: willReact }),
      });
      if (!res.ok) {
        const r = await res.json().catch(() => ({}));
        throw new Error(r.error || 'リアクションに失敗しました');
      }
    } catch (e: any) {
      // ロールバック
      setMyReactions(prev => {
        const next = new Set(prev);
        if (willReact) next.delete(emoji); else next.add(emoji);
        return next;
      });
      setReactionCounts(prev => ({
        ...prev,
        [emoji]: Math.max(0, (prev[emoji] || 0) + (willReact ? -1 : 1)),
      }));
      alert(e?.message || 'リアクションに失敗しました');
    } finally {
      setReactingEmoji(null);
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

  const canEdit = (post: BoardPost) => !readOnlyYear && (post.created_by === currentUserId || isAdmin);

  const handleSubmitForm = async () => {
    if (submitting) return;
    if (!formTitle.trim()) { alert('タイトルを入力してください'); return; }
    if (formVisibility === 'department' && formDepts.length === 0) { alert('公開する部門を選択してください'); return; }
    if (formVisibility === 'members' && formMemberIds.length === 0) { alert('共有するメンバーを選択してください'); return; }
    setSubmitting(true);
    try {
      const fd = new FormData();
      fd.append('title', formTitle.trim());
      fd.append('content', formContent.trim());
      fd.append('visibility', formVisibility);
      if (formVisibility === 'department') fd.append('departments', JSON.stringify(formDepts));
      if (formVisibility === 'members') fd.append('memberIds', JSON.stringify(formMemberIds));
      if (!editingPost) fd.append('notify', formNotify ? 'true' : 'false'); // 通知ON/OFF(新規時のみ)
      // 送る前に端末の中で画面に合う大きさまで縮める (見る人の読み込みが速くなる)
      const images = await compressImages(formNewImages);
      images.forEach((f, i) => fd.append(`image${i}`, f, f.name));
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
    if (!isAdmin || readOnlyYear) return;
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

  // ============ 詳細画面 ============
  const renderDetail = (p: BoardPost) => {
    const shownEmojis = orderReactionEmojis(reactionCounts, myReactions, { prevOrder: reactionOrder });
    const hasActions = !readOnlyYear && (isAdmin || canEdit(p));
    // 祖先の overflow/スタッキングの影響を受けず確実に全画面オーバーレイに
    // するため body 直下にポータル描画する
    return createPortal((
      <div
        ref={detailContainerRef}
        className={isPc ? 'kw pc-pane' : 'kw kw-enter'}
        key={isPc ? p.id : undefined}
        style={isPc ? undefined : {
          position: 'fixed', top: 0, left: 0, right: 0, zIndex: 50,
          // 高さは上の useEffect が visualViewport から直接 px を書き込む。
          // 100dvh は初回ペイント用のフォールバック(キーボード非表示時=全画面)。
          height: '100dvh',
          paddingTop: 'env(safe-area-inset-top, 0px)',
          paddingBottom: 'env(safe-area-inset-bottom, 0px)',
        }}
      >
        {isPc ? (
          <div className="pc-pane-head">
            <button type="button" className="pc-acc-back" style={{ margin: 0 }} onClick={() => setDetailPost(null)}><X />閉じる</button>
            <span style={{ flex: 1 }} />
            {hasActions && (
              <PcMenuButton
                label="メニュー"
                style={{ background: 'var(--kw-surface)' }}
                items={[
                  ...(isAdmin ? [{ label: p.pinned ? 'ピン留めを解除' : 'ピン留め', icon: <Pin />, onSelect: () => handleTogglePin(p) }] : []),
                  ...(canEdit(p) ? [
                    { label: '編集', icon: <Pencil />, onSelect: () => openEdit(p) },
                    { label: '削除', icon: <Trash2 />, danger: true, onSelect: () => setDeleteTarget(p) },
                  ] : []),
                ]}
              />
            )}
          </div>
        ) : (
        <header className="kw-top is-sub" style={{ flex: 'none', maxWidth: 672, width: '100%', margin: '0 auto' }}>
          <button className="kw-icon-btn" aria-label="戻る" onClick={() => setDetailPost(null)}><ChevronLeft /></button>
          <h1></h1>
          {hasActions
            ? <button className="kw-icon-btn" aria-label="この投稿の操作" onClick={() => setShowActions(true)}><MoreHorizontal /></button>
            : <span className="kw-top-space" />}
        </header>
        )}

        <main className="kw-body" style={{ gap: 16, overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0 }}>
          <div className="kw-card" style={{ gap: 18, maxWidth: 640, width: '100%', margin: '0 auto' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'flex-start' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', alignSelf: 'stretch' }}>
                {p.visibility === 'department'
                  ? getPostDepartments(p).map(d => <span key={d} className="kw-pill is-info">{d}</span>)
                  : p.visibility === 'members'
                    ? getPostMemberIds(p).map(id => <span key={id} className="kw-pill is-wait">{memberNameById.get(id) || 'メンバー'}</span>)
                    : <span className="kw-pill">全体</span>}
                {p.pinned && (
                  <span style={{ marginLeft: 'auto', color: 'var(--kw-p)', display: 'inline-flex' }} aria-label="ピン留め中">
                    <Pin className={pulsedPinId === p.id ? 'animate-pin-pulse' : ''} style={{ width: 18, height: 18, fill: 'currentColor' }} />
                  </span>
                )}
              </div>
              <h2 style={{ fontSize: 20, fontWeight: 700, lineHeight: 1.45, overflowWrap: 'anywhere' }}>{p.title}</h2>
              <span className="kw-sub">{p.created_by_name || 'メンバー'} ・ {formatDate(p.created_at)}</span>
            </div>
            {p.content && (
              <p style={{ fontSize: 16, lineHeight: 1.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{p.content}</p>
            )}
            {p.image_urls && p.image_urls.length > 0 && (
              <div style={{ display: 'grid', gridTemplateColumns: p.image_urls.length === 1 ? '1fr' : '1fr 1fr', gap: 8 }}>
                {p.image_urls.map((u, i) => (
                  <a key={i} href={u} target="_blank" rel="noopener noreferrer" style={{ display: 'block' }}>
                    {/* 切り取らずに画像全体を見せる。1枚は縦横比のまま(縦長は高さの上限まで縮めて中央寄せ)、
                        複数枚は同じ高さの枠に収めて余白を背景色で埋める。 */}
                    <img
                      src={u}
                      alt=""
                      style={p.image_urls!.length === 1
                        ? { width: 'auto', maxWidth: '100%', height: 'auto', maxHeight: 'min(65vh, 640px)', margin: '0 auto', borderRadius: 14, display: 'block', background: 'var(--kw-fill)' }
                        : { width: '100%', height: 200, objectFit: 'contain', borderRadius: 14, display: 'block', background: 'var(--kw-fill)' }}
                    />
                  </a>
                ))}
              </div>
            )}
            {/* 絵文字リアクション（匿名） */}
            <div className="kw-chips" style={{ minHeight: 40, alignItems: 'center' }}>
              {loadingReactions ? (
                <Loader2 className="animate-spin" style={{ width: 20, height: 20, color: 'var(--kw-sub)' }} />
              ) : (
                <>
                  {shownEmojis.map(emoji => {
                    const mine = myReactions.has(emoji);
                    return (
                      <button
                        key={emoji}
                        className={`kw-chip${mine ? ' is-on' : ''}`}
                        aria-pressed={mine}
                        disabled={readOnlyYear || reactingEmoji === emoji}
                        onClick={() => toggleReaction(emoji)}
                      >
                        {emoji} <span className="kw-num">{reactionCounts[emoji] || 0}</span>
                      </button>
                    );
                  })}
                  {!readOnlyYear && (
                    <button className="kw-chip" aria-label="リアクションを追加" style={{ color: 'var(--kw-sub)' }} onClick={() => setShowEmoji(true)}>
                      <SmilePlus style={{ width: 20, height: 20 }} />追加
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </main>

        {/* この投稿の操作(PC で左メニュー・上のバーより手前に出すため body に出す) */}
        {actionsModal.render && createPortal(
          <div className={`kw${actionsModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 55, background: 'transparent' }}>
            <button className="kw-scrim" aria-label="閉じる" onClick={actionsModal.requestClose} />
            <div className="kw-sheet" style={{ gap: 8, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
              <span className="kw-grab" />
              <div>
                {isAdmin && (
                  <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => { setShowActions(false); handleTogglePin(p); }}>
                    <span className="kw-ic"><Pin /></span>
                    <span className="kw-row-main"><b>{p.pinned ? 'ピン留めを解除' : 'ピン留め'}</b></span>
                  </button>
                )}
                {canEdit(p) && (
                  <>
                    <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => { setShowActions(false); openEdit(p); }}>
                      <span className="kw-ic"><Pencil /></span>
                      <span className="kw-row-main"><b>編集</b></span>
                    </button>
                    <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => { setShowActions(false); setDeleteTarget(p); }}>
                      <span className="kw-ic is-ng"><Trash2 /></span>
                      <span className="kw-row-main"><b style={{ color: 'var(--kw-ng)' }}>削除</b></span>
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>, document.body)}

        {/* リアクションを選ぶ(PC で左メニュー・上のバーより手前に出すため body に出す) */}
        <EmojiPickerSheet
          open={showEmoji}
          onClose={() => setShowEmoji(false)}
          onPick={toggleReaction}
          selected={myReactions}
          zIndex={55}
        />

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

        {/* 作成/編集フォーム（詳細からも開ける） */}
        {showForm && renderForm()}
      </div>
    ), document.body);
  };
  // スマホは投稿を開くと全画面で本文だけを出す。PC は一覧を残したまま右に本文を出す
  if (detailPost && !isPc) return renderDetail(detailPost);

  // ============ 作成 / 編集 ============
  function renderForm() {
    const count = formKeepPaths.length + formNewImages.length;
    const cannotSubmit = submitting || !formTitle.trim()
      || (formVisibility === 'department' && formDepts.length === 0)
      || (formVisibility === 'members' && formMemberIds.length === 0);
    const thumb: React.CSSProperties = { width: 84, height: 84, borderRadius: 14, objectFit: 'cover', display: 'block', background: 'var(--kw-fill)' };
    const removeBtn: React.CSSProperties = { position: 'absolute', top: -6, right: -6, width: 26, height: 26, borderRadius: '50%', background: 'var(--kw-text)', color: '#fff', display: 'grid', placeItems: 'center' };
    // body 直下にポータル描画（詳細画面のスタッキング/オーバーフローの影響を
    // 受けず確実に最前面に出すため）。上端固定の全画面にして、キーボードが出ても
    // 先頭のタイトル入力が隠れないようにする。
    return createPortal((
      <div
        className="kw kw-full kw-enter is-wide"
        style={{
          position: 'fixed', top: 0, left: 0, right: 0, zIndex: 60,
          // 開いた時点の画面高さで固定し、キーボードが出ても縮めない。
          // これで下のボタンは画面下端(キーボードの裏)に留まり、本文だけが
          // スクロールしてフォーカス中の入力欄がキーボード上に表示される。
          height: `${lockedFormHeight ?? viewportHeight}px`,
          paddingTop: 'env(safe-area-inset-top, 0px)',
          paddingBottom: 'env(safe-area-inset-bottom, 0px)',
        }}
      >
        <header className="kw-top is-sub" style={{ flex: 'none', maxWidth: 672, width: '100%', margin: '0 auto' }}>
          <button className="kw-icon-btn" aria-label="キャンセル" onClick={() => closeForm()} disabled={submitting}><X /></button>
          <h1>{editingPost ? '投稿を編集' : '新しい投稿'}</h1>
          <span className="kw-top-space" />
        </header>

        <main ref={formBodyRef} className="kw-body" style={{ gap: 16, overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0, maxWidth: 672, width: '100%', margin: '0 auto' }}>
          {/* PC は左に題名と本文、右に公開範囲・画像・通知。スマホは今までどおり縦1列 */}
          <div className="kw-cols pc-fill">
          <div>
          <input
            type="text"
            className="kw-input"
            value={formTitle}
            onChange={e => setFormTitle(e.target.value)}
            placeholder="タイトル"
            aria-label="タイトル"
            maxLength={100}
          />
          <textarea
            value={formContent}
            onChange={e => setFormContent(e.target.value)}
            placeholder="内容を入力"
            aria-label="本文"
            className="kw-input pc-grow"
            style={{ height: 160, padding: '16px 18px', resize: 'none', lineHeight: 1.7 }}
          />
          </div>
          <div>

          {/* 公開範囲 */}
          <div className="kw-field">
            <label>公開範囲</label>
            <div className="kw-seg">
              <button type="button" className={formVisibility === 'organization' ? 'is-on' : ''} aria-pressed={formVisibility === 'organization'} onClick={() => setFormVisibility('organization')}>全体</button>
              <button type="button" className={formVisibility === 'department' ? 'is-on' : ''} aria-pressed={formVisibility === 'department'} disabled={departments.length === 0} onClick={() => setFormVisibility('department')}>部門</button>
              <button type="button" className={formVisibility === 'members' ? 'is-on' : ''} aria-pressed={formVisibility === 'members'} disabled={selectableMembers.length === 0} onClick={() => setFormVisibility('members')}>個別</button>
            </div>

            {/* 部門を選ぶ */}
            {formVisibility === 'department' && (
              <div className="kw-chips is-white kw-swap" style={{ marginTop: 4 }}>
                {departments.map(d => {
                  const selected = formDepts.includes(d);
                  return (
                    <button
                      key={d}
                      type="button"
                      className={`kw-chip${selected ? ' is-on' : ''}`}
                      aria-pressed={selected}
                      onClick={() => setFormDepts(prev => prev.includes(d) ? prev.filter(x => x !== d) : [...prev, d])}
                    >
                      {d}
                    </button>
                  );
                })}
              </div>
            )}

            {/* メンバーを選ぶ */}
            {formVisibility === 'members' && (
              <div className="kw-swap" style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 4 }}>
                <MemberSearchInput value={memberSearch} onChange={setMemberSearch} placeholder="メンバーを検索" />
                {departments.length > 0 && (
                  <div className="kw-chips is-white is-scroll">
                    {['all', ...departments].map(key => (
                      <button
                        key={key}
                        type="button"
                        className={`kw-chip${memberDeptFilter === key ? ' is-on' : ''}`}
                        aria-pressed={memberDeptFilter === key}
                        onClick={() => setMemberDeptFilter(key)}
                      >
                        {key === 'all' ? 'すべて' : key}
                      </button>
                    ))}
                  </div>
                )}
                {(() => {
                  const filtered = selectableMembers.filter(m =>
                    memberMatchesQuery(m, memberSearch, studentIds)
                    && (memberDeptFilter === 'all' || (memberDeptMap.get(m.id) || []).includes(memberDeptFilter))
                  );
                  return (
                    <div className="kw-group kw-swap" key={memberDeptFilter}>
                      {filtered.length === 0 ? (
                        <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
                      ) : filtered.map(m => {
                        const selected = formMemberIds.includes(m.id);
                        return (
                          <button
                            key={m.id}
                            type="button"
                            role="checkbox"
                            aria-checked={selected}
                            className="kw-row"
                            style={{ width: '100%', textAlign: 'left', minHeight: 60 }}
                            onClick={() => setFormMemberIds(prev => prev.includes(m.id) ? prev.filter(x => x !== m.id) : [...prev, m.id])}
                          >
                            <span className="kw-avatar">{(m.name || 'メ').charAt(0)}</span>
                            <span className="kw-row-main"><b className="kw-ellip">{m.name}</b></span>
                            <span className={`kw-check${selected ? ' is-on' : ''}`}>{selected && <Check />}</span>
                          </button>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>
            )}
          </div>

          {/* 画像 */}
          <div className="kw-field">
            <label><span>画像</span><span className="kw-num" style={{ fontWeight: 400 }}>{count} / 10</span></label>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', paddingTop: 6 }}>
              {editingPost && formKeepPaths.map((path, i) => {
                const idx = editingPost.image_paths.indexOf(path);
                const url = idx >= 0 ? editingPost.image_urls?.[idx] : undefined;
                return (
                  <span key={`keep-${i}`} style={{ position: 'relative' }}>
                    {url
                      ? <img src={url} alt="" style={thumb} />
                      : <span style={{ ...thumb, display: 'grid', placeItems: 'center', color: '#A3A9B5' }}><ImageIcon /></span>}
                    <button type="button" aria-label="この画像を外す" style={removeBtn} onClick={() => setFormKeepPaths(prev => prev.filter(pp => pp !== path))}>
                      <X style={{ width: 14, height: 14, strokeWidth: 3 }} />
                    </button>
                  </span>
                );
              })}
              {formNewImages.map((f, i) => (
                <span key={`new-${i}`} style={{ position: 'relative' }}>
                  <img src={URL.createObjectURL(f)} alt="" style={thumb} />
                  <button type="button" aria-label="この画像を外す" style={removeBtn} onClick={() => setFormNewImages(prev => prev.filter((_, idx) => idx !== i))}>
                    <X style={{ width: 14, height: 14, strokeWidth: 3 }} />
                  </button>
                </span>
              ))}
              {count < 10 && (
                <label aria-label="画像を追加" style={{ width: 84, height: 84, borderRadius: 14, background: 'var(--kw-surface)', color: 'var(--kw-p)', display: 'grid', placeItems: 'center', justifyContent: 'center', padding: 0, cursor: 'pointer' }}>
                  <ImagePlus />
                  <input type="file" accept="image/*" multiple style={{ display: 'none' }} onChange={e => { onPickImages(e.target.files); e.target.value = ''; }} />
                </label>
              )}
              {count < 10 && (
                // カメラをすぐ開いて撮った写真を添える (アプリ・スマホのブラウザ。PC では写真を選ぶ画面になる)
                <label aria-label="カメラで撮影" style={{ width: 84, height: 84, borderRadius: 14, background: 'var(--kw-surface)', color: 'var(--kw-p)', display: 'grid', placeItems: 'center', justifyContent: 'center', padding: 0, cursor: 'pointer' }}>
                  <Camera />
                  <input type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={e => { onPickImages(e.target.files); e.target.value = ''; }} />
                </label>
              )}
            </div>
          </div>

          {/* 通知の送信ON/OFF（新規投稿時のみ） */}
          {!editingPost && (
            <div className="kw-form">
              <div className="kw-form-row">
                <label style={{ width: 'auto', flex: 1 }}>プッシュ通知を送る</label>
                <button
                  type="button"
                  role="switch"
                  aria-checked={formNotify}
                  aria-label="公開相手に新着のプッシュ通知を送ります"
                  className={`kw-switch${formNotify ? ' is-on' : ''}`}
                  onClick={() => setFormNotify(v => !v)}
                />
              </div>
            </div>
          )}
          </div>
          </div>
        </main>

        <div className="kw-actionbar pc-end" style={{ flex: 'none', marginTop: 0, paddingBottom: 16, maxWidth: 672, width: '100%', marginLeft: 'auto', marginRight: 'auto' }}>
          <button type="button" className="kw-btn is-primary" onClick={handleSubmitForm} disabled={cannotSubmit}>
            {submitting && <Loader2 className="animate-spin" />}
            {submitting ? (editingPost ? '更新中...' : '投稿中...') : (editingPost ? '更新' : '投稿')}
          </button>
        </div>
      </div>
    ), document.body);
  }

  // ============ 一覧画面 ============
  return (
    <div className={`kw${isPc ? ' pc-split' : ''}`} style={{ height: '100%' }}>
      {isPc && detailPost && isActive && renderDetail(detailPost)}
      {isPc && !detailPost && createPortal(<div className="kw pc-pane is-empty" style={isActive ? undefined : { display: 'none' }}>投稿を選ぶと、ここに本文が出ます</div>, document.body)}
      {/* 共通ヘッダー(団体名)が上に表示されるため、ボード独自のタイトル行は設けない。
          検索 input のフォントは 16px（16px 未満だと iOS Safari がフォーカス時に自動ズームする）。 */}
      <div style={{ flex: 'none', padding: '10px 16px 12px', display: 'flex', flexDirection: 'column', gap: 14 }}>
        <PastYearNote fiscal={fiscal} onOpen={onOpenFiscalYear} />
        <div style={{ display: 'flex', gap: 10 }}>
          <label className="kw-search" style={{ flex: 1, minWidth: 0 }}>
            <Search />
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="投稿を検索"
              aria-label="投稿を検索"
            />
          </label>
          {!readOnlyYear && (
            <button className="kw-btn is-primary" style={{ height: 48, padding: '0 18px', fontSize: 15, flex: 'none' }} onClick={openCreate}>
              <Plus />投稿
            </button>
          )}
        </div>

        {/* 絞り込み（すべて/全体/個別 ＋ 部門があれば部門） */}
        <div className="kw-chips is-white is-scroll" style={{ margin: '0 -16px', padding: '0 16px' }}>
          {[{ key: 'all', label: 'すべて' }, { key: 'organization', label: '全体' }, { key: 'members', label: '個別' }, ...departments.map(d => ({ key: d, label: d }))].map(opt => (
            <button
              key={opt.key}
              type="button"
              className={`kw-chip${deptFilter === opt.key ? ' is-on' : ''}`}
              aria-pressed={deptFilter === opt.key}
              onClick={() => setDeptFilter(opt.key)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* 一覧 */}
      <div ref={listScrollRef} style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', padding: '4px 16px 32px' }}>
        {(loading || !accessReady) ? (
          <div style={{ flex: 1, display: 'grid', placeItems: 'center', color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" /></div>
        ) : filteredPosts.length === 0 ? (
          <div style={{ flex: 1, display: 'grid', placeItems: 'center', color: 'var(--kw-sub)', fontSize: 15 }}>
            {(search || deptFilter !== 'all') ? '該当する投稿がありません' : 'まだ投稿はありません'}
          </div>
        ) : (
          <div className="kw-swap" key={deptFilter} style={{ display: 'flex', flexDirection: 'column', gap: 12, flex: 'none' }}>
            {filteredPosts.map(p => {
              const thumbUrl = p.image_urls?.[0];
              return (
                <div
                  key={p.id}
                  role="button"
                  tabIndex={0}
                  className="kw-card kw-press"
                  style={{ gap: 10, cursor: 'pointer' }}
                  onClick={() => openDetail(p)}
                  onKeyDown={e => { if (e.key === 'Enter') openDetail(p); }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minHeight: 24 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', flex: 1, minWidth: 0 }}>
                      {p.visibility === 'department'
                        ? getPostDepartments(p).map(d => <span key={d} className="kw-pill is-info">{d}</span>)
                        : p.visibility === 'members'
                          ? (() => {
                              const ids = getPostMemberIds(p);
                              const first = ids.length > 0 ? (memberNameById.get(ids[0]) || 'メンバー') : '';
                              return <span className="kw-pill is-wait">個別: {first}{ids.length > 1 ? ` 他${ids.length - 1}名` : ''}</span>;
                            })()
                          : <span className="kw-pill">全体</span>}
                    </div>
                    {isAdmin && !readOnlyYear ? (
                      <button
                        aria-label={p.pinned ? 'ピン留めを解除' : 'ピン留め'}
                        aria-pressed={!!p.pinned}
                        style={{ width: 36, height: 36, margin: '-6px -8px -6px 0', display: 'grid', placeItems: 'center', borderRadius: '50%', color: p.pinned ? 'var(--kw-p)' : '#C1C6CF', flex: 'none' }}
                        onClick={(e) => { e.stopPropagation(); handleTogglePin(p); }}
                      >
                        <Pin className={pulsedPinId === p.id ? 'animate-pin-pulse' : ''} style={{ width: 18, height: 18, fill: p.pinned ? 'currentColor' : 'none' }} />
                      </button>
                    ) : p.pinned ? (
                      <span style={{ color: 'var(--kw-p)', display: 'inline-flex', flex: 'none' }} aria-label="ピン留め中">
                        <Pin style={{ width: 18, height: 18, fill: 'currentColor' }} />
                      </span>
                    ) : null}
                  </div>
                  <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start' }}>
                    <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <b className="kw-ellip" style={{ fontSize: 16 }}>{p.title}</b>
                      {p.content && (
                        <span style={{ fontSize: 14, color: 'var(--kw-ink3, #414856)', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{p.content}</span>
                      )}
                    </div>
                    {thumbUrl ? (
                      <img src={thumbUrl} alt="" loading="lazy" style={{ width: 64, height: 64, borderRadius: 14, objectFit: 'cover', objectPosition: 'center 20%', flex: 'none', background: 'var(--kw-fill)' }} />
                    ) : (p.image_paths && p.image_paths.length > 0) ? (
                      <span style={{ width: 64, height: 64, borderRadius: 14, background: 'var(--kw-fill)', color: '#A3A9B5', display: 'grid', placeItems: 'center', flex: 'none' }}><ImageIcon /></span>
                    ) : null}
                  </div>
                  <span className="kw-sub">{p.created_by_name || 'メンバー'} ・ {formatWhen(p.created_at)}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {showForm && !(isPc && detailPost) && renderForm()}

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
