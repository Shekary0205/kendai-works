import React, { useState, useEffect, useRef } from 'react';
import { ArrowLeft, Plus, Loader2, Wallet, CheckCircle2, XCircle, Clock, ChevronRight, FileText, Trash2, Download, Camera, ImagePlus, X, Receipt, RotateCcw, AlertTriangle, Settings, Tag, Pencil, HandCoins } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { fetchSWR, getCached, updateCachedData } from '../utils/dataCache';
import { authedFetch } from '../utils/authedFetch';
import { useScrollMemory } from '../hooks/useScrollMemory';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import {
  useIncomeReports, createIncomeForm, incomeFormFromReport, buildIncomePayload, methodLabel,
  IncomeListView, IncomeFormView, IncomeDetailView, ReceiptNumberSettings,
  type IncomeReport, type IncomeFormState, type IncomeReceipt, type ReceiptIssueInput,
} from './AccountingIncome';
import { matchesExpenseSearch } from '../utils/expenseSearch';
import { ExpenseSearchInput } from './ExpenseSearchInput';
import { downloadSponsorshipReceiptPdf } from '../utils/sponsorshipReceiptPdf';
// ExcelJSは動的インポートで遅延ロード（初回ロード時間短縮のため）

interface BudgetItem {
  id: string;
  name: string;
  description: string | null;
  budget_amount: number;
  spent_amount: number;
  remaining: number;
  status: 'pending' | 'approved' | 'rejected' | 'delete_requested';
  created_by: string;
  created_by_name: string | null;
  approved_by_name: string | null;
  approved_at: string | null;
  delete_requested_by?: string | null;
  delete_requested_by_name: string | null;
  delete_requested_at: string | null;
  created_at: string;
  pending_count?: number;
  settlement_pending_count?: number;
  settlement_review_count?: number;
}

interface ReceiptFile {
  id: string;
  file_name: string;
  file_path: string;
  url: string | null;
  uploaded_by_name: string | null;
  created_at: string;
  purchase_id?: string | null; // 途中決算（買い出し回）に紐づく領収書は購入回IDを持つ
}

// 途中決算: 1回分の買い出し記録（使った金額＋購入場所＋領収書）
interface Purchase {
  id: string;
  amount: number;
  note: string | null; // 購入場所（DBカラム名は note のまま）
  memo?: string | null; // 備考（任意メモ）
  created_by: string;
  created_by_name: string | null;
  created_at: string;
}

// カテゴリ（ラベル）: 支出伺いに付ける名前＋色のタグ。団体ごとに管理者/会計担当が登録する
interface ExpenseCategory {
  id: string;
  name: string;
  color: string;     // '#RRGGBB'
  sort_order: number;
  created_at: string;
}

interface ExpenseRequest {
  id: string;
  budget_item_id: string;
  budget_item_name?: string;
  title: string;
  items: string;
  amount: number;
  status: 'pending' | 'approved' | 'rejected' | 'delete_requested' | 'settlement_pending' | 'settlement_review' | 'settled';
  created_by: string;
  created_by_name: string | null;
  approved_by_name: string | null;
  approved_at: string | null;
  change_amount?: number;
  settled_amount?: number | null;
  delete_requested_by?: string | null;
  settled_by?: string | null;
  settled_by_name?: string | null;
  settled_at?: string | null;
  settlement_approved_by_name?: string | null;
  settlement_approved_at?: string | null;
  receipts?: ReceiptFile[];
  purchases?: Purchase[]; // 途中決算の買い出し記録
  purchase_total?: number; // 買い出し記録の合計（一覧APIで集計）
  payment_method?: 'cash' | 'transfer' | 'remittance' | null;
  // 大学への提出〜入金の業務フロー段階（承認/決算とは独立して管理）
  workflow_stage?: WorkflowStageKey | null;
  workflow_updated_at?: string | null;
  workflow_updated_by_name?: string | null;
  // カテゴリ（ラベル）。category_name / category_color は一覧・詳細APIが付与する表示用の値
  category_id?: string | null;
  category_name?: string | null;
  category_color?: string | null;
  // 編集して再提出した最後の日時と人（NULL = 再提出なし）。再提出で承認待ちに戻り、承認されると外れる
  resubmitted_at?: string | null;
  resubmitted_by_name?: string | null;
  // 内容の版番号（編集・再提出のたびに +1。他の操作では変わらない）。承認・却下・編集の保存時に送り、
  // 画面で見ていた版から変わっていればサーバーが 409（EXPENSE_CHANGED）を返す
  revision?: number;
  created_at: string;
}

type WorkflowStageKey = 'awaiting_print' | 'awaiting_seal' | 'sealed' | 'submitted' | 'received' | 'report_submitted';

// 支出伺いの業務フロー段階。順序付きで進捗を表す。承認後の支出伺いのステータスとしてそのまま表示する。
// 印刷待ち→押印待ち→押印済み→提出済み→受取済み（支出伺いの承認時に自動で「印刷待ち」になる）
// 受取済みになるとステータス表示は「買い出し中」になり、決算終了で決算承認待ち→決算済みへ進む。
// 最後の「決算報告提出済み」は決算承認後（決算済み）に、決算報告書を大学へ提出したら設定する。
const WORKFLOW_STAGES: { key: WorkflowStageKey; label: string }[] = [
  { key: 'awaiting_print', label: '印刷待ち' },
  { key: 'awaiting_seal', label: '押印待ち' },
  { key: 'sealed', label: '押印済み' },
  { key: 'submitted', label: '提出済み' },
  { key: 'received', label: '受取済み（買い出し中）' },
  { key: 'report_submitted', label: '決算報告提出済み' },
];
// 買い出しまでの段階（index 0〜4）と、決算承認後にだけ設定できる最終段階（index 5）
const REPORT_SUBMITTED_INDEX = WORKFLOW_STAGES.findIndex(s => s.key === 'report_submitted');
const workflowStageIndex = (stage?: string | null) => WORKFLOW_STAGES.findIndex(s => s.key === stage);
const workflowStageLabel = (stage?: string | null) => {
  const i = workflowStageIndex(stage);
  return i >= 0 ? WORKFLOW_STAGES[i].label : '未設定';
};

interface AccountingManagementProps {
  organizationName: string;
  organizationId: string;
  currentUserId: string;
  currentUserName: string;
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  onBack: () => void;
  initialExpenseId?: string | null;
  onInitialExpenseHandled?: () => void;
}

// 予算項目登録は独立したビューではなく、会計管理ヘッダー右上の設定モーダル内のページになった
// 'editExpense' = 支出伺いの編集（修正して再提出）。登録フォーム（addExpense）の画面と state を共用する
// 'incomeList' / 'addIncome' / 'editIncome' / 'incomeDetail' = 収入（収入報告書）の一覧・登録・編集・詳細（AccountingIncome.tsx）
type ViewType = 'list' | 'addExpense' | 'budgetDetail' | 'expenseDetail' | 'editExpense'
  | 'incomeList' | 'addIncome' | 'editIncome' | 'incomeDetail';

// 支出伺いフォームの内訳 1 行（入力中の値なので数値も文字列で持つ）
type ExpenseFormItem = { name: string; unitPrice: string; quantity: string; note: string };

// 支出伺いを編集（修正して再提出）できる状態。サーバー（PUT /expenses/:id）と同じ判定。
// 決算承認待ち（決算報告の審査中）・決算済み・削除申請中は編集できない
const EDITABLE_EXPENSE_STATUSES: ExpenseRequest['status'][] = ['pending', 'rejected', 'settlement_pending', 'approved'];
// 予算残高の「使用済み」に数える状態（サーバーの BUDGET_SPENT_STATUSES と同じ）。
// 編集時、編集対象がこの状態なら自身の申請額を残高に足し戻して表示する（サーバーの予算超過チェックも自身を除く）
const BUDGET_SPENT_EXPENSE_STATUSES: ExpenseRequest['status'][] = ['settlement_pending', 'settlement_review', 'settled', 'delete_requested'];

// カテゴリ色のプリセット（設定モーダルの色パレット）。カスタム色は <input type="color"> で指定できる
const CATEGORY_COLOR_PRESETS = ['#3B82F6', '#6366F1', '#8B5CF6', '#EC4899', '#EF4444', '#F97316', '#F59E0B', '#22C55E', '#14B8A6', '#06B6D4', '#78716C', '#6B7280'];
const DEFAULT_CATEGORY_COLOR = CATEGORY_COLOR_PRESETS[0];
const isHexColor = (c: unknown): c is string => typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c);

// カテゴリのラベル表示（支出伺い一覧・詳細・設定モーダル共通）
// ※ index.css は静的ビルド済みでカテゴリごとの色クラスは無いため、色はインライン style で指定する
function CategoryChip({ name, color, className = '' }: { name: string; color: string; className?: string }) {
  const safe = isHexColor(color) ? color : DEFAULT_CATEGORY_COLOR;
  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-1 rounded text-xs min-w-0 ${className}`}
      style={{ backgroundColor: `${safe}1A`, border: `1px solid ${safe}66`, color: '#374151', maxWidth: '100%' }}
      title={name}
    >
      <span className="rounded-full flex-shrink-0" style={{ width: 8, height: 8, backgroundColor: safe }} />
      <span className="truncate">{name}</span>
    </span>
  );
}

// カテゴリ色の選択UI: プリセット12色の丸ボタン ＋ 末尾にカスタム色（<input type="color">）
// <input type="color"> の値は常に小文字 #rrggbb。サーバー側で大文字に正規化されるのでそのまま送ってよい
function CategoryColorPicker({ value, onChange }: { value: string; onChange: (color: string) => void }) {
  const current = isHexColor(value) ? value : DEFAULT_CATEGORY_COLOR;
  const isPreset = CATEGORY_COLOR_PRESETS.some(c => c.toLowerCase() === current.toLowerCase());
  return (
    <div className="flex items-center gap-2 flex-wrap">
      {CATEGORY_COLOR_PRESETS.map((c) => {
        const selected = c.toLowerCase() === current.toLowerCase();
        return (
          <button
            key={c}
            type="button"
            onClick={() => onChange(c)}
            className={`w-6 h-6 rounded-full flex-shrink-0 ${selected ? 'ring-2 ring-offset-2 ring-gray-400' : ''}`}
            style={{ backgroundColor: c }}
            title={c}
            aria-label={`色 ${c}`}
            aria-pressed={selected}
          />
        );
      })}
      {/* カスタム色: 丸いボタンの上に透明な color input を重ねる（.opacity-0 は index.css に無いので inline） */}
      <label
        className={`w-6 h-6 rounded-full flex-shrink-0 relative overflow-hidden cursor-pointer ${!isPreset ? 'ring-2 ring-offset-2 ring-gray-400' : ''}`}
        style={{ background: !isPreset ? current : 'conic-gradient(#EF4444, #F59E0B, #22C55E, #06B6D4, #6366F1, #EC4899, #EF4444)' }}
        title="カスタム色"
      >
        <input
          type="color"
          value={current.toLowerCase()}
          onChange={(e) => onChange(e.target.value)}
          className="absolute inset-0 cursor-pointer"
          style={{ opacity: 0, width: '100%', height: '100%' }}
          aria-label="カスタム色を選ぶ"
        />
      </label>
    </div>
  );
}

// Excel出力の明細行数と1枚あたりの行数から、何枚（シート）に分かれるかを求める。
// 出力処理 (handleExportExcel 等) と詳細画面の案内 (ExcelPagesNotice) で同じ式を使い、枚数のずれを防ぐ。
const getExcelPageCount = (rowCount: number, rowsPerPage: number) =>
  Math.max(1, Math.ceil(rowCount / rowsPerPage));

// Excel出力が複数枚（シート）に分かれる場合の案内。1枚に収まる場合は何も表示しない。
// 以前は出力後の alert と Excel 内の赤文字で案内していたが、出力前に支出伺い詳細画面で分かるようにした。
// ※ index.css は静的ビルド済みで amber 系や font-bold が無いため、色・太さはインライン style で指定する
function ExcelPagesNotice({ docLabel, rowLabel, rowCount, rowsPerPage }: {
  docLabel: string;
  rowLabel: string;
  rowCount: number;
  rowsPerPage: number;
}) {
  const pages = getExcelPageCount(rowCount, rowsPerPage);
  if (pages <= 1) return null;
  const breakdown = Array.from({ length: pages }, (_, i) => {
    const start = i * rowsPerPage + 1;
    const end = Math.min((i + 1) * rowsPerPage, rowCount);
    return `${i + 1}枚目: ${start}〜${end}件目`;
  }).join(' ／ ');
  return (
    <div className="rounded-lg flex items-start gap-2" style={{ backgroundColor: '#fffbeb', border: '1px solid #fcd34d', padding: '12px' }}>
      <AlertTriangle className="w-4 h-4 flex-shrink-0" style={{ color: '#d97706', marginTop: '2px' }} />
      <div className="min-w-0">
        <p style={{ fontSize: '13px', fontWeight: 700, color: '#92400e' }}>
          {docLabel}は全{pages}枚（シート）に分かれます
        </p>
        <p className="break-words" style={{ fontSize: '12px', color: '#78350f', marginTop: '4px', lineHeight: 1.6 }}>
          {rowLabel}が{rowCount}件あり、1枚に入る{rowsPerPage}件を超えるため、Excelファイルは{pages}枚のシートに分かれて出力されます。2枚目以降のシートも忘れずにご確認・印刷してください。
        </p>
        <p className="break-words" style={{ fontSize: '11px', color: '#92400e', marginTop: '4px' }}>{breakdown}</p>
      </div>
    </div>
  );
}

export function AccountingManagement({
  organizationName,
  organizationId,
  currentUserId,
  currentUserName,
  currentUserRole,
  onBack,
  initialExpenseId,
  onInitialExpenseHandled,
}: AccountingManagementProps) {
  const [view, setView] = useState<ViewType>('list');
  // 予算項目: キャッシュから初期値を同期取得
  const budgetItemsCacheUrl = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/accounting/${organizationId}/budget-items`;
  const initialBudgetItems = (() => {
    const c = getCached<any>(budgetItemsCacheUrl);
    return c?.data?.items || [];
  })();
  const [budgetItems, setBudgetItems] = useState<BudgetItem[]>(initialBudgetItems);
  const [expenseQuery, setExpenseQuery] = useState('');
  const [detailExpenseQuery, setDetailExpenseQuery] = useState('');
  const [searchData, setSearchData] = useState<{ scope: string; expenses: ExpenseRequest[] } | null>(null);
  const [searchError, setSearchError] = useState(false);
  const [searchRetry, setSearchRetry] = useState(0);
  const searchScope = `${organizationId}:${currentUserId}`;
  const searchingExpenses = expenseQuery.trim().length > 0;

  const [loading, setLoading] = useState(initialBudgetItems.length === 0);
  const [submitting, setSubmitting] = useState(false);

  // 予算項目登録フォーム（設定モーダル内の「予算項目登録」ページで使う）
  const [budgetForm, setBudgetForm] = useState({ name: '', description: '', budgetAmount: '' });

  // 会計設定モーダル（会計管理ヘッダー右上の歯車ボタン）: カテゴリ管理と予算項目登録
  // 'home' = 設定トップ（予算項目登録ボタン＋カテゴリ管理）、'addBudget' = 予算項目登録フォーム
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [settingsPage, setSettingsPage] = useState<'home' | 'addBudget'>('home');
  // 開閉アニメーション＋戻るボタンで閉じる制御は useAnimatedModal に委譲（独自の pushState は書かない）。
  // 閉じる操作は settingsModal.requestClose() に統一する（閉じアニメ後に onClose が呼ばれ、ページも 'home' に戻る）
  const settingsModal = useAnimatedModal(showSettingsModal, () => {
    setShowSettingsModal(false);
    setSettingsPage('home');
  });

  // カテゴリ（ラベル）一覧と、設定モーダル内の追加/編集フォーム
  const [categories, setCategories] = useState<ExpenseCategory[]>([]);
  const [newCategoryName, setNewCategoryName] = useState('');
  const [newCategoryColor, setNewCategoryColor] = useState<string>(DEFAULT_CATEGORY_COLOR);
  const [addingCategory, setAddingCategory] = useState(false);
  const [editingCategoryId, setEditingCategoryId] = useState<string | null>(null);
  const [editCategoryName, setEditCategoryName] = useState('');
  const [editCategoryColor, setEditCategoryColor] = useState<string>(DEFAULT_CATEGORY_COLOR);
  const [savingCategory, setSavingCategory] = useState(false);
  const [deletingCategoryId, setDeletingCategoryId] = useState<string | null>(null);
  // 支出伺い詳細でのカテゴリ変更中
  const [updatingExpenseCategory, setUpdatingExpenseCategory] = useState(false);
  // 予算項目詳細の支出伺い一覧のカテゴリ絞り込み（'all' | 'none' | カテゴリID）
  const [detailCategoryFilter, setDetailCategoryFilter] = useState<string>('all');

  // 支出伺いフォーム（表形式内訳）
  const [expenseTitle, setExpenseTitle] = useState('');
  const [expenseBudgetItemId, setExpenseBudgetItemId] = useState('');
  // note: 摘要（藤龍祭支出伺票）/ 備考（KPAL予算案報告書）。Excel出力時に各明細行の摘要・備考列へ転記する
  const [expenseItems, setExpenseItems] = useState<ExpenseFormItem[]>([{ name: '', unitPrice: '', quantity: '1', note: '' }]);
  const [expensePaymentMethod, setExpensePaymentMethod] = useState<'cash' | 'transfer' | 'remittance'>('cash');
  // 支出伺いに付けるカテゴリ（'' = カテゴリなし）
  const [expenseCategoryId, setExpenseCategoryId] = useState('');

  // 支出伺いの編集（修正して再提出）。編集画面は上の登録フォームの state を共用する。
  // 編集に入る時点で登録フォームに入力途中だった内容は addDraftRef に退避し、編集画面を離れたら戻す
  const [editingExpense, setEditingExpense] = useState<ExpenseRequest | null>(null);
  // 編集を開くたびに増やす番号。スクロール位置の記憶を編集ごとに分け、毎回フォームの先頭（注意文）から表示する
  const [editSessionId, setEditSessionId] = useState(0);
  // popstate ハンドラ（マウント中 1 回だけ登録）から最新の編集対象を参照するための ref
  const editingExpenseRef = useRef(editingExpense);
  editingExpenseRef.current = editingExpense;
  const addDraftRef = useRef<{
    title: string;
    budgetItemId: string;
    items: ExpenseFormItem[];
    paymentMethod: 'cash' | 'transfer' | 'remittance';
    categoryId: string;
  } | null>(null);

  // 詳細表示
  const [selectedBudget, setSelectedBudget] = useState<BudgetItem | null>(null);
  const [selectedExpense, setSelectedExpense] = useState<ExpenseRequest | null>(null);
  const [detailExpenses, setDetailExpenses] = useState<ExpenseRequest[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);

  // 領収書表示
  const [showReceipts, setShowReceipts] = useState(false);

  // 決算終了の確認パネル（お釣り・決算額は買い出し記録から自動算出）
  const [showSettlementForm, setShowSettlementForm] = useState(false);
  const [settling, setSettling] = useState(false);

  // 領収書追加（登録後）
  const [addingReceipt, setAddingReceipt] = useState(false);
  const [deletingReceiptId, setDeletingReceiptId] = useState<string | null>(null);
  const addReceiptFileRef = useRef<HTMLInputElement>(null);
  const addReceiptCameraRef = useRef<HTMLInputElement>(null);

  // お釣り修正
  const [showChangeAmountEdit, setShowChangeAmountEdit] = useState(false);
  const [editChangeAmount, setEditChangeAmount] = useState('');
  const [updatingChangeAmount, setUpdatingChangeAmount] = useState(false);

  const supabase = createClient();
  const isAdmin = currentUserRole === 'admin';
  // 内部ビューごとにスクロール位置を保存／復元
  const scrollMemoryRef = useScrollMemory<HTMLDivElement>(view === 'editExpense' ? `editExpense:${editSessionId}` : view);
  const isAccountant = currentUserRole === 'accountant';
  // 団体内の管理者・会計担当の人数（予算項目一覧の応答から）。本人以外に承認できる人がいなければ、
  // 本人の承認を認める（サーバーと同じ判定）。人数が分からないうちは「いる」とみなす
  const [approvers, setApprovers] = useState<{ admins: number; accountants: number } | null>(null);
  const noOtherApprover = (isAdmin || isAccountant) && approvers !== null && approvers.admins + approvers.accountants <= 1;
  const noOtherAdmin = isAdmin && approvers !== null && approvers.admins <= 1;
  // 自分の申請・登録・決算でも承認してよいか
  const isOwnBlocked = (ownerId: string | null | undefined) => ownerId === currentUserId && !noOtherApprover;
  const isOwnDeleteBlocked = (requesterId: string | null | undefined) => requesterId === currentUserId && !noOtherAdmin;
  // カテゴリ（ラベル）の管理と会計設定モーダルを使えるのは管理者と会計担当
  const canManageCategories = isAdmin || isAccountant;
  // 支出伺いを編集（修正して再提出）できるか: 管理者・会計担当のみ、かつ編集できる状態のとき
  const canEditExpense = (e: ExpenseRequest) =>
    EDITABLE_EXPENSE_STATUSES.includes(e.status) && (isAdmin || isAccountant);

  const paymentMethodLabels: Record<string, string> = {
    cash: '現金引き出し',
    transfer: '振込',
    remittance: '送金',
  };

  const getSession = async () => {
    const { data: { session } } = await supabase.auth.getSession();
    return session;
  };

  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/accounting/${organizationId}`;
  // 支出伺い詳細APIの結果を詳細画面に反映し、一覧側（残金・ステータス）にも同期する
  // 支出伺い詳細を取得する（失敗時は null）
  const fetchExpenseDetail = async (expenseId: string): Promise<ExpenseRequest | null> => {
    try {
      const response = await authedFetch(`${apiBase}/expenses/${expenseId}`);
      if (!response.ok) return null;
      const result = await response.json();
      return result.expense || null;
    } catch (error) {
      console.error('Fetch expense detail error:', error);
      return null;
    }
  };
  // 表示中の支出伺い詳細を最新に取り直す（取得中に別の支出伺いへ移った場合は反映しない）
  const refreshSelectedExpense = async (expenseId: string) => {
    const latest = await fetchExpenseDetail(expenseId);
    if (latest && selectedExpenseRef.current?.id === expenseId) applyExpenseDetail(latest);
  };
  const applyExpenseDetail = (detail: ExpenseRequest) => {
    const purchaseTotal = (detail.purchases || []).reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    const synced = { ...detail, purchase_total: purchaseTotal };
    setSelectedExpense(synced);
    setDetailExpenses(prev => prev.map(e => e.id === detail.id ? { ...e, ...synced } : e));
  };
  // 業務フロー段階の更新中フラグ
  const [workflowUpdating, setWorkflowUpdating] = useState(false);
  // 途中決算（買い出し記録）フォーム
  const [showPurchaseForm, setShowPurchaseForm] = useState(false);
  const [purchaseAmount, setPurchaseAmount] = useState('');
  const [purchaseNote, setPurchaseNote] = useState(''); // 購入場所（必須）
  const [purchaseMemo, setPurchaseMemo] = useState(''); // 備考（任意）
  const [purchaseFiles, setPurchaseFiles] = useState<File[]>([]);
  const [addingPurchase, setAddingPurchase] = useState(false);
  const [deletingPurchaseId, setDeletingPurchaseId] = useState<string | null>(null);
  const purchaseFileRef = useRef<HTMLInputElement>(null);
  const purchaseCameraRef = useRef<HTMLInputElement>(null);
  // 登録済み買い出し記録への領収書追加/削除（処理中の買い出しID）と、追加先の買い出しIDを保持する隠しinput
  const [purchaseReceiptBusyId, setPurchaseReceiptBusyId] = useState<string | null>(null);
  const purchaseReceiptTargetRef = useRef<string | null>(null);
  const purchaseReceiptFileRef = useRef<HTMLInputElement>(null);
  const purchaseReceiptCameraRef = useRef<HTMLInputElement>(null);

  // 収入（収入報告書）: 一覧と API 呼び出しは useIncomeReports、画面遷移はこのコンポーネントで管理する
  const incomeApi = useIncomeReports(apiBase);
  const [selectedIncome, setSelectedIncome] = useState<IncomeReport | null>(null);
  // 収入登録フォームの下書き（登録画面を戻るで離れても入力内容を残す）と、編集中の収入報告・編集フォーム
  const [incomeForm, setIncomeForm] = useState<IncomeFormState>(createIncomeForm);
  const [editingIncome, setEditingIncome] = useState<IncomeReport | null>(null);
  const [incomeEditForm, setIncomeEditForm] = useState<IncomeFormState | null>(null);
  const [incomeSubmitting, setIncomeSubmitting] = useState(false);
  const [incomeBusy, setIncomeBusy] = useState(false);
  // 収入報告の編集・削除: 会計担当・管理者はいつでも、登録者本人は入金確認前のみ（サーバーと同じ判定）
  const canEditIncome = (r: IncomeReport) => isAdmin || isAccountant || (r.created_by === currentUserId && r.status === 'pending');
  // 協賛金領収書: 様式（発行者欄・但し書き）が藤龍祭のものなので藤龍祭の団体だけで使う。
  // 発行は会計担当・管理者と、その収入報告の登録者本人（サーバーと同じ判定）
  const receiptsEnabled = organizationName.includes('藤龍祭');
  const canIssueReceipt = (r: IncomeReport) => isAdmin || isAccountant || r.created_by === currentUserId;

  // 予算項目一覧取得（キャッシュファースト）
  const fetchBudgetItems = async () => {
    try {
      const session = await getSession();
      if (!session) return;

      const init = { headers: { 'Authorization': `Bearer ${session.access_token}` } };
      const apply = (result: any) => {
        const items = result?.items || [];
        setBudgetItems(items);
        if (result?.approvers) setApprovers(result.approvers);
        if (selectedBudget) {
          const updated = items.find((item: BudgetItem) => item.id === selectedBudget.id);
          if (updated) setSelectedBudget(updated);
        }
        setLoading(false);
      };

      await fetchSWR<any>(
        `${apiBase}/budget-items`,
        init,
        { onCached: apply, onFresh: apply }
      ).then(apply).catch(() => { setLoading(false); });
    } catch (error) {
      console.error('Fetch budget items error:', error);
      setLoading(false);
    }
  };

  // 入力開始時に一覧を取得し、以後の入力は手元で即時に絞り込む。
  // 詳細から戻った際は再取得し、承認・編集・削除後の結果を反映する。
  useEffect(() => {
    if (view !== 'list' || !searchingExpenses) return;
    let cancelled = false;
    const controller = new AbortController();
    setSearchData(null);
    setSearchError(false);
    (async () => {
      try {
        const response = await authedFetch(`${apiBase}/expenses`, { signal: controller.signal });
        if (!response.ok) throw new Error('Expenses search failed');
        const result = await response.json();
        if (!Array.isArray(result.expenses)) throw new Error('Invalid expenses');
        if (!cancelled) setSearchData({ scope: searchScope, expenses: result.expenses });
      } catch {
        if (!cancelled) setSearchError(true);
      }
    })();
    return () => { cancelled = true; controller.abort(); };
  }, [apiBase, searchScope, view, searchingExpenses, searchRetry]);

  // カテゴリ（ラベル）一覧取得（キャッシュファースト）
  const categoriesUrl = `${apiBase}/categories`;
  const fetchCategories = async () => {
    try {
      const session = await getSession();
      if (!session) return;

      const init = { headers: { 'Authorization': `Bearer ${session.access_token}` } };
      const apply = (result: any) => {
        setCategories(Array.isArray(result?.categories) ? result.categories : []);
      };

      await fetchSWR<any>(categoriesUrl, init, { onCached: apply, onFresh: apply })
        .then(apply)
        .catch(() => {});
    } catch (error) {
      console.error('Fetch categories error:', error);
    }
  };

  // カテゴリ一覧の state とキャッシュを同じ変換で更新する。
  // キャッシュを更新しないと、直後の fetchCategories() が onCached で古い一覧を一瞬表示してしまう
  const applyCategoriesChange = (updater: (list: ExpenseCategory[]) => ExpenseCategory[]) => {
    setCategories(prev => updater(prev));
    updateCachedData<any>(categoriesUrl, (cur) => ({ ...(cur || {}), categories: updater(Array.isArray(cur?.categories) ? cur.categories : []) }));
  };

  useEffect(() => {
    fetchBudgetItems();
    fetchCategories();
  }, [organizationId]);

  // 予算項目詳細の絞り込み: 選択中のカテゴリに該当する支出伺いが無くなったら（カテゴリ変更・削除など）「すべて」に戻す
  // （チップは該当する支出伺いがあるカテゴリしか出さないので、選択だけ残ると解除できなくなる）
  useEffect(() => {
    if (detailCategoryFilter === 'all') return;
    const stillValid = detailCategoryFilter === 'none'
      ? detailExpenses.some(e => !e.category_id)
      : detailExpenses.some(e => e.category_id === detailCategoryFilter);
    if (!stillValid) setDetailCategoryFilter('all');
  }, [detailExpenses, detailCategoryFilter]);

  // 更新ボタン/プルダウン更新で再取得
  useEffect(() => {
    const onRefresh = () => {
      fetchBudgetItems();
      fetchCategories();
    };
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [organizationId]);

  // 戻る/進むボタン制御: 履歴エントリに積んだ accView（無ければ一覧）から view を復元する。
  //   一覧 → 予算項目詳細 → 支出伺い詳細 と進むたびに pushAccViewState でエントリを 1 つ積み、
  //   popstate では「着地したエントリの accView」をそのまま表示する。
  // 以前は「今の view から 1 段戻す」方式だったが、
  //   - 戻るを素早く 2 回押すと 1 回目の再描画前に 2 回目が来て同じ view を基準に処理され、
  //   - 戻るで予算項目詳細に戻った後のフラグ (popstateNavRef) が残って次の push が飛ばされ、
  //   履歴と画面が 1 段ずれて「支出伺い詳細から戻ると予算項目一覧まで戻る」等の戻りすぎが起きていた。
  // エントリ基準なら何回連続で来ても着地先どおりに復元できる。
  // 最新の選択状態は ref 経由で参照する（リスナーはマウント中 1 回だけ登録）
  const selectedBudgetRef = useRef(selectedBudget);
  selectedBudgetRef.current = selectedBudget;
  const selectedExpenseRef = useRef(selectedExpense);
  selectedExpenseRef.current = selectedExpense;
  const selectedIncomeRef = useRef(selectedIncome);
  selectedIncomeRef.current = selectedIncome;
  const editingIncomeRef = useRef(editingIncome);
  editingIncomeRef.current = editingIncome;

  useEffect(() => {
    const handler = (event: PopStateEvent) => {
      const st = (event.state || {}) as { accView?: ViewType; __modalLayer?: boolean };
      // モーダル層のマーカーエントリ（modalHistory が管理）では view を変えない
      if (st.__modalLayer) return;
      const target: ViewType = st.accView || 'list';
      // 着地したエントリの画面を復元できず別の画面を出した場合は、そのエントリを実際に出した画面に書き換える。
      // （進むボタンで古い「編集」エントリに着地したまま、後で再提出の完了時に history.back() でそこへ戻ると
      //   編集画面に残ってしまうため）
      const showInstead = (shown: ViewType) => {
        try {
          const { __modalLayer: _ignored, ...base } = (window.history.state || {}) as Record<string, unknown>;
          window.history.replaceState({ ...base, accView: shown === 'list' ? undefined : shown }, '', window.location.href);
        } catch {}
        setView(shown);
      };
      // 収入: 一覧 → 詳細 → 編集。データが無い（進むボタンで到達した等）場合は一段手前を表示する
      if (target === 'incomeList') {
        setSelectedIncome(null);
        setView('incomeList');
        return;
      }
      if (target === 'addIncome') { setView('addIncome'); return; }
      if (target === 'incomeDetail') {
        if (selectedIncomeRef.current) { setView('incomeDetail'); return; }
        showInstead('incomeList');
        return;
      }
      if (target === 'editIncome') {
        if (editingIncomeRef.current) { setView('editIncome'); return; }
        showInstead(selectedIncomeRef.current ? 'incomeDetail' : 'incomeList');
        return;
      }
      if (target === 'editExpense') {
        // 編集中のデータが無い（編集画面から戻った後に進むボタンで到達した等）場合は編集を再開できないので詳細へ
        if (editingExpenseRef.current) { setView('editExpense'); return; }
        if (selectedExpenseRef.current) { showInstead('expenseDetail'); return; }
        showInstead(selectedBudgetRef.current ? 'budgetDetail' : 'list');
        return;
      }
      // 編集画面 → 支出伺い詳細 への戻りでも selectedExpense は保持する（消すのは詳細より手前に戻るときだけ）
      if (target === 'expenseDetail') {
        // 詳細データが無い（進むボタンで到達した等）場合は復元できないので一段手前へ
        if (selectedExpenseRef.current) { setView('expenseDetail'); return; }
        showInstead(selectedBudgetRef.current ? 'budgetDetail' : 'list');
        return;
      }
      setSelectedExpense(null);
      if (target === 'budgetDetail') {
        if (selectedBudgetRef.current) { setView('budgetDetail'); return; }
        showInstead('list');
        return;
      }
      if (target === 'addExpense') { setView('addExpense'); return; }
      setSelectedBudget(null);
      setSelectedIncome(null);
      setView('list');
    };
    window.addEventListener('popstate', handler);
    return () => window.removeEventListener('popstate', handler);
  }, []);

  // 編集画面から離れたら（戻る・再提出完了など）、編集対象を外して登録フォームの下書きを元に戻す
  // （退避が無ければ空のフォームに戻す。編集内容が登録フォームに残って新規提出されるのを防ぐ）
  useEffect(() => {
    if (view === 'editExpense' || !editingExpense) return;
    const draft = addDraftRef.current;
    addDraftRef.current = null;
    setExpenseTitle(draft ? draft.title : '');
    setExpenseBudgetItemId(draft ? draft.budgetItemId : '');
    setExpenseItems(draft ? draft.items : [{ name: '', unitPrice: '', quantity: '1', note: '' }]);
    setExpensePaymentMethod(draft ? draft.paymentMethod : 'cash');
    setExpenseCategoryId(draft ? draft.categoryId : '');
    setEditingExpense(null);
  }, [view]);

  // 収入報告の編集画面から離れたら（戻る・保存完了など）、編集対象と編集フォームを外す
  // （登録フォームの下書き incomeForm とは別 state なので、下書きはそのまま残る）
  useEffect(() => {
    if (view === 'editIncome' || !editingIncome) return;
    setEditingIncome(null);
    setIncomeEditForm(null);
  }, [view]);

  // 収入一覧が更新されたら（入金確認・他の人の編集など）、表示中の詳細も最新の内容にそろえる
  useEffect(() => {
    if (!selectedIncome) return;
    const latest = incomeApi.incomes.find(r => r.id === selectedIncome.id);
    if (latest && latest !== selectedIncome) setSelectedIncome(latest);
  }, [incomeApi.incomes]);

  // 'list' 以外の view へ遷移する時に history.pushState する共通ヘルパ（クリックハンドラから同期的に呼ぶ）
  const pushAccViewState = (nextView: ViewType) => {
    try {
      // 現在のエントリがモーダル層のマーカー（閉じる直後など）だった場合、そのフラグを引き継ぐと
      // Dashboard / modalHistory がこのエントリをマーカー扱いして余分に戻ってしまうので外す
      const { __modalLayer: _ignored, ...base } = (window.history.state || {}) as Record<string, unknown>;
      window.history.pushState({ ...base, accView: nextView }, '', window.location.href);
    } catch {}
  };

  // 登録完了・削除後などにプログラムから画面を戻す共通ヘルパ。
  // 現在の履歴エントリがその画面のものなら history.back() で戻る（着地先に応じて popstate ハンドラが view を復元）。
  // setView で直接戻すとその画面のエントリが履歴に残り、次の「戻る」が 1 回空振りする。
  // エントリが無い想定外の状態では直接 fallback の view へ切り替える。
  const goBackFromView = (fromView: ViewType, fallback: ViewType) => {
    const st = window.history.state as { accView?: ViewType } | null;
    if (st?.accView === fromView) {
      window.history.back();
      return;
    }
    if (fallback === 'list') setSelectedBudget(null);
    setView(fallback);
  };

  // 通知からの支出伺い詳細遷移
  useEffect(() => {
    if (initialExpenseId && !loading) {
      const openInitialExpense = async () => {
        try {
          const session = await getSession();
          if (session) {
            const response = await fetch(`${apiBase}/expenses/${initialExpenseId}`, {
              headers: { 'Authorization': `Bearer ${session.access_token}` },
            });
            if (response.ok) {
              const result = await response.json();
              setSelectedExpense(result.expense);
              setShowSettlementForm(false);
              setShowReceipts(false);
              // 通知から開いた詳細も履歴に積む（積まないと、戻るで会計画面の外まで戻ってしまう）
              pushAccViewState('expenseDetail');
              setView('expenseDetail');
            }
          }
        } catch (error) {
          console.error('Fetch initial expense error:', error);
        }
        onInitialExpenseHandled?.();
      };
      openInitialExpense();
    }
  }, [initialExpenseId, loading]);

  // 予算項目登録
  const handleCreateBudget = async () => {
    if (!budgetForm.name || !budgetForm.budgetAmount) {
      alert('項目名と予算金額を入力してください');
      return;
    }

    setSubmitting(true);
    try {
      const session = await getSession();
      if (!session) return;

      const response = await fetch(`${apiBase}/budget-items`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          name: budgetForm.name,
          description: budgetForm.description,
          budgetAmount: Number(budgetForm.budgetAmount),
        }),
      });

      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '登録に失敗しました');
        return;
      }

      alert('予算項目を登録しました。会計担当の承認をお待ちください。');
      setBudgetForm({ name: '', description: '', budgetAmount: '' });
      // 登録フォームは設定モーダル内のページなので、モーダルを閉じて一覧に戻る
      // （requestClose → 閉じアニメ後に onClose で showSettingsModal=false / settingsPage='home' に戻る）
      settingsModal.requestClose();
      fetchBudgetItems();
    } catch (error) {
      console.error('Create budget error:', error);
      alert('予算項目の登録に失敗しました');
    } finally {
      setSubmitting(false);
    }
  };

  // ===== カテゴリ（ラベル）管理 =====
  const resetNewCategoryForm = () => {
    setNewCategoryName('');
    setNewCategoryColor(DEFAULT_CATEGORY_COLOR);
  };

  // カテゴリ追加（管理者・会計担当）
  const handleAddCategory = async () => {
    if (addingCategory) return; // 送信中の二重実行を防ぐ（Enter 連打で同名 POST → 409 の誤 alert になる）
    const name = newCategoryName.trim();
    if (!name) {
      alert('カテゴリ名を入力してください');
      return;
    }
    setAddingCategory(true);
    try {
      const response = await authedFetch(`${apiBase}/categories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, color: newCategoryColor }),
      });
      const result = await response.json();
      if (!response.ok) {
        alert(result.error || 'カテゴリの追加に失敗しました');
        return;
      }
      if (result.category) applyCategoriesChange(prev => [...prev.filter(c => c.id !== result.category.id), result.category]);
      resetNewCategoryForm();
      fetchCategories();
    } catch (error) {
      console.error('Add category error:', error);
      alert('カテゴリの追加に失敗しました');
    } finally {
      setAddingCategory(false);
    }
  };

  // カテゴリ編集の開始/キャンセル
  const startEditCategory = (cat: ExpenseCategory) => {
    setEditingCategoryId(cat.id);
    setEditCategoryName(cat.name);
    setEditCategoryColor(isHexColor(cat.color) ? cat.color : DEFAULT_CATEGORY_COLOR);
  };
  const cancelEditCategory = () => {
    setEditingCategoryId(null);
    setEditCategoryName('');
    setEditCategoryColor(DEFAULT_CATEGORY_COLOR);
  };

  // カテゴリ更新（名前・色）
  const handleSaveCategory = async () => {
    if (savingCategory) return; // 送信中の二重実行を防ぐ
    if (!editingCategoryId) return;
    const id = editingCategoryId;
    const name = editCategoryName.trim();
    if (!name) {
      alert('カテゴリ名を入力してください');
      return;
    }
    setSavingCategory(true);
    try {
      const response = await authedFetch(`${apiBase}/categories/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, color: editCategoryColor }),
      });
      const result = await response.json();
      if (!response.ok) {
        alert(result.error || 'カテゴリの更新に失敗しました');
        return;
      }
      if (result.category) applyCategoriesChange(prev => prev.map(c => c.id === id ? result.category : c));
      cancelEditCategory();
      fetchCategories();
    } catch (error) {
      console.error('Update category error:', error);
      alert('カテゴリの更新に失敗しました');
    } finally {
      setSavingCategory(false);
    }
  };

  // カテゴリ削除。付いていた支出伺いは DB 側（ON DELETE SET NULL）で「カテゴリなし」になる
  const handleDeleteCategory = async (cat: ExpenseCategory) => {
    if (!confirm(`カテゴリ「${cat.name}」を削除しますか？\nこのカテゴリが付いている支出伺いは「カテゴリなし」になります（支出伺い自体は削除されません）。`)) return;
    setDeletingCategoryId(cat.id);
    try {
      const response = await authedFetch(`${apiBase}/categories/${cat.id}`, { method: 'DELETE' });
      const result = await response.json();
      if (!response.ok) {
        alert(result.error || 'カテゴリの削除に失敗しました');
        return;
      }
      applyCategoriesChange(prev => prev.filter(c => c.id !== cat.id));
      // 画面上の支出伺いからも削除したカテゴリを外す
      const clearCategory = (e: ExpenseRequest): ExpenseRequest =>
        e.category_id === cat.id ? { ...e, category_id: null, category_name: null, category_color: null } : e;
      setDetailExpenses(prev => prev.map(clearCategory));
      setSelectedExpense(prev => (prev ? clearCategory(prev) : prev));
      setDetailCategoryFilter(prev => (prev === cat.id ? 'all' : prev));
      setExpenseCategoryId(prev => (prev === cat.id ? '' : prev));
      // 編集中に退避している登録フォームの下書きからも外す（戻した下書きで提出すると 400 になるため）
      if (addDraftRef.current && addDraftRef.current.categoryId === cat.id) addDraftRef.current.categoryId = '';
      if (editingCategoryId === cat.id) cancelEditCategory();
      fetchCategories();
    } catch (error) {
      console.error('Delete category error:', error);
      alert('カテゴリの削除に失敗しました');
    } finally {
      setDeletingCategoryId(null);
    }
  };

  // 支出伺いのカテゴリ変更（管理者・会計担当・申請者本人）
  const handleChangeExpenseCategory = async (expenseId: string, categoryId: string | null) => {
    setUpdatingExpenseCategory(true);
    try {
      const response = await authedFetch(`${apiBase}/expenses/${expenseId}/category`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ categoryId }),
      });
      const result = await response.json();
      if (!response.ok) {
        alert(result.error || 'カテゴリの変更に失敗しました');
        return;
      }
      const patch = {
        category_id: result.expense?.category_id ?? categoryId,
        category_name: result.expense?.category_name ?? null,
        category_color: result.expense?.category_color ?? null,
      };
      setSelectedExpense(prev => (prev && prev.id === expenseId ? { ...prev, ...patch } : prev));
      setDetailExpenses(prev => prev.map(e => (e.id === expenseId ? { ...e, ...patch } : e)));
    } catch (error) {
      console.error('Change expense category error:', error);
      alert('カテゴリの変更に失敗しました');
    } finally {
      setUpdatingExpenseCategory(false);
    }
  };

  // 支出伺いに表示するカテゴリ名・色を解決する。
  // categories に残っていれば最新の名前/色を優先し、無ければ一覧・詳細APIが付けた category_name/color を使う
  const resolveCategory = (e: ExpenseRequest): { name: string; color: string } | null => {
    if (!e.category_id) return null;
    const cat = categories.find(c => c.id === e.category_id);
    if (cat) return { name: cat.name, color: cat.color };
    if (e.category_name) return { name: e.category_name, color: e.category_color || DEFAULT_CATEGORY_COLOR };
    return null;
  };

  // 支出伺いフォーム（登録・編集共通）の入力チェックと送信内容の組み立て。不備があれば alert して null を返す
  const buildExpensePayload = () => {
    if (!expenseBudgetItemId || !expenseTitle.trim()) {
      alert('名目と支出項目を入力してください');
      return null;
    }

    // 何も入力していない行（個数の初期値 1 だけの行）は無視する。途中まで入力した行を黙って捨てると、
    // 編集で金額を入れ直さなかった行が気付かないまま消えるので、行番号を示して入力を求める
    const isBlankRow = (item: ExpenseFormItem) => !item.name.trim() && !item.unitPrice.trim() && !(item.note || '').trim();
    const isValidRow = (item: ExpenseFormItem) =>
      !!item.name.trim() && (Number(item.unitPrice) || 0) > 0 && (Number(item.quantity) || 0) > 0;
    const incompleteIndex = expenseItems.findIndex(item => !isBlankRow(item) && !isValidRow(item));
    if (incompleteIndex >= 0) {
      alert(`内訳の${incompleteIndex + 1}行目の品目・単価・個数を入力してください（不要な行はゴミ箱ボタンで削除してください）`);
      return null;
    }
    const validItems = expenseItems.filter(isValidRow);
    if (validItems.length === 0) {
      alert('品目・単価・個数を1件以上入力してください');
      return null;
    }

    return {
      budgetItemId: expenseBudgetItemId,
      title: expenseTitle.trim(),
      paymentMethod: expensePaymentMethod,
      // カテゴリ（任意）。フォームの選択どおりに送る（一覧に無い現在のカテゴリも選択肢に出しているので表示と一致する。
      // 他の人が削除済みならサーバーが 400 を返し、利用者は「カテゴリなし」などに選び直せる）
      categoryId: expenseCategoryId || null,
      items: validItems.map(item => ({
        name: item.name.trim(),
        unitPrice: Number(item.unitPrice),
        quantity: Number(item.quantity),
        amount: Number(item.unitPrice) * Number(item.quantity),
        note: (item.note || '').trim(),
      })),
    };
  };

  // 予算超過(409 BUDGET_EXCEEDED)の応答を見せて、超過を承知の上で提出するか確認する（登録・編集共通）
  const confirmBudgetOverage = (result: any) => {
    // 支出項目の選択肢に出す残高を、ダイアログと同じ最新の値にそろえる
    fetchBudgetItems();
    return confirm(
      `予算項目「${result.budgetItemName}」の予算を超えています。\n\n` +
      `予算残高: ${formatCurrency(Number(result.remaining))}\n` +
      `今回の申請額: ${formatCurrency(Number(result.amount))}\n` +
      `超過額: ${formatCurrency(Number(result.overage))}\n\n` +
      '予算を超えることを承知の上で、この支出伺いを提出しますか？'
    );
  };

  // 支出伺い登録
  const handleCreateExpense = async () => {
    const payload = buildExpensePayload();
    if (!payload) return;

    setSubmitting(true);
    try {
      if (!(await getSession())) return;

      // 確認ダイアログを開いたまま時間が経つとトークンが失効しうるので、送信ごとに authedFetch で取り直す
      const postExpense = (budgetFlags: { checkBudget?: boolean; confirmOverBudget?: boolean }) =>
        authedFetch(`${apiBase}/expenses`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...payload, ...budgetFlags }),
        });

      // 予算残高はサーバーで最新の値から判定する。超過(409)なら確認し、同意した場合だけ超過を承知の上で登録する
      let response = await postExpense({ checkBudget: true });
      let result = await response.json();
      if (response.status === 409 && result.code === 'BUDGET_EXCEEDED') {
        if (!confirmBudgetOverage(result)) return;
        response = await postExpense({ confirmOverBudget: true });
        result = await response.json();
      }
      if (!response.ok) {
        alert(result.error || '登録に失敗しました');
        return;
      }

      alert('支出伺いを提出しました。会計担当の承認をお待ちください。');
      setExpenseTitle('');
      setExpenseBudgetItemId('');
      setExpenseItems([{ name: '', unitPrice: '', quantity: '1', note: '' }]);
      setExpensePaymentMethod('cash');
      setExpenseCategoryId('');
      goBackFromView('addExpense', 'list');
      fetchBudgetItems();
    } catch (error) {
      console.error('Create expense error:', error);
      alert('支出伺いの登録に失敗しました');
    } finally {
      setSubmitting(false);
    }
  };

  // 支出伺いの編集を開始（管理者・会計担当）。登録フォームの state に編集対象の内容を入れて編集画面へ進む
  const startEditExpense = (expense: ExpenseRequest) => {
    if (!canEditExpense(expense)) return;
    // 登録フォームに入力途中の内容を退避する（編集画面を離れたら useEffect で戻す）。
    // 既に編集中なら、フォームには編集内容が入っているので退避し直さない
    if (!editingExpenseRef.current) {
      addDraftRef.current = {
        title: expenseTitle,
        budgetItemId: expenseBudgetItemId,
        items: expenseItems,
        paymentMethod: expensePaymentMethod,
        categoryId: expenseCategoryId,
      };
    }
    const formItems: ExpenseFormItem[] = parseExpenseItems(expense.items).map(item => {
      let unitPrice = item.unitPrice > 0 ? String(item.unitPrice) : '';
      let quantity = item.quantity > 0 ? String(item.quantity) : '1';
      // 旧形式（単価・個数が無く金額だけ）の行は、金額が変わらないように単価・個数を補う。
      // 個数があり割り切れるなら 単価 = 金額 ÷ 個数、そうでなければ 単価 = 金額・個数 1
      if (!(item.unitPrice > 0) && item.amount > 0) {
        if (item.quantity > 0 && Number.isInteger(item.amount / item.quantity)) {
          unitPrice = String(item.amount / item.quantity);
          quantity = String(item.quantity);
        } else {
          unitPrice = String(item.amount);
          quantity = '1';
        }
      }
      // 旧データ（テキスト形式）は金額も無いので、単価は空欄のまま（保存時に入力を求める）
      return { name: item.name, unitPrice, quantity, note: item.note };
    });
    setExpenseTitle(expense.title || '');
    setExpenseBudgetItemId(expense.budget_item_id || '');
    setExpenseItems(formItems.length > 0 ? formItems : [{ name: '', unitPrice: '', quantity: '1', note: '' }]);
    setExpensePaymentMethod(expense.payment_method || 'cash');
    // カテゴリは、一覧にある、またはサーバーが実在を確認した名前（category_name）を持つ場合だけ引き継ぐ。
    // どちらも無い（削除済み）ならフォームは「カテゴリなし」で始める
    setExpenseCategoryId(
      expense.category_id && (categories.some(c => c.id === expense.category_id) || expense.category_name)
        ? expense.category_id
        : ''
    );
    setEditingExpense(expense);
    setEditSessionId(n => n + 1);
    pushAccViewState('editExpense');
    setView('editExpense');
  };

  // 支出伺いの編集を保存（修正して再提出）。保存すると常に承認待ちに戻り、会計担当の再承認が必要になる。
  // 承認済み（決算待ち）だった場合は承認と業務フロー（印刷〜受取）の進捗もリセットされる（買い出し記録・領収書は残る）
  const handleUpdateExpense = async () => {
    const target = editingExpense;
    if (!target || submitting) return;
    const payload = buildExpensePayload();
    if (!payload) return;
    // 承認済みでない支出項目（削除申請中など）のままなら、確認ダイアログの前に知らせる（サーバーも 400 を返す）
    if (!budgetItems.some(item => item.id === payload.budgetItemId && item.status === 'approved')) {
      alert('現在の支出項目は利用できません。別の支出項目を選んでください。');
      return;
    }
    const wasApproved = target.status === 'settlement_pending' || target.status === 'approved';
    const ok = confirm(
      wasApproved
        ? 'この支出伺いは承認済みです。修正して再提出すると承認が取り消され、再度承認が必要になります（業務フローの進捗もリセットされます）。再提出しますか？'
        : '修正内容で再提出しますか？再度承認が必要になります。'
    );
    if (!ok) return;

    setSubmitting(true);
    try {
      // 確認ダイアログを開いたまま時間が経つとトークンが失効しうるので、送信ごとに authedFetch で取り直す
      const putExpense = (budgetFlags: { checkBudget?: boolean; confirmOverBudget?: boolean }) =>
        authedFetch(`${apiBase}/expenses/${target.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          // 編集画面を開いた時点の内容の版番号と状態。その後に別の人が修正・承認などしていたらサーバーは上書きせず 409 を返す。
          // originalCategoryId: フォームでカテゴリを変えていなければ、編集中に他の人が付け替えたカテゴリを戻さない
          body: JSON.stringify({
            ...payload,
            ...budgetFlags,
            expectedRevision: target.revision ?? 0,
            expectedStatus: target.status,
            originalCategoryId: target.category_id ?? null,
          }),
        });

      // 予算超過はサーバーが編集対象自身を除いた残高で判定する。超過(409)なら登録と同じく確認してから再送する
      let response = await putExpense({ checkBudget: true });
      let result = await response.json();
      if (response.status === 409 && result.code === 'BUDGET_EXCEEDED') {
        if (!confirmBudgetOverage(result)) return;
        response = await putExpense({ confirmOverBudget: true });
        result = await response.json();
      }
      if (!response.ok) {
        if (result.code === 'EXPENSE_CHANGED') {
          // 編集中に他の人が修正した、または状態が変わった（承認・却下・決算報告・削除申請など）。
          // 入力内容は残したまま最新の版・状態を取り込み、まだ編集できる状態なら、もう一度押せば上書きで再提出できるようにする
          // （承認済みに変わっていた場合は、次の確認で「承認・業務フローがリセットされる」警告が出る）
          const latest = await fetchExpenseDetail(target.id);
          if (latest && selectedExpenseRef.current?.id === target.id) applyExpenseDetail(latest);
          if (latest && EDITABLE_EXPENSE_STATUSES.includes(latest.status)) {
            setEditingExpense(prev => (prev && prev.id === latest.id
              // category_id は編集開始時の値のまま（フォームで触っていないカテゴリを、他の人の変更ごと上書きしないための基準）
              ? { ...prev, status: latest.status, revision: latest.revision }
              : prev));
            alert('編集中に他の人がこの支出伺いを修正・更新しました。\n最新の内容は、戻って支出伺い詳細で確認できます。\n入力中の内容で再提出する場合は、もう一度「修正して再提出」を押してください（他の人の修正は上書きされます）。');
          } else {
            alert(latest
              ? 'この支出伺いは編集中に状態が変わり、編集できなくなりました（決算承認待ち・決算済み・削除申請中など）。戻って最新の状態を確認してください。'
              : (result.error || '支出伺いの更新に失敗しました'));
          }
          return;
        }
        // 予算項目が使えない・入力不備など。フォームは残す
        alert(result.error || '支出伺いの更新に失敗しました');
        return;
      }

      const updated: ExpenseRequest | undefined = result.expense;
      alert('支出伺いを修正して再提出しました。会計担当の承認をお待ちください。');
      if (updated) {
        // 買い出し記録・領収書（receipts / purchases / purchase_total）は既存の値を保持したまま上書きする
        setSelectedExpense(prev => (prev && prev.id === updated.id ? { ...prev, ...updated } : prev));
        const currentBudgetId = selectedBudget?.id;
        setDetailExpenses(prev =>
          currentBudgetId && updated.budget_item_id !== currentBudgetId
            // 支出項目を変えて、表示中の予算項目の一覧から外れた場合は一覧から除く
            ? prev.filter(e => e.id !== updated.id)
            : prev.map(e => (e.id === updated.id ? { ...e, ...updated } : e))
        );
      }
      // 編集画面の履歴エントリを戻して支出伺い詳細へ（下書きの復元は view の useEffect が行う）
      goBackFromView('editExpense', 'expenseDetail');
      fetchBudgetItems();
      if (selectedBudget) fetchBudgetDetail(selectedBudget.id);
      // 最新の詳細（買い出し記録・領収書・サーバーが付与する表示用の値）を取り直して反映する
      refreshSelectedExpense(target.id);
    } catch (error) {
      console.error('Update expense error:', error);
      alert('支出伺いの更新に失敗しました');
    } finally {
      setSubmitting(false);
    }
  };

  // 予算項目承認・却下
  const handleBudgetAction = async (itemId: string, action: 'approve' | 'reject') => {
    try {
      const session = await getSession();
      if (!session) return;

      const response = await fetch(`${apiBase}/budget-items/${itemId}/${action}`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });

      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '処理に失敗しました');
        return;
      }

      alert(action === 'approve' ? '承認しました' : '却下しました');
      fetchBudgetItems();
    } catch (error) {
      console.error(`Budget ${action} error:`, error);
      alert('処理に失敗しました');
    }
  };

  // 支出承認・却下
  const handleExpenseAction = async (expenseId: string, action: 'approve' | 'reject') => {
    try {
      // 表示中の内容の版番号を送る。承認待ちのまま修正・再提出されていたらサーバーが 409 を返し、
      // 承認者が見ていない内容を承認・却下しないようにする
      const shown = selectedExpense && selectedExpense.id === expenseId ? selectedExpense : null;
      const response = await authedFetch(`${apiBase}/expenses/${expenseId}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(shown ? { expectedRevision: shown.revision ?? 0 } : {}),
      });

      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '処理に失敗しました');
        // 内容の修正・他の人の処理などで画面が古くなっている可能性があるので、最新を表示し直す
        refreshSelectedExpense(expenseId);
        if (selectedBudget) fetchBudgetDetail(selectedBudget.id);
        return;
      }

      alert(action === 'approve' ? '承認しました' : '却下しました');
      // 詳細画面にいる場合はリロード
      if (selectedBudget) {
        fetchBudgetDetail(selectedBudget.id);
      }
      if (selectedExpense) {
        if (action === 'approve') {
          // 承認したら業務フローを自動的に「印刷待ち」にする（バックエンドでも設定）。再提出の印も外れる
          setSelectedExpense({ ...selectedExpense, status: 'settlement_pending', workflow_stage: 'awaiting_print', workflow_updated_at: new Date().toISOString(), workflow_updated_by_name: currentUserName || null, resubmitted_at: null, resubmitted_by_name: null });
        } else {
          setSelectedExpense({ ...selectedExpense, status: 'rejected' });
        }
        // 承認者・日時などサーバー側の値で取り直す
        refreshSelectedExpense(expenseId);
      }
      fetchBudgetItems();
    } catch (error) {
      console.error(`Expense ${action} error:`, error);
      alert('処理に失敗しました');
    }
  };

  // 業務フロー段階の更新（会計・管理者）。印刷待ち→押印待ち→押印済み→提出済み→受取済み→決算報告提出済み を設定/解除する。
  const handleWorkflowStage = async (expenseId: string, stage: WorkflowStageKey | null) => {
    try {
      setWorkflowUpdating(true);
      const session = await getSession();
      if (!session) return;
      const response = await fetch(`${apiBase}/expenses/${expenseId}/workflow-stage`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ stage }),
      });
      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '業務フローの更新に失敗しました');
        return;
      }
      const nowIso = new Date().toISOString();
      const myName = currentUserName || null;
      if (selectedExpense && selectedExpense.id === expenseId) {
        setSelectedExpense({ ...selectedExpense, workflow_stage: stage, workflow_updated_at: nowIso, workflow_updated_by_name: myName });
      }
      // 一覧側にも即時反映
      setDetailExpenses(prev => prev.map(e => e.id === expenseId ? { ...e, workflow_stage: stage, workflow_updated_at: nowIso, workflow_updated_by_name: myName } : e));
    } catch (error) {
      console.error('Workflow stage update error:', error);
      alert('業務フローの更新に失敗しました');
    } finally {
      setWorkflowUpdating(false);
    }
  };

  // 却下された支出伺いを削除（作成者または会計・管理者）
  const handleDeleteRejectedExpense = async (expenseId: string) => {
    if (!confirm('この却下された支出伺いを削除しますか？この操作は取り消せません。')) return;
    try {
      const session = await getSession();
      if (!session) return;
      const response = await fetch(`${apiBase}/expenses/${expenseId}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '削除に失敗しました');
        return;
      }
      setSelectedExpense(null);
      goBackFromView('expenseDetail', selectedBudget ? 'budgetDetail' : 'list');
      if (selectedBudget) fetchBudgetDetail(selectedBudget.id);
      fetchBudgetItems();
    } catch (error) {
      console.error('Delete rejected expense error:', error);
      alert('削除に失敗しました');
    }
  };

  // 支出伺いの承認を取り消す（会計・管理者）→ 承認待ちに戻す
  const handleCancelApproval = async (expenseId: string) => {
    if (!confirm('この支出伺いの承認を取り消しますか？「承認待ち」に戻ります。')) return;
    try {
      const session = await getSession();
      if (!session) return;
      const response = await fetch(`${apiBase}/expenses/${expenseId}/cancel-approval`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '承認の取り消しに失敗しました');
        return;
      }
      alert('承認を取り消しました。承認待ちに戻りました。');
      if (selectedExpense) {
        setSelectedExpense({ ...selectedExpense, status: 'pending', approved_by_name: null, approved_at: null });
      }
      if (selectedBudget) fetchBudgetDetail(selectedBudget.id);
      fetchBudgetItems();
    } catch (error) {
      console.error('Cancel approval error:', error);
      alert('承認の取り消しに失敗しました');
    }
  };

  // 支出削除依頼
  const handleRequestDelete = async (expenseId: string) => {
    if (!confirm('この支出伺いの削除を申請しますか？管理者の承認が必要です。')) return;

    try {
      const session = await getSession();
      if (!session) return;

      const response = await fetch(`${apiBase}/expenses/${expenseId}/request-delete`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });

      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '削除依頼に失敗しました');
        // 再提出などで状態が変わっていた場合に備えて最新の状態を表示し直す
        refreshSelectedExpense(expenseId);
        return;
      }

      alert('削除申請を送信しました。管理者の承認をお待ちください。');
      if (selectedExpense) {
        setSelectedExpense({ ...selectedExpense, status: 'delete_requested' });
      }
      if (selectedBudget) {
        fetchBudgetDetail(selectedBudget.id);
      }
      fetchBudgetItems();
    } catch (error) {
      console.error('Request delete error:', error);
      alert('削除依頼に失敗しました');
    }
  };

  // 支出削除承認・却下
  const handleDeleteAction = async (expenseId: string, action: 'approve-delete' | 'reject-delete') => {
    try {
      const session = await getSession();
      if (!session) return;

      const response = await fetch(`${apiBase}/expenses/${expenseId}/${action}`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });

      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '処理に失敗しました');
        return;
      }

      if (action === 'approve-delete') {
        alert('削除を承認しました。支出伺いが削除されました。');
        setSelectedExpense(null);
        goBackFromView('expenseDetail', selectedBudget ? 'budgetDetail' : 'list');
      } else {
        alert('削除依頼を却下しました。');
        // 戻る状態は削除申請前の状態（承認待ち・決算待ち・決算済み）なので、サーバーの値で表示し直す
        refreshSelectedExpense(expenseId);
      }
      if (selectedBudget) {
        fetchBudgetDetail(selectedBudget.id);
      }
      fetchBudgetItems();
    } catch (error) {
      console.error(`Delete ${action} error:`, error);
      alert('処理に失敗しました');
    }
  };

  // 予算項目削除申請（会計のみ）
  const handleBudgetRequestDelete = async (itemId: string) => {
    if (!confirm('この予算項目の削除を申請しますか？管理者の承認が必要です。')) return;

    try {
      const session = await getSession();
      if (!session) return;

      const response = await fetch(`${apiBase}/budget-items/${itemId}/request-delete`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });

      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '削除申請に失敗しました');
        return;
      }

      alert('削除申請を送信しました。管理者の承認をお待ちください。');
      fetchBudgetItems();
      if (selectedBudget) {
        setSelectedBudget({ ...selectedBudget, status: 'delete_requested' });
      }
    } catch (error) {
      console.error('Budget delete request error:', error);
      alert('削除申請に失敗しました');
    }
  };

  // 予算項目削除承認・却下（管理者のみ）
  const handleBudgetDeleteAction = async (itemId: string, action: 'approve-delete' | 'reject-delete') => {
    try {
      const session = await getSession();
      if (!session) return;

      const response = await fetch(`${apiBase}/budget-items/${itemId}/${action}`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });

      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '処理に失敗しました');
        return;
      }

      if (action === 'approve-delete') {
        alert('削除を承認しました。予算項目が削除されました。');
        setSelectedBudget(null);
        setView('list');
      } else {
        alert('削除申請を却下しました。');
      }
      fetchBudgetItems();
    } catch (error) {
      console.error(`Budget delete ${action} error:`, error);
      alert('処理に失敗しました');
    }
  };

  // 決算終了: 領収書・お釣り（買い出し記録）の登録を締め切り、決算承認待ちにする。
  // 決算額・お釣りはバックエンドで買い出し記録の合計から自動算出される。
  const handleSettle = async (expenseId: string) => {
    setSettling(true);
    try {
      const session = await getSession();
      if (!session) return;

      const response = await fetch(`${apiBase}/expenses/${expenseId}/settle`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '決算終了の処理に失敗しました');
        // 再提出などで状態が変わっていた場合に備えて最新の状態を表示し直す
        if (result.code === 'EXPENSE_CHANGED') setShowSettlementForm(false);
        refreshSelectedExpense(expenseId);
        return;
      }

      alert('決算を終了しました。別の管理者または会計担当の承認をお待ちください。');
      setShowSettlementForm(false);

      // 詳細画面をリロード
      const detailResponse = await fetch(`${apiBase}/expenses/${expenseId}`, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      if (detailResponse.ok) {
        const detailResult = await detailResponse.json();
        applyExpenseDetail(detailResult.expense);
      }

      if (selectedBudget) {
        fetchBudgetDetail(selectedBudget.id);
      }
      fetchBudgetItems();
    } catch (error) {
      console.error('Settle error:', error);
      alert('決算処理に失敗しました');
    } finally {
      setSettling(false);
    }
  };

  // 決算承認 / 却下（決算報告をした本人以外の管理者・会計）
  const handleSettlementReview = async (expenseId: string, action: 'approve' | 'reject') => {
    if (action === 'reject' && !window.confirm('この決算を取り消しますか？取り消すと「買い出し中」に戻り、買い出し記録を修正してもう一度「決算終了」を行う必要があります。')) {
      return;
    }
    setSettling(true);
    try {
      const session = await getSession();
      if (!session) return;

      const response = await fetch(`${apiBase}/expenses/${expenseId}/settlement-${action}`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });

      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '処理に失敗しました');
        return;
      }

      alert(action === 'approve' ? '決算を承認しました。決算済みになりました。' : '決算を取り消しました。もう一度決算を行ってください。');

      // 詳細画面をリロード
      const detailResponse = await fetch(`${apiBase}/expenses/${expenseId}`, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      if (detailResponse.ok) {
        const detailResult = await detailResponse.json();
        applyExpenseDetail(detailResult.expense);
      }

      if (selectedBudget) {
        fetchBudgetDetail(selectedBudget.id);
      }
      fetchBudgetItems();
    } catch (error) {
      console.error('Settlement review error:', error);
      alert('処理に失敗しました');
    } finally {
      setSettling(false);
    }
  };

  // 領収書追加（登録後）
  const handleAddReceipt = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files || e.target.files.length === 0 || !selectedExpense) return;
    setAddingReceipt(true);
    try {
      const session = await getSession();
      if (!session) return;

      const formData = new FormData();
      for (const file of Array.from(e.target.files)) {
        formData.append('receipts', file);
      }

      const response = await fetch(`${apiBase}/expenses/${selectedExpense.id}/receipts`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
        body: formData,
      });

      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '領収書の追加に失敗しました');
        return;
      }

      // 詳細を再取得
      const detailResponse = await fetch(`${apiBase}/expenses/${selectedExpense.id}`, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      if (detailResponse.ok) {
        const detailResult = await detailResponse.json();
        applyExpenseDetail(detailResult.expense);
      }
    } catch (error) {
      console.error('Add receipt error:', error);
      alert('領収書の追加に失敗しました');
    } finally {
      setAddingReceipt(false);
      e.target.value = '';
    }
  };

  // 途中決算: 買い出し記録を追加（金額＋メモ＋領収書）
  const handleAddPurchase = async () => {
    if (!selectedExpense) return;
    const amt = Number(purchaseAmount);
    if (purchaseAmount === '' || isNaN(amt) || amt < 0) {
      alert('使った金額を入力してください');
      return;
    }
    if (!purchaseNote.trim()) {
      alert('購入場所を入力してください');
      return;
    }
    setAddingPurchase(true);
    try {
      const session = await getSession();
      if (!session) return;
      const formData = new FormData();
      formData.append('amount', String(amt));
      formData.append('note', purchaseNote.trim()); // note カラムに購入場所を保存
      if (purchaseMemo.trim()) formData.append('memo', purchaseMemo.trim());
      for (const file of purchaseFiles) formData.append('receipts', file);

      const response = await fetch(`${apiBase}/expenses/${selectedExpense.id}/purchases`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
        body: formData,
      });
      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '買い出しの記録に失敗しました');
        return;
      }
      const detailResponse = await fetch(`${apiBase}/expenses/${selectedExpense.id}`, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      if (detailResponse.ok) {
        const detailResult = await detailResponse.json();
        applyExpenseDetail(detailResult.expense);
      }
      setPurchaseAmount('');
      setPurchaseNote(''); setPurchaseMemo('');
      setPurchaseFiles([]);
      setShowPurchaseForm(false);
    } catch (error) {
      console.error('Add purchase error:', error);
      alert('買い出しの記録に失敗しました');
    } finally {
      setAddingPurchase(false);
    }
  };

  // 登録済みの買い出し記録の領収書を編集できるか: 管理者、その買い出しを記録した人、決算終了を行った人
  const canEditPurchaseReceipts = (p: Purchase, expense: ExpenseRequest) =>
    isAdmin || p.created_by === currentUserId || (!!expense.settled_by && expense.settled_by === currentUserId);

  // 登録済みの買い出し記録に領収書を追加
  const handleAddPurchaseReceipts = async (purchaseId: string, files: File[]) => {
    if (!selectedExpense || files.length === 0) return;
    setPurchaseReceiptBusyId(purchaseId);
    try {
      const session = await getSession();
      if (!session) return;
      const formData = new FormData();
      for (const file of files) formData.append('receipts', file);
      const response = await fetch(`${apiBase}/expenses/${selectedExpense.id}/purchases/${purchaseId}/receipts`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
        body: formData,
      });
      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '領収書の追加に失敗しました');
        return;
      }
      const detailResponse = await fetch(`${apiBase}/expenses/${selectedExpense.id}`, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      if (detailResponse.ok) {
        const detailResult = await detailResponse.json();
        applyExpenseDetail(detailResult.expense);
      }
    } catch (error) {
      console.error('Add purchase receipt error:', error);
      alert('領収書の追加に失敗しました');
    } finally {
      setPurchaseReceiptBusyId(null);
    }
  };

  // 登録済みの買い出し記録の領収書を削除
  const handleDeletePurchaseReceipt = async (purchaseId: string, receiptId: string) => {
    if (!selectedExpense) return;
    if (!confirm('この領収書を削除しますか？')) return;
    setPurchaseReceiptBusyId(purchaseId);
    try {
      const session = await getSession();
      if (!session) return;
      const response = await fetch(`${apiBase}/expenses/${selectedExpense.id}/purchases/${purchaseId}/receipts/${receiptId}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '領収書の削除に失敗しました');
        return;
      }
      const detailResponse = await fetch(`${apiBase}/expenses/${selectedExpense.id}`, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      if (detailResponse.ok) {
        const detailResult = await detailResponse.json();
        applyExpenseDetail(detailResult.expense);
      }
    } catch (error) {
      console.error('Delete purchase receipt error:', error);
      alert('領収書の削除に失敗しました');
    } finally {
      setPurchaseReceiptBusyId(null);
    }
  };

  // 途中決算: 買い出し記録を削除
  const handleDeletePurchase = async (purchaseId: string) => {
    if (!selectedExpense) return;
    if (!confirm('この買い出し記録を削除しますか？（紐づく領収書も削除されます）')) return;
    setDeletingPurchaseId(purchaseId);
    try {
      const session = await getSession();
      if (!session) return;
      const response = await fetch(`${apiBase}/expenses/${selectedExpense.id}/purchases/${purchaseId}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '買い出し記録の削除に失敗しました');
        return;
      }
      const detailResponse = await fetch(`${apiBase}/expenses/${selectedExpense.id}`, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      if (detailResponse.ok) {
        const detailResult = await detailResponse.json();
        applyExpenseDetail(detailResult.expense);
      }
    } catch (error) {
      console.error('Delete purchase error:', error);
      alert('買い出し記録の削除に失敗しました');
    } finally {
      setDeletingPurchaseId(null);
    }
  };

  // 領収書削除
  const handleDeleteReceipt = async (receiptId: string) => {
    if (!selectedExpense) return;
    if (!confirm('この領収書を削除しますか？')) return;
    setDeletingReceiptId(receiptId);
    try {
      const session = await getSession();
      if (!session) return;

      const response = await fetch(`${apiBase}/expenses/${selectedExpense.id}/receipts/${receiptId}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });

      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '領収書の削除に失敗しました');
        return;
      }

      // 詳細を再取得
      const detailResponse = await fetch(`${apiBase}/expenses/${selectedExpense.id}`, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      if (detailResponse.ok) {
        const detailResult = await detailResponse.json();
        applyExpenseDetail(detailResult.expense);
      }
    } catch (error) {
      console.error('Delete receipt error:', error);
      alert('領収書の削除に失敗しました');
    } finally {
      setDeletingReceiptId(null);
    }
  };

  // お釣り修正
  const handleUpdateChangeAmount = async () => {
    if (!selectedExpense) return;
    if (!confirm('お釣りを修正すると、この決算は「決算承認待ち」に戻り、もう一度承認が必要になります。修正しますか？')) return;
    setUpdatingChangeAmount(true);
    try {
      const session = await getSession();
      if (!session) return;

      const response = await fetch(`${apiBase}/expenses/${selectedExpense.id}/settle`, {
        method: 'PATCH',
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ changeAmount: Number(editChangeAmount || 0) }),
      });

      const result = await response.json();
      if (!response.ok) {
        alert(result.error || 'お釣りの修正に失敗しました');
        return;
      }

      // 詳細を再取得
      const detailResponse = await fetch(`${apiBase}/expenses/${selectedExpense.id}`, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      if (detailResponse.ok) {
        const detailResult = await detailResponse.json();
        applyExpenseDetail(detailResult.expense);
      }
      setShowChangeAmountEdit(false);
      fetchBudgetItems();
    } catch (error) {
      console.error('Update change amount error:', error);
      alert('お釣りの修正に失敗しました');
    } finally {
      setUpdatingChangeAmount(false);
    }
  };

  // 予算項目詳細（支出一覧）
  // 取得中に戻る→別の予算項目を開く、と素早く操作した時に古い応答で新しい一覧を上書きしないよう、
  // 最後に発行した取得だけを反映する
  const detailRequestIdRef = useRef(0);
  const fetchBudgetDetail = async (budgetItemId: string) => {
    const requestId = ++detailRequestIdRef.current;
    setDetailLoading(true);
    try {
      const session = await getSession();
      if (!session) return;

      const response = await fetch(`${apiBase}/expenses?budgetItemId=${budgetItemId}`, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });

      if (response.ok) {
        const result = await response.json();
        if (requestId !== detailRequestIdRef.current) return; // 古い応答
        setDetailExpenses(result.expenses || []);
      }
    } catch (error) {
      console.error('Fetch budget detail error:', error);
    } finally {
      if (requestId === detailRequestIdRef.current) setDetailLoading(false);
    }
  };

  const openBudgetDetail = (item: BudgetItem) => {
    setSelectedBudget(item);
    setDetailCategoryFilter('all');
    setDetailExpenseQuery('');
    fetchBudgetDetail(item.id);
    pushAccViewState('budgetDetail');
    setView('budgetDetail');
  };

  const openExpenseDetail = async (expense: ExpenseRequest) => {
    // 1) まずは既存データで即座に詳細画面へ遷移（フリーズ感を避ける）
    setSelectedExpense(expense);
    setShowSettlementForm(false);
    setShowReceipts(false);
    pushAccViewState('expenseDetail');
    setView('expenseDetail');
    setDetailLoading(true);
    // 2) バックグラウンドで最新の詳細 (receipts 等を含む) を取得
    try {
      const session = await getSession();
      if (session) {
        const response = await fetch(`${apiBase}/expenses/${expense.id}`, {
          headers: { 'Authorization': `Bearer ${session.access_token}` },
        });
        if (response.ok) {
          const result = await response.json();
          // 取得中に戻って別の支出伺いを開いた場合は、古い応答で表示を差し替えない
          if (result.expense && selectedExpenseRef.current?.id === expense.id) applyExpenseDetail(result.expense);
        }
      }
    } catch (error) {
      console.error('Fetch expense detail error:', error);
    } finally {
      setDetailLoading(false);
    }
  };

  // ===== 収入（収入報告書） =====
  const openIncomeList = () => {
    pushAccViewState('incomeList');
    setView('incomeList');
  };
  const openAddIncome = () => {
    pushAccViewState('addIncome');
    setView('addIncome');
  };
  const openIncomeDetail = (report: IncomeReport) => {
    setSelectedIncome(report);
    pushAccViewState('incomeDetail');
    setView('incomeDetail');
  };
  const startEditIncome = (report: IncomeReport) => {
    setEditingIncome(report);
    setIncomeEditForm(incomeFormFromReport(report));
    pushAccViewState('editIncome');
    setView('editIncome');
  };

  // 収入登録 / 収入報告の編集の保存
  const handleSubmitIncome = async () => {
    if (incomeSubmitting) return;
    const isEdit = view === 'editIncome';
    if (isEdit && (!editingIncome || !incomeEditForm)) return;
    const payload = buildIncomePayload(isEdit && incomeEditForm ? incomeEditForm : incomeForm);
    if (!payload) return;
    setIncomeSubmitting(true);
    try {
      if (isEdit && editingIncome) {
        const updated = await incomeApi.updateIncome(editingIncome, payload);
        if (!updated) return;
        setSelectedIncome(updated);
        alert(editingIncome.status === 'confirmed'
          ? '保存しました。入金確認待ちに戻りました。'
          : '保存しました。');
        goBackFromView('editIncome', 'incomeDetail');
      } else {
        const created = await incomeApi.createIncome(payload);
        if (!created) return;
        alert('収入を登録しました。会計担当の入金確認をお待ちください。');
        setIncomeForm(createIncomeForm());
        goBackFromView('addIncome', 'list');
      }
    } finally {
      setIncomeSubmitting(false);
    }
  };

  // 入金確認 / 確認の取り消し / 削除（詳細画面）
  const runIncomeAction = async (action: () => Promise<unknown>) => {
    if (incomeBusy) return;
    setIncomeBusy(true);
    try {
      await action();
    } finally {
      setIncomeBusy(false);
    }
  };
  const handleConfirmIncome = (report: IncomeReport) => runIncomeAction(async () => {
    if (!confirm(`この収入報告（${formatCurrency(report.total_amount)}）の入金を確認済みにしますか？\nあなたが入金確認者として記録されます。`)) return;
    const updated = await incomeApi.confirmIncome(report);
    if (updated) setSelectedIncome(updated);
  });
  const handleUnconfirmIncome = (report: IncomeReport) => runIncomeAction(async () => {
    if (!confirm('入金確認を取り消して、入金確認待ちに戻しますか？')) return;
    const updated = await incomeApi.unconfirmIncome(report);
    if (updated) setSelectedIncome(updated);
  });
  const handleDeleteIncome = (report: IncomeReport) => runIncomeAction(async () => {
    if (!confirm(`収入報告${report.title ? `「${report.title}」` : ''}（${formatCurrency(report.total_amount)}）を削除しますか？\nこの操作は取り消せません。`)) return;
    if (!(await incomeApi.deleteIncome(report))) return;
    alert('収入報告を削除しました');
    goBackFromView('incomeDetail', 'incomeList');
  });
  // 協賛金領収書の PDF を作ってダウンロードする（記載内容は発行時の控えを使う）
  const downloadReceipt = async (receipt: IncomeReceipt) => {
    try {
      await downloadSponsorshipReceiptPdf({
        receiptNumber: receipt.receipt_number,
        issuedDate: receipt.issued_date,
        recipient: receipt.recipient,
        honorific: receipt.honorific,
        amount: Number(receipt.amount) || 0,
        receivedDate: receipt.received_date,
        methodLabel: methodLabel(receipt.method),
        fiscalYear: receipt.fiscal_year,
        eventName: organizationName.replace(/実行委員会$/, '') || organizationName,
        committeeName: organizationName,
      });
    } catch (error) {
      console.error('Receipt pdf error:', error);
      alert('領収書PDFの作成に失敗しました');
    }
  };
  // 発行（番号はサーバーが採番）→ そのまま PDF をダウンロード。成功したら true
  const handleIssueReceipt = async (report: IncomeReport, input: ReceiptIssueInput): Promise<boolean> => {
    if (incomeBusy) return false;
    setIncomeBusy(true);
    try {
      const receipt = await incomeApi.issueReceipt(report, input);
      if (!receipt) return false;
      await downloadReceipt(receipt);
      return true;
    } finally {
      setIncomeBusy(false);
    }
  };
  const handleVoidReceipt = (receipt: IncomeReceipt) => runIncomeAction(async () => {
    if (!confirm(`領収書 ${receipt.receipt_number}（${receipt.recipient} ${receipt.honorific}）を取り消しますか？\n番号は欠番になり、同じ明細から新しい番号で発行し直せます。`)) return;
    await incomeApi.voidReceipt(receipt);
  });

  const formatDate = (dateStr: string) => {
    return new Date(dateStr).toLocaleDateString('ja-JP', { year: 'numeric', month: 'short', day: 'numeric' });
  };

  const formatCurrency = (amount: number) => {
    return `¥${amount.toLocaleString()}`;
  };

  // 支出伺いの「現在の残金」。
  // 決算待ち: 予定額 − 買い出し記録の合計（使った金額）
  // 決算承認待ち/決算済み: 予定額 − 決算額（＝お釣り）
  // それ以外（承認待ち・却下など）: null（表示しない）
  const expenseRemaining = (e: ExpenseRequest): number | null => {
    const amount = Number(e.amount) || 0;
    if (e.status === 'settlement_pending') {
      const used = e.purchase_total != null
        ? Number(e.purchase_total)
        : (e.purchases || []).reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
      return amount - used;
    }
    if (e.status === 'settlement_review' || e.status === 'settled') {
      if (e.settled_amount != null) return amount - Number(e.settled_amount);
      return Number(e.change_amount || 0);
    }
    return null;
  };

  const statusBadge = (status: string) => {
    switch (status) {
      case 'settlement_pending':
        return <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-blue-100 text-blue-700"><Clock className="w-3 h-3" />決算待ち</span>;
      case 'settlement_review':
        return <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-amber-100 text-amber-700"><Clock className="w-3 h-3" />決算承認待ち</span>;
      case 'settled':
        return <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-purple-100 text-purple-700"><CheckCircle2 className="w-3 h-3" />決算済み</span>;
      case 'approved':
        return <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-green-100 text-green-700"><CheckCircle2 className="w-3 h-3" />承認済</span>;
      case 'rejected':
        return <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-red-100 text-red-700"><XCircle className="w-3 h-3" />却下</span>;
      case 'delete_requested':
        return <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-orange-100 text-orange-700"><Trash2 className="w-3 h-3" />削除待ち</span>;
      default:
        return <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-yellow-100 text-yellow-700"><Clock className="w-3 h-3" />承認待ち</span>;
    }
  };

  // 支出伺いの統一ステータス表示（一覧・詳細ヘッダー共通）。
  // 承認後は業務フロー段階をそのままステータスとして扱う:
  //   印刷待ち → 押印待ち → 押印済み → 提出済み → 買い出し中（受取済み）
  // その後「決算終了」で 決算承認待ち → 決算済み。承認前は 承認待ち / 却下 / 削除待ち。
  const expenseStatusBadge = (expense: ExpenseRequest) => {
    // 決算済みで決算報告書を提出済みなら、業務フローの最終段階をステータスとして表示する
    if (expense.status === 'settled' && expense.workflow_stage === 'report_submitted') {
      return <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs" style={{ backgroundColor: '#e0e7ff', color: '#4338ca' }}><CheckCircle2 className="w-3 h-3" />決算報告提出済み</span>;
    }
    // 編集して再提出された承認待ちは、承認者が分かるよう「（再提出）」を付ける（色は通常の承認待ちと同じ）
    if (expense.status === 'pending' && expense.resubmitted_at) {
      return <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-yellow-100 text-yellow-700 whitespace-nowrap flex-shrink-0"><Clock className="w-3 h-3" />承認待ち（再提出）</span>;
    }
    if (expense.status !== 'settlement_pending') return statusBadge(expense.status);
    if (expense.workflow_stage === 'received') {
      return <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-green-100 text-green-700"><Receipt className="w-3 h-3" />買い出し中</span>;
    }
    // 段階未設定（旧データ）はフローの先頭「印刷待ち」として扱う
    const label = workflowStageIndex(expense.workflow_stage) >= 0 ? WORKFLOW_STAGES[workflowStageIndex(expense.workflow_stage)].label : '印刷待ち';
    return <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-blue-100 text-blue-700"><Clock className="w-3 h-3" />{label}</span>;
  };

  // 予算項目の支出伺い件数バッジ
  const budgetItemBadges = (item: BudgetItem) => {
    if (item.status !== 'approved') return statusBadge(item.status);
    const pending = item.pending_count || 0;
    const settlementPending = item.settlement_pending_count || 0;
    const settlementReview = item.settlement_review_count || 0;
    if (pending === 0 && settlementPending === 0 && settlementReview === 0) return null;
    return (
      <div className="flex items-center gap-1 flex-wrap">
        {pending > 0 && (
          <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-yellow-100 text-yellow-700">
            <Clock className="w-3 h-3" />承認待ち {pending}
          </span>
        )}
        {settlementPending > 0 && (
          <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-blue-100 text-blue-700">
            <Clock className="w-3 h-3" />決算待ち {settlementPending}
          </span>
        )}
        {settlementReview > 0 && (
          <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-amber-100 text-amber-700">
            <Clock className="w-3 h-3" />決算承認待ち {settlementReview}
          </span>
        )}
      </div>
    );
  };

  // 内訳データを解析
  const parseExpenseItems = (items: string): { name: string; unitPrice: number; quantity: number; amount: number; note: string }[] => {
    try {
      const parsed = JSON.parse(items);
      if (Array.isArray(parsed)) {
        return parsed.map((item: any) => ({
          name: item.name || '',
          unitPrice: Number(item.unitPrice) || 0,
          quantity: Number(item.quantity) || 0,
          amount: Number(item.amount) || 0,
          note: typeof item.note === 'string' ? item.note : '',
        }));
      }
    } catch {
      // 旧データ（テキスト形式）の場合はそのまま1行で返す
    }
    return [{ name: items, unitPrice: 0, quantity: 0, amount: 0, note: '' }];
  };

  // 内訳行の更新
  const updateExpenseItem = (index: number, field: 'name' | 'unitPrice' | 'quantity' | 'note', value: string) => {
    const newItems = [...expenseItems];
    newItems[index] = { ...newItems[index], [field]: value };
    setExpenseItems(newItems);
  };

  const getItemAmount = (item: { unitPrice: string; quantity: string }) => {
    return (Number(item.unitPrice) || 0) * (Number(item.quantity) || 0);
  };

  const addExpenseItem = () => {
    setExpenseItems([...expenseItems, { name: '', unitPrice: '', quantity: '1', note: '' }]);
  };

  const removeExpenseItem = (index: number) => {
    if (expenseItems.length <= 1) return;
    setExpenseItems(expenseItems.filter((_, i) => i !== index));
  };

  const expenseTotal = expenseItems.reduce((sum, item) => sum + getItemAmount(item), 0);

  // Excel出力
  // 1 ページの内訳行数 (テンプレートの A10〜A19) を超える場合は、Sheet2,
  // Sheet3 ... と追加シートを作って溢れた行を入れる。
  // その場合は支出事由の最後に（１）、（２）のようにページ番号を入れる。
  const ITEMS_PER_EXCEL_PAGE = 10;

  // 半角数字 → 全角数字 (1 → １, 2 → ２, 10 → １０)
  const toFullWidthDigits = (n: number): string =>
    String(n).replace(/[0-9]/g, (d) => String.fromCharCode(0xff10 + Number(d)));

  // ExcelJS の worksheet を同じ workbook 内に複製する。
  // ExcelJS には組み込みの clone API が無いので、シート設定・列幅・行高・値・スタイル・
  // 結合を手動でコピーする。テンプレートは小規模 (〜40 行) なのでコストは無視できる。
  const cloneWorksheet = (workbook: any, source: any, name: string) => {
    const target = workbook.addWorksheet(name);
    const deepCopy = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

    // シート単位の設定: 既定の行高/列幅 (properties)・画面表示 (views)・
    // 印刷設定 (pageSetup: 用紙/余白/縮小率/印刷範囲)・ヘッダーフッター
    if (source.properties) target.properties = { ...target.properties, ...deepCopy(source.properties) };
    if (Array.isArray(source.views) && source.views.length > 0) target.views = deepCopy(source.views);
    if (source.pageSetup) target.pageSetup = deepCopy(source.pageSetup);
    if (source.headerFooter) target.headerFooter = deepCopy(source.headerFooter);

    // 列幅 / 列スタイル
    if (Array.isArray(source.columns)) {
      source.columns.forEach((srcCol: any, idx: number) => {
        if (!srcCol) return;
        const col = target.getColumn(idx + 1);
        if (srcCol.width != null) col.width = srcCol.width;
        if (srcCol.hidden != null) col.hidden = srcCol.hidden;
        if (srcCol.outlineLevel) col.outlineLevel = srcCol.outlineLevel;
        if (srcCol.style) col.style = deepCopy(srcCol.style);
      });
    }

    // 行とセル (行スタイル・行高・非表示も含めてコピー)
    source.eachRow({ includeEmpty: true }, (row: any, rowNumber: number) => {
      const newRow = target.getRow(rowNumber);
      if (row.height != null) newRow.height = row.height;
      if (row.hidden) newRow.hidden = true;
      if (row.outlineLevel) newRow.outlineLevel = row.outlineLevel;
      if (row.style && Object.keys(row.style).length > 0) newRow.style = deepCopy(row.style);
      row.eachCell({ includeEmpty: true }, (cell: any, colNumber: number) => {
        const newCell = newRow.getCell(colNumber);
        newCell.value = cell.value;
        if (cell.style) newCell.style = deepCopy(cell.style);
      });
    });

    // セル結合 (ExcelJS バージョンによってデータ形状が異なるので両対応)
    const merges = source._merges || source.model?.merges;
    if (merges) {
      const ranges: string[] = [];
      if (Array.isArray(merges)) {
        for (const m of merges) {
          if (typeof m === 'string') ranges.push(m);
        }
      } else if (typeof merges === 'object') {
        for (const m of Object.values(merges)) {
          if (!m) continue;
          if (typeof m === 'string') {
            ranges.push(m);
          } else if ((m as any).range) {
            ranges.push((m as any).range);
          } else if ((m as any).tl && (m as any).br) {
            ranges.push(`${(m as any).tl}:${(m as any).br}`);
          }
        }
      }
      for (const range of ranges) {
        // ※ mergeCells() ではなく mergeCellsWithoutStyle() を使う。
        //    mergeCells() は結合範囲内の全セルの style を左上セルの style で上書きするため、
        //    テンプレートで「右端セルだけ右罫線」「最下段セルだけ下罫線」のように個別に引かれた
        //    罫線が消え、2 枚目以降で表の外枠や承認印欄の枠線が欠けてレイアウトが崩れていた。
        //    (ExcelJS 自身もテンプレート読込時は WithoutStyle 版で結合している)
        try {
          if (typeof target.mergeCellsWithoutStyle === 'function') target.mergeCellsWithoutStyle(range);
          else target.mergeCells(range);
        } catch { /* 既に結合済みなど */ }
      }
    }

    return target;
  };

  // KPAL は大学共通の「支出伺票」ではなく、独自様式「KPAL予算案報告書」を使う。
  // 団体名に KPAL を含む場合はそちらのテンプレート (public/expense_template_kpal.xlsx) で出力する。
  const isKpalExcelFormat = /kpal/i.test(organizationName.replace(/[\s\u3000]/g, ''));
  // 明細行の補足欄の呼び名: 藤龍祭支出伺票では「摘要」、KPAL予算案報告書では「備考」
  const itemNoteLabel = isKpalExcelFormat ? '備考' : '摘要';

  // KPAL様式: 明細行は B8〜G27 の 20 行（B:購入物 / D:単価 / E:個数 / F:金額 / G:備考）、F28 が合計
  const KPAL_ITEMS_PER_PAGE = 20;
  const KPAL_ITEM_FIRST_ROW = 8;

  const handleExportExcel = async (expense: ExpenseRequest) => {
    try {
      // 動的インポート: ExcelJSは初回ロード時には読み込まず、Excel出力時にのみ取得
      const ExcelJSModule = await import('exceljs');
      const ExcelJS = ExcelJSModule.default;

      // テンプレートを取得
      const response = await fetch(isKpalExcelFormat ? '/expense_template_kpal.xlsx' : '/expense_template.xlsx');
      const arrayBuffer = await response.arrayBuffer();

      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(arrayBuffer);
      const ws = wb.worksheets[0];

      // 内訳データを解析
      const parsedItems = parseExpenseItems(expense.items);
      const itemsPerPage = isKpalExcelFormat ? KPAL_ITEMS_PER_PAGE : ITEMS_PER_EXCEL_PAGE;
      const totalPages = getExcelPageCount(parsedItems.length, itemsPerPage);

      // 2 ページ目以降のシートは、テンプレートシートの中身を変更する「前」に
      // 複製しておく。複製後に各シートへ書き込む。
      const sheets: any[] = [ws];
      for (let p = 2; p <= totalPages; p++) {
        sheets.push(cloneWorksheet(wb, ws, `Sheet${p}`));
      }

      // 日付情報 (全シート共通)
      const expenseDate = new Date(expense.created_at);
      const year = expenseDate.getFullYear() - 2018; // 令和年
      const month = expenseDate.getMonth() + 1;
      const day = expenseDate.getDate();

      // 各シートを埋める
      sheets.forEach((sheet, idx) => {
        const pageNum = idx + 1;
        const pageItems = parsedItems.slice(
          (pageNum - 1) * itemsPerPage,
          pageNum * itemsPerPage,
        );

        if (isKpalExcelFormat) {
          // ===== KPAL予算案報告書 様式 =====
          // 表題 (B1, B1:G1 merged)
          sheet.getCell('B1').value = `${organizationName}予算案報告書`;

          // 予算案詳細 = 支出事由 (C3, C3:G3 merged) — 複数ページ時はページ番号を付加
          sheet.getCell('C3').value = totalPages > 1
            ? `${expense.title}（${toFullWidthDigits(pageNum)}）`
            : expense.title;

          // 日付 (B5, B5:C5 merged) 例: 令和 8 年度　3月　13日
          sheet.getCell('B5').value = `令和 ${year} 年度\u3000${month}月\u3000${day}日`;

          // 担当者名 (G5)
          sheet.getCell('G5').value = expense.created_by_name || '';

          // 明細行 (B8〜G27): 購入物 / 単価 / 個数 / 金額 / 備考
          let pageTotal = 0;
          pageItems.forEach((item, index) => {
            const rowNum = KPAL_ITEM_FIRST_ROW + index;
            sheet.getCell(`B${rowNum}`).value = item.name;
            if (item.unitPrice > 0) sheet.getCell(`D${rowNum}`).value = item.unitPrice;
            if (item.quantity > 0) sheet.getCell(`E${rowNum}`).value = item.quantity;
            sheet.getCell(`F${rowNum}`).value = item.amount;
            if (item.note) sheet.getCell(`G${rowNum}`).value = item.note;
            pageTotal += item.amount;
          });

          // 印刷設定: テンプレートは H〜U 列にも書式付きの空セルがあり、印刷範囲を指定しないと
          // Excel がそこまで印刷対象とみなして横に 3 ページに分割してしまう。
          // A1:G37（表題〜承認欄）を印刷範囲にし、A4 縦・縮小 95% で 1 ページに収める。
          // ※ fitToPage（1ページに収める）は使わない: ExcelJS が sheetPr 内の要素を
          //    規格と逆順 (pageSetUpPr → outlinePr) で書くため、Excel が「内容に問題」と判定して開けなくなる。
          sheet.pageSetup = {
            ...(sheet.pageSetup || {}),
            paperSize: 9,
            orientation: 'portrait',
            // ExcelJS は列側にだけ $ を付けて 'A1:G37' → $A1:$G37 と書くので、
            // 行側の $ を自分で付けて Excel 標準の $A$1:$G$37 形式にする
            printArea: 'A$1:G$37',
            fitToPage: false,
            scale: 95,
            horizontalCentered: true,
          };

          // 合計 (F28): テンプレートの SUM 式を維持しつつ、キャッシュ値も正しい合計にしておく
          const lastRow = KPAL_ITEM_FIRST_ROW + KPAL_ITEMS_PER_PAGE - 1;
          sheet.getCell('F28').value = { formula: `SUM(F${KPAL_ITEM_FIRST_ROW}:F${lastRow})`, result: pageTotal };

          // 複数ページ時はシートタブ名を「N枚目(全M枚)」にして、他ページの存在を分かりやすくする
          // （分割の案内は Excel 内の注意書きではなく、支出伺い詳細画面 (ExcelPagesNotice) に表示する）
          if (totalPages > 1) {
            try { sheet.name = `${pageNum}枚目(全${totalPages}枚)`; } catch { /* シート名衝突等は無視 */ }
          }
          return;
        }

        // ===== 大学共通の支出伺票 様式 =====
        // 団体名 (A1: 団体名, A6: 団体名先頭3文字+支出伺票)
        sheet.getCell('A1').value = organizationName;
        sheet.getCell('A6').value = organizationName.slice(0, 3) + '支出伺票';

        // 日付 (A7, A7:E7 merged)
        sheet.getCell('A7').value = `令和${year}年${month}月${day}日`;

        // 請求者氏名 (J8, J8:O8 merged)
        sheet.getCell('J8').value = expense.created_by_name || '';

        // 内訳行 (A10〜A19)
        pageItems.forEach((item, index) => {
          const rowNum = 10 + index;
          sheet.getCell(`A${rowNum}`).value = item.name;
          if (item.quantity > 0) {
            sheet.getCell(`G${rowNum}`).value = item.quantity;
          }
          sheet.getCell(`I${rowNum}`).value = item.amount;
          // 摘要 (M列, M:P merged)
          if (item.note) sheet.getCell(`M${rowNum}`).value = item.note;
        });

        // 支出事由 (C21, C21:P21 merged) — 複数ページ時はページ番号を付加
        const title = totalPages > 1
          ? `${expense.title}（${toFullWidthDigits(pageNum)}）`
          : expense.title;
        sheet.getCell('C21').value = title;

        // 複数ページに分かれる場合はシートタブ名を「N枚目(全M枚)」にして、他ページの存在を分かりやすくする
        // （分割の案内は Excel 内の注意書きではなく、支出伺い詳細画面 (ExcelPagesNotice) に表示する）
        if (totalPages > 1) {
          try { sheet.name = `${pageNum}枚目(全${totalPages}枚)`; } catch { /* シート名衝突等は無視 */ }
        }
      });

      // Excelファイルをダウンロード
      const buffer = await wb.xlsx.writeBuffer();
      const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const dateStamp = `${expenseDate.getFullYear()}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
      a.download = isKpalExcelFormat
        ? `${organizationName}予算案報告書_${expense.title}_${dateStamp}.xlsx`
        : `支出伺い票_${expense.title}_${dateStamp}.xlsx`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (error) {
      console.error('Excel export error:', error);
      alert('Excel出力に失敗しました');
    }
  };

  // 決算報告書 (public/settlement_template_kpal.xlsx) を出力する。テンプレートは KPAL / 藤龍祭 で共通。
  //   KPAL   : 表題「KPAL決算報告書」、承認印はテンプレートのまま（リーダー / 副リーダー / 会計）
  //   藤龍祭 : 表題「藤龍祭決算報告書」、承認印を 実行委員長 / 副委員長 / 会計 に差し替え
  // 買い出し記録（途中決算）を 1 行 1 買い出しで表にする: B:購入場所（note カラム） / H:金額 / I:備考（空欄）。
  // 明細行は B8〜I27 の 20 行、H28 が合計。20 行を超える場合はシートを複製して複数ページにする。
  const KPAL_SETTLEMENT_ITEMS_PER_PAGE = 20;
  const KPAL_SETTLEMENT_FIRST_ROW = 8;
  // 決算報告書の表題（ファイル名にも使用）
  const settlementReportTitle = isKpalExcelFormat ? `${organizationName}決算報告書` : '藤龍祭決算報告書';

  const handleExportSettlementExcel = async (expense: ExpenseRequest) => {
    try {
      const ExcelJSModule = await import('exceljs');
      const ExcelJS = ExcelJSModule.default;

      const response = await fetch('/settlement_template_kpal.xlsx');
      const arrayBuffer = await response.arrayBuffer();
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(arrayBuffer);
      const ws = wb.worksheets[0];

      // 明細 = 買い出し記録（登録順）。記録が無い場合は決算額 1 行のみ
      const settledAmount = Number(expense.settled_amount ?? expense.amount) || 0;
      const rows: { store: string; amount: number; note: string }[] = (expense.purchases || []).length > 0
        ? (expense.purchases || []).map(p => ({ store: p.note || '', amount: Number(p.amount) || 0, note: '' }))
        : [{ store: '', amount: settledAmount, note: '買い出し記録なし' }];
      const totalPages = getExcelPageCount(rows.length, KPAL_SETTLEMENT_ITEMS_PER_PAGE);

      const sheets: any[] = [ws];
      for (let p = 2; p <= totalPages; p++) {
        sheets.push(cloneWorksheet(wb, ws, `Sheet${p}`));
      }

      // 日付は決算承認日（無ければ決算報告日、作成日）
      const reportDate = new Date(expense.settlement_approved_at || expense.settled_at || expense.created_at);
      const year = reportDate.getFullYear() - 2018; // 令和年
      const month = reportDate.getMonth() + 1;
      const day = reportDate.getDate();

      sheets.forEach((sheet, idx) => {
        const pageNum = idx + 1;
        const pageRows = rows.slice(
          (pageNum - 1) * KPAL_SETTLEMENT_ITEMS_PER_PAGE,
          pageNum * KPAL_SETTLEMENT_ITEMS_PER_PAGE,
        );

        // 表題 (B1, B1:I1 merged)
        sheet.getCell('B1').value = settlementReportTitle;
        // 承認印ラベル (C30 / D30 / E30): 藤龍祭は 実行委員長 / 副委員長 / 会計。KPAL はテンプレートのまま
        if (!isKpalExcelFormat) {
          ([['C30', '実行委員長'], ['D30', '副委員長'], ['E30', '会計']] as const).forEach(([addr, label]) => {
            const cell = sheet.getCell(addr);
            cell.value = label;
            // 「実行委員長」は列幅に対して長いため、はみ出さないよう縮小表示にする
            cell.alignment = { ...(cell.alignment || {}), horizontal: 'center', vertical: 'middle', shrinkToFit: true };
          });
        }
        // 決算詳細 = 支出事由 (C3, C3:I3 merged)
        sheet.getCell('C3').value = totalPages > 1
          ? `${expense.title}（${toFullWidthDigits(pageNum)}）`
          : expense.title;
        // 年度 (B5) と 月日 (C5)
        sheet.getCell('B5').value = `令和${year}年度`;
        sheet.getCell('C5').value = `${month}月\u3000${day}日`;

        // 明細行 (B8〜I27)
        let pageTotal = 0;
        pageRows.forEach((row, index) => {
          const rowNum = KPAL_SETTLEMENT_FIRST_ROW + index;
          sheet.getCell(`B${rowNum}`).value = row.store;
          sheet.getCell(`H${rowNum}`).value = row.amount;
          if (row.note) sheet.getCell(`I${rowNum}`).value = row.note;
          pageTotal += row.amount;
        });

        // 合計 (H28)
        const lastRow = KPAL_SETTLEMENT_FIRST_ROW + KPAL_SETTLEMENT_ITEMS_PER_PAGE - 1;
        sheet.getCell('H28').value = { formula: `SUM(H${KPAL_SETTLEMENT_FIRST_ROW}:H${lastRow})`, result: pageTotal };

        // 担当者名 (D36): 決算報告者（無ければ申請者）
        sheet.getCell('D36').value = expense.settled_by_name || expense.created_by_name || '';

        // 印刷設定（fitToPage は ExcelJS のバグで破損するため使わない。KPAL予算案報告書と同じ方針）
        sheet.pageSetup = {
          ...(sheet.pageSetup || {}),
          paperSize: 9,
          orientation: 'portrait',
          printArea: 'A$1:I$38',
          fitToPage: false,
          scale: 85,
          horizontalCentered: true,
        };

        // 複数ページ時はシートタブ名を「N枚目(全M枚)」にする（分割の案内は支出伺い詳細画面に表示する）
        if (totalPages > 1) {
          try { sheet.name = `${pageNum}枚目(全${totalPages}枚)`; } catch { /* シート名衝突等は無視 */ }
        }
      });

      const buffer = await wb.xlsx.writeBuffer();
      const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const dateStamp = `${reportDate.getFullYear()}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
      a.download = `${settlementReportTitle}_${expense.title}_${dateStamp}.xlsx`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (error) {
      console.error('Settlement excel export error:', error);
      alert('決算報告書の出力に失敗しました');
    }
  };

  // 団体全体の予算サマリー（承認済み予算項目の合計）
  const approvedBudgetItems = budgetItems.filter(i => i.status === 'approved');
  const orgTotalBudget = approvedBudgetItems.reduce((s, i) => s + (Number(i.budget_amount) || 0), 0);
  const orgTotalSpent = approvedBudgetItems.reduce((s, i) => s + (Number(i.spent_amount) || 0), 0);
  const orgRemaining = orgTotalBudget - orgTotalSpent;
  const orgUsageRate = orgTotalBudget > 0 ? Math.round((orgTotalSpent / orgTotalBudget) * 100) : 0;

  // ===== ビュー: 予算項目一覧 =====
  if (view === 'list') {
    return (
      <div ref={scrollMemoryRef} key="acc-list" className="max-w-4xl mx-auto animate-view-enter">
        {/* ヘッダー */}
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 mb-6">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-3">
              <button onClick={onBack} className="p-2 hover:bg-gray-100 rounded-lg transition-colors">
                <ArrowLeft className="w-5 h-5 text-gray-600" />
              </button>
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
                  <Wallet className="w-5 h-5 text-white" />
                </div>
                <div>
                  <h2 className="text-gray-900 font-bold">会計管理</h2>
                  <p className="text-gray-500 text-sm">{organizationName}</p>
                </div>
              </div>
            </div>
            {/* ヘッダー右上の設定（歯車）ボタン: 会計設定モーダル（カテゴリ管理・予算項目登録）を開く（管理者・会計担当） */}
            {canManageCategories && (
              <button
                type="button"
                onClick={() => { setSettingsPage('home'); setShowSettingsModal(true); }}
                className="p-2 hover:bg-gray-100 rounded-lg transition-colors flex-shrink-0"
                title="会計設定（カテゴリ・予算項目登録）"
                aria-label="会計設定"
              >
                <Settings className="w-5 h-5 text-gray-600" />
              </button>
            )}
          </div>

          {/* アクションボタン（予算項目登録はヘッダー右上の設定モーダルへ移動した） */}
          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => { pushAccViewState('addExpense'); setView('addExpense'); }}
              className="flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all text-sm"
            >
              <FileText className="w-4 h-4" />
              支出伺い登録
            </button>
            {/* 収入: 収入一覧を開く。協賛金・企画売上などの登録は一覧の「収入登録」から（AccountingIncome.tsx） */}
            <button
              onClick={openIncomeList}
              className="flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-green-500 to-emerald-600 text-white rounded-lg hover:from-green-600 hover:to-emerald-700 transition-all text-sm"
            >
              <HandCoins className="w-4 h-4" />
              収入
            </button>
          </div>
        </div>

        {/* 団体全体の予算・残高サマリー */}
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 mb-6">
          <p className="text-gray-500 text-sm mb-3">団体全体の予算（承認済み予算項目の合計）</p>
          <div className="grid grid-cols-3 gap-3">
            <div className="text-center">
              <p className="text-gray-500 text-xs mb-1">予算</p>
              <p className="text-gray-900 font-bold text-lg">¥{orgTotalBudget.toLocaleString()}</p>
            </div>
            <div className="text-center">
              <p className="text-gray-500 text-xs mb-1">支出済</p>
              <p className="text-gray-900 font-bold text-lg">¥{orgTotalSpent.toLocaleString()}</p>
            </div>
            <div className="text-center">
              <p className="text-gray-500 text-xs mb-1">残高</p>
              <p className="font-bold text-lg" style={{ color: orgRemaining < 0 ? '#dc2626' : '#16a34a' }}>
                ¥{orgRemaining.toLocaleString()}
              </p>
            </div>
          </div>
          {orgTotalBudget > 0 && (
            <div className="mt-3">
              <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
                <div
                  className="h-full rounded-full"
                  style={{ width: `${Math.min(100, orgUsageRate)}%`, backgroundColor: orgTotalSpent > orgTotalBudget ? '#dc2626' : 'var(--color-blue-500)' }}
                />
              </div>
              <p className="text-gray-400 text-xs mt-1 text-right">使用率 {orgUsageRate}%</p>
            </div>
          )}
        </div>

        {/* 予算項目テーブル */}
        <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
          {/* 一覧ヘッダー（設定の歯車ボタンは会計管理ヘッダーの右上にある） */}
          <div className="flex items-center px-4 sm:px-6 py-3 border-b border-gray-200">
            <h3 className="text-gray-900" style={{ fontWeight: 700 }}>{searchingExpenses ? '支出伺いの検索結果' : '予算項目一覧'}</h3>
          </div>
          <div className="px-4 sm:px-6 py-3 border-b border-gray-200">
            <ExpenseSearchInput value={expenseQuery} onChange={setExpenseQuery} />
          </div>
          {searchingExpenses && (
            <div className="border-b border-gray-200">
              {searchError ? (
                <div className="p-4 text-center" role="alert">
                  <p>支出伺いを取得できませんでした</p>
                  <button type="button" onClick={() => setSearchRetry(n => n + 1)} className="mt-2 text-blue-600">再試行</button>
                </div>
              ) : searchData?.scope !== searchScope ? (
                <div className="p-4 flex justify-center" role="status" aria-label="検索中">
                  <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
                </div>
              ) : (() => {
                const matches = searchData.expenses.filter(e => matchesExpenseSearch(e, expenseQuery));
                return (
                  <>
                    <p className="px-4 py-2 text-sm" role="status">{matches.length ? `${matches.length}件` : '該当する支出伺いはありません'}</p>
                    <div className="space-y-2 p-4" style={{ backgroundColor: 'var(--color-blue-50, #eff6ff)', maxHeight: 480, overflowY: 'auto' }}>
                      {matches.map(expense => (
                        <button key={expense.id} type="button" onClick={() => openExpenseDetail(expense)}
                          className="w-full p-4 text-left bg-white rounded-lg border border-gray-200 hover:bg-gray-50 flex items-center justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <p className="text-gray-900 font-medium truncate">{expense.title}</p>
                            <p className="text-sm truncate">{expense.budget_item_name} / {expense.created_by_name}</p>
                          </div>
                          <div className="flex-shrink-0 text-right">
                            <p className="text-gray-900 font-medium">{formatCurrency(expense.amount)}</p>
                            {expenseStatusBadge(expense)}
                          </div>
                          <ChevronRight className="w-4 h-4 flex-shrink-0" />
                        </button>
                      ))}
                    </div>
                  </>
                );
              })()}
            </div>
          )}
          {!searchingExpenses && (loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
            </div>
          ) : budgetItems.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 px-4">
              <div className="p-4 bg-gray-100 rounded-full mb-4">
                <Wallet className="w-8 h-8 text-gray-400" />
              </div>
              <p className="text-gray-600 text-center">予算項目がありません</p>
              {isAdmin && (
                <p className="text-gray-400 text-sm mt-1 text-center">画面右上の設定（歯車）ボタンから「予算項目登録」を選んで登録してください</p>
              )}
            </div>
          ) : (
            <>
              {/* デスクトップテーブル */}
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full">
                  <thead>
                    <tr className="bg-gray-50 border-b border-gray-200">
                      <th className="text-left px-4 py-3 text-gray-600 text-sm font-medium">項目名</th>
                      <th className="text-right px-4 py-3 text-gray-600 text-sm font-medium">予算額</th>
                      <th className="text-right px-4 py-3 text-gray-600 text-sm font-medium">支出済</th>
                      <th className="text-right px-4 py-3 text-gray-600 text-sm font-medium">残高</th>
                      <th className="text-center px-4 py-3 text-gray-600 text-sm font-medium">支出伺い</th>
                      {(isAccountant || isAdmin) && <th className="text-center px-4 py-3 text-gray-600 text-sm font-medium">操作</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {budgetItems.map((item) => {
                      const clickable = item.status === 'approved' || item.status === 'delete_requested';
                      return (
                      <tr
                        key={item.id}
                        onClick={() => clickable && openBudgetDetail(item)}
                        className={`border-b border-gray-100 ${clickable ? 'hover:bg-gray-50 cursor-pointer' : ''}`}
                      >
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            <span className="text-gray-900">{item.name}</span>
                            {clickable && <ChevronRight className="w-4 h-4 text-gray-400" />}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right text-gray-900 font-medium">{formatCurrency(item.budget_amount)}</td>
                        <td className="px-4 py-3 text-right text-gray-600">{item.status === 'approved' ? formatCurrency(item.spent_amount) : '-'}</td>
                        <td className={`px-4 py-3 text-right font-medium ${item.status === 'approved' ? (item.remaining < 0 ? 'text-red-600' : 'text-blue-600') : 'text-gray-400'}`}>
                          {item.status === 'approved' ? formatCurrency(item.remaining) : '-'}
                        </td>
                        <td className="px-4 py-3 text-center">{budgetItemBadges(item)}</td>
                        {(isAccountant || isAdmin) && (
                          <td className="px-4 py-3 text-center" onClick={(e) => e.stopPropagation()}>
                            {(isAccountant || isAdmin) && item.status === 'pending' && isOwnBlocked(item.created_by) && (
                              <span className="text-xs text-gray-500">他の担当者の承認待ち</span>
                            )}
                            {(isAccountant || isAdmin) && item.status === 'pending' && !isOwnBlocked(item.created_by) && (
                              <div className="flex items-center justify-center gap-2">
                                <button
                                  onClick={() => handleBudgetAction(item.id, 'approve')}
                                  className="px-3 py-1 bg-green-500 text-white rounded text-xs hover:bg-green-600"
                                >
                                  承認
                                </button>
                                <button
                                  onClick={() => handleBudgetAction(item.id, 'reject')}
                                  className="px-3 py-1 bg-red-500 text-white rounded text-xs hover:bg-red-600"
                                >
                                  却下
                                </button>
                              </div>
                            )}
                            {(isAccountant || isAdmin) && (item.status === 'approved' || item.status === 'rejected') && (
                              <button
                                onClick={() => handleBudgetRequestDelete(item.id)}
                                className="p-1 text-red-400 hover:text-red-600 transition-colors"
                                title="削除申請"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            )}
                            {isAdmin && item.status === 'delete_requested' && (
                              <div className="flex items-center justify-center gap-2">
                                {!isOwnDeleteBlocked(item.delete_requested_by) && (
                                  <button
                                    onClick={() => handleBudgetDeleteAction(item.id, 'approve-delete')}
                                    className="px-3 py-1 bg-red-500 text-white rounded text-xs hover:bg-red-600"
                                  >
                                    削除承認
                                  </button>
                                )}
                                <button
                                  onClick={() => handleBudgetDeleteAction(item.id, 'reject-delete')}
                                  className="px-3 py-1 bg-gray-500 text-white rounded text-xs hover:bg-gray-600"
                                >
                                  却下
                                </button>
                              </div>
                            )}
                          </td>
                        )}
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* モバイルカード */}
              <div className="md:hidden divide-y divide-gray-100">
                {budgetItems.map((item) => {
                  const clickable = item.status === 'approved' || item.status === 'delete_requested';
                  return (
                  <div
                    key={item.id}
                    onClick={() => clickable && openBudgetDetail(item)}
                    className={`p-4 ${clickable ? 'active:bg-gray-50 cursor-pointer' : ''}`}
                  >
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-gray-900 font-medium">{item.name}</span>
                      {budgetItemBadges(item)}
                    </div>
                    <div className="grid grid-cols-3 gap-2 text-sm">
                      <div>
                        <p className="text-gray-500">予算額</p>
                        <p className="text-gray-900 font-medium">{formatCurrency(item.budget_amount)}</p>
                      </div>
                      <div>
                        <p className="text-gray-500">支出済</p>
                        <p className="text-gray-600">{item.status === 'approved' ? formatCurrency(item.spent_amount) : '-'}</p>
                      </div>
                      <div>
                        <p className="text-gray-500">残高</p>
                        <p className={`font-medium ${item.status === 'approved' ? (item.remaining < 0 ? 'text-red-600' : 'text-blue-600') : 'text-gray-400'}`}>
                          {item.status === 'approved' ? formatCurrency(item.remaining) : '-'}
                        </p>
                      </div>
                    </div>
                    {(isAccountant || isAdmin) && item.status === 'pending' && isOwnBlocked(item.created_by) && (
                      <p className="text-xs text-gray-500 mt-3">自分が登録した予算項目は、別の管理者・会計担当が承認します</p>
                    )}
                    {(isAccountant || isAdmin) && item.status === 'pending' && !isOwnBlocked(item.created_by) && (
                      <div className="flex gap-2 mt-3" onClick={(e) => e.stopPropagation()}>
                        <button
                          onClick={() => handleBudgetAction(item.id, 'approve')}
                          className="flex-1 py-2 bg-green-500 text-white rounded-lg text-sm hover:bg-green-600"
                        >
                          承認
                        </button>
                        <button
                          onClick={() => handleBudgetAction(item.id, 'reject')}
                          className="flex-1 py-2 bg-red-500 text-white rounded-lg text-sm hover:bg-red-600"
                        >
                          却下
                        </button>
                      </div>
                    )}
                    {(isAccountant || isAdmin) && (item.status === 'approved' || item.status === 'rejected') && (
                      <div className="flex justify-end mt-2" onClick={(e) => e.stopPropagation()}>
                        <button
                          onClick={() => handleBudgetRequestDelete(item.id)}
                          className="p-1 text-red-400 hover:text-red-600 transition-colors"
                          title="削除申請"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    )}
                    {isAdmin && item.status === 'delete_requested' && (
                      <div className="flex gap-2 mt-3" onClick={(e) => e.stopPropagation()}>
                        {!isOwnDeleteBlocked(item.delete_requested_by) && (
                          <button
                            onClick={() => handleBudgetDeleteAction(item.id, 'approve-delete')}
                            className="flex-1 py-2 bg-red-500 text-white rounded-lg text-sm hover:bg-red-600"
                          >
                            削除承認
                          </button>
                        )}
                        <button
                          onClick={() => handleBudgetDeleteAction(item.id, 'reject-delete')}
                          className="flex-1 py-2 bg-gray-500 text-white rounded-lg text-sm hover:bg-gray-600"
                        >
                          却下
                        </button>
                      </div>
                    )}
                  </div>
                  );
                })}
              </div>
            </>
          ))}
        </div>

        {/* 会計設定モーダル（管理者・会計担当）: カテゴリ（ラベル）管理と予算項目登録 */}
        {settingsModal.render && canManageCategories && (
          <div
            className={`fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 ${settingsModal.closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
            onClick={settingsModal.requestClose}
          >
            <div
              className={`bg-white w-full max-w-md rounded-2xl shadow-2xl max-h-[85vh] flex flex-col ${settingsModal.closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200">
                <div className="flex items-center gap-2 min-w-0">
                  {settingsPage === 'addBudget' ? (
                    <>
                      <button
                        type="button"
                        onClick={() => setSettingsPage('home')}
                        className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
                        aria-label="設定トップに戻る"
                      >
                        <ArrowLeft className="w-5 h-5 text-gray-600" />
                      </button>
                      <h3 className="text-gray-900" style={{ fontWeight: 700 }}>予算項目登録</h3>
                    </>
                  ) : (
                    <>
                      <Settings className="w-5 h-5 text-blue-600" />
                      <h3 className="text-gray-900" style={{ fontWeight: 700 }}>会計設定</h3>
                    </>
                  )}
                </div>
                <button
                  type="button"
                  onClick={settingsModal.requestClose}
                  className="p-2 hover:bg-gray-100 rounded-full transition-colors"
                  aria-label="閉じる"
                >
                  <X className="w-5 h-5 text-gray-500" />
                </button>
              </div>

              <div className="overflow-y-auto px-6 py-4 flex-1">
                {settingsPage === 'addBudget' ? (
                  /* 予算項目登録フォーム（旧 addBudget ビューから移植。管理者のみ） */
                  <div className="space-y-4">
                    <div>
                      <label className="block text-gray-700 mb-2">項目名 <span className="text-red-500">*</span></label>
                      <input
                        type="text"
                        value={budgetForm.name}
                        onChange={(e) => setBudgetForm({ ...budgetForm, name: e.target.value })}
                        className="w-full px-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
                        placeholder="例: 藤龍祭ステージ費用"
                      />
                    </div>
                    <div>
                      <label className="block text-gray-700 mb-2">予算説明</label>
                      <textarea
                        value={budgetForm.description}
                        onChange={(e) => setBudgetForm({ ...budgetForm, description: e.target.value })}
                        className="w-full px-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none resize-none"
                        rows={3}
                        placeholder="予算の用途や詳細を入力..."
                      />
                    </div>
                    <div>
                      <label className="block text-gray-700 mb-2">予算金額 <span className="text-red-500">*</span></label>
                      <div className="relative">
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500">¥</span>
                        {/* pl-8 は index.css に無いので ¥ の分の左余白は inline で指定 */}
                        <input
                          type="number"
                          value={budgetForm.budgetAmount}
                          onChange={(e) => setBudgetForm({ ...budgetForm, budgetAmount: e.target.value })}
                          className="w-full pr-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
                          style={{ paddingLeft: 32 }}
                          placeholder="0"
                          min="0"
                        />
                      </div>
                    </div>

                    <div className="bg-blue-50 border border-blue-200 rounded-lg p-3">
                      <p className="text-blue-700 text-sm">
                        登録後、会計担当の承認を経て正式に予算項目として登録されます。
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={handleCreateBudget}
                      disabled={submitting}
                      className="w-full py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50"
                    >
                      {submitting ? '登録中...' : '予算項目を登録'}
                    </button>
                  </div>
                ) : (
                  <div className="space-y-6">
                    {/* 予算項目登録（管理者のみ。会計担当は承認側なので登録ボタンは出さない） */}
                    {isAdmin && (
                      <section>
                        <h4 className="text-gray-900 mb-1" style={{ fontWeight: 700 }}>予算項目</h4>
                        <p className="text-gray-500 text-sm mb-2">新しい予算項目を登録します（会計担当の承認後に有効になります）。</p>
                        <button
                          type="button"
                          onClick={() => setSettingsPage('addBudget')}
                          className="w-full py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all flex items-center justify-center gap-2"
                        >
                          <Plus className="w-4 h-4" />
                          予算項目登録
                        </button>
                      </section>
                    )}

                    {/* 協賛金領収書の番号（藤龍祭のみ） */}
                    {receiptsEnabled && <ReceiptNumberSettings apiBase={apiBase} />}

                    {/* カテゴリ（ラベル）管理 */}
                    <section>
                      <div className="flex items-center gap-2 mb-1">
                        <Tag className="w-4 h-4 text-blue-600" />
                        <h4 className="text-gray-900" style={{ fontWeight: 700 }}>カテゴリ（ラベル）</h4>
                      </div>
                      <p className="text-gray-500 text-sm mb-4">支出伺いに付けるラベルです。支出伺い登録時に選択でき、一覧でカテゴリごとに絞り込めます。</p>

                      {/* 追加フォーム: 名前 ＋ 色 ＋ プレビュー */}
                      <div className="bg-gray-50 rounded-lg p-3 space-y-3 mb-4">
                        <div className="flex gap-2">
                          <input
                            type="text"
                            value={newCategoryName}
                            onChange={(e) => setNewCategoryName(e.target.value)}
                            onKeyDown={(e) => {
                              // IME の変換確定 Enter（isComposing / keyCode 229）では送信しない。処理中の連打も無視
                              if (e.key === 'Enter' && !(e.nativeEvent as any).isComposing && e.keyCode !== 229) {
                                e.preventDefault();
                                if (newCategoryName.trim() && !addingCategory) handleAddCategory();
                              }
                            }}
                            placeholder="新しいカテゴリ名"
                            maxLength={30}
                            className="flex-1 min-w-0 px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 outline-none bg-white"
                            style={{ fontSize: '16px' }}
                          />
                          <button
                            type="button"
                            onClick={handleAddCategory}
                            disabled={addingCategory || !newCategoryName.trim()}
                            className="px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 flex items-center gap-1 whitespace-nowrap flex-shrink-0"
                          >
                            {addingCategory ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                            追加
                          </button>
                        </div>
                        <CategoryColorPicker value={newCategoryColor} onChange={setNewCategoryColor} />
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-gray-500 text-xs flex-shrink-0">プレビュー:</span>
                          <CategoryChip name={newCategoryName.trim() || 'カテゴリ名'} color={newCategoryColor} />
                        </div>
                      </div>

                      {/* カテゴリ一覧（編集・削除） */}
                      {categories.length === 0 ? (
                        <p className="text-gray-400 text-sm text-center py-4">カテゴリがありません。上の入力欄から追加してください。</p>
                      ) : (
                        <div className="space-y-2">
                          {categories.map((cat) => (
                            editingCategoryId === cat.id ? (
                              <div key={cat.id} className="p-3 bg-blue-50 border border-blue-200 rounded-lg space-y-3">
                                <input
                                  type="text"
                                  value={editCategoryName}
                                  onChange={(e) => setEditCategoryName(e.target.value)}
                                  onKeyDown={(e) => {
                                    // IME の変換確定 Enter（isComposing / keyCode 229）では保存しない。処理中の連打も無視
                                    if (e.key === 'Enter' && !(e.nativeEvent as any).isComposing && e.keyCode !== 229) {
                                      e.preventDefault();
                                      if (editCategoryName.trim() && !savingCategory) handleSaveCategory();
                                    }
                                    if (e.key === 'Escape') cancelEditCategory();
                                  }}
                                  maxLength={30}
                                  placeholder="カテゴリ名"
                                  className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 outline-none bg-white"
                                  style={{ fontSize: '16px' }}
                                  autoFocus
                                />
                                <CategoryColorPicker value={editCategoryColor} onChange={setEditCategoryColor} />
                                <div className="flex items-center justify-between gap-2">
                                  <CategoryChip name={editCategoryName.trim() || cat.name} color={editCategoryColor} />
                                  <div className="flex items-center gap-2 flex-shrink-0">
                                    <button
                                      type="button"
                                      onClick={cancelEditCategory}
                                      disabled={savingCategory}
                                      className="px-3 py-1 text-sm text-gray-600 hover:bg-gray-100 rounded-lg transition-colors disabled:opacity-50"
                                    >
                                      キャンセル
                                    </button>
                                    <button
                                      type="button"
                                      onClick={handleSaveCategory}
                                      disabled={savingCategory || !editCategoryName.trim()}
                                      className="px-3 py-1 text-sm bg-blue-600 text-white rounded-lg transition-colors disabled:opacity-50 flex items-center gap-1"
                                    >
                                      {savingCategory && <Loader2 className="w-3 h-3 animate-spin" />}
                                      保存
                                    </button>
                                  </div>
                                </div>
                              </div>
                            ) : (
                              <div key={cat.id} className="flex items-center justify-between gap-2 p-3 bg-gray-50 rounded-lg">
                                <CategoryChip name={cat.name} color={cat.color} />
                                <div className="flex items-center gap-1 flex-shrink-0">
                                  <button
                                    type="button"
                                    onClick={() => startEditCategory(cat)}
                                    disabled={deletingCategoryId === cat.id}
                                    className="p-1 text-gray-400 hover:text-blue-600 transition-colors disabled:opacity-50"
                                    title="編集"
                                    aria-label={`${cat.name} を編集`}
                                  >
                                    <Pencil className="w-4 h-4" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteCategory(cat)}
                                    disabled={deletingCategoryId === cat.id}
                                    className="p-1 text-gray-400 hover:text-red-600 transition-colors disabled:opacity-50"
                                    title="削除"
                                    aria-label={`${cat.name} を削除`}
                                  >
                                    {deletingCategoryId === cat.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                                  </button>
                                </div>
                              </div>
                            )
                          ))}
                        </div>
                      )}
                      <p className="text-gray-400 text-xs mt-4">
                        カテゴリを削除しても支出伺いは削除されません（カテゴリなしになります）。
                      </p>
                    </section>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // ===== ビュー: 収入一覧 / 収入登録・編集 / 収入報告書の詳細（AccountingIncome.tsx） =====
  if (view === 'incomeList') {
    return (
      <IncomeListView
        rootRef={scrollMemoryRef}
        organizationName={organizationName}
        incomes={incomeApi.incomes}
        loading={incomeApi.loading}
        onBack={() => window.history.back()}
        onAdd={openAddIncome}
        onOpen={openIncomeDetail}
      />
    );
  }
  if (view === 'addIncome' || (view === 'editIncome' && editingIncome && incomeEditForm)) {
    const isEditIncome = view === 'editIncome' && !!editingIncome && !!incomeEditForm;
    return (
      <IncomeFormView
        form={isEditIncome && incomeEditForm ? incomeEditForm : incomeForm}
        onChange={isEditIncome ? setIncomeEditForm : setIncomeForm}
        editTarget={isEditIncome ? editingIncome : null}
        creatorName={isEditIncome && editingIncome ? (editingIncome.created_by_name || '') : currentUserName}
        submitting={incomeSubmitting}
        onBack={() => window.history.back()}
        onSubmit={handleSubmitIncome}
      />
    );
  }
  if (view === 'incomeDetail' && selectedIncome) {
    return (
      <IncomeDetailView
        rootRef={scrollMemoryRef}
        report={selectedIncome}
        canManage={isAdmin || isAccountant}
        canEdit={canEditIncome(selectedIncome)}
        busy={incomeBusy}
        onBack={() => window.history.back()}
        onConfirm={() => handleConfirmIncome(selectedIncome)}
        onUnconfirm={() => handleUnconfirmIncome(selectedIncome)}
        onEdit={() => startEditIncome(selectedIncome)}
        onDelete={() => handleDeleteIncome(selectedIncome)}
        receiptsEnabled={receiptsEnabled}
        canIssueReceipt={canIssueReceipt(selectedIncome)}
        onIssueReceipt={(input) => handleIssueReceipt(selectedIncome, input)}
        onDownloadReceipt={downloadReceipt}
        onVoidReceipt={handleVoidReceipt}
      />
    );
  }

  // ===== ビュー: 支出伺い登録 / 支出伺いの編集（修正して再提出） =====
  // 編集は登録フォームと同じ画面・state を使う（編集対象は editingExpense）
  if (view === 'addExpense' || view === 'editExpense') {
    const approvedItems = budgetItems.filter(item => item.status === 'approved');
    const isEditMode = view === 'editExpense' && !!editingExpense;
    const editTarget = isEditMode ? editingExpense : null;
    const editTargetWasApproved = !!editTarget && (editTarget.status === 'settlement_pending' || editTarget.status === 'approved');
    // 編集対象自身の申請額が予算残高から引かれている（決算待ち等）なら、その予算項目の残高に足し戻して表示する
    // （サーバーの予算超過チェックも編集対象自身を除いて計算するので、それにそろえる）
    const addBackAmount = (budgetItemId: string) =>
      editTarget && editTarget.budget_item_id === budgetItemId && BUDGET_SPENT_EXPENSE_STATUSES.includes(editTarget.status)
        ? Number(editTarget.amount) || 0
        : 0;
    // 編集対象の支出項目が承認済み一覧に無い（削除申請中など）場合は、選択肢に「利用不可」として残して選び直してもらう
    const editTargetBudgetUnavailable = !!editTarget && !!editTarget.budget_item_id && !approvedItems.some(item => item.id === editTarget.budget_item_id);
    const editTargetBudgetName = editTarget
      ? (editTarget.budget_item_name || budgetItems.find(item => item.id === editTarget.budget_item_id)?.name || '（利用できない支出項目）')
      : '';

    return (
      <div key={isEditMode ? 'acc-editExpense' : 'acc-addExpense'} className="max-w-lg mx-auto animate-view-enter">
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <div className="flex items-center gap-3 mb-6">
            <button onClick={() => window.history.back()} className="p-2 hover:bg-gray-100 rounded-lg transition-colors">
              <ArrowLeft className="w-5 h-5 text-gray-600" />
            </button>
            <h2 className="text-gray-900 font-bold">{isEditMode ? '支出伺いの編集' : '支出伺い登録'}</h2>
          </div>

          <div className="space-y-4">
            {/* 編集時の注意: 再提出で承認待ちに戻る（承認済みなら承認・業務フローの進捗がリセットされる） */}
            {editTarget && (
              <div className="bg-blue-50 border border-blue-200 rounded-lg p-3">
                <p className="text-blue-700 text-sm">
                  修正して再提出すると承認待ちに戻り、会計担当の再承認が必要になります。
                  {editTargetWasApproved && '承認済みのため、承認と業務フロー（印刷〜受取）の進捗はリセットされます。買い出し記録・領収書はそのまま残ります。'}
                  {editTarget.status === 'rejected' && '却下された内容を修正して再提出できます。'}
                </p>
              </div>
            )}
            <div>
              <label className="block text-gray-700 mb-2">名目 <span className="text-red-500">*</span></label>
              <input
                type="text"
                value={expenseTitle}
                onChange={(e) => setExpenseTitle(e.target.value)}
                className="w-full px-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
                placeholder="例: ステージ装飾用品購入"
              />
            </div>
            <div>
              <label className="block text-gray-700 mb-2">支出項目 <span className="text-red-500">*</span></label>
              <select
                value={expenseBudgetItemId}
                onChange={(e) => setExpenseBudgetItemId(e.target.value)}
                className="w-full px-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none bg-white"
              >
                <option value="">選択してください</option>
                {approvedItems.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}（残高: {formatCurrency(item.remaining + addBackAmount(item.id))}）
                  </option>
                ))}
                {editTarget && editTargetBudgetUnavailable && (
                  <option value={editTarget.budget_item_id} disabled>
                    {`${editTargetBudgetName}（現在・利用不可）`}
                  </option>
                )}
              </select>
              {approvedItems.length === 0 && (
                <p className="text-orange-600 text-sm mt-1">承認済みの予算項目がありません</p>
              )}
              {editTarget && editTargetBudgetUnavailable && expenseBudgetItemId === editTarget.budget_item_id && (
                <p className="text-orange-600 text-sm mt-1">現在の支出項目は利用できません。別の支出項目を選んでください。</p>
              )}
            </div>

            {/* カテゴリ（ラベル・任意）。未登録なら管理者/会計担当にだけ登録場所を案内し、それ以外は欄ごと非表示。
                編集時は、カテゴリ一覧に無い現在のカテゴリ（一覧が古い・取得前など）も選択肢に残して、表示と送信内容をそろえる */}
            {categories.length > 0 || (isEditMode && expenseCategoryId) ? (
              <div>
                <label className="block text-gray-700 mb-2">カテゴリ（任意）</label>
                <select
                  value={expenseCategoryId}
                  onChange={(e) => setExpenseCategoryId(e.target.value)}
                  className="w-full px-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none bg-white"
                >
                  <option value="">カテゴリなし</option>
                  {categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>{cat.name}</option>
                  ))}
                  {expenseCategoryId && !categories.some(c => c.id === expenseCategoryId) && (
                    <option value={expenseCategoryId}>
                      {(editTarget && editTarget.category_id === expenseCategoryId && editTarget.category_name) || '（現在のカテゴリ）'}
                    </option>
                  )}
                </select>
                {(() => {
                  const listed = categories.find(c => c.id === expenseCategoryId);
                  const chip = listed
                    ? { name: listed.name, color: listed.color }
                    : (editTarget && editTarget.category_id === expenseCategoryId && editTarget.category_name)
                      ? { name: editTarget.category_name, color: editTarget.category_color || DEFAULT_CATEGORY_COLOR }
                      : null;
                  return chip ? (
                    <div className="mt-2">
                      <CategoryChip name={chip.name} color={chip.color} />
                    </div>
                  ) : null;
                })()}
              </div>
            ) : canManageCategories ? (
              <p className="text-gray-400 text-xs">カテゴリは会計管理画面の右上の設定（歯車）ボタンから登録できます</p>
            ) : null}

            {/* 支払方法 */}
            <div>
              <label className="block text-gray-700 mb-2">支払方法 <span className="text-red-500">*</span></label>
              <div className="flex gap-2">
                {([
                  { value: 'cash' as const, label: '現金引き出し' },
                  { value: 'transfer' as const, label: '振込' },
                  { value: 'remittance' as const, label: '送金' },
                ]).map((method) => (
                  <button
                    key={method.value}
                    type="button"
                    onClick={() => setExpensePaymentMethod(method.value)}
                    className={`flex-1 py-2 px-3 rounded-lg border-2 text-sm font-medium transition-colors ${
                      expensePaymentMethod === method.value
                        ? 'border-blue-500 bg-blue-50 text-blue-700'
                        : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300'
                    }`}
                  >
                    {method.label}
                  </button>
                ))}
              </div>
            </div>

            {/* 内訳テーブル */}
            <div>
              <label className="block text-gray-700 mb-2">内訳 <span className="text-red-500">*</span></label>
              <div className="border-2 border-gray-200 rounded-lg overflow-hidden">
                {/* テーブルヘッダー */}
                <div className="flex items-center bg-gray-50 border-b border-gray-200">
                  <div className="flex-1 min-w-0 px-3 py-2 text-gray-600 text-sm font-medium">購入品目</div>
                  <div className="flex-1 min-w-0 px-3 py-2 text-gray-600 text-sm font-medium text-right">単価</div>
                  <div className="flex-1 min-w-0 px-3 py-2 text-gray-600 text-sm font-medium text-right">個数</div>
                  <div className="flex-1 min-w-0 px-3 py-2 text-gray-600 text-sm font-medium text-right">金額</div>
                  <div className="w-10 flex-shrink-0"></div>
                </div>
                {/* テーブル行 */}
                {expenseItems.map((item, index) => (
                  <div key={index} className="border-b border-gray-100 last:border-b-0">
                  <div className="flex items-center">
                    <div className="flex-1 min-w-0 px-2 py-1.5">
                      <input
                        type="text"
                        value={item.name}
                        onChange={(e) => updateExpenseItem(index, 'name', e.target.value)}
                        className="w-full px-2 py-1.5 border border-gray-200 rounded focus:border-blue-500 focus:outline-none text-sm"
                        placeholder="品目名"
                      />
                    </div>
                    <div className="flex-1 min-w-0 px-2 py-1.5">
                      <input
                        type="number"
                        value={item.unitPrice}
                        onChange={(e) => updateExpenseItem(index, 'unitPrice', e.target.value)}
                        className="w-full px-2 py-1.5 border border-gray-200 rounded focus:border-blue-500 focus:outline-none text-sm text-right"
                        placeholder="0"
                        min="0"
                      />
                    </div>
                    <div className="flex-1 min-w-0 px-2 py-1.5">
                      <input
                        type="number"
                        value={item.quantity}
                        onChange={(e) => updateExpenseItem(index, 'quantity', e.target.value)}
                        className="w-full px-2 py-1.5 border border-gray-200 rounded focus:border-blue-500 focus:outline-none text-sm text-right"
                        placeholder="1"
                        min="1"
                      />
                    </div>
                    <div className="flex-1 min-w-0 px-2 py-1.5 text-sm text-right text-gray-700">
                      {formatCurrency(getItemAmount(item))}
                    </div>
                    <div className="w-10 flex-shrink-0 flex items-center justify-center">
                      <button
                        type="button"
                        onClick={() => removeExpenseItem(index)}
                        disabled={expenseItems.length <= 1}
                        className="p-1 text-gray-400 hover:text-red-500 disabled:opacity-30 disabled:hover:text-gray-400"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                  {/* 摘要 / 備考（購入品目〜金額の列の下に配置。Excelの各明細行の摘要・備考列へ転記される） */}
                  <div className="flex items-center" style={{ paddingBottom: 6 }}>
                    <div className="flex-1 min-w-0 px-2 flex items-center gap-2">
                      <span className="text-gray-500 text-xs flex-shrink-0">{itemNoteLabel}</span>
                      <input
                        type="text"
                        value={item.note}
                        onChange={(e) => updateExpenseItem(index, 'note', e.target.value)}
                        className="w-full px-2 py-1.5 border border-gray-200 rounded focus:border-blue-500 focus:outline-none text-sm"
                        placeholder={isKpalExcelFormat ? '例: 景品用（任意）' : '例: 装飾用（任意）'}
                      />
                    </div>
                    <div className="w-10 flex-shrink-0"></div>
                  </div>
                  </div>
                ))}
                {/* 行追加ボタン + 合計 */}
                <div className="flex items-center border-t border-gray-200">
                  <div className="flex-1 min-w-0 px-3 py-2">
                    <button
                      type="button"
                      onClick={addExpenseItem}
                      className="flex items-center gap-1 text-blue-600 hover:text-blue-700 text-sm"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      行を追加
                    </button>
                  </div>
                  <div className="flex-1 min-w-0"></div>
                  <div className="flex-1 min-w-0"></div>
                  <div className="flex-1 min-w-0 px-3 py-2 text-right font-bold text-gray-900">
                    {formatCurrency(expenseTotal)}
                  </div>
                  <div className="w-10 flex-shrink-0"></div>
                </div>
              </div>
            </div>

            <div className="bg-blue-50 border border-blue-200 rounded-lg p-3">
              <p className="text-blue-700 text-sm">
                {isEditMode
                  ? '再提出後、会計担当の再承認を経て予算残高に反映されます。'
                  : '提出後、会計担当の承認を経て予算残高に反映されます。'}
              </p>
            </div>

            {/* 編集画面では（万一編集対象が無くても）新規登録にはしない。handleUpdateExpense は編集対象が無ければ何もしない */}
            <button
              onClick={view === 'editExpense' ? handleUpdateExpense : handleCreateExpense}
              disabled={submitting || approvedItems.length === 0}
              className="w-full py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50"
            >
              {isEditMode
                ? (submitting ? '再提出中...' : '修正して再提出')
                : (submitting ? '提出中...' : '支出伺いを提出')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ===== ビュー: 予算項目詳細 =====
  if (view === 'budgetDetail' && selectedBudget) {
    // カテゴリ絞り込み。チップは「この予算項目の支出伺いに実際に付いているカテゴリ」だけ出す
    // （該当する支出伺いが無いカテゴリのチップは出さない。登録順は categories の並びに合わせ、
    //   一覧側にだけ残っているカテゴリ（取得前など）は末尾に加える）
    const usedCategoryIds = new Set(detailExpenses.map(e => e.category_id).filter((id): id is string => !!id));
    const filterCategories: { id: string; name: string; color: string }[] = categories
      .filter(c => usedCategoryIds.has(c.id))
      .map(c => ({ id: c.id, name: c.name, color: c.color }));
    for (const e of detailExpenses) {
      if (e.category_id && e.category_name && !filterCategories.some(c => c.id === e.category_id)) {
        filterCategories.push({ id: e.category_id, name: e.category_name, color: e.category_color || DEFAULT_CATEGORY_COLOR });
      }
    }
    // 「カテゴリなし」チップもカテゴリ無しの支出伺いがある時だけ。絞り込み行自体はカテゴリ付きの支出伺いが1件以上ある時だけ出す
    const hasUncategorizedExpense = detailExpenses.some(e => !e.category_id);
    const showCategoryFilter = filterCategories.length > 0;
    // 選択中のカテゴリに該当する支出伺いが無くなった（カテゴリ変更・削除など）場合は「すべて」として扱う
    const activeCategoryFilter =
      detailCategoryFilter === 'all' ? 'all'
      : detailCategoryFilter === 'none' ? (hasUncategorizedExpense ? 'none' : 'all')
      : filterCategories.some(c => c.id === detailCategoryFilter) ? detailCategoryFilter : 'all';
    const filteredDetailExpenses = detailExpenses.filter(e =>
      (activeCategoryFilter === 'all' ? true : activeCategoryFilter === 'none' ? !e.category_id : e.category_id === activeCategoryFilter)
      && matchesExpenseSearch(e, detailExpenseQuery)
    );
    // 絞り込み中の支出伺いの合計（見出し右側に表示）
    //   支出済: 予算項目の「支出済」と同じ数え方（承認後の支出伺いの申請額、決算済みは決算額。承認待ち/却下は含めない）
    //          → 「すべて」のときは上の予算サマリーの支出済と一致する
    //   残金:   各行に出している「現在の残金」（決算待ちは申請額−買い出し合計、決算承認待ち/決算済みは申請額−決算額）の合計
    const spentCountedStatuses: ExpenseRequest['status'][] = ['settlement_pending', 'settlement_review', 'settled', 'delete_requested'];
    const filteredSpentTotal = filteredDetailExpenses.reduce((sum, e) => {
      if (!spentCountedStatuses.includes(e.status)) return sum;
      if (e.status === 'settled' && e.settled_amount != null) return sum + Number(e.settled_amount);
      return sum + (Number(e.amount) || 0);
    }, 0);
    const filteredRemainingTotal = filteredDetailExpenses.reduce((sum, e) => sum + (expenseRemaining(e) ?? 0), 0);
    const showFilteredTotals = !detailLoading && filteredDetailExpenses.length > 0;
    // 「すべて」「カテゴリなし」チップの色（bg-gray-900 等は index.css に無いので inline）
    const plainChipStyle = (selected: boolean): React.CSSProperties =>
      selected
        ? { backgroundColor: '#111827', color: '#ffffff', borderColor: '#111827' }
        : { backgroundColor: '#ffffff', color: '#4b5563', borderColor: '#d1d5db' };
    return (
      <div ref={scrollMemoryRef} key="acc-budgetDetail" className="max-w-4xl mx-auto animate-view-enter">
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 mb-6">
          <div className="flex items-center gap-3 mb-4">
            <button onClick={() => window.history.back()} className="p-2 hover:bg-gray-100 rounded-lg transition-colors">
              <ArrowLeft className="w-5 h-5 text-gray-600" />
            </button>
            <div>
              <h2 className="text-gray-900 font-bold">{selectedBudget.name}</h2>
              {selectedBudget.description && (
                <p className="text-gray-500 text-sm">{selectedBudget.description}</p>
              )}
            </div>
          </div>

          {/* 予算サマリー */}
          <div className="grid grid-cols-3 gap-4 p-4 bg-gray-50 rounded-lg">
            <div className="text-center">
              <p className="text-gray-500 text-sm">予算額</p>
              <p className="text-gray-900 font-bold text-lg">{formatCurrency(selectedBudget.budget_amount)}</p>
            </div>
            <div className="text-center">
              <p className="text-gray-500 text-sm">支出済</p>
              <p className="text-gray-900 font-bold text-lg">{formatCurrency(selectedBudget.spent_amount)}</p>
            </div>
            <div className="text-center">
              <p className="text-gray-500 text-sm">残高</p>
              <p className={`font-bold text-lg ${selectedBudget.remaining < 0 ? 'text-red-600' : 'text-blue-600'}`}>
                {formatCurrency(selectedBudget.remaining)}
              </p>
            </div>
          </div>

        </div>

        {/* 支出伺い一覧 */}
        <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
          <div className="px-4 sm:px-6 py-4 border-b border-gray-200">
            <div className="flex items-start justify-between gap-3">
              <h3 className="text-gray-900 font-medium">支出伺い一覧</h3>
              {/* 絞り込み中（すべて／カテゴリ／カテゴリなし）の支出伺いの支出済・残金の合計 */}
              {showFilteredTotals && (
                <div className="text-right flex-shrink-0" aria-label={`絞り込み中の合計: 支出済 ${formatCurrency(filteredSpentTotal)} 残金 ${formatCurrency(filteredRemainingTotal)}`}>
                  <p className="text-gray-900 text-sm" style={{ fontWeight: 700, whiteSpace: 'nowrap' }}>
                    <span className="text-gray-500 text-xs" style={{ fontWeight: 400, marginRight: 4 }}>支出済</span>{formatCurrency(filteredSpentTotal)}
                  </p>
                  <p style={{ fontSize: '11px', fontWeight: 700, color: filteredRemainingTotal < 0 ? '#b91c1c' : '#15803d', whiteSpace: 'nowrap' }}>
                    残金 {formatCurrency(filteredRemainingTotal)}
                  </p>
                </div>
              )}
            </div>
            <div className="mt-3">
              <ExpenseSearchInput value={detailExpenseQuery} onChange={setDetailExpenseQuery} />
            </div>
            {/* カテゴリ絞り込みチップ（横スクロール） */}
            {showCategoryFilter && (
              <div className="flex items-center gap-2 overflow-x-auto mt-2 whitespace-nowrap" style={{ paddingTop: 4, paddingBottom: 4 }}>
                <button
                  type="button"
                  onClick={() => setDetailCategoryFilter('all')}
                  className="px-3 py-1 rounded-full text-xs border flex-shrink-0 transition-colors"
                  style={plainChipStyle(activeCategoryFilter === 'all')}
                  aria-pressed={activeCategoryFilter === 'all'}
                >
                  すべて
                </button>
                {filterCategories.map((cat) => {
                  const selected = activeCategoryFilter === cat.id;
                  const safe = isHexColor(cat.color) ? cat.color : DEFAULT_CATEGORY_COLOR;
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      onClick={() => setDetailCategoryFilter(cat.id)}
                      className="rounded flex-shrink-0 inline-flex"
                      style={{ padding: 0, border: 'none', background: 'transparent', boxShadow: selected ? `0 0 0 2px ${safe}` : 'none', opacity: selected || activeCategoryFilter === 'all' ? 1 : 0.6 }}
                      title={cat.name}
                      aria-pressed={selected}
                    >
                      <CategoryChip name={cat.name} color={cat.color} />
                    </button>
                  );
                })}
                {hasUncategorizedExpense && (
                  <button
                    type="button"
                    onClick={() => setDetailCategoryFilter('none')}
                    className="px-3 py-1 rounded-full text-xs border flex-shrink-0 transition-colors"
                    style={plainChipStyle(activeCategoryFilter === 'none')}
                    aria-pressed={activeCategoryFilter === 'none'}
                  >
                    カテゴリなし
                  </button>
                )}
              </div>
            )}
          </div>

          {detailLoading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
            </div>
          ) : detailExpenses.length === 0 ? (
            <div className="text-center py-12 text-gray-500">
              支出伺いはまだありません
            </div>
          ) : filteredDetailExpenses.length === 0 ? (
            <div className="text-center py-12 text-gray-500">
              この条件に合う支出伺いはありません
            </div>
          ) : (
            <div className="divide-y divide-gray-100">
              {filteredDetailExpenses.map((expense) => (
                <div
                  key={expense.id}
                  onClick={() => openExpenseDetail(expense)}
                  className="p-4 hover:bg-gray-50 cursor-pointer flex items-center justify-between"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-gray-900 font-medium truncate">{expense.title}</span>
                      {/* ステータスは業務フロー段階と統合した1つのバッジで表示 */}
                      {expenseStatusBadge(expense)}
                    </div>
                    <div className="flex items-center gap-2 flex-wrap text-gray-500 text-sm">
                      {(() => {
                        const cat = resolveCategory(expense);
                        return cat ? <CategoryChip name={cat.name} color={cat.color} /> : null;
                      })()}
                      <span>{expense.created_by_name} / {formatDate(expense.created_at)}</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 flex-shrink-0 ml-3">
                    <div className="text-right">
                      <span className="text-gray-900 font-medium">{formatCurrency(expense.amount)}</span>
                      {(() => {
                        // 現在の残金: 決算待ちは 予定額−買い出し合計、決算承認待ち/決算済みは 予定額−決算額（＝お釣り）
                        const remaining = expenseRemaining(expense);
                        if (remaining === null) return null;
                        return (
                          <p style={{ fontSize: '11px', fontWeight: 700, color: remaining < 0 ? '#b91c1c' : '#15803d', whiteSpace: 'nowrap' }}>
                            残金 {formatCurrency(remaining)}
                          </p>
                        );
                      })()}
                    </div>
                    <ChevronRight className="w-4 h-4 text-gray-400" />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  // ===== ビュー: 支出伺い詳細 =====
  if (view === 'expenseDetail' && selectedExpense) {
    // 途中決算: 買い出し記録の集計。領収書は買い出し回に紐づくもの(purchase_id有り)と支出伺い直下(無し)に分ける
    const expenseReceipts = (selectedExpense.receipts || []).filter(r => !r.purchase_id);
    const purchases = selectedExpense.purchases || [];
    const purchaseTotal = purchases.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    const purchaseRemaining = Number(selectedExpense.amount) - purchaseTotal;
    const canEditPurchase = (isAccountant || isAdmin || selectedExpense.created_by === currentUserId) && selectedExpense.status === 'settlement_pending';
    return (
      <div ref={scrollMemoryRef} key="acc-expenseDetail" className="max-w-lg mx-auto animate-view-enter">
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <div className="flex items-center gap-3 mb-6">
            <button
              onClick={() => window.history.back()}
              className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
            >
              <ArrowLeft className="w-5 h-5 text-gray-600" />
            </button>
            <h2 className="text-gray-900 font-bold">支出伺い詳細</h2>
            {detailLoading && (
              <Loader2 className="w-4 h-4 animate-spin text-blue-500 ml-auto" />
            )}
          </div>

          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-gray-900 font-bold text-lg">{selectedExpense.title}</h3>
              {expenseStatusBadge(selectedExpense)}
            </div>

            <div className="grid grid-cols-1 gap-3 p-4 bg-gray-50 rounded-lg">
              <div>
                <p className="text-gray-500 text-sm">支出項目</p>
                <p className="text-gray-900">{selectedExpense.budget_item_name || '—'}</p>
              </div>
              {/* カテゴリ（ラベル）。管理者・会計担当・申請者本人は変更できる */}
              <div>
                <p className="text-gray-500 text-sm">カテゴリ</p>
                {(() => {
                  const cat = resolveCategory(selectedExpense);
                  const canChangeCategory = (isAdmin || isAccountant || selectedExpense.created_by === currentUserId) && categories.length > 0;
                  const currentId = selectedExpense.category_id || '';
                  const currentInList = !currentId || categories.some(c => c.id === currentId);
                  return (
                    <div className="flex items-center gap-2 flex-wrap mt-1">
                      {cat ? <CategoryChip name={cat.name} color={cat.color} /> : <span className="text-gray-400 text-sm">カテゴリなし</span>}
                      {canChangeCategory && (
                        <select
                          value={currentId}
                          disabled={updatingExpenseCategory}
                          onChange={(e) => handleChangeExpenseCategory(selectedExpense.id, e.target.value || null)}
                          className="px-2 py-1 border border-gray-300 rounded-lg bg-white text-sm text-gray-700 disabled:opacity-50"
                          aria-label="カテゴリを変更"
                        >
                          <option value="">カテゴリなし</option>
                          {categories.map((c) => (
                            <option key={c.id} value={c.id}>{c.name}</option>
                          ))}
                          {/* 一覧に無いカテゴリが付いている場合（取得前など）は選択肢として残す */}
                          {!currentInList && <option value={currentId}>{cat?.name || '（不明なカテゴリ）'}</option>}
                        </select>
                      )}
                      {updatingExpenseCategory && <Loader2 className="w-4 h-4 animate-spin text-blue-500" />}
                    </div>
                  );
                })()}
              </div>
              {selectedExpense.payment_method && (
                <div>
                  <p className="text-gray-500 text-sm">支払方法</p>
                  <p className="text-gray-900">{paymentMethodLabels[selectedExpense.payment_method] || selectedExpense.payment_method}</p>
                </div>
              )}

              {/* 内訳テーブル */}
              <div>
                <p className="text-gray-500 text-sm mb-2">内訳</p>
                {(() => {
                  const parsedItems = parseExpenseItems(selectedExpense.items);
                  const hasAmounts = parsedItems.some(item => item.amount > 0);
                  const hasUnitPrice = parsedItems.some(item => item.unitPrice > 0);
                  return (
                    <div className="bg-white border border-gray-200 rounded-lg overflow-hidden divide-y divide-gray-100">
                      {parsedItems.map((item, i) => (
                        <div key={i} className="px-3 py-3.5">
                          <div className="text-gray-900 text-sm font-medium mb-1.5">{item.name}</div>
                          {item.note && (
                            <div className="text-gray-600 text-xs mb-1">
                              <span className="text-gray-400 mr-1">{itemNoteLabel}</span>{item.note}
                            </div>
                          )}
                          {hasAmounts && (
                            <div className="flex items-center gap-4">
                              {hasUnitPrice && item.unitPrice > 0 && (
                                <span className="text-sm text-gray-900">
                                  <span className="text-gray-400 text-xs mr-1">単価</span>{formatCurrency(item.unitPrice)}
                                </span>
                              )}
                              {hasUnitPrice && item.quantity > 0 && (
                                <span className="text-sm text-gray-900">
                                  <span className="text-gray-400 text-xs mr-1">個数</span>{item.quantity}
                                </span>
                              )}
                              <span className="text-sm text-gray-900 ml-auto font-medium">
                                <span className="text-gray-400 text-xs mr-1">金額</span>{formatCurrency(item.amount)}
                              </span>
                            </div>
                          )}
                        </div>
                      ))}
                      {hasAmounts && (
                        <div className="px-3 py-3.5 bg-gray-50 flex items-center justify-between">
                          <span className="text-gray-700 text-sm font-medium">合計</span>
                          <span className="text-gray-900 text-sm font-bold">{formatCurrency(selectedExpense.amount)}</span>
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>

              {!parseExpenseItems(selectedExpense.items).some(item => item.amount > 0) && (
                <div>
                  <p className="text-gray-500 text-sm">金額</p>
                  <p className="text-gray-900 font-bold text-xl">{formatCurrency(selectedExpense.amount)}</p>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <p className="text-gray-500 text-sm">申請者</p>
                  <p className="text-gray-900">{selectedExpense.created_by_name || '—'}</p>
                </div>
                <div>
                  <p className="text-gray-500 text-sm">申請日</p>
                  <p className="text-gray-900">{formatDate(selectedExpense.created_at)}</p>
                </div>
              </div>
              {/* 編集して再提出された場合は、最後に再提出した人と日付 */}
              {selectedExpense.resubmitted_at && (
                <p className="text-gray-500 text-sm">
                  再提出: {selectedExpense.resubmitted_by_name || '—'} / {formatDate(selectedExpense.resubmitted_at)}
                </p>
              )}
              {selectedExpense.approved_by_name && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <p className="text-gray-500 text-sm">{selectedExpense.status === 'rejected' ? '却下者' : '承認者'}</p>
                    <p className="text-gray-900">{selectedExpense.approved_by_name}</p>
                  </div>
                  {selectedExpense.approved_at && (
                    <div>
                      <p className="text-gray-500 text-sm">{selectedExpense.status === 'rejected' ? '却下日' : '承認日'}</p>
                      <p className="text-gray-900">{formatDate(selectedExpense.approved_at)}</p>
                    </div>
                  )}
                </div>
              )}

              {/* 決算情報表示（決算済み・決算承認待ちの場合） */}
              {(selectedExpense.status === 'settled' || selectedExpense.status === 'settlement_review') && (
                <div className="border-t border-gray-200 pt-3 mt-1">
                  <div className="flex items-center justify-between mb-2">
                    <p className="text-gray-500 text-sm font-medium">
                      {selectedExpense.status === 'settlement_review' ? '決算報告内容（承認待ち）' : '決算情報'}
                    </p>
                    {selectedExpense.status === 'settled' && (selectedExpense.purchases || []).length === 0 && (isAccountant || isAdmin || selectedExpense.created_by === currentUserId) && !showChangeAmountEdit && (
                      <button
                        onClick={() => {
                          setEditChangeAmount(String(selectedExpense.change_amount || 0));
                          setShowChangeAmountEdit(true);
                        }}
                        className="text-blue-600 text-xs hover:text-blue-700"
                      >
                        お釣りを修正
                      </button>
                    )}
                  </div>
                  {showChangeAmountEdit ? (
                    <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 space-y-3">
                      <div>
                        <p className="text-gray-700 text-sm font-medium mb-1">お釣り</p>
                        <div className="flex items-center gap-2">
                          <span className="text-gray-500">¥</span>
                          <input
                            type="number"
                            value={editChangeAmount}
                            onChange={(e) => setEditChangeAmount(e.target.value)}
                            className="flex-1 px-3 py-2 border border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none text-sm"
                            placeholder="0"
                            min="0"
                          />
                        </div>
                      </div>
                      <div className="flex gap-2">
                        <button
                          onClick={handleUpdateChangeAmount}
                          disabled={updatingChangeAmount}
                          className="flex-1 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 transition-colors text-sm font-medium disabled:opacity-50"
                        >
                          {updatingChangeAmount ? '更新中...' : '更新'}
                        </button>
                        <button
                          onClick={() => setShowChangeAmountEdit(false)}
                          className="flex-1 py-2 bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300 transition-colors text-sm"
                        >
                          キャンセル
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="grid grid-cols-2 gap-3">
                        {selectedExpense.change_amount != null && selectedExpense.change_amount > 0 && (
                          <div>
                            <p className="text-gray-500 text-sm">お釣り</p>
                            <p className="text-gray-900">{formatCurrency(selectedExpense.change_amount)}</p>
                          </div>
                        )}
                        {selectedExpense.settled_amount != null && (
                          <div>
                            <p className="text-gray-500 text-sm">決算額</p>
                            <p className="text-gray-900 font-bold">{formatCurrency(selectedExpense.settled_amount)}</p>
                          </div>
                        )}
                      </div>
                      <div className="grid grid-cols-2 gap-3 mt-2">
                        {selectedExpense.settled_by_name && (
                          <div>
                            <p className="text-gray-500 text-sm">決算者</p>
                            <p className="text-gray-900">{selectedExpense.settled_by_name}</p>
                          </div>
                        )}
                        {selectedExpense.settled_at && (
                          <div>
                            <p className="text-gray-500 text-sm">{selectedExpense.status === 'settlement_review' ? '決算報告日' : '決算日'}</p>
                            <p className="text-gray-900">{formatDate(selectedExpense.settled_at)}</p>
                          </div>
                        )}
                      </div>
                      {selectedExpense.status === 'settled' && selectedExpense.settlement_approved_by_name && (
                        <div className="grid grid-cols-2 gap-3 mt-2">
                          <div>
                            <p className="text-gray-500 text-sm">承認者</p>
                            <p className="text-gray-900">{selectedExpense.settlement_approved_by_name}</p>
                          </div>
                          {selectedExpense.settlement_approved_at && (
                            <div>
                              <p className="text-gray-500 text-sm">承認日</p>
                              <p className="text-gray-900">{formatDate(selectedExpense.settlement_approved_at)}</p>
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

            </div>

            {/* 業務フロー（大学への提出〜入金〜決算報告）: 印刷待ち→押印待ち→押印済み→提出済み→受取済み（買い出し中）→（決算終了・決算承認）→決算報告提出済み。
                ここで設定した段階が支出伺いのステータスとして表示される。最終段階「決算報告提出済み」は決算承認後（決算済み）にだけ設定できる */}
            {selectedExpense.status !== 'rejected' && selectedExpense.status !== 'delete_requested' && (() => {
              const isSettled = selectedExpense.status === 'settled';
              const isAfterBuying = isSettled || selectedExpense.status === 'settlement_review';
              const storedIdx = workflowStageIndex(selectedExpense.workflow_stage);
              // 決算終了後は買い出しまでの段階（1〜5）をすべて完了扱いにする（旧データで段階が未設定でも同じ）
              const curIdx = isAfterBuying ? Math.max(storedIdx, REPORT_SUBMITTED_INDEX - 1) : storedIdx;
              const canEditWorkflow = isAccountant || isAdmin;
              // 「現在」の表示: 決算承認待ち／決算済み（報告書 未提出）は status から出す
              const currentLabel = storedIdx === REPORT_SUBMITTED_INDEX ? WORKFLOW_STAGES[REPORT_SUBMITTED_INDEX].label
                : selectedExpense.status === 'settlement_review' ? '決算承認待ち'
                : isSettled ? '決算済み（決算報告書 未提出）'
                : workflowStageLabel(selectedExpense.workflow_stage);
              return (
              <div className="rounded-xl p-4" style={{ border: '1px solid #e5e7eb' }}>
                <div className="mb-3">
                  <p className="text-gray-700 font-bold" style={{ fontSize: '13px' }}>業務フロー（大学への提出〜入金〜決算報告）</p>
                  <p style={{ fontSize: '11px', fontWeight: 700, marginTop: '2px', color: (selectedExpense.workflow_stage || isAfterBuying) ? 'var(--color-blue-700)' : '#9ca3af' }}>現在: {currentLabel}</p>
                </div>
                <div className="space-y-2">
                  {WORKFLOW_STAGES.map((s, i) => {
                    const isReportStep = i === REPORT_SUBMITTED_INDEX;
                    const reached = curIdx >= i;
                    const current = curIdx === i;
                    // 買い出しまでの段階は決算終了前だけ、決算報告提出済みは決算済みの時だけ変更できる
                    const editable = canEditWorkflow && (isReportStep ? isSettled : !isAfterBuying);
                    const locked = isReportStep && !isSettled;
                    const rowStyle = { padding: '8px 10px', border: current ? '1px solid var(--color-blue-500)' : '1px solid #e5e7eb', backgroundColor: current ? 'var(--color-blue-50)' : '#ffffff' } as const;
                    const inner = (
                      <>
                        <div className="flex items-center justify-center" style={{ width: '24px', height: '24px', borderRadius: '9999px', flexShrink: 0, backgroundColor: reached ? 'var(--color-blue-500)' : '#e5e7eb', color: reached ? '#ffffff' : '#9ca3af', fontSize: '11px', fontWeight: 700 }}>{i + 1}</div>
                        <span className="flex-1 text-left min-w-0" style={{ fontSize: '13px', fontWeight: current ? 700 : 500, color: reached ? '#1f2937' : '#9ca3af' }}>
                          {s.label}
                          {locked && <span className="block" style={{ fontSize: '10px', fontWeight: 400, color: '#9ca3af' }}>決算承認後（決算済み）に設定できます</span>}
                        </span>
                        {current ? (
                          <span style={{ fontSize: '10px', color: 'var(--color-blue-700)', fontWeight: 700 }}>現在</span>
                        ) : reached ? (
                          <CheckCircle2 className="w-4 h-4" style={{ color: 'var(--color-blue-500)' }} />
                        ) : null}
                      </>
                    );
                    return editable ? (
                      <button
                        key={s.key}
                        onClick={() => handleWorkflowStage(selectedExpense.id, current ? (i > 0 ? WORKFLOW_STAGES[i - 1].key : null) : s.key)}
                        disabled={workflowUpdating}
                        className="w-full flex items-center gap-2 rounded-lg disabled:opacity-50"
                        style={rowStyle}
                      >
                        {inner}
                      </button>
                    ) : (
                      <div key={s.key} className="w-full flex items-center gap-2 rounded-lg" style={rowStyle}>
                        {inner}
                      </div>
                    );
                  })}
                </div>
                {canEditWorkflow && (
                  <p className="text-gray-400 mt-2" style={{ fontSize: '10px' }}>会計・管理者のみ変更可。段階をタップで設定／現在の段階を再タップで取り消し。「決算報告提出済み」は決算承認後に設定できます。</p>
                )}
                {selectedExpense.workflow_stage && selectedExpense.workflow_updated_by_name && selectedExpense.workflow_updated_at && (
                  <p className="text-gray-400 mt-1" style={{ fontSize: '10px' }}>最終更新: {selectedExpense.workflow_updated_by_name} / {formatDate(selectedExpense.workflow_updated_at)}</p>
                )}
              </div>
              );
            })()}

            {/* 途中決算（買い出し記録）: 決算待ちの間、複数回の買い出しを記録して残金を把握する */}
            {(selectedExpense.status === 'settlement_pending' || purchases.length > 0) && (
              <div className="rounded-xl p-4" style={{ border: '1px solid #e5e7eb' }}>
                <p className="text-gray-700 font-bold mb-1" style={{ fontSize: '13px' }}>買い出し記録（途中決算）</p>
                <p className="text-gray-400 mb-3" style={{ fontSize: '10px' }}>買い出しごとに使った金額・購入場所・領収書を記録してください。すべて記録し終えたら「決算終了」を押すと、残金がお釣りとして決算承認待ちになります。</p>
                {/* 予定額 / 使用済み / 残金 */}
                <div className="flex gap-2 mb-3">
                  <div className="flex-1" style={{ backgroundColor: '#f9fafb', borderRadius: '8px', padding: '8px' }}>
                    <p className="text-gray-500" style={{ fontSize: '10px' }}>予定額</p>
                    <p className="text-gray-900 font-bold" style={{ fontSize: '14px' }}>{formatCurrency(selectedExpense.amount)}</p>
                  </div>
                  <div className="flex-1" style={{ backgroundColor: 'var(--color-blue-50)', borderRadius: '8px', padding: '8px' }}>
                    <p style={{ fontSize: '10px', color: 'var(--color-blue-700)' }}>使用済み</p>
                    <p className="font-bold" style={{ fontSize: '14px', color: 'var(--color-blue-700)' }}>{formatCurrency(purchaseTotal)}</p>
                  </div>
                  <div className="flex-1" style={{ backgroundColor: purchaseRemaining < 0 ? '#fef2f2' : '#f0fdf4', borderRadius: '8px', padding: '8px' }}>
                    <p style={{ fontSize: '10px', color: purchaseRemaining < 0 ? '#b91c1c' : '#15803d' }}>残金</p>
                    <p className="font-bold" style={{ fontSize: '14px', color: purchaseRemaining < 0 ? '#b91c1c' : '#15803d' }}>{formatCurrency(purchaseRemaining)}</p>
                  </div>
                </div>
                {/* 登録済み買い出し記録への領収書追加用の隠しinput（追加先は purchaseReceiptTargetRef で指定） */}
                <input
                  ref={purchaseReceiptFileRef}
                  type="file"
                  accept="image/*"
                  multiple
                  className="hidden"
                  onChange={e => {
                    const files = Array.from(e.target.files || []) as File[];
                    const target = purchaseReceiptTargetRef.current;
                    e.target.value = '';
                    if (target && files.length > 0) handleAddPurchaseReceipts(target, files);
                  }}
                />
                <input
                  ref={purchaseReceiptCameraRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                  onChange={e => {
                    const files = Array.from(e.target.files || []) as File[];
                    const target = purchaseReceiptTargetRef.current;
                    e.target.value = '';
                    if (target && files.length > 0) handleAddPurchaseReceipts(target, files);
                  }}
                />
                {/* 買い出し回リスト */}
                {purchases.length > 0 ? (
                  <div className="space-y-2 mb-3">
                    {purchases.map((p, i) => {
                      const pReceipts = (selectedExpense.receipts || []).filter(r => r.purchase_id === p.id);
                      return (
                        <div key={p.id} className="rounded-lg" style={{ border: '1px solid #e5e7eb', padding: '10px' }}>
                          <div className="flex items-center justify-between">
                            <div>
                              <span className="text-gray-500" style={{ fontSize: '12px' }}>{i + 1}回目</span>
                              <span className="text-gray-900 font-bold" style={{ fontSize: '15px', marginLeft: '8px' }}>{formatCurrency(p.amount)}</span>
                            </div>
                            {canEditPurchase && (
                              <button onClick={() => handleDeletePurchase(p.id)} disabled={deletingPurchaseId === p.id} className="text-gray-400 hover:text-red-500" style={{ padding: '2px' }} title="削除">
                                {deletingPurchaseId === p.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <X className="w-4 h-4" />}
                              </button>
                            )}
                          </div>
                          {p.note && <p className="text-gray-600 mt-1" style={{ fontSize: '12px' }}><span className="text-gray-400" style={{ marginRight: '4px' }}>購入場所</span>{p.note}</p>}
                          {p.memo && <p className="text-gray-600 mt-1" style={{ fontSize: '12px', whiteSpace: 'pre-wrap' }}><span className="text-gray-400" style={{ marginRight: '4px' }}>備考</span>{p.memo}</p>}
                          <p className="text-gray-400 mt-1" style={{ fontSize: '10px' }}>{p.created_by_name || '—'} / {formatDate(p.created_at)}</p>
                          {(() => {
                            const editable = canEditPurchaseReceipts(p, selectedExpense);
                            const busy = purchaseReceiptBusyId === p.id;
                            return (
                              <>
                                {pReceipts.length > 0 && (
                                  <div className="flex gap-2 mt-2" style={{ flexWrap: 'wrap' }}>
                                    {pReceipts.map(r => (
                                      <div key={r.id} style={{ position: 'relative', width: '56px', height: '56px' }}>
                                        <a href={r.url || '#'} target="_blank" rel="noopener noreferrer" style={{ display: 'block', width: '56px', height: '56px', borderRadius: '6px', overflow: 'hidden', border: '1px solid #e5e7eb' }}>
                                          {r.url ? (
                                            <img src={r.url} alt={r.file_name} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                                          ) : (
                                            <div className="flex items-center justify-center" style={{ width: '100%', height: '100%', background: '#f3f4f6' }}><Receipt className="w-4 h-4 text-gray-400" /></div>
                                          )}
                                        </a>
                                        {editable && (
                                          <button
                                            type="button"
                                            onClick={() => handleDeletePurchaseReceipt(p.id, r.id)}
                                            disabled={busy}
                                            title="この領収書を削除"
                                            className="flex items-center justify-center disabled:opacity-50"
                                            style={{ position: 'absolute', top: '-6px', right: '-6px', width: '20px', height: '20px', borderRadius: '9999px', backgroundColor: '#ef4444', color: '#ffffff', border: '2px solid #ffffff' }}
                                          >
                                            <X className="w-3 h-3" />
                                          </button>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )}
                                {editable && (
                                  <div className="flex gap-2 mt-2">
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => { purchaseReceiptTargetRef.current = p.id; purchaseReceiptFileRef.current?.click(); }}
                                      className="flex-1 py-1.5 bg-white border border-blue-300 text-blue-700 rounded-lg hover:bg-blue-50 transition-colors flex items-center justify-center gap-1 disabled:opacity-50"
                                      style={{ fontSize: '12px' }}
                                    >
                                      {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ImagePlus className="w-3.5 h-3.5" />}領収書を追加
                                    </button>
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => { purchaseReceiptTargetRef.current = p.id; purchaseReceiptCameraRef.current?.click(); }}
                                      className="flex-1 py-1.5 bg-white border border-blue-300 text-blue-700 rounded-lg hover:bg-blue-50 transition-colors flex items-center justify-center gap-1 disabled:opacity-50"
                                      style={{ fontSize: '12px' }}
                                    >
                                      <Camera className="w-3.5 h-3.5" />カメラ
                                    </button>
                                  </div>
                                )}
                              </>
                            );
                          })()}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-gray-400 mb-3" style={{ fontSize: '12px' }}>まだ買い出しの記録はありません。</p>
                )}
                {/* 追加フォーム（会計・管理者・作成者、決算待ちのみ） */}
                {canEditPurchase && (
                  showPurchaseForm ? (
                    <div className="rounded-lg" style={{ border: '1px solid var(--color-blue-200)', backgroundColor: 'var(--color-blue-50)', padding: '12px' }}>
                      <div className="flex items-center justify-between mb-2">
                        <p className="font-bold" style={{ fontSize: '13px', color: 'var(--color-blue-700)' }}>買い出しを追加</p>
                        <button onClick={() => { setShowPurchaseForm(false); setPurchaseAmount(''); setPurchaseNote(''); setPurchaseMemo(''); setPurchaseFiles([]); }} className="text-gray-400 hover:text-gray-600"><X className="w-4 h-4" /></button>
                      </div>
                      <label className="block text-gray-700" style={{ fontSize: '12px', marginBottom: '4px' }}>使った金額</label>
                      <div className="flex items-center gap-2 mb-2">
                        <span className="text-gray-500">¥</span>
                        <input type="number" inputMode="numeric" value={purchaseAmount} onChange={e => setPurchaseAmount(e.target.value)} placeholder="0" min="0" className="flex-1 px-3 py-2 border border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none text-sm" />
                      </div>
                      <label className="block text-gray-700" style={{ fontSize: '12px', marginBottom: '4px' }}>購入場所 <span className="text-red-500">*</span></label>
                      <input type="text" value={purchaseNote} onChange={e => setPurchaseNote(e.target.value)} placeholder="例: ○○スーパー 高崎店" className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none text-sm mb-2" />
                      <label className="block text-gray-700" style={{ fontSize: '12px', marginBottom: '4px' }}>備考（任意）</label>
                      <input type="text" value={purchaseMemo} onChange={e => setPurchaseMemo(e.target.value)} placeholder="例: 飲み物は別会計、ポイント利用あり" className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none text-sm mb-2" />
                      <label className="block text-gray-700" style={{ fontSize: '12px', marginBottom: '4px' }}>領収書（任意・複数可）</label>
                      <div className="flex gap-2 mb-2">
                        <button type="button" onClick={() => purchaseFileRef.current?.click()} className="flex-1 py-2 bg-white border border-blue-300 text-blue-700 rounded-lg hover:bg-blue-50 transition-colors text-sm flex items-center justify-center gap-1"><ImagePlus className="w-4 h-4" />ライブラリ</button>
                        <button type="button" onClick={() => purchaseCameraRef.current?.click()} className="flex-1 py-2 bg-white border border-blue-300 text-blue-700 rounded-lg hover:bg-blue-50 transition-colors text-sm flex items-center justify-center gap-1"><Camera className="w-4 h-4" />カメラ</button>
                        {/* FileList は value='' でクリアされるため、先に配列へコピーしてから state に入れる（遅延評価だと空になる） */}
                        <input ref={purchaseFileRef} type="file" accept="image/*" multiple onChange={e => { const files = Array.from(e.target.files || []) as File[]; if (files.length > 0) setPurchaseFiles(prev => [...prev, ...files]); e.target.value = ''; }} className="hidden" />
                        <input ref={purchaseCameraRef} type="file" accept="image/*" capture="environment" onChange={e => { const files = Array.from(e.target.files || []) as File[]; if (files.length > 0) setPurchaseFiles(prev => [...prev, ...files]); e.target.value = ''; }} className="hidden" />
                      </div>
                      {purchaseFiles.length > 0 && (
                        <p className="text-gray-600 mb-2" style={{ fontSize: '11px' }}>選択中の領収書: {purchaseFiles.length}件</p>
                      )}
                      <button onClick={handleAddPurchase} disabled={addingPurchase} className="w-full py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 transition-colors text-sm font-medium disabled:opacity-50 flex items-center justify-center gap-2">
                        {addingPurchase ? <><Loader2 className="w-4 h-4 animate-spin" />記録中...</> : '買い出しを記録'}
                      </button>
                    </div>
                  ) : (
                    <button onClick={() => setShowPurchaseForm(true)} className="w-full py-2 bg-white border-2 border-blue-300 text-blue-700 rounded-lg hover:bg-blue-50 transition-colors text-sm font-medium flex items-center justify-center gap-2"><Plus className="w-4 h-4" />買い出しを追加</button>
                  )
                )}
              </div>
            )}

            {/* 決算承認後（決算済み）に決算報告書を出力（KPAL: KPAL決算報告書 / それ以外: 藤龍祭決算報告書）
                買い出し記録が 1 枚 (20 件) を超える場合は、ボタンの直上に何枚に分かれるかを案内する */}
            {selectedExpense.status === 'settled' && (
              <div className="space-y-2">
                <ExcelPagesNotice
                  docLabel="決算報告書"
                  rowLabel="買い出し記録"
                  rowCount={Math.max(1, purchases.length)}
                  rowsPerPage={KPAL_SETTLEMENT_ITEMS_PER_PAGE}
                />
                <button
                  onClick={() => handleExportSettlementExcel(selectedExpense)}
                  className="w-full py-3 text-white rounded-lg transition-all font-medium flex items-center justify-center gap-2"
                  style={{ background: 'linear-gradient(to right, #10b981, #0d9488)' }}
                >
                  <Download className="w-4 h-4" />
                  決算報告書を出力
                </button>
              </div>
            )}

            {/* エクセル出力ボタン（明細が 1 枚に収まらない場合は、ボタンの直上に何枚に分かれるかを案内する） */}
            {/* エクセル出力は支出伺いが承認された後のみ可能（承認待ちは無効表示、却下・未承認の削除待ちは非表示） */}
            {(() => {
              const excelAvailable =
                ['settlement_pending', 'settlement_review', 'settled'].includes(selectedExpense.status) ||
                (selectedExpense.status === 'delete_requested' && !!selectedExpense.approved_at);
              if (excelAvailable) {
                return (
                  <div className="space-y-2">
                    <ExcelPagesNotice
                      docLabel={isKpalExcelFormat ? '予算案報告書' : '支出伺票'}
                      rowLabel="内訳"
                      rowCount={parseExpenseItems(selectedExpense.items).length}
                      rowsPerPage={isKpalExcelFormat ? KPAL_ITEMS_PER_PAGE : ITEMS_PER_EXCEL_PAGE}
                    />
                    <button
                      onClick={() => handleExportExcel(selectedExpense)}
                      className="w-full py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all font-medium flex items-center justify-center gap-2"
                    >
                      <Download className="w-4 h-4" />
                      エクセルで出力
                    </button>
                  </div>
                );
              }
              if (selectedExpense.status === 'pending') {
                return (
                  <button
                    disabled
                    className="w-full py-3 rounded-lg font-medium flex items-center justify-center gap-2"
                    style={{ backgroundColor: '#e5e7eb', color: '#9ca3af', cursor: 'not-allowed' }}
                    title="支出伺いが承認されるとエクセルで出力できます"
                  >
                    <Download className="w-4 h-4" />
                    エクセル出力は承認後に可能です
                  </button>
                );
              }
              return null;
            })()}

            {/* 会計担当・管理者の承認/却下ボタン（自分が出した支出伺いは別の人が承認する） */}
            {(isAccountant || isAdmin) && selectedExpense.status === 'pending' && isOwnBlocked(selectedExpense.created_by) && (
              <div className="bg-gray-50 border border-gray-200 rounded-lg p-3 text-gray-700 text-sm flex items-center gap-2">
                <Clock className="w-4 h-4 flex-shrink-0" />
                自分が出した支出伺いは、あなた以外の管理者または会計担当が承認します。
              </div>
            )}
            {(isAccountant || isAdmin) && selectedExpense.status === 'pending' && !isOwnBlocked(selectedExpense.created_by) && (
              <div className="flex gap-3">
                <button
                  onClick={() => handleExpenseAction(selectedExpense.id, 'approve')}
                  className="flex-1 py-3 bg-green-500 text-white rounded-lg hover:bg-green-600 transition-colors font-medium"
                >
                  承認する
                </button>
                <button
                  onClick={() => handleExpenseAction(selectedExpense.id, 'reject')}
                  className="flex-1 py-3 bg-red-500 text-white rounded-lg hover:bg-red-600 transition-colors font-medium"
                >
                  却下する
                </button>
              </div>
            )}

            {/* 決算待ち → 決算終了ボタン（管理者・会計・作成者）: 買い出し記録の登録を締め切り、決算承認待ちへ */}
            {(isAccountant || isAdmin || selectedExpense.created_by === currentUserId) && selectedExpense.status === 'settlement_pending' && !showSettlementForm && (
              <button
                onClick={() => setShowSettlementForm(true)}
                className="w-full py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all font-medium flex items-center justify-center gap-2"
              >
                <CheckCircle2 className="w-4 h-4" />
                決算終了
              </button>
            )}

            {/* 領収書（表示のみ）: 買い出し記録・決算で登録された領収書をまとめて表示。追加は買い出し記録/決算から行う。承認取り消しの1つ上に配置 */}
            {selectedExpense.receipts && selectedExpense.receipts.length > 0 && (
              <div className="space-y-2">
                <button
                  onClick={() => setShowReceipts(!showReceipts)}
                  className="w-full py-3 bg-white border-2 border-gray-200 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors font-medium flex items-center justify-center gap-2"
                >
                  <Receipt className="w-4 h-4" />
                  領収書（{selectedExpense.receipts.length}件）
                  <ChevronRight className={`w-4 h-4 transition-transform ${showReceipts ? 'rotate-90' : ''}`} />
                </button>
                {showReceipts && (
                  <div className="grid grid-cols-2 gap-2">
                    {selectedExpense.receipts.map((receipt) => (
                      <div key={receipt.id} className="border border-gray-200 rounded-lg overflow-hidden">
                        <a href={receipt.url || '#'} target="_blank" rel="noopener noreferrer" className="block hover:border-blue-300 transition-colors">
                          {receipt.url ? (
                            <img src={receipt.url} alt={receipt.file_name} className="w-full h-32 object-cover" />
                          ) : (
                            <div className="w-full h-32 bg-gray-100 flex items-center justify-center"><Receipt className="w-8 h-8 text-gray-400" /></div>
                          )}
                          <div className="p-1.5"><p className="text-xs text-gray-500 truncate">{receipt.file_name}</p></div>
                        </a>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* 承認を取り消す（会計・管理者）: 承認済み（決算前）の支出伺いを承認待ちに戻す */}
            {(isAccountant || isAdmin) && selectedExpense.status === 'settlement_pending' && !showSettlementForm && (
              <button
                onClick={() => handleCancelApproval(selectedExpense.id)}
                className="w-full py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors text-sm flex items-center justify-center gap-2"
              >
                <RotateCcw className="w-4 h-4" />
                承認を取り消す
              </button>
            )}

            {/* 決算終了の確認パネル: 買い出し記録の合計から決算額・お釣りを自動算出して表示 */}
            {(isAccountant || isAdmin || selectedExpense.created_by === currentUserId) && selectedExpense.status === 'settlement_pending' && showSettlementForm && (() => {
              const settleChange = Math.max(0, purchaseRemaining);
              const settleAmount = purchaseTotal;
              const noPurchases = purchases.length === 0;
              return (
                <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 space-y-4">
                  <div className="flex items-center justify-between">
                    <h4 className="text-blue-900 font-bold text-sm">決算終了の確認</h4>
                    <button onClick={() => setShowSettlementForm(false)} className="text-gray-400 hover:text-gray-600">
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                  <p className="text-blue-800" style={{ fontSize: '12px' }}>
                    領収書とお釣り（買い出し記録）の登録を終了し、決算承認待ちにします。以下の内容で別の管理者または会計担当に承認を依頼します。
                  </p>

                  {noPurchases ? (
                    <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-amber-800" style={{ fontSize: '12px' }}>
                      買い出し記録がありません。先に「買い出しを追加」から使った金額と領収書を記録してから決算終了してください。
                    </div>
                  ) : (
                    <div className="bg-white border border-blue-100 rounded-lg divide-y divide-gray-100">
                      <div className="flex items-center justify-between px-3 py-2">
                        <span className="text-gray-500 text-sm">予定額</span>
                        <span className="text-gray-900 text-sm">{formatCurrency(selectedExpense.amount)}</span>
                      </div>
                      <div className="flex items-center justify-between px-3 py-2">
                        <span className="text-gray-500 text-sm">使った金額（買い出し {purchases.length}回）</span>
                        <span className="text-gray-900 text-sm">{formatCurrency(purchaseTotal)}</span>
                      </div>
                      <div className="flex items-center justify-between px-3 py-2">
                        <span className="text-gray-700 text-sm font-medium">決算額</span>
                        <span className="text-gray-900 text-sm font-bold">{formatCurrency(settleAmount)}</span>
                      </div>
                      <div className="flex items-center justify-between px-3 py-2">
                        <span className="text-gray-700 text-sm font-medium">お釣り（残金）</span>
                        <span className="text-sm font-bold" style={{ color: purchaseRemaining < 0 ? '#b91c1c' : '#15803d' }}>{formatCurrency(settleChange)}</span>
                      </div>
                      {purchaseRemaining < 0 && (
                        <p className="px-3 py-2 text-red-700" style={{ fontSize: '11px' }}>
                          使った金額が予定額を {formatCurrency(-purchaseRemaining)} 超えています。お釣りは0円として記録されます。
                        </p>
                      )}
                    </div>
                  )}

                  <button
                    onClick={() => handleSettle(selectedExpense.id)}
                    disabled={settling || noPurchases}
                    className="w-full py-3 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors font-medium disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                    {settling ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                    {settling ? '処理中...' : '決算を終了して承認待ちにする'}
                  </button>
                </div>
              );
            })()}

            {/* 決算承認待ち → 承認/却下（決算報告をした本人以外の管理者・会計） */}
            {(isAccountant || isAdmin) && selectedExpense.status === 'settlement_review' && (
              (isOwnBlocked(selectedExpense.settled_by) || isOwnBlocked(selectedExpense.created_by)) ? (
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-amber-800 text-sm flex items-center gap-2">
                  <Clock className="w-4 h-4 flex-shrink-0" />
                  {selectedExpense.settled_by === currentUserId
                    ? '決算報告を提出しました。あなた以外の管理者または会計担当の承認をお待ちください。'
                    : '自分が出した支出伺いの決算は、あなた以外の管理者または会計担当が承認します。'}
                </div>
              ) : (
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 space-y-3">
                  <p className="text-amber-900 font-bold text-sm">この決算報告を承認しますか？</p>
                  <p className="text-amber-700 text-xs">承認すると決算済みとして反映されます。取り消すと「買い出し中」に戻り、買い出し記録を修正してもう一度「決算終了」を行う必要があります。</p>
                  <div className="flex gap-3">
                    <button
                      onClick={() => handleSettlementReview(selectedExpense.id, 'approve')}
                      disabled={settling}
                      className="flex-1 py-3 bg-green-500 text-white rounded-lg hover:bg-green-600 transition-colors font-medium disabled:opacity-50 flex items-center justify-center gap-2"
                    >
                      {settling ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                      承認する
                    </button>
                    <button
                      onClick={() => handleSettlementReview(selectedExpense.id, 'reject')}
                      disabled={settling}
                      className="flex-1 py-3 bg-red-500 text-white rounded-lg hover:bg-red-600 transition-colors font-medium disabled:opacity-50 flex items-center justify-center gap-2"
                    >
                      <XCircle className="w-4 h-4" />
                      取り消す
                    </button>
                  </div>
                </div>
              )
            )}

            {/* 右下の小さな操作（会計・管理者）: 編集して再提出（あまり使わないので目立たないアイコン）・削除申請。
                編集は承認待ち・却下・決算待ちのときだけ（決算承認待ち・決算済み・削除申請中は出さない） */}
            {(isAccountant || isAdmin) && (canEditExpense(selectedExpense) || ['pending', 'settlement_pending', 'settled'].includes(selectedExpense.status)) && (
              <div className="flex justify-end items-center gap-2 mt-2">
                {canEditExpense(selectedExpense) && (
                  <button
                    onClick={() => startEditExpense(selectedExpense)}
                    className="p-1 text-gray-400 hover:text-blue-600 transition-colors"
                    title="編集して再提出"
                    aria-label="編集して再提出"
                  >
                    <Pencil className="w-4 h-4" />
                  </button>
                )}
                {['pending', 'settlement_pending', 'settled'].includes(selectedExpense.status) && (
                  <button
                    onClick={() => handleRequestDelete(selectedExpense.id)}
                    className="p-1 text-red-400 hover:text-red-600 transition-colors"
                    title="削除申請"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
              </div>
            )}

            {/* 削除待ち表示（非管理者向け） */}
            {selectedExpense.status === 'delete_requested' && !isAdmin && (
              <div className="bg-orange-50 border border-orange-200 rounded-lg p-3">
                <p className="text-orange-700 text-sm">
                  削除申請中です。管理者の承認をお待ちください。
                </p>
              </div>
            )}

            {/* 管理者の削除承認/却下ボタン */}
            {isAdmin && selectedExpense.status === 'delete_requested' && (
              <div className="space-y-2">
                <div className="bg-orange-50 border border-orange-200 rounded-lg p-3">
                  <p className="text-orange-700 text-sm font-medium">
                    この支出伺いの削除が申請されています。承認すると支出済み金額から差し引かれます。
                  </p>
                </div>
                {isOwnDeleteBlocked(selectedExpense.delete_requested_by) && (
                  <p className="text-gray-600 text-xs">自分が出した削除申請は、別の管理者が承認します。</p>
                )}
                <div className="flex gap-3">
                  {!isOwnDeleteBlocked(selectedExpense.delete_requested_by) && (
                    <button
                      onClick={() => handleDeleteAction(selectedExpense.id, 'approve-delete')}
                      className="flex-1 py-3 bg-red-500 text-white rounded-lg hover:bg-red-600 transition-colors font-medium"
                    >
                      削除を承認
                    </button>
                  )}
                  <button
                    onClick={() => handleDeleteAction(selectedExpense.id, 'reject-delete')}
                    className="flex-1 py-3 bg-gray-500 text-white rounded-lg hover:bg-gray-600 transition-colors font-medium"
                  >
                    削除を却下
                  </button>
                </div>
              </div>
            )}

            {/* 却下された支出伺い → 削除（作成者・会計・管理者） */}
            {selectedExpense.status === 'rejected' && (selectedExpense.created_by === currentUserId || isAccountant || isAdmin) && (
              <button
                onClick={() => handleDeleteRejectedExpense(selectedExpense.id)}
                className="w-full py-3 bg-red-500 text-white rounded-lg hover:bg-red-600 transition-colors font-medium flex items-center justify-center gap-2"
              >
                <Trash2 className="w-4 h-4" />
                この支出伺いを削除
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return null;
}
