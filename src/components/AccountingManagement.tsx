import React, { useState, useEffect, useRef } from 'react';
import { ArrowLeft, Plus, Loader2, Wallet, CheckCircle2, XCircle, Clock, ChevronRight, FileText, Trash2, Download, Camera, ImagePlus, X, Receipt, RotateCcw, AlertTriangle, Settings, Tag, Pencil, HandCoins, ChevronLeft, MoreHorizontal, Check } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { fetchSWR, getCached, updateCachedData } from '../utils/dataCache';
import { authedFetch } from '../utils/authedFetch';
import { compressImages, RECEIPT_OPTIONS } from '../utils/imageCompress';
import { useScrollMemory } from '../hooks/useScrollMemory';
import { usePcLayout } from '../hooks/usePcLayout';
import { PcPageHead, pcWide } from './PcPageHead';
import { PcMenuButton } from './PcMenuButton';
import { createPortal } from 'react-dom';
import { withExplicitFiscalYear, PastYearNote, type FiscalYearState } from './FiscalYear';
import { isPastYearOperationAllowed } from '../utils/fiscalYearRules';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import {
  useIncomeReports, createIncomeForm, incomeFormFromReport, buildIncomePayload, methodLabel,
  IncomeListView, IncomeFormView, IncomeDetailView, ReceiptNumberSettings,
  type IncomeReport, type IncomeFormState, type IncomeReceipt, type ReceiptIssueInput,
} from './AccountingIncome';
import { matchesExpenseSearch } from '../utils/expenseSearch';
import { ExpenseSearchInput } from './ExpenseSearchInput';
import { ExpenseNumberDialog } from './ExpenseNumberDialog';
import { formatExpenseNumber } from '../utils/expenseNumber';
import { downloadSponsorshipReceiptPdf } from '../utils/sponsorshipReceiptPdf';
import { saveFile, savedMessage } from '../utils/saveFile';
import { kwToast } from '../utils/kwToast';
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
  // 予算項目の年度（一覧・詳細 API が付与。古いサーバーでは無い）
  budget_item_fiscal_year?: number | null;
  title: string;
  // 団体・年度ごとの番号（登録時に自動で付き、会計担当・管理者が直せる。重なってもよい。migration 061）
  request_number?: number | null;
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
// 振込で支払うときは、大学の経理課が振り込むときの手数料（固定額）を内訳の1行として自動で付ける
const TRANSFER_FEE_NAME = '振込手数料';
const TRANSFER_FEE_AMOUNT = 770;
const isTransferFeeRow = (item: { name: string }) => item.name.trim() === TRANSFER_FEE_NAME;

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
  /** 一覧の上部に置く、ほかのタブと共通の部品(団体名の切り替え、更新、通知) */
  headerLeft?: React.ReactNode;
  headerRight?: React.ReactNode;
  /** 一覧以外の画面を開いているかを親へ知らせる(下のメニューバーを隠すため) */
  onModalOpenChange?: (open: boolean) => void;
  /** 年度（過去の年度を見ているときは見るだけにする。支出伺いは決算まで進められる） */
  fiscal?: FiscalYearState | null;
  onOpenFiscalYear?: () => void;
  initialExpenseId?: string | null;
  onInitialExpenseHandled?: () => void;
  /** 通知から開く予算項目・収入報告 */
  initialBudgetId?: string | null;
  onInitialBudgetHandled?: () => void;
  initialIncomeId?: string | null;
  onInitialIncomeHandled?: () => void;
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

// 新デザインの画面の外枠と、ラベル: 値 の1行
const accRoot: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };
// 画面下に張り付く操作バー
// 上のバーはスクロールしても上に残す(ほかのタブと同じ)
const accTop: React.CSSProperties = { position: 'sticky', top: 0, zIndex: 3, background: 'var(--kw-bg)', boxShadow: '0 -80px 0 0 var(--kw-bg)' };
const accBar: React.CSSProperties = { position: 'sticky', bottom: 0, background: 'linear-gradient(to top, var(--kw-bg) 70%, transparent)', paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))', zIndex: 2 };
// PCの表の件名の前に小さく出す番号（「No.12」。番号が無ければ何も出さない）
const expenseNumberPrefix = (expense: { request_number?: number | null }) => {
  const label = formatExpenseNumber(expense.request_number);
  return label ? <span className="kw-num" style={{ color: 'var(--kw-sub)', fontWeight: 600, marginRight: 8 }}>{label}</span> : null;
};

const accKv = (label: string, value: React.ReactNode) => (
  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, fontSize: 15 }}>
    <span style={{ color: 'var(--kw-sub)', flex: 'none' }}>{label}</span>
    <b className="kw-num" style={{ fontWeight: 600, textAlign: 'right', minWidth: 0, overflowWrap: 'anywhere' }}>{value}</b>
  </div>
);

// カテゴリのラベル表示（支出伺い一覧・詳細・設定共通）。色はカテゴリごとなのでインライン style で指定する
function CategoryChip({ name, color, className = '' }: { name: string; color: string; className?: string }) {
  const safe = isHexColor(color) ? color : DEFAULT_CATEGORY_COLOR;
  return (
    <span
      className={className}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, height: 24, padding: '0 10px', borderRadius: 999, fontSize: 12, fontWeight: 700, backgroundColor: `${safe}1F`, color: '#2B303A', maxWidth: '100%', minWidth: 0 }}
      title={name}
    >
      <span style={{ width: 8, height: 8, borderRadius: '50%', backgroundColor: safe, flex: 'none' }} />
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
    </span>
  );
}

// カテゴリ色の選択UI: プリセット12色の丸ボタン ＋ 末尾にカスタム色（<input type="color">）
// <input type="color"> の値は常に小文字 #rrggbb。サーバー側で大文字に正規化されるのでそのまま送ってよい
function CategoryColorPicker({ value, onChange }: { value: string; onChange: (color: string) => void }) {
  const current = isHexColor(value) ? value : DEFAULT_CATEGORY_COLOR;
  const isPreset = CATEGORY_COLOR_PRESETS.some(c => c.toLowerCase() === current.toLowerCase());
  const ring = '0 0 0 3px #fff, 0 0 0 5px #15171C';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: 5 }}>
      {CATEGORY_COLOR_PRESETS.map((c) => {
        const selected = c.toLowerCase() === current.toLowerCase();
        return (
          <button
            key={c}
            type="button"
            onClick={() => onChange(c)}
            style={{ width: 28, height: 28, borderRadius: '50%', flex: 'none', padding: 0, border: 0, cursor: 'pointer', boxShadow: selected ? ring : 'none' }}
            title={c}
            aria-label={`色 ${c}`}
            aria-pressed={selected}
          >
            <span style={{ display: 'block', width: 28, height: 28, borderRadius: '50%', backgroundColor: c }} />
          </button>
        );
      })}
      {/* カスタム色: 丸いボタンの上に透明な color input を重ねる */}
      <label
        style={{ width: 28, height: 28, borderRadius: '50%', flex: 'none', position: 'relative', overflow: 'hidden', cursor: 'pointer', boxShadow: !isPreset ? ring : 'none', background: !isPreset ? current : 'conic-gradient(#EF4444, #F59E0B, #22C55E, #06B6D4, #6366F1, #EC4899, #EF4444)' }}
        title="カスタム色"
      >
        <input
          type="color"
          value={current.toLowerCase()}
          onChange={(e) => onChange(e.target.value)}
          style={{ position: 'absolute', inset: 0, opacity: 0, width: '100%', height: '100%', cursor: 'pointer' }}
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
    <div className="kw-note" style={{ alignItems: 'flex-start' }}>
      <AlertTriangle style={{ flex: 'none', marginTop: 2 }} />
      <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <b style={{ fontSize: 14 }}>{docLabel}は全{pages}枚に分かれます</b>
        <span style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{breakdown}</span>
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
  headerLeft,
  headerRight,
  onModalOpenChange,
  fiscal,
  onOpenFiscalYear,
  initialExpenseId,
  onInitialExpenseHandled,
  initialBudgetId,
  onInitialBudgetHandled,
  initialIncomeId,
  onInitialIncomeHandled,
}: AccountingManagementProps) {
  const [view, setView] = useState<ViewType>('list');
  // 幅 1024px 以上では一覧を表で出す(中身のデータと操作はスマホと同じ)
  const isPc = usePcLayout();
  // 過去の年度を見ているか（一覧の取得先に年度を付け、登録や編集の入口を出さない）
  const readOnlyYear = !!fiscal?.isPast;
  // 一覧から別の画面へ移っている間は、ほかのタブと同じように下のメニューバーを隠してもらう
  useEffect(() => {
    onModalOpenChange?.(view !== 'list');
  }, [view]);
  useEffect(() => () => onModalOpenChange?.(false), []);
  // 予算項目: キャッシュから初期値を同期取得。取得先（＝キャッシュのキー）には今の年度でも年度を数字で付け、
  // 年度が切り替わった前後で前の年度の一覧が「今の年度」として出ないようにする
  const budgetItemsCacheUrl = withExplicitFiscalYear(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/accounting/${organizationId}/budget-items`, fiscal);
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
  // PCの会計は最初から全部の支出伺いを右に出すので、検索していなくても一覧を取る
  const wantAllExpenses = searchingExpenses || isPc;

  const [loading, setLoading] = useState(initialBudgetItems.length === 0);
  const [submitting, setSubmitting] = useState(false);

  // 予算項目登録フォーム（設定モーダル内の「予算項目登録」ページで使う）
  const [budgetForm, setBudgetForm] = useState({ name: '', description: '', budgetAmount: '' });

  // 会計設定モーダル（会計管理ヘッダー右上の歯車ボタン）: カテゴリ管理と予算項目登録
  // 'home' = 設定トップ（予算項目登録ボタン＋カテゴリ管理）、'addBudget' = 予算項目登録フォーム
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [settingsPage, setSettingsPage] = useState<'home' | 'addBudget' | 'categories'>('home');
  // 新デザイン: 予算項目の操作（承認・却下・削除申請など）の窓
  const [budgetSheet, setBudgetSheet] = useState<BudgetItem | null>(null);
  const budgetSheetModal = useAnimatedModal(!!budgetSheet, () => setBudgetSheet(null));
  // 新デザイン: 支出伺い詳細の「…」の操作
  const [expenseMenu, setExpenseMenu] = useState(false);
  const expenseMenuModal = useAnimatedModal(expenseMenu, () => setExpenseMenu(false));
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
  // 支出伺いの番号を直す窓
  const [showExpenseNumberDialog, setShowExpenseNumberDialog] = useState(false);
  const [savingExpenseNumber, setSavingExpenseNumber] = useState(false);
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
  // 支出伺いの編集で選べる予算項目。元の予算項目と年度が違う年度を見ているとき（通知から過去の年度の支出伺いを
  // 開いた場合など）は、元の年度の予算項目を取り直してそこから選ぶ。null = 見ている年度の一覧（budgetItems）を使う
  const [editBudgetPool, setEditBudgetPool] = useState<{ year: number; items: BudgetItem[]; status: 'loading' | 'ready' | 'error' } | null>(null);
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
  const settleModal = useAnimatedModal(showSettlementForm, () => setShowSettlementForm(false));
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
  const canManageCategories = (isAdmin || isAccountant) && !readOnlyYear;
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
  const incomeApi = useIncomeReports(apiBase, withExplicitFiscalYear(`${apiBase}/incomes`, fiscal));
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
        budgetItemsCacheUrl,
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
    if (view !== 'list' || !wantAllExpenses) return;
    let cancelled = false;
    const controller = new AbortController();
    setSearchData(null);
    setSearchError(false);
    (async () => {
      try {
        const response = await authedFetch(withExplicitFiscalYear(`${apiBase}/expenses`, fiscal), { signal: controller.signal });
        if (!response.ok) throw new Error('Expenses search failed');
        const result = await response.json();
        if (!Array.isArray(result.expenses)) throw new Error('Invalid expenses');
        if (!cancelled) setSearchData({ scope: searchScope, expenses: result.expenses });
      } catch {
        if (!cancelled) setSearchError(true);
      }
    })();
    return () => { cancelled = true; controller.abort(); };
  }, [apiBase, searchScope, view, wantAllExpenses, searchRetry]);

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
    setEditBudgetPool(null);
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

  // 通知からの支出伺い詳細遷移。
  // 一覧の読み込みを待たずに、すぐ詳細の画面へ移る (中身は届くまで「読み込み中」)。
  // 以前は一覧の読み込み → 詳細の取得の順に待ってから移っていたため、通知を押してから1秒ほどかかっていた
  const [openingExpenseId, setOpeningExpenseIdState] = useState<string | null>(null);
  const openingExpenseIdRef = useRef<string | null>(null);
  const setOpeningExpenseId = (id: string | null) => { openingExpenseIdRef.current = id; setOpeningExpenseIdState(id); };
  useEffect(() => {
    if (!initialExpenseId) return;
    const id = initialExpenseId;
    onInitialExpenseHandled?.();
    const known = searchData?.expenses.find(e => e.id === id) || detailExpenses.find(e => e.id === id);
    if (known) { openExpenseDetail(known); return; }
    setSelectedExpense(null);
    setShowSettlementForm(false);
    setShowReceipts(false);
    setOpeningExpenseId(id);
    // 通知から開いた詳細も履歴に積む（積まないと、戻るで会計画面の外まで戻ってしまう）
    pushAccViewState('expenseDetail');
    setView('expenseDetail');
    (async () => {
      let ok = false;
      try {
        const response = await authedFetch(`${apiBase}/expenses/${id}`);
        if (response.ok) {
          const result = await response.json();
          if (result.expense) {
            ok = true;
            if (openingExpenseIdRef.current === id) {
              setSelectedExpense(result.expense);
              setOpeningExpenseId(null);
            }
          }
        }
      } catch (error) {
        console.error('Fetch initial expense error:', error);
      }
      if (!ok && openingExpenseIdRef.current === id) {
        setOpeningExpenseId(null);
        kwToast('この支出伺いは開けませんでした（削除された可能性があります）', 'error', 4000);
        goBackFromView('expenseDetail', 'list');
      }
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialExpenseId]);
  // 読み込み中に戻ったら、届いた詳細は出さない
  useEffect(() => {
    if (view !== 'expenseDetail' && openingExpenseId) setOpeningExpenseId(null);
  }, [view, openingExpenseId]);

  // 通知からの予算項目: 一覧 (端末の控え) にあればすぐ開く。無ければ読み込み終わりを待つ
  useEffect(() => {
    if (!initialBudgetId) return;
    const item = budgetItems.find(b => b.id === initialBudgetId);
    if (item) { openBudgetDetail(item); onInitialBudgetHandled?.(); return; }
    if (!loading) onInitialBudgetHandled?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialBudgetId, budgetItems, loading]);

  // 通知からの収入報告: 一覧 (端末の控え) にあればすぐ開く。無ければ読み込み終わりを待つ
  useEffect(() => {
    if (!initialIncomeId) return;
    const report = incomeApi.incomes.find(r => r.id === initialIncomeId);
    if (report) { openIncomeDetail(report); onInitialIncomeHandled?.(); return; }
    if (!incomeApi.loading) { openIncomeList(); onInitialIncomeHandled?.(); }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialIncomeId, incomeApi.incomes, incomeApi.loading]);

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

  // 支出伺いの番号の変更（管理者・会計担当）。ほかの伺いと同じ番号にもできる
  const handleChangeExpenseNumber = async (expenseId: string, requestNumber: number) => {
    setSavingExpenseNumber(true);
    try {
      const response = await authedFetch(`${apiBase}/expenses/${expenseId}/number`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestNumber }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        alert(result.error || '番号の変更に失敗しました');
        return;
      }
      const next = typeof result.expense?.request_number === 'number' ? result.expense.request_number : requestNumber;
      const apply = (e: ExpenseRequest) => (e.id === expenseId ? { ...e, request_number: next } : e);
      setSelectedExpense(prev => (prev ? apply(prev) : prev));
      setDetailExpenses(prev => prev.map(apply));
      setSearchData(prev => (prev ? { ...prev, expenses: prev.expenses.map(apply) } : prev));
      setShowExpenseNumberDialog(false);
    } catch (error) {
      console.error('Change expense number error:', error);
      alert('番号の変更に失敗しました');
    } finally {
      setSavingExpenseNumber(false);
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

  // 編集対象の支出伺いと同じ年度の予算項目を取得する（見ている年度と違う場合だけ）
  const loadEditBudgetPool = async (year: number) => {
    try {
      const res = await authedFetch(`${apiBase}/budget-items?fiscalYear=${year}`);
      const result = await res.json().catch(() => null);
      if (!res.ok || !Array.isArray(result?.items)) throw new Error('budget items unavailable');
      setEditBudgetPool(prev => (prev && prev.year === year ? { year, items: result.items, status: 'ready' } : prev));
    } catch (error) {
      console.error('Fetch budget items for edit error:', error);
      setEditBudgetPool(prev => (prev && prev.year === year ? { ...prev, status: 'error' } : prev));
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
    // 予算項目は、元の予算項目と同じ年度のものだけ選べる（サーバーも別の年度への付け替えを 409 で止める）
    const targetYear = typeof expense.budget_item_fiscal_year === 'number' ? expense.budget_item_fiscal_year : null;
    const shownYear = fiscal?.available ? fiscal.viewYear : null;
    if (targetYear !== null && targetYear !== shownYear) {
      setEditBudgetPool({ year: targetYear, items: [], status: 'loading' });
      loadEditBudgetPool(targetYear);
    } else {
      setEditBudgetPool(null);
    }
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
    // 承認済みでない支出項目（削除申請中など）のままなら、確認ダイアログの前に知らせる（サーバーも 400 を返す）。
    // 元の支出伺いと別の年度を見ているときは、元の年度の予算項目（editBudgetPool）から選んだものだけ通す
    if (editBudgetPool && editBudgetPool.status !== 'ready') {
      alert(editBudgetPool.status === 'loading'
        ? '予算項目を読み込み中です。少し待ってからもう一度お試しください。'
        : `${editBudgetPool.year}年度の予算項目を取得できませんでした。画面を開き直してください。`);
      return;
    }
    const selectableBudgetItems = editBudgetPool ? editBudgetPool.items : budgetItems;
    if (!selectableBudgetItems.some(item => item.id === payload.budgetItemId && item.status === 'approved')) {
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
    const rejectMessage = selectedExpense?.payment_method === 'transfer'
      ? 'この決算を取り消しますか？取り消すと決算前に戻り、領収書を確かめてもう一度「決算終了」を行う必要があります。'
      : 'この決算を取り消しますか？取り消すと「買い出し中」に戻り、買い出し記録を修正してもう一度「決算終了」を行う必要があります。';
    if (action === 'reject' && !window.confirm(rejectMessage)) {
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
      // 送る前に端末の中で縮める (領収書は文字が読める 2000px まで)。開くたびの読み込みが速くなる
      const picked = await compressImages(Array.from(e.target.files), RECEIPT_OPTIONS);
      for (const file of picked) {
        formData.append('receipts', file, file.name);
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
      for (const file of await compressImages(purchaseFiles, RECEIPT_OPTIONS)) formData.append('receipts', file, file.name);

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
      for (const file of await compressImages(files, RECEIPT_OPTIONS)) formData.append('receipts', file, file.name);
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

  // replace: PCで詳細を開いたまま別の支出伺いに切り替えるとき(履歴は積まない)
  const openExpenseDetail = async (expense: ExpenseRequest, replace = false) => {
    // 1) まずは既存データで即座に詳細画面へ遷移（フリーズ感を避ける）
    setSelectedExpense(expense);
    setShowSettlementForm(false);
    setShowReceipts(false);
    if (!replace) pushAccViewState('expenseDetail');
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
      // 振込は買い出しがなく、決算額は予定額そのものなので、決算前の残金は出さない
      const hasPurchases = (e.purchase_total != null && Number(e.purchase_total) > 0) || (e.purchases || []).length > 0;
      if (e.payment_method === 'transfer' && !hasPurchases) return null;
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
        return <span className="kw-pill is-info">決算待ち</span>;
      case 'settlement_review':
        return <span className="kw-pill is-wait">決算承認待ち</span>;
      case 'settled':
        return <span className="kw-pill is-ok">決算済み</span>;
      case 'approved':
        return <span className="kw-pill is-ok">承認済</span>;
      case 'rejected':
        return <span className="kw-pill is-ng">却下</span>;
      case 'delete_requested':
        return <span className="kw-pill is-ng">削除待ち</span>;
      default:
        return <span className="kw-pill is-wait">承認待ち</span>;
    }
  };

  // 支出伺いの統一ステータス表示（一覧・詳細ヘッダー共通）。
  // 承認後は業務フロー段階をそのままステータスとして扱う:
  //   印刷待ち → 押印待ち → 押印済み → 提出済み → 買い出し中（受取済み）
  // その後「決算終了」で 決算承認待ち → 決算済み。承認前は 承認待ち / 却下 / 削除待ち。
  const expenseStatusBadge = (expense: ExpenseRequest) => {
    // 決算済みで決算報告書を提出済みなら、業務フローの最終段階をステータスとして表示する
    if (expense.status === 'settled' && expense.workflow_stage === 'report_submitted') {
      return <span className="kw-pill is-ok">決算報告提出済み</span>;
    }
    // 編集して再提出された承認待ちは、承認者が分かるよう「（再提出）」を付ける（色は通常の承認待ちと同じ）
    if (expense.status === 'pending' && expense.resubmitted_at) {
      return <span className="kw-pill is-wait">承認待ち（再提出）</span>;
    }
    if (expense.status !== 'settlement_pending') return statusBadge(expense.status);
    if (expense.workflow_stage === 'received') {
      // 振込は経理課が支払うので買い出しはなく、領収書を登録して決算する
      return <span className="kw-pill is-ok">{expense.payment_method === 'transfer' ? '領収書待ち' : '買い出し中'}</span>;
    }
    // 段階未設定（旧データ）はフローの先頭「印刷待ち」として扱う
    const label = workflowStageIndex(expense.workflow_stage) >= 0 ? WORKFLOW_STAGES[workflowStageIndex(expense.workflow_stage)].label : '印刷待ち';
    return <span className="kw-pill is-info">{label}</span>;
  };

  // 予算項目の支出伺い件数バッジ
  const budgetItemBadges = (item: BudgetItem) => {
    if (item.status !== 'approved') return statusBadge(item.status);
    const pending = item.pending_count || 0;
    const settlementPending = item.settlement_pending_count || 0;
    const settlementReview = item.settlement_review_count || 0;
    if (pending === 0 && settlementPending === 0 && settlementReview === 0) return null;
    return (
      <>
        {pending > 0 && <span className="kw-pill is-wait">承認待ち {pending}</span>}
        {settlementPending > 0 && <span className="kw-pill is-info">決算待ち {settlementPending}</span>}
        {settlementReview > 0 && <span className="kw-pill is-wait">決算承認待ち {settlementReview}</span>}
      </>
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

  // 支払方法の切り替え: 振込にしたら振込手数料の行を最後に足し、ほかの方法に戻したらその行を外す。
  // 行は普通の内訳と同じなので、金額の修正や削除もできる（振込先が複数あるときは手で行を足す）
  const changeExpensePaymentMethod = (method: 'cash' | 'transfer' | 'remittance') => {
    if (method === expensePaymentMethod) return;
    setExpensePaymentMethod(method);
    if (method === 'transfer') {
      if (!expenseItems.some(isTransferFeeRow)) {
        setExpenseItems([...expenseItems, { name: TRANSFER_FEE_NAME, unitPrice: String(TRANSFER_FEE_AMOUNT), quantity: '1', note: '' }]);
      }
    } else if (expensePaymentMethod === 'transfer') {
      const rest = expenseItems.filter(item => !isTransferFeeRow(item));
      setExpenseItems(rest.length > 0 ? rest : [{ name: '', unitPrice: '', quantity: '1', note: '' }]);
    }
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
      const dateStamp = `${expenseDate.getFullYear()}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
      const saved = await saveFile(blob, isKpalExcelFormat
        ? `${organizationName}予算案報告書_${expense.title}_${dateStamp}.xlsx`
        : `支出伺い票_${expense.title}_${dateStamp}.xlsx`);
      const savedMsg = savedMessage(saved);
      if (savedMsg) kwToast(savedMsg);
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
        : [expense.payment_method === 'transfer'
          ? { store: '振込', amount: settledAmount, note: '' }
          : { store: '', amount: settledAmount, note: '買い出し記録なし' }];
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
      const dateStamp = `${reportDate.getFullYear()}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
      const saved = await saveFile(blob, `${settlementReportTitle}_${expense.title}_${dateStamp}.xlsx`);
      const savedMsg = savedMessage(saved);
      if (savedMsg) kwToast(savedMsg);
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
  // 予算項目の窓と会計設定の窓。スマホは一覧の画面で、PCは会計の1画面のどこからでも開く
    const sheetItem = budgetSheet ? (budgetItems.find(b => b.id === budgetSheet.id) || budgetSheet) : null;
    const canAct = isAccountant || isAdmin;
    // 過去の年度では、年度をまたいで途中のまま残った予算項目だけ進められる
    // （承認待ちの承認・却下、却下済みの削除申請、削除申請中の削除承認・却下。サーバーの年度の判定と同じ）
    const budgetActionAllowed = (item: BudgetItem, action: 'approve' | 'reject' | 'request-delete' | 'approve-delete' | 'reject-delete') =>
      !readOnlyYear || isPastYearOperationAllowed('budget_items', 'POST', action, item.status);
    const budgetHasMenu = (item: BudgetItem) => item.status !== 'pending' && (
      (canAct && (item.status === 'approved' || item.status === 'rejected') && budgetActionAllowed(item, 'request-delete'))
      || (isAdmin && item.status === 'delete_requested' && budgetActionAllowed(item, 'reject-delete'))
      || (canAct && !readOnlyYear)
    );
  const renderListModals = () => (
    <>
        {/* 予算項目の操作（承認・却下・削除申請・削除承認） */}
        {budgetSheetModal.render && sheetItem && createPortal(
          <div className={`kw${budgetSheetModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
            <button className="kw-scrim" aria-label="閉じる" onClick={budgetSheetModal.requestClose} />
            <div className="kw-sheet" style={{ gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
              <span className="kw-grab" />
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start' }}>
                  {sheetItem.status !== 'approved' && statusBadge(sheetItem.status)}
                  <h2 style={{ overflowWrap: 'anywhere' }}>{sheetItem.name}</h2>
                </div>
                <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={budgetSheetModal.requestClose}><X /></button>
              </div>
              <div className="kw-card" style={{ background: 'var(--kw-soft)', gap: 12 }}>
                {accKv('予算額', formatCurrency(sheetItem.budget_amount))}
                {sheetItem.status === 'approved' && accKv('支出済', formatCurrency(sheetItem.spent_amount))}
                {sheetItem.status === 'approved' && accKv('残高', formatCurrency(sheetItem.remaining))}
                {sheetItem.created_by_name && accKv('登録者', sheetItem.created_by_name)}
                {sheetItem.status === 'delete_requested' && sheetItem.delete_requested_by_name && accKv('削除申請', sheetItem.delete_requested_by_name)}
              </div>
              {sheetItem.description && <p style={{ fontSize: 15, lineHeight: 1.8, whiteSpace: 'pre-wrap', padding: '0 4px' }}>{sheetItem.description}</p>}

              {canAct && sheetItem.status === 'pending' && budgetActionAllowed(sheetItem, 'approve') && isOwnBlocked(sheetItem.created_by) && (
                <p className="kw-sub" style={{ padding: '0 4px' }}>他の担当者の承認待ち</p>
              )}
              {canAct && sheetItem.status === 'pending' && budgetActionAllowed(sheetItem, 'approve') && !isOwnBlocked(sheetItem.created_by) && (
                <div style={{ display: 'flex', gap: 10 }}>
                  <button className="kw-btn is-secondary" style={{ flex: 1 }} onClick={() => { setBudgetSheet(null); handleBudgetAction(sheetItem.id, 'reject'); }}>却下</button>
                  <button className="kw-btn is-primary" style={{ flex: 1 }} onClick={() => { setBudgetSheet(null); handleBudgetAction(sheetItem.id, 'approve'); }}>承認</button>
                </div>
              )}
              {canAct && (sheetItem.status === 'approved' || sheetItem.status === 'rejected') && budgetActionAllowed(sheetItem, 'request-delete') && (
                <button className="kw-btn is-danger" onClick={() => { setBudgetSheet(null); handleBudgetRequestDelete(sheetItem.id); }}>
                  <Trash2 />削除申請
                </button>
              )}
              {isAdmin && sheetItem.status === 'delete_requested' && budgetActionAllowed(sheetItem, 'reject-delete') && (
                <div style={{ display: 'flex', gap: 10 }}>
                  <button className="kw-btn is-secondary" style={{ flex: 1 }} onClick={() => { setBudgetSheet(null); handleBudgetDeleteAction(sheetItem.id, 'reject-delete'); }}>却下</button>
                  {!isOwnDeleteBlocked(sheetItem.delete_requested_by) && (
                    <button className="kw-btn is-danger" style={{ flex: 1 }} onClick={() => { setBudgetSheet(null); handleBudgetDeleteAction(sheetItem.id, 'approve-delete'); }}>削除承認</button>
                  )}
                </div>
              )}
            </div>
          </div>
        , document.body)}

        {/* 会計設定（管理者・会計担当）: カテゴリ（ラベル）管理と予算項目登録 */}
        {settingsModal.render && canManageCategories && createPortal(
          <div className={`kw${settingsModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
            <button className="kw-scrim" aria-label="閉じる" onClick={settingsModal.requestClose} />
            <div className="kw-sheet" style={{ height: isPc && settingsPage === 'home' ? undefined : '90vh', gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
              <span className="kw-grab" />
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 'none' }}>
                {settingsPage !== 'home' && (
                  <button type="button" className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="設定トップに戻る" onClick={() => setSettingsPage('home')}><ChevronLeft /></button>
                )}
                <h2 style={{ flex: 1 }}>{settingsPage === 'addBudget' ? '予算項目登録' : settingsPage === 'categories' ? 'カテゴリ' : '会計設定'}</h2>
                <button type="button" className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={settingsModal.requestClose}><X /></button>
              </div>

              {settingsPage === 'addBudget' ? (
                /* 予算項目登録フォーム（管理者のみ） */
                <>
                  <div className="kw-scroll kw-enter" style={{ flex: 1 }}>
                    <input type="text" className="kw-input" value={budgetForm.name} onChange={(e) => setBudgetForm({ ...budgetForm, name: e.target.value })} placeholder="項目名" aria-label="項目名" />
                    <textarea className="kw-input" value={budgetForm.description} onChange={(e) => setBudgetForm({ ...budgetForm, description: e.target.value })} placeholder="予算説明" aria-label="予算説明" style={{ height: 120, padding: '16px 18px', resize: 'none', lineHeight: 1.7 }} />
                    <div className="kw-form">
                      <div className="kw-form-row">
                        <label>予算金額</label>
                        <span style={{ color: 'var(--kw-sub)', marginLeft: 'auto' }}>¥</span>
                        <input type="number" inputMode="numeric" aria-label="予算金額" value={budgetForm.budgetAmount} onChange={(e) => setBudgetForm({ ...budgetForm, budgetAmount: e.target.value })} placeholder="0" min="0" style={{ flex: 'none', width: 140 }} />
                      </div>
                    </div>
                  </div>
                  <button type="button" className="kw-btn is-primary" style={{ flex: 'none' }} onClick={handleCreateBudget} disabled={submitting}>
                    {submitting ? '登録中...' : '予算項目を登録'}
                  </button>
                </>
              ) : settingsPage === 'categories' ? (
                <div className="kw-scroll kw-enter" style={{ flex: 1 }}>
                  {/* 追加: 名前 ＋ 色 */}
                  <div className="kw-card" style={{ background: 'var(--kw-soft)', gap: 14 }}>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input
                        type="text"
                        className="kw-input"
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
                        aria-label="新しいカテゴリ名"
                        maxLength={30}
                        style={{ background: 'var(--kw-surface)', height: 48, flex: 1, minWidth: 0 }}
                      />
                      <button type="button" className="kw-btn is-primary is-sm" style={{ height: 48, flex: 'none' }} onClick={handleAddCategory} disabled={addingCategory || !newCategoryName.trim()}>
                        {addingCategory ? <Loader2 className="animate-spin" /> : <Plus />}
                        追加
                      </button>
                    </div>
                    <CategoryColorPicker value={newCategoryColor} onChange={setNewCategoryColor} />
                    <div><CategoryChip name={newCategoryName.trim() || 'カテゴリ名'} color={newCategoryColor} /></div>
                  </div>

                  {/* カテゴリ一覧（編集・削除） */}
                  <div className="kw-group">
                    {categories.length === 0 && (
                      <div className="kw-row"><span className="kw-row-main"><span>カテゴリがありません</span></span></div>
                    )}
                    {categories.map((cat) => (
                      editingCategoryId === cat.id ? (
                        <div key={cat.id} className="kw-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 12, paddingTop: 16, paddingBottom: 16 }}>
                          <input
                            type="text"
                            className="kw-input"
                            value={editCategoryName}
                            onChange={(e) => setEditCategoryName(e.target.value)}
                            onKeyDown={(e) => {
                              // IME の変換確定 Enter（isComposing / keyCode 229）では保存しない。処理中の連打も無視
                              if (e.key === 'Enter' && !(e.nativeEvent as any).isComposing && e.keyCode !== 229) {
                                e.preventDefault();
                                if (editCategoryName.trim() && !savingCategory) handleSaveCategory();
                              }
                              if (e.key === 'Escape') { e.preventDefault(); cancelEditCategory(); }
                            }}
                            maxLength={30}
                            placeholder="カテゴリ名"
                            aria-label="カテゴリ名"
                            style={{ background: 'var(--kw-surface)', height: 48 }}
                            autoFocus
                          />
                          <CategoryColorPicker value={editCategoryColor} onChange={setEditCategoryColor} />
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <span style={{ flex: 1, minWidth: 0 }}><CategoryChip name={editCategoryName.trim() || cat.name} color={editCategoryColor} /></span>
                            <button type="button" className="kw-btn is-white is-sm" style={{ height: 40 }} onClick={cancelEditCategory} disabled={savingCategory}>キャンセル</button>
                            <button type="button" className="kw-btn is-primary is-sm" style={{ height: 40 }} onClick={handleSaveCategory} disabled={savingCategory || !editCategoryName.trim()}>
                              {savingCategory && <Loader2 className="animate-spin" />}
                              保存
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div key={cat.id} className="kw-row" style={{ minHeight: 56, paddingRight: 6 }}>
                          <span className="kw-row-main" style={{ alignItems: 'flex-start' }}><CategoryChip name={cat.name} color={cat.color} /></span>
                          <button type="button" className="kw-icon-btn is-bare" aria-label={`${cat.name} を編集`} style={{ color: '#6B7280' }} onClick={() => startEditCategory(cat)} disabled={deletingCategoryId === cat.id}>
                            <Pencil style={{ width: 20, height: 20 }} />
                          </button>
                          <button type="button" className="kw-icon-btn is-bare" aria-label={`${cat.name} を削除`} style={{ color: 'var(--kw-ng)' }} onClick={() => handleDeleteCategory(cat)} disabled={deletingCategoryId === cat.id}>
                            {deletingCategoryId === cat.id ? <Loader2 className="animate-spin" style={{ width: 20, height: 20 }} /> : <Trash2 style={{ width: 20, height: 20 }} />}
                          </button>
                        </div>
                      )
                    ))}
                  </div>
                </div>
              ) : (
                <div className="kw-scroll kw-back" style={{ flex: 1 }}>
                  <div className="kw-group">
                    {/* 予算項目登録（管理者のみ。会計担当は承認側なので登録ボタンは出さない） */}
                    {isAdmin && (
                      <button type="button" className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => setSettingsPage('addBudget')}>
                        <span className="kw-row-main"><b>予算項目登録</b></span>
                        <ChevronRight style={{ width: 18, height: 18, color: '#A3A9B5' }} />
                      </button>
                    )}
                    <button type="button" className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => setSettingsPage('categories')}>
                      <span className="kw-row-main"><b>カテゴリ</b></span>
                      <span className="kw-sub kw-num" style={{ fontSize: 14 }}>{categories.length}</span>
                      <ChevronRight style={{ width: 18, height: 18, color: '#A3A9B5' }} />
                    </button>
                  </div>
                  {/* 協賛金領収書の番号（藤龍祭のみ） */}
                  {receiptsEnabled && <ReceiptNumberSettings apiBase={apiBase} fiscalYear={fiscal?.available ? fiscal.currentYear : null} />}
                </div>
              )}
            </div>
          </div>
        , document.body)}
    </>
  );

  // ===== PC: 会計を1画面にまとめる(上に全体の残高、左に予算項目または支出伺いの一覧、右に表または詳細) =====
  const pcTodo = budgetItems.reduce((acc, b) => (b.status === 'approved' ? {
    pending: acc.pending + (b.pending_count || 0),
    settlement: acc.settlement + (b.settlement_pending_count || 0),
    review: acc.review + (b.settlement_review_count || 0),
    budget: acc.budget,
  } : { ...acc, budget: acc.budget + (b.status === 'pending' ? 1 : 0) }), { pending: 0, settlement: 0, review: 0, budget: 0 });
  // PCでは予算項目を選び直しても履歴を積まない(戻るは1回で会計の最初に戻る)
  const openBudgetOnPc = (item: BudgetItem) => {
    if (view !== 'budgetDetail') { openBudgetDetail(item); return; }
    if (selectedBudget?.id === item.id) return;
    setSelectedBudget(item);
    setDetailCategoryFilter('all');
    setDetailExpenseQuery('');
    setDetailExpenses([]);
    fetchBudgetDetail(item.id);
  };
  const pcTodoTotal = pcTodo.budget + pcTodo.pending + pcTodo.settlement + pcTodo.review;
  const pcTodoLabel = [
    pcTodo.budget > 0 && `予算項目の承認待ち ${pcTodo.budget}件`,
    pcTodo.pending > 0 && `承認待ち ${pcTodo.pending}件`,
    pcTodo.settlement > 0 && `決算待ち ${pcTodo.settlement}件`,
    pcTodo.review > 0 && `決算承認待ち ${pcTodo.review}件`,
  ].filter(Boolean).join('、');
  const renderPcShell = (left: React.ReactNode, right: React.ReactNode) => (
    <div ref={scrollMemoryRef} key="acc-pc" className="kw pc-accws" style={{ background: 'transparent' }}>
      <header className="pc-acc-head">
        <h1>会計</h1>
        {/* 全体の残高は見出しの行にまとめる(帯の1段をなくして、一覧と詳細を縦に広く使う) */}
        <div className="pc-acc-headsum">
          <div className="pc-acc-headsum-bal"><span>残高</span><b style={{ color: orgRemaining < 0 ? 'var(--kw-ng)' : undefined }}>¥{orgRemaining.toLocaleString()}</b></div>
          <div className="pc-acc-headsum-sub"><span>支出済 ¥{orgTotalSpent.toLocaleString()}</span><span>予算 ¥{orgTotalBudget.toLocaleString()}</span></div>
          <div className="kw-bar"><i style={{ width: `${Math.min(100, orgUsageRate)}%`, background: orgTotalSpent > orgTotalBudget ? 'var(--kw-ng)' : undefined }} /></div>
          {pcTodoTotal > 0 && (
            <span className="pc-accws-todo">
              {pcTodo.budget > 0 && <span className="kw-pill is-wait">予算項目の承認待ち {pcTodo.budget}件</span>}
              {pcTodo.pending > 0 && <span className="kw-pill is-wait">承認待ち {pcTodo.pending}件</span>}
              {pcTodo.settlement > 0 && <span className="kw-pill is-info">決算待ち {pcTodo.settlement}件</span>}
              {pcTodo.review > 0 && <span className="kw-pill is-wait">決算承認待ち {pcTodo.review}件</span>}
              {/* 狭い幅では1つにまとめる(内訳は title で読める) */}
              <span className="kw-pill is-wait pc-accws-todo-all" title={pcTodoLabel}>やること {pcTodoTotal}件</span>
            </span>
          )}
        </div>
        {canManageCategories && (
          <button type="button" className="kw-btn is-secondary" style={{ background: 'var(--kw-surface)' }} onClick={() => { setSettingsPage('home'); setShowSettingsModal(true); }}>
            <Settings />会計設定
          </button>
        )}
        <button type="button" className="kw-btn is-secondary" style={{ background: 'var(--kw-surface)' }} onClick={openIncomeList}>収入</button>
        {!readOnlyYear && (
          <button type="button" className="kw-btn is-primary" onClick={() => { pushAccViewState('addExpense'); setView('addExpense'); }}><Plus />支出伺い登録</button>
        )}
      </header>
      <PastYearNote fiscal={fiscal} onOpen={onOpenFiscalYear} label="新しい登録はできません" />
      <div className="pc-accws-cols">
        <aside className="pc-accws-pane">{left}</aside>
        {right}
      </div>
      {renderListModals()}
    </div>
  );
  // 左の列: 予算項目。選んだ項目の支出伺いが右に出る
  const renderPcBudgets = () => (
    <>
      <div className="pc-accws-ph"><h2>予算項目</h2><small>{budgetItems.length}件</small></div>
      <div className="pc-accws-scroll">
        {loading ? (
          <div style={{ display: 'grid', placeItems: 'center', padding: 32, color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" /></div>
        ) : budgetItems.length === 0 ? (
          <p className="kw-sub" style={{ padding: '12px 18px' }}>予算項目がありません</p>
        ) : (
          <>
            <button type="button" className={`pc-accws-b${view === 'list' ? ' is-on' : ''}`} aria-current={view === 'list' ? 'true' : undefined} onClick={() => { if (view !== 'list') window.history.back(); }}>
              <span className="pc-accws-b-top"><b>すべての予算項目</b><em className="kw-num">¥{orgRemaining.toLocaleString()}</em></span>
              <span className="pc-accws-b-sub kw-num">予算 ¥{orgTotalBudget.toLocaleString()} ・ 支出済 ¥{orgTotalSpent.toLocaleString()}</span>
            </button>
            {budgetItems.map((item) => {
              const clickable = item.status === 'approved' || item.status === 'delete_requested';
              const badges = budgetItemBadges(item);
              const on = view !== 'list' && selectedBudget?.id === item.id;
              const rate = item.budget_amount > 0 ? Math.min(100, Math.round((item.spent_amount / item.budget_amount) * 100)) : 0;
              return (
                <button key={item.id} type="button" className={`pc-accws-b${on ? ' is-on' : ''}`} aria-current={on ? 'true' : undefined} onClick={() => (clickable ? openBudgetOnPc(item) : setBudgetSheet(item))}>
                  <span className="pc-accws-b-top">
                    <b>{item.name}</b>
                    <em className="kw-num" style={{ color: item.status !== 'approved' ? 'var(--kw-sub)' : item.remaining < 0 ? 'var(--kw-ng)' : undefined }}>{formatCurrency(item.status === 'approved' ? item.remaining : item.budget_amount)}</em>
                  </span>
                  <span className="pc-accws-b-sub kw-num">
                    {item.status === 'approved' ? `予算 ${formatCurrency(item.budget_amount)} ・ 支出済 ${formatCurrency(item.spent_amount)}` : `予算 ${formatCurrency(item.budget_amount)}`}
                  </span>
                  {badges && <span style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>{badges}</span>}
                  {item.status === 'approved' && <span className="kw-bar"><i style={{ width: `${rate}%`, background: item.remaining < 0 ? 'var(--kw-ng)' : undefined }} /></span>}
                </button>
              );
            })}
          </>
        )}
      </div>
    </>
  );
  // 右の表: 支出伺い。行を詰めて1画面に多く出す
  const renderPcExpenseTable = (rows: ExpenseRequest[], withBudget: boolean) => (
    <table className="pc-tbl is-dense">
      <thead>
        <tr><th>件名</th>{withBudget ? <th>予算項目</th> : <th>カテゴリ</th>}<th>申請者</th><th>登録日</th><th>状態</th><th className="is-num">金額</th><th className="is-num">残金</th></tr>
      </thead>
      <tbody>
        {rows.map((expense) => {
          const cat = resolveCategory(expense);
          const remaining = expenseRemaining(expense);
          return (
            <tr key={expense.id} role="button" tabIndex={0} onClick={() => openExpenseDetail(expense)} onKeyDown={(e) => { if (e.key === 'Enter') openExpenseDetail(expense); }}>
              <td className="is-grow"><b className="kw-ellip" style={{ display: 'block' }}>{expenseNumberPrefix(expense)}{expense.title}</b></td>
              {withBudget && <td><span className="kw-ellip" style={{ display: 'block', maxWidth: 160 }}>{expense.budget_item_name}</span></td>}
              {!withBudget && <td>{cat && <CategoryChip name={cat.name} color={cat.color} />}</td>}
              <td className="is-nowrap">{expense.created_by_name}</td>
              <td className="is-nowrap">{formatDate(expense.created_at)}</td>
              <td>{expenseStatusBadge(expense)}</td>
              <td className="is-num"><b>{formatCurrency(expense.amount)}</b></td>
              <td className="is-num" style={{ fontWeight: 700, color: remaining !== null && remaining < 0 ? 'var(--kw-ng)' : 'var(--kw-ok)' }}>{remaining !== null ? formatCurrency(remaining) : ''}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
  if (isPc && view === 'list') {
    const ready = !searchError && searchData?.scope === searchScope;
    const matches = ready ? searchData!.expenses.filter(e => matchesExpenseSearch(e, expenseQuery)) : [];
    return renderPcShell(renderPcBudgets(), (
      <section className="pc-accws-pane">
        <div className="pc-accws-ph"><h2>すべての支出伺い</h2>{ready && <small>{matches.length}件</small>}</div>
        <div className="pc-accws-tools"><ExpenseSearchInput value={expenseQuery} onChange={setExpenseQuery} /></div>
        <div className="pc-accws-scroll">
          {searchError ? (
            <div className="kw-row" role="alert">
              <span className="kw-row-main"><b>支出伺いを取得できませんでした</b></span>
              <button type="button" className="kw-btn is-tonal is-sm" style={{ height: 40 }} onClick={() => setSearchRetry(n => n + 1)}>再試行</button>
            </div>
          ) : !ready ? (
            <div role="status" aria-label="読み込み中" style={{ display: 'grid', placeItems: 'center', padding: 32, color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" /></div>
          ) : matches.length === 0 ? (
            <p className="kw-sub" role="status" style={{ padding: '12px 18px' }}>{searchingExpenses ? '該当する支出伺いはありません' : '支出伺いはまだありません'}</p>
          ) : renderPcExpenseTable(matches, true)}
        </div>
      </section>
    ));
  }


  if (view === 'list') {
    return (
      <div ref={scrollMemoryRef} key="acc-list" className="kw kw-enter" style={isPc ? { ...accRoot, maxWidth: 1240, padding: '18px 16px 0' } : accRoot}>
        {isPc ? (
          <header className="pc-acc-head">
            <h1>会計</h1>
            {canManageCategories && (
              <button type="button" className="kw-btn is-secondary" style={{ background: 'var(--kw-surface)' }} onClick={() => { setSettingsPage('home'); setShowSettingsModal(true); }}>
                <Settings />会計設定
              </button>
            )}
            <button type="button" className="kw-btn is-secondary" style={{ background: 'var(--kw-surface)' }} onClick={openIncomeList}>収入</button>
            {!readOnlyYear && (
              <button type="button" className="kw-btn is-primary" onClick={() => { pushAccViewState('addExpense'); setView('addExpense'); }}><Plus />支出伺い登録</button>
            )}
          </header>
        ) : (
        <header className="kw-top" style={accTop}>
          {headerLeft ?? <h1>会計管理</h1>}
          {/* 会計設定（カテゴリ管理・予算項目登録）を開く（管理者・会計担当） */}
          {canManageCategories && (
            <button type="button" className="kw-icon-btn" aria-label="会計設定" onClick={() => { setSettingsPage('home'); setShowSettingsModal(true); }}>
              <Settings />
            </button>
          )}
          {headerRight}
        </header>
        )}

        <main className="kw-body" style={{ gap: 20 }}>
          <PastYearNote fiscal={fiscal} onOpen={onOpenFiscalYear} label="新しい登録はできません" />
          {/* 団体全体の予算・残高（承認済み予算項目の合計） */}
          {isPc ? (
            <div className="kw-card" style={{ gap: 16, padding: '22px 28px' }}>
              <div className="pc-acc-figs">
                <div><span>残高</span><b style={{ fontSize: 34, color: orgRemaining < 0 ? 'var(--kw-ng)' : undefined }}>¥{orgRemaining.toLocaleString()}</b></div>
                <div><span>支出済</span><b>¥{orgTotalSpent.toLocaleString()}</b></div>
                <div><span>予算</span><b>¥{orgTotalBudget.toLocaleString()}</b></div>
              </div>
              <div className="kw-bar"><i style={{ width: `${Math.min(100, orgUsageRate)}%`, background: orgTotalSpent > orgTotalBudget ? 'var(--kw-ng)' : undefined }} /></div>
            </div>
          ) : (
          <div className="kw-card" style={{ gap: 14 }}>
            <div>
              <span className="kw-sub">残高</span>
              <div className="kw-amount" style={orgRemaining < 0 ? { color: 'var(--kw-ng)' } : undefined}>¥{orgRemaining.toLocaleString()}</div>
            </div>
            <div className="kw-bar"><i style={{ width: `${Math.min(100, orgUsageRate)}%`, background: orgTotalSpent > orgTotalBudget ? 'var(--kw-ng)' : undefined }} /></div>
            <div className="kw-sub kw-num" style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
              <span>支出済 ¥{orgTotalSpent.toLocaleString()}</span>
              <span>予算 ¥{orgTotalBudget.toLocaleString()}</span>
            </div>
            <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
              {!readOnlyYear && (
                <button className="kw-btn is-primary" style={{ flex: 1, padding: '0 12px' }} onClick={() => { pushAccViewState('addExpense'); setView('addExpense'); }}>支出伺い登録</button>
              )}
              {/* 収入: 収入一覧を開く。協賛金・企画売上などの登録は一覧の「収入登録」から（AccountingIncome.tsx） */}
              <button className="kw-btn is-secondary" style={readOnlyYear ? { flex: 1 } : { padding: '0 28px' }} onClick={openIncomeList}>収入</button>
            </div>
          </div>
          )}

          <ExpenseSearchInput value={expenseQuery} onChange={setExpenseQuery} />

          {searchingExpenses ? (
            <section className="kw-sec kw-swap">
              <div className="kw-sec-h"><h2>支出伺いの検索結果</h2></div>
              {searchError ? (
                <div className="kw-group" role="alert">
                  <div className="kw-row">
                    <span className="kw-row-main"><b>支出伺いを取得できませんでした</b></span>
                    <button type="button" className="kw-btn is-tonal is-sm" style={{ height: 40 }} onClick={() => setSearchRetry(n => n + 1)}>再試行</button>
                  </div>
                </div>
              ) : searchData?.scope !== searchScope ? (
                <div role="status" aria-label="検索中" style={{ display: 'grid', placeItems: 'center', padding: 32, color: 'var(--kw-sub)' }}>
                  <Loader2 className="animate-spin" />
                </div>
              ) : (() => {
                const matches = searchData.expenses.filter(e => matchesExpenseSearch(e, expenseQuery));
                return (
                  <>
                    <p className="kw-sub" role="status" style={{ padding: '0 4px' }}>{matches.length ? `${matches.length}件` : '該当する支出伺いはありません'}</p>
                    {matches.length > 0 && (
                      <div className="kw-group">
                        {matches.map(expense => (
                          <button key={expense.id} type="button" className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => openExpenseDetail(expense)}>
                            <span className="kw-row-main">
                              <b className="kw-ellip">{expense.title}</b>
                              <span className="kw-ellip">{formatExpenseNumber(expense.request_number) ? `${formatExpenseNumber(expense.request_number)} ・ ` : ''}{expense.budget_item_name} / {expense.created_by_name}</span>
                            </span>
                            <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4, flex: 'none' }}>
                              <b className="kw-num">{formatCurrency(expense.amount)}</b>
                              {expenseStatusBadge(expense)}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </>
                );
              })()}
            </section>
          ) : (
            <section className="kw-sec kw-swap">
              <div className="kw-sec-h"><h2>予算項目</h2></div>
              {loading ? (
                <div style={{ display: 'grid', placeItems: 'center', padding: 32, color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" /></div>
              ) : budgetItems.length === 0 ? (
                <div className="kw-group"><div className="kw-row"><span className="kw-row-main"><span>予算項目がありません</span></span></div></div>
              ) : isPc ? (
                <div className="kw-group">
                  <table className="pc-tbl">
                    <thead>
                      <tr><th>予算項目</th><th>状態</th><th className="is-num">予算</th><th className="is-num">支出済</th><th className="is-num">残高</th><th style={{ width: 150 }}><span className="sr-only">操作</span></th></tr>
                    </thead>
                    <tbody>
                      {budgetItems.map((item) => {
                        const clickable = item.status === 'approved' || item.status === 'delete_requested';
                        const badges = budgetItemBadges(item);
                        const hasMenu = budgetHasMenu(item);
                        const open = () => (clickable ? openBudgetDetail(item) : setBudgetSheet(item));
                        return (
                          <tr key={item.id} role="button" tabIndex={0} onClick={open} onKeyDown={(e) => { if (e.key === 'Enter') open(); }}>
                            <td><b style={{ overflowWrap: 'anywhere' }}>{item.name}</b></td>
                            <td>{badges ? <span style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>{badges}</span> : null}</td>
                            <td className="is-num">{formatCurrency(item.budget_amount)}</td>
                            <td className="is-num">{item.status === 'approved' ? formatCurrency(item.spent_amount) : ''}</td>
                            <td className="is-num"><b style={{ color: item.remaining < 0 ? 'var(--kw-ng)' : undefined }}>{item.status === 'approved' ? formatCurrency(item.remaining) : ''}</b></td>
                            <td style={{ textAlign: 'right' }}>
                              {hasMenu ? (
                                <button type="button" className="kw-btn is-secondary is-sm" aria-label={`${item.name} の詳細`} onClick={(e) => { e.stopPropagation(); setBudgetSheet(item); }}>詳細</button>
                              ) : (
                                <ChevronRight style={{ width: 18, height: 18, color: '#A3A9B5', display: 'inline-block' }} />
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="kw-group">
                  {budgetItems.map((item) => {
                    const clickable = item.status === 'approved' || item.status === 'delete_requested';
                    const badges = budgetItemBadges(item);
                    // 承認済みでも管理者・会計担当は削除申請ができるので、操作の窓を開くボタンを出す
                    const hasMenu = budgetHasMenu(item);
                    return (
                      <div
                        key={item.id}
                        role="button"
                        tabIndex={0}
                        className="kw-row"
                        style={{ cursor: 'pointer', paddingRight: hasMenu ? 6 : undefined }}
                        onClick={() => (clickable ? openBudgetDetail(item) : setBudgetSheet(item))}
                        onKeyDown={(e) => { if (e.key === 'Enter') (clickable ? openBudgetDetail(item) : setBudgetSheet(item)); }}
                      >
                        <span className="kw-row-main" style={{ gap: 3 }}>
                          <b style={{ overflowWrap: 'anywhere' }}>{item.name}</b>
                          <span className="kw-num">
                            {item.status === 'approved'
                              ? `支出済 ${formatCurrency(item.spent_amount)} / ${formatCurrency(item.budget_amount)}`
                              : `予算 ${formatCurrency(item.budget_amount)}`}
                          </span>
                          {badges && <span style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 3 }}>{badges}</span>}
                        </span>
                        {item.status === 'approved' && (
                          <b className="kw-num" style={{ fontSize: 16, flex: 'none', color: item.remaining < 0 ? 'var(--kw-ng)' : undefined }}>{formatCurrency(item.remaining)}</b>
                        )}
                        {hasMenu ? (
                          <button type="button" className="kw-icon-btn is-bare" aria-label={`${item.name} の操作`} style={{ color: '#A3A9B5' }} onClick={(e) => { e.stopPropagation(); setBudgetSheet(item); }}>
                            <MoreHorizontal style={{ width: 20, height: 20 }} />
                          </button>
                        ) : (
                          <ChevronRight style={{ width: 18, height: 18, color: '#A3A9B5' }} />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </main>

        {renderListModals()}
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
        onAdd={readOnlyYear ? undefined : openAddIncome}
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
        // 過去の年度でも、入金確認・確認の取り消し・領収書の発行と取り消しはできる（年度をまたいだ収入を最後まで進める）。
        // 内容の編集はできず、削除は入金確認待ちのものだけ（サーバーの年度の判定と同じ）
        canManage={isAdmin || isAccountant}
        canEdit={canEditIncome(selectedIncome) && !readOnlyYear}
        canDelete={canEditIncome(selectedIncome) && (!readOnlyYear || isPastYearOperationAllowed('income_reports', 'DELETE', null, selectedIncome.status))}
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
    const isEditMode = view === 'editExpense' && !!editingExpense;
    // 編集では、元の予算項目と同じ年度の予算項目だけを選べる（見ている年度と違えば editBudgetPool）
    const editPool = isEditMode ? editBudgetPool : null;
    const optionBudgetItems = editPool ? editPool.items : budgetItems;
    const approvedItems = optionBudgetItems.filter(item => item.status === 'approved');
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
      ? (editTarget.budget_item_name || optionBudgetItems.find(item => item.id === editTarget.budget_item_id)?.name || '（利用できない支出項目）')
      : '';

    return (
      <div key={isEditMode ? 'acc-editExpense' : 'acc-addExpense'} className={`kw kw-enter${isPc ? ' pc-acc-form is-split' : ''}`} style={isPc ? pcWide(accRoot) : accRoot}>
        {isPc ? <PcPageHead title={isEditMode ? '支出伺いの編集' : '支出伺い登録'} backLabel="キャンセル" onBack={() => window.history.back()} /> : (
        <header className="kw-top is-sub" style={accTop}>
          <button className="kw-icon-btn" aria-label="キャンセル" onClick={() => window.history.back()}><X /></button>
          <h1>{isEditMode ? '支出伺いの編集' : '支出伺い登録'}</h1>
          <span className="kw-top-space" />
        </header>
        )}
        <main className="kw-body" style={{ gap: 16 }}>
          {/* 承認済みを編集すると、承認と業務フローの進捗が戻る */}
          {editTarget && editTargetWasApproved && (
            <p className="kw-sub" style={{ padding: '0 4px', color: 'var(--kw-wait)' }}>再提出すると承認待ちに戻り、承認と業務フローの進捗はリセットされます</p>
          )}
          <input type="text" className="kw-input" value={expenseTitle} onChange={(e) => setExpenseTitle(e.target.value)} placeholder="名目" aria-label="名目" />

          <div className="kw-form">
            <div className="kw-form-row">
              <label>支出項目</label>
              <select aria-label="支出項目" value={expenseBudgetItemId} onChange={(e) => setExpenseBudgetItemId(e.target.value)}>
                <option value="">選択</option>
                {approvedItems.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}（残高: {formatCurrency(item.remaining + addBackAmount(item.id))}）
                  </option>
                ))}
                {editTarget && editTargetBudgetUnavailable && (
                  <option value={editTarget.budget_item_id} disabled>
                    {editPool && editPool.status === 'loading' ? `${editTargetBudgetName}（読み込み中）` : `${editTargetBudgetName}（現在・利用不可）`}
                  </option>
                )}
              </select>
              <ChevronRight />
            </div>
            {editPool && (
              <div className="kw-form-row" style={{ minHeight: 0, padding: '10px 18px' }}>
                <span className="kw-sub" style={{ flex: 1, minWidth: 0, color: editPool.status === 'error' ? 'var(--kw-ng)' : undefined }}>
                  {editPool.status === 'error'
                    ? `${editPool.year}年度の予算項目を取得できませんでした`
                    : `${editPool.year}年度の支出伺いです。${editPool.year}年度の予算項目から選べます`}
                </span>
              </div>
            )}
            {/* カテゴリ（任意）。編集時は、カテゴリ一覧に無い現在のカテゴリ（一覧が古い・取得前など）も選択肢に残して、表示と送信内容をそろえる */}
            {(categories.length > 0 || (isEditMode && expenseCategoryId)) && (
              <div className="kw-form-row">
                <label>カテゴリ</label>
                <select aria-label="カテゴリ" value={expenseCategoryId} onChange={(e) => setExpenseCategoryId(e.target.value)}>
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
                <ChevronRight />
              </div>
            )}
          </div>
          {approvedItems.length === 0 && (
            <p className="kw-sub" style={{ padding: '0 4px', color: 'var(--kw-ng)' }}>承認済みの予算項目がありません</p>
          )}
          {editTarget && editTargetBudgetUnavailable && expenseBudgetItemId === editTarget.budget_item_id && (
            <p className="kw-sub" style={{ padding: '0 4px', color: 'var(--kw-ng)' }}>現在の支出項目は利用できません。別の支出項目を選んでください。</p>
          )}

          {/* 支払方法 */}
          <div className="kw-field">
            <div className="kw-label">支払方法</div>
            <div className="kw-seg">
              {([
                { value: 'cash' as const, label: '現金引き出し' },
                { value: 'transfer' as const, label: '振込' },
                { value: 'remittance' as const, label: '送金' },
              ]).map((method) => (
                <button key={method.value} type="button" className={expensePaymentMethod === method.value ? 'is-on' : ''} aria-pressed={expensePaymentMethod === method.value} onClick={() => changeExpensePaymentMethod(method.value)}>
                  {method.label}
                </button>
              ))}
            </div>
            {expensePaymentMethod === 'transfer' && (
              <p className="kw-sub" style={{ padding: '6px 4px 0' }}>振込手数料 {formatCurrency(TRANSFER_FEE_AMOUNT)} が内訳に付きます</p>
            )}
          </div>

          {/* 内訳 */}
          <section className="kw-sec">
            <div className="kw-sec-h">
              <h2>内訳</h2>
              <button type="button" className="kw-btn is-text" style={{ margin: '-8px -4px -8px 0' }} onClick={addExpenseItem}><Plus />行を追加</button>
            </div>
            {expenseItems.map((item, index) => (
              <div key={index} className="kw-form pc-item-row">
                <div className="kw-form-row" style={{ paddingRight: 6 }}>
                  <input type="text" aria-label="購入品目" value={item.name} onChange={(e) => updateExpenseItem(index, 'name', e.target.value)} placeholder="購入品目" style={{ textAlign: 'left', fontWeight: 600 }} />
                  <button type="button" className="kw-icon-btn is-bare" aria-label="この行を削除" onClick={() => removeExpenseItem(index)} disabled={expenseItems.length <= 1}>
                    <Trash2 />
                  </button>
                </div>
                <div className="kw-form-row">
                  <label>単価</label>
                  <input type="number" inputMode="numeric" aria-label="単価" value={item.unitPrice} onChange={(e) => updateExpenseItem(index, 'unitPrice', e.target.value)} placeholder="0" min="0" />
                </div>
                <div className="kw-form-row">
                  <label>個数</label>
                  <input type="number" inputMode="numeric" aria-label="個数" value={item.quantity} onChange={(e) => updateExpenseItem(index, 'quantity', e.target.value)} placeholder="1" min="1" />
                </div>
                {/* 摘要 / 備考（Excelの各明細行の摘要・備考列へ転記される） */}
                <div className="kw-form-row">
                  <label>{itemNoteLabel}</label>
                  <input type="text" aria-label={itemNoteLabel} value={item.note} onChange={(e) => updateExpenseItem(index, 'note', e.target.value)} />
                </div>
                <div className="kw-form-row">
                  <label>金額</label>
                  <b className="kw-num" style={{ marginLeft: 'auto' }}>{formatCurrency(getItemAmount(item))}</b>
                </div>
              </div>
            ))}
            <div className="kw-card" style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', padding: '16px 18px' }}>
              <span className="kw-sub">合計</span>
              <b className="kw-num" style={{ fontSize: 22 }}>{formatCurrency(expenseTotal)}</b>
            </div>
          </section>
        </main>
        <div className="kw-actionbar" style={{ position: 'sticky', bottom: 0, background: 'linear-gradient(to top, var(--kw-bg) 70%, transparent)', paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))' }}>
          {/* 編集画面では（万一編集対象が無くても）新規登録にはしない。handleUpdateExpense は編集対象が無ければ何もしない */}
          <button className="kw-btn is-primary" onClick={view === 'editExpense' ? handleUpdateExpense : handleCreateExpense} disabled={submitting || approvedItems.length === 0}>
            {isEditMode
              ? (submitting ? '再提出中...' : '修正して再提出')
              : (submitting ? '提出中...' : '支出伺いを提出')}
          </button>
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
    const spentRate = selectedBudget.budget_amount > 0 ? Math.min(100, Math.round((selectedBudget.spent_amount / selectedBudget.budget_amount) * 100)) : 0;
    if (isPc) {
      return renderPcShell(renderPcBudgets(), (
        <section className="pc-accws-pane">
          <div className="pc-accws-ph">
            <h2 className="kw-ellip">{selectedBudget.name}</h2>
            {showFilteredTotals && (
              <small className="kw-num" aria-label={`絞り込み中の合計: 支出済 ${formatCurrency(filteredSpentTotal)} 残金 ${formatCurrency(filteredRemainingTotal)}`}>
                {filteredDetailExpenses.length}件 ・ 支出済 {formatCurrency(filteredSpentTotal)} ・ <span style={{ color: filteredRemainingTotal < 0 ? 'var(--kw-ng)' : 'var(--kw-ok)', fontWeight: 700 }}>残金 {formatCurrency(filteredRemainingTotal)}</span>
              </small>
            )}
            <span style={{ flex: 1 }} />
            <button type="button" className="kw-btn is-secondary is-sm" onClick={() => setBudgetSheet(selectedBudget)}>詳細</button>
          </div>
          <div className="pc-accws-tools">
            <ExpenseSearchInput value={detailExpenseQuery} onChange={setDetailExpenseQuery} />
            {showCategoryFilter && (
              <div className="kw-chips">
                <button type="button" className={`kw-chip${activeCategoryFilter === 'all' ? ' is-on' : ''}`} aria-pressed={activeCategoryFilter === 'all'} onClick={() => setDetailCategoryFilter('all')}>すべて</button>
                {filterCategories.map((cat) => {
                  const selected = activeCategoryFilter === cat.id;
                  const safe = isHexColor(cat.color) ? cat.color : DEFAULT_CATEGORY_COLOR;
                  return (
                    <button key={cat.id} type="button" className={`kw-chip${selected ? ' is-on' : ''}`} title={cat.name} aria-pressed={selected} onClick={() => setDetailCategoryFilter(cat.id)}>
                      <span style={{ width: 8, height: 8, borderRadius: '50%', backgroundColor: safe, flex: 'none' }} />
                      {cat.name}
                    </button>
                  );
                })}
                {hasUncategorizedExpense && (
                  <button type="button" className={`kw-chip${activeCategoryFilter === 'none' ? ' is-on' : ''}`} aria-pressed={activeCategoryFilter === 'none'} onClick={() => setDetailCategoryFilter('none')}>カテゴリなし</button>
                )}
              </div>
            )}
          </div>
          <div className="pc-accws-scroll">
            {detailLoading && detailExpenses.length === 0 ? (
              <div style={{ display: 'grid', placeItems: 'center', padding: 32, color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" /></div>
            ) : detailExpenses.length === 0 ? (
              <p className="kw-sub" style={{ padding: '12px 18px' }}>支出伺いはまだありません</p>
            ) : filteredDetailExpenses.length === 0 ? (
              <p className="kw-sub" style={{ padding: '12px 18px' }}>この条件に合う支出伺いはありません</p>
            ) : renderPcExpenseTable(filteredDetailExpenses, false)}
          </div>
        </section>
      ));
    }
    return (
      <div ref={scrollMemoryRef} key="acc-budgetDetail" className="kw kw-enter" style={isPc ? { ...accRoot, maxWidth: 1240, padding: '18px 16px 0' } : accRoot}>
        {isPc ? (
          <>
            <button type="button" className="pc-acc-back" onClick={() => window.history.back()}><ChevronLeft />会計</button>
            <header className="pc-acc-head"><h1 style={{ overflowWrap: 'anywhere' }}>{selectedBudget.name}</h1></header>
          </>
        ) : (
        <header className="kw-top is-sub" style={accTop}>
          <button className="kw-icon-btn" aria-label="戻る" onClick={() => window.history.back()}><ChevronLeft /></button>
          <h1 className="kw-ellip">{selectedBudget.name}</h1>
          <span className="kw-top-space" />
        </header>
        )}
        <main className="kw-body" style={{ gap: 16 }}>
          {/* 予算サマリー */}
          {isPc ? (
            <div className="kw-card" style={{ gap: 16, padding: '22px 28px' }}>
              <div className="pc-acc-figs">
                <div><span>残高</span><b style={{ fontSize: 34, color: selectedBudget.remaining < 0 ? 'var(--kw-ng)' : undefined }}>{formatCurrency(selectedBudget.remaining)}</b></div>
                <div><span>支出済</span><b>{formatCurrency(selectedBudget.spent_amount)}</b></div>
                <div><span>予算額</span><b>{formatCurrency(selectedBudget.budget_amount)}</b></div>
              </div>
              <div className="kw-bar"><i style={{ width: `${spentRate}%`, background: selectedBudget.remaining < 0 ? 'var(--kw-ng)' : undefined }} /></div>
              {selectedBudget.description && (
                <p style={{ fontSize: 15, lineHeight: 1.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{selectedBudget.description}</p>
              )}
            </div>
          ) : (
          <div className="kw-card" style={{ gap: 14 }}>
            <div>
              <span className="kw-sub">残高</span>
              <div className="kw-amount" style={selectedBudget.remaining < 0 ? { color: 'var(--kw-ng)' } : undefined}>{formatCurrency(selectedBudget.remaining)}</div>
            </div>
            <div className="kw-bar"><i style={{ width: `${spentRate}%`, background: selectedBudget.remaining < 0 ? 'var(--kw-ng)' : undefined }} /></div>
            <div className="kw-sub kw-num" style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
              <span>支出済 {formatCurrency(selectedBudget.spent_amount)}</span>
              <span>予算額 {formatCurrency(selectedBudget.budget_amount)}</span>
            </div>
            {selectedBudget.description && (
              <p style={{ fontSize: 15, lineHeight: 1.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{selectedBudget.description}</p>
            )}
          </div>
          )}

          <ExpenseSearchInput value={detailExpenseQuery} onChange={setDetailExpenseQuery} />

          {/* カテゴリ絞り込み（横スクロール） */}
          {showCategoryFilter && (
            <div className="kw-chips is-white is-scroll" style={{ margin: '0 -16px', padding: '2px 16px' }}>
              <button type="button" className={`kw-chip${activeCategoryFilter === 'all' ? ' is-on' : ''}`} aria-pressed={activeCategoryFilter === 'all'} onClick={() => setDetailCategoryFilter('all')}>すべて</button>
              {filterCategories.map((cat) => {
                const selected = activeCategoryFilter === cat.id;
                const safe = isHexColor(cat.color) ? cat.color : DEFAULT_CATEGORY_COLOR;
                return (
                  <button key={cat.id} type="button" className={`kw-chip${selected ? ' is-on' : ''}`} title={cat.name} aria-pressed={selected} onClick={() => setDetailCategoryFilter(cat.id)}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', backgroundColor: safe, flex: 'none' }} />
                    {cat.name}
                  </button>
                );
              })}
              {hasUncategorizedExpense && (
                <button type="button" className={`kw-chip${activeCategoryFilter === 'none' ? ' is-on' : ''}`} aria-pressed={activeCategoryFilter === 'none'} onClick={() => setDetailCategoryFilter('none')}>カテゴリなし</button>
              )}
            </div>
          )}

          <section className="kw-sec">
            <div className="kw-sec-h" style={{ alignItems: 'baseline' }}>
              <h2>支出伺い一覧</h2>
              {/* 絞り込み中（すべて／カテゴリ／カテゴリなし）の支出伺いの支出済・残金の合計 */}
              {showFilteredTotals && (
                <span className="kw-sub kw-num" aria-label={`絞り込み中の合計: 支出済 ${formatCurrency(filteredSpentTotal)} 残金 ${formatCurrency(filteredRemainingTotal)}`}>
                  支出済 {formatCurrency(filteredSpentTotal)} ・ <span style={{ color: filteredRemainingTotal < 0 ? 'var(--kw-ng)' : 'var(--kw-ok)', fontWeight: 700 }}>残金 {formatCurrency(filteredRemainingTotal)}</span>
                </span>
              )}
            </div>
            {detailLoading ? (
              <div style={{ display: 'grid', placeItems: 'center', padding: 32, color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" /></div>
            ) : (
              <div className="kw-group kw-swap" key={activeCategoryFilter}>
                {detailExpenses.length === 0 ? (
                  <div className="kw-row"><span className="kw-row-main"><span>支出伺いはまだありません</span></span></div>
                ) : filteredDetailExpenses.length === 0 ? (
                  <div className="kw-row"><span className="kw-row-main"><span>この条件に合う支出伺いはありません</span></span></div>
                ) : isPc ? (
                  <table className="pc-tbl">
                    <thead>
                      <tr><th>件名</th><th>カテゴリ</th><th>申請者</th><th>登録日</th><th>状態</th><th className="is-num">金額</th><th className="is-num">残金</th></tr>
                    </thead>
                    <tbody>
                      {filteredDetailExpenses.map((expense) => {
                        const cat = resolveCategory(expense);
                        const remaining = expenseRemaining(expense);
                        return (
                          <tr key={expense.id} role="button" tabIndex={0} onClick={() => openExpenseDetail(expense)} onKeyDown={(e) => { if (e.key === 'Enter') openExpenseDetail(expense); }}>
                            <td><b style={{ overflowWrap: 'anywhere' }}>{expenseNumberPrefix(expense)}{expense.title}</b></td>
                            <td>{cat && <CategoryChip name={cat.name} color={cat.color} />}</td>
                            <td style={{ whiteSpace: 'nowrap' }}>{expense.created_by_name}</td>
                            <td style={{ whiteSpace: 'nowrap' }}>{formatDate(expense.created_at)}</td>
                            <td>{expenseStatusBadge(expense)}</td>
                            <td className="is-num"><b>{formatCurrency(expense.amount)}</b></td>
                            <td className="is-num" style={{ fontWeight: 700, color: remaining !== null && remaining < 0 ? 'var(--kw-ng)' : 'var(--kw-ok)' }}>{remaining !== null ? formatCurrency(remaining) : ''}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                ) : filteredDetailExpenses.map((expense) => {
                  const cat = resolveCategory(expense);
                  // 現在の残金: 決算待ちは 予定額−買い出し合計、決算承認待ち/決算済みは 予定額−決算額（＝お釣り）
                  const remaining = expenseRemaining(expense);
                  return (
                    <button key={expense.id} type="button" className="kw-row" style={{ width: '100%', textAlign: 'left', alignItems: 'flex-start', paddingTop: 14, paddingBottom: 14 }} onClick={() => openExpenseDetail(expense)}>
                      <span className="kw-row-main" style={{ gap: 3 }}>
                        <b style={{ overflowWrap: 'anywhere' }}>{expense.title}</b>
                        <span>{formatExpenseNumber(expense.request_number) ? `${formatExpenseNumber(expense.request_number)} ・ ` : ''}{expense.created_by_name} ・ {formatDate(expense.created_at)}</span>
                        {cat && <span style={{ marginTop: 3, display: 'flex' }}><CategoryChip name={cat.name} color={cat.color} /></span>}
                      </span>
                      <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4, flex: 'none' }}>
                        <b className="kw-num">{formatCurrency(expense.amount)}</b>
                        {/* ステータスは業務フロー段階と統合した1つのバッジで表示 */}
                        {expenseStatusBadge(expense)}
                        {remaining !== null && (
                          <span className="kw-num" style={{ fontSize: 12, fontWeight: 700, color: remaining < 0 ? 'var(--kw-ng)' : 'var(--kw-ok)' }}>残金 {formatCurrency(remaining)}</span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        </main>
      </div>
    );
  }

  // ===== ビュー: 支出伺い詳細 =====
  // 通知から開いた支出伺いの、中身が届くまでの画面 (すぐ詳細の画面へ移るため)
  if (view === 'expenseDetail' && !selectedExpense && openingExpenseId) {
    return (
      <div key="acc-expenseDetail-loading" className={`kw kw-enter${isPc ? ' pc-acc-form' : ''}`} style={isPc ? pcWide(accRoot) : accRoot}>
        {isPc ? <PcPageHead title="支出伺いの詳細" backLabel="会計" onBack={() => window.history.back()} /> : (
          <header className="kw-top is-sub" style={accTop}>
            <button className="kw-icon-btn" aria-label="戻る" onClick={() => window.history.back()}><ChevronLeft /></button>
            <h1>支出伺いの詳細</h1>
            <span className="kw-top-space" />
          </header>
        )}
        <main className="kw-body" style={{ display: 'grid', placeItems: 'center', minHeight: '40vh' }}>
          <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} aria-label="読み込み中" />
        </main>
      </div>
    );
  }

  if (view === 'expenseDetail' && selectedExpense) {
    // 途中決算: 買い出し記録の集計。領収書は買い出し回に紐づくもの(purchase_id有り)と支出伺い直下(無し)に分ける
    const expenseReceipts = (selectedExpense.receipts || []).filter(r => !r.purchase_id);
    const purchases = selectedExpense.purchases || [];
    const purchaseTotal = purchases.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    const purchaseRemaining = Number(selectedExpense.amount) - purchaseTotal;
    const canEditPurchase = (isAccountant || isAdmin || selectedExpense.created_by === currentUserId) && selectedExpense.status === 'settlement_pending';
    const parsedItems = parseExpenseItems(selectedExpense.items);
    const hasAmounts = parsedItems.some(item => item.amount > 0);
    const hasUnitPrice = parsedItems.some(item => item.unitPrice > 0);
    const canManage = isAccountant || isAdmin;
    const isOwnerOrManager = canManage || selectedExpense.created_by === currentUserId;
    // 「…」に入れる操作（元の表示条件のまま）
    const menuEdit = canManage && canEditExpense(selectedExpense);
    const menuRequestDelete = canManage && ['pending', 'settlement_pending', 'settled'].includes(selectedExpense.status);
    const menuCancelApproval = canManage && selectedExpense.status === 'settlement_pending';
    const menuDeleteRejected = selectedExpense.status === 'rejected' && isOwnerOrManager;
    const hasMenu = menuEdit || menuRequestDelete || menuCancelApproval || menuDeleteRejected;
    const closeMenuThen = (fn: () => void) => { setExpenseMenu(false); fn(); };
    const excelAvailable =
      ['settlement_pending', 'settlement_review', 'settled'].includes(selectedExpense.status) ||
      (selectedExpense.status === 'delete_requested' && !!selectedExpense.approved_at);
    // 画面下の主な操作
    // 支出伺いは登録・編集・決算した本人でも、会計担当・管理者なら承認できる
    const canApprove = canManage && selectedExpense.status === 'pending';
    const canSettle = isOwnerOrManager && selectedExpense.status === 'settlement_pending';
    const canReview = canManage && selectedExpense.status === 'settlement_review';
    const canDecideDelete = isAdmin && selectedExpense.status === 'delete_requested';
    const settleChange = Math.max(0, purchaseRemaining);
    const noPurchases = purchases.length === 0;
    // 振込: 経理課が振り込むので買い出し記録は使わず、領収書を登録して決算する（決算額は予定額、お釣りなし）。
    // 以前に買い出し記録を付けた振込の伺いは、従来どおり買い出し記録で決算する
    const isTransferFlow = selectedExpense.payment_method === 'transfer' && noPurchases;
    const canEditTransferReceipts = isTransferFlow && canEditPurchase;
    const settleBlocked = isTransferFlow ? expenseReceipts.length === 0 : noPurchases;
    const thumb = (r: { id: string; url?: string | null; file_name: string }, size: number, onDelete?: () => void, busy?: boolean) => (
      <div key={r.id} style={{ position: 'relative', width: size, height: size, flex: 'none' }}>
        <a href={r.url || '#'} target="_blank" rel="noopener noreferrer" style={{ display: 'grid', placeItems: 'center', width: size, height: size, borderRadius: 12, overflow: 'hidden', background: 'var(--kw-soft)', color: 'var(--kw-sub)' }}>
          {r.url ? <img src={r.url} alt={r.file_name} decoding="async" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : <Receipt style={{ width: 22, height: 22 }} />}
        </a>
        {onDelete && (
          <button type="button" onClick={onDelete} disabled={busy} aria-label="この領収書を削除" style={{ position: 'absolute', top: -6, right: -6, width: 24, height: 24, borderRadius: '50%', background: 'var(--kw-text)', color: '#fff', display: 'grid', placeItems: 'center', border: '2px solid var(--kw-surface)' }}>
            <X style={{ width: 12, height: 12 }} />
          </button>
        )}
      </div>
    );
    const flowSection = selectedExpense.status !== 'rejected' && selectedExpense.status !== 'delete_requested' && (() => {
            const isSettled = selectedExpense.status === 'settled';
            const isAfterBuying = isSettled || selectedExpense.status === 'settlement_review';
            const storedIdx = workflowStageIndex(selectedExpense.workflow_stage);
            // 決算終了後は買い出しまでの段階（1〜5）をすべて完了扱いにする（旧データで段階が未設定でも同じ）
            const curIdx = isAfterBuying ? Math.max(storedIdx, REPORT_SUBMITTED_INDEX - 1) : storedIdx;
            const canEditWorkflow = canManage;
            return (
              <section className="kw-sec pc-accws-flow">
                <div className="kw-sec-h"><h2>業務フロー</h2></div>
                <div className="kw-card" style={{ gap: 0, paddingBottom: 6 }}>
                  <div className="kw-steps">
                    {WORKFLOW_STAGES.map((stage, i) => {
                      const s = isTransferFlow && stage.key === 'received' ? { ...stage, label: '受取済み' } : stage;
                      const isReportStep = i === REPORT_SUBMITTED_INDEX;
                      const reached = curIdx >= i;
                      const current = curIdx === i;
                      // 買い出しまでの段階は決算終了前だけ、決算報告提出済みは決算済みの時だけ変更できる
                      const editable = canEditWorkflow && (isReportStep ? isSettled : !isAfterBuying);
                      const cls = `kw-step${current ? ' is-now' : reached ? ' is-done' : ''}`;
                      // PCでは段を低く詰めるので、更新者と日付は title(マウスを乗せると出る)で読む
                      const stepTitle = current && selectedExpense.workflow_updated_by_name && selectedExpense.workflow_updated_at && storedIdx === i
                        ? `${s.label}(${selectedExpense.workflow_updated_by_name} ・ ${formatDate(selectedExpense.workflow_updated_at)})`
                        : s.label;
                      const inner = (
                        <>
                          <span className="kw-step-mark">
                            <span className="kw-step-dot">{reached && !current && <Check />}</span>
                            <span className="kw-step-line" />
                          </span>
                          <span className="kw-step-body">
                            {/* 「受取済み（買い出し中）」の括弧はPCでは2行目に小さく出す（横並びで1段の幅が狭いため） */}
                            <b style={{ color: reached ? undefined : 'var(--kw-sub)', fontWeight: current ? 700 : undefined }}>
                              {s.label.split('（')[0].split(/(?=提出済み)/).map((part, k) => <React.Fragment key={k}>{k > 0 && <wbr />}{part}</React.Fragment>)}
                              {s.label.includes('（') && <small className="kw-step-sub"><i>（</i>{s.label.split('（')[1].replace('）', '')}<i>）</i></small>}
                            </b>
                            {current && selectedExpense.workflow_stage && storedIdx === i && selectedExpense.workflow_updated_by_name && selectedExpense.workflow_updated_at && (
                              <span className="kw-step-meta" title={`${selectedExpense.workflow_updated_by_name} ・ ${formatDate(selectedExpense.workflow_updated_at)}`}><span>{selectedExpense.workflow_updated_by_name}</span><i> ・ </i><span>{formatDate(selectedExpense.workflow_updated_at)}</span></span>
                            )}
                          </span>
                        </>
                      );
                      return editable ? (
                        <button
                          key={s.key}
                          type="button"
                          className={cls}
                          style={{ textAlign: 'left', width: '100%' }}
                          aria-current={current ? 'step' : undefined}
                          title={stepTitle}
                          onClick={() => handleWorkflowStage(selectedExpense.id, current ? (i > 0 ? WORKFLOW_STAGES[i - 1].key : null) : s.key)}
                          disabled={workflowUpdating}
                        >
                          {inner}
                        </button>
                      ) : (
                        <div key={s.key} className={cls} aria-current={current ? 'step' : undefined} title={stepTitle}>{inner}</div>
                      );
                    })}
                  </div>
                </div>
              </section>
            );
          })();
    const detailRoot = (
      <div {...(isPc ? { className: 'pc-accws-pane pc-accws-detail pc-acc-detail' } : { ref: scrollMemoryRef, className: 'kw kw-enter', style: accRoot })} key="acc-expenseDetail">
        {isPc ? (
          <>
            <header className="pc-accws-ph is-detail">
              {expenseStatusBadge(selectedExpense)}
              {formatExpenseNumber(selectedExpense.request_number) && <span className="kw-num" style={{ color: 'var(--kw-sub)', fontWeight: 700, flex: 'none' }}>{formatExpenseNumber(selectedExpense.request_number)}</span>}
              <h2 className="kw-ellip">{selectedExpense.title}</h2>
              {detailLoading && <Loader2 className="animate-spin" style={{ width: 16, height: 16, color: 'var(--kw-sub)', flex: 'none' }} />}
              <span style={{ flex: 1 }} />
              <b className="kw-num" style={{ fontSize: 22, flex: 'none' }}>{formatCurrency(selectedExpense.amount)}</b>
              {hasMenu && (
                <PcMenuButton
                  label="メニュー"
                  className="kw-btn is-secondary is-sm"
                  items={[
                    ...(menuEdit ? [{ label: '編集して再提出', icon: <Pencil style={{ width: 20, height: 20, flex: 'none' }} />, onSelect: () => startEditExpense(selectedExpense) }] : []),
                    ...(menuCancelApproval ? [{ label: '承認を取り消す', icon: <RotateCcw style={{ width: 20, height: 20, flex: 'none' }} />, onSelect: () => handleCancelApproval(selectedExpense.id) }] : []),
                    ...(menuRequestDelete ? [{ label: '削除申請', icon: <Trash2 style={{ width: 20, height: 20, flex: 'none' }} />, danger: true, onSelect: () => handleRequestDelete(selectedExpense.id) }] : []),
                    ...(menuDeleteRejected ? [{ label: 'この支出伺いを削除', icon: <Trash2 style={{ width: 20, height: 20, flex: 'none' }} />, danger: true, onSelect: () => handleDeleteRejectedExpense(selectedExpense.id) }] : []),
                  ]}
                />
              )}
            </header>
          </>
        ) : (
        <header className="kw-top is-sub" style={accTop}>
          <button className="kw-icon-btn" aria-label="戻る" onClick={() => window.history.back()}><ChevronLeft /></button>
          <h1>支出伺い詳細</h1>
          {hasMenu ? (
            <button className="kw-icon-btn" aria-label="操作" onClick={() => setExpenseMenu(true)}><MoreHorizontal /></button>
          ) : <span className="kw-top-space" />}
        </header>
        )}
        <main className="kw-body" style={{ gap: 16 }}>
          {/* PCでは業務フローを上に横1列で出す */}
          {isPc && flowSection}
          <div className="pc-accws-colwrap">
          {/* 概要(PCでは状態・件名・金額を窓の見出しに出すので、ここは項目だけ) */}
          <div className="kw-card" style={{ gap: 14 }}>
            {!isPc && (
              <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  {expenseStatusBadge(selectedExpense)}
                  {formatExpenseNumber(selectedExpense.request_number) && <span className="kw-num" style={{ color: 'var(--kw-sub)', fontWeight: 700, fontSize: 14 }}>{formatExpenseNumber(selectedExpense.request_number)}</span>}
                  {detailLoading && <Loader2 className="animate-spin" style={{ width: 16, height: 16, color: 'var(--kw-sub)' }} />}
                </div>
                <h2 style={{ fontSize: 20, fontWeight: 700, lineHeight: 1.4, overflowWrap: 'anywhere' }}>{selectedExpense.title}</h2>
                <div className="kw-amount">{formatCurrency(selectedExpense.amount)}</div>
              </>
            )}
            <div style={isPc ? { display: 'flex', flexDirection: 'column', gap: 12 } : { display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 14, borderTop: '1px solid var(--kw-line)' }}>
              {/* 番号（団体・年度ごとの連番）。会計担当・管理者は押して直せる（ほかの伺いと同じ番号にもできる） */}
              {(selectedExpense.request_number != null || canManage) && (
                canManage ? (
                  <button
                    type="button"
                    onClick={() => setShowExpenseNumberDialog(true)}
                    aria-label={`番号を変更（今は${formatExpenseNumber(selectedExpense.request_number) || '番号なし'}）`}
                    style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, fontSize: 15, width: '100%', textAlign: 'left', background: 'none', border: 0, padding: 0, color: 'inherit', font: 'inherit', cursor: 'pointer' }}
                  >
                    <span style={{ color: 'var(--kw-sub)', flex: 'none' }}>番号</span>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                      <b className="kw-num" style={{ fontWeight: 600 }}>{formatExpenseNumber(selectedExpense.request_number) || '—'}</b>
                      <ChevronRight style={{ width: 18, height: 18, color: '#A3A9B5', flex: 'none' }} />
                    </span>
                  </button>
                ) : accKv('番号', formatExpenseNumber(selectedExpense.request_number))
              )}
              {accKv('支出項目', selectedExpense.budget_item_name || '—')}
              {/* カテゴリ（ラベル）。管理者・会計担当・申請者本人は変更できる */}
              {(() => {
                const cat = resolveCategory(selectedExpense);
                const canChangeCategory = isOwnerOrManager && categories.length > 0;
                const currentId = selectedExpense.category_id || '';
                const currentInList = !currentId || categories.some(c => c.id === currentId);
                return (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, fontSize: 15 }}>
                    <span style={{ color: 'var(--kw-sub)', flex: 'none' }}>カテゴリ</span>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, position: 'relative' }}>
                      {updatingExpenseCategory && <Loader2 className="animate-spin" style={{ width: 16, height: 16, color: 'var(--kw-sub)' }} />}
                      {cat ? <CategoryChip name={cat.name} color={cat.color} /> : <b style={{ fontWeight: 600 }}>カテゴリなし</b>}
                      {canChangeCategory && <ChevronRight style={{ width: 18, height: 18, color: '#A3A9B5', flex: 'none' }} />}
                      {canChangeCategory && (
                        <select
                          value={currentId}
                          disabled={updatingExpenseCategory}
                          onChange={(e) => handleChangeExpenseCategory(selectedExpense.id, e.target.value || null)}
                          aria-label="カテゴリを変更"
                          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', opacity: 0, fontSize: 16 }}
                        >
                          <option value="">カテゴリなし</option>
                          {categories.map((c) => (
                            <option key={c.id} value={c.id}>{c.name}</option>
                          ))}
                          {/* 一覧に無いカテゴリが付いている場合（取得前など）は選択肢として残す */}
                          {!currentInList && <option value={currentId}>{cat?.name || '（不明なカテゴリ）'}</option>}
                        </select>
                      )}
                    </span>
                  </div>
                );
              })()}
              {selectedExpense.payment_method && accKv('支払方法', paymentMethodLabels[selectedExpense.payment_method] || selectedExpense.payment_method)}
              {accKv('申請者', selectedExpense.created_by_name || '—')}
              {accKv('申請日', formatDate(selectedExpense.created_at))}
              {/* 編集して再提出された場合は、最後に再提出した人と日付 */}
              {selectedExpense.resubmitted_at && accKv('再提出', `${selectedExpense.resubmitted_by_name || '—'} ・ ${formatDate(selectedExpense.resubmitted_at)}`)}
              {selectedExpense.approved_by_name && accKv(selectedExpense.status === 'rejected' ? '却下者' : '承認者', selectedExpense.approved_by_name)}
              {selectedExpense.approved_by_name && selectedExpense.approved_at && accKv(selectedExpense.status === 'rejected' ? '却下日' : '承認日', formatDate(selectedExpense.approved_at))}
            </div>
          </div>

          {/* 内訳 */}
          <section className="kw-sec">
            <div className="kw-sec-h"><h2>内訳</h2></div>
            <div className="kw-group">
              {parsedItems.map((item, i) => (
                <div key={i} className="kw-row" style={{ alignItems: 'flex-start', paddingTop: 14, paddingBottom: 14 }}>
                  <span className="kw-row-main" style={{ gap: 3 }}>
                    <b style={{ overflowWrap: 'anywhere' }}>{item.name}</b>
                    {item.note && <span style={{ overflowWrap: 'anywhere' }}>{itemNoteLabel} {item.note}</span>}
                    {hasAmounts && hasUnitPrice && (item.unitPrice > 0 || item.quantity > 0) && (
                      <span className="kw-num">
                        {item.unitPrice > 0 && <>単価 {formatCurrency(item.unitPrice)}</>}
                        {item.unitPrice > 0 && item.quantity > 0 && ' ・ '}
                        {item.quantity > 0 && <>個数 {item.quantity}</>}
                      </span>
                    )}
                  </span>
                  {hasAmounts && <b className="kw-num" style={{ flex: 'none' }}>{formatCurrency(item.amount)}</b>}
                </div>
              ))}
              {hasAmounts && (
                <div className="kw-row" style={{ minHeight: 56 }}>
                  <span className="kw-row-main"><b>合計</b></span>
                  <b className="kw-num" style={{ fontSize: 17, flex: 'none' }}>{formatCurrency(selectedExpense.amount)}</b>
                </div>
              )}
            </div>
          </section>

          {/* 決算情報（決算済み・決算承認待ちの場合） */}
          {(selectedExpense.status === 'settled' || selectedExpense.status === 'settlement_review') && (
            <section className="kw-sec">
              <div className="kw-sec-h">
                <h2>{selectedExpense.status === 'settlement_review' ? '決算報告内容（承認待ち）' : '決算情報'}</h2>
                {selectedExpense.status === 'settled' && (selectedExpense.purchases || []).length === 0 && isOwnerOrManager && !showChangeAmountEdit && (
                  <button
                    className="kw-btn is-text"
                    onClick={() => {
                      setEditChangeAmount(String(selectedExpense.change_amount || 0));
                      setShowChangeAmountEdit(true);
                    }}
                  >
                    お釣りを修正
                  </button>
                )}
              </div>
              {showChangeAmountEdit ? (
                <>
                  <div className="kw-form">
                    <div className="kw-form-row">
                      <label htmlFor="acc-change-amount">お釣り</label>
                      <span style={{ color: 'var(--kw-sub)' }}>¥</span>
                      <input id="acc-change-amount" type="number" inputMode="numeric" value={editChangeAmount} onChange={(e) => setEditChangeAmount(e.target.value)} placeholder="0" min="0" style={{ textAlign: 'right' }} />
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 10 }}>
                    <button className="kw-btn is-white is-sm" style={{ flex: 1 }} onClick={() => setShowChangeAmountEdit(false)}>キャンセル</button>
                    <button className="kw-btn is-tonal is-sm" style={{ flex: 1 }} onClick={handleUpdateChangeAmount} disabled={updatingChangeAmount}>{updatingChangeAmount ? '更新中...' : '更新'}</button>
                  </div>
                </>
              ) : (
                <div className="kw-card" style={{ gap: 12 }}>
                  {selectedExpense.settled_amount != null && accKv('決算額', formatCurrency(selectedExpense.settled_amount))}
                  {selectedExpense.change_amount != null && selectedExpense.change_amount > 0 && accKv('お釣り', formatCurrency(selectedExpense.change_amount))}
                  {selectedExpense.settled_by_name && accKv('決算者', selectedExpense.settled_by_name)}
                  {selectedExpense.settled_at && accKv(selectedExpense.status === 'settlement_review' ? '決算報告日' : '決算日', formatDate(selectedExpense.settled_at))}
                  {selectedExpense.status === 'settled' && selectedExpense.settlement_approved_by_name && accKv('承認者', selectedExpense.settlement_approved_by_name)}
                  {selectedExpense.status === 'settled' && selectedExpense.settlement_approved_by_name && selectedExpense.settlement_approved_at && accKv('承認日', formatDate(selectedExpense.settlement_approved_at))}
                </div>
              )}
            </section>
          )}

          {/* 業務フロー（大学への提出〜入金〜決算報告）: 印刷待ち→押印待ち→押印済み→提出済み→受取済み（買い出し中）→（決算終了・決算承認）→決算報告提出済み。
              ここで設定した段階が支出伺いのステータスとして表示される。最終段階「決算報告提出済み」は決算承認後（決算済み）にだけ設定できる */}
          {!isPc && flowSection}

          {/* 途中決算（買い出し記録）: 決算待ちの間、複数回の買い出しを記録して残金を把握する */}
          {/* 振込: 領収書を登録して決算する（買い出し記録は使わない） */}
          {canEditTransferReceipts && (
            <section className="kw-sec">
              <div className="kw-sec-h"><h2>領収書</h2></div>
              <div className="kw-card" style={{ gap: 10 }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                  {expenseReceipts.map(r => thumb(r, 64, () => handleDeleteReceipt(r.id), deletingReceiptId === r.id || addingReceipt))}
                  <button type="button" disabled={addingReceipt} aria-label="領収書を追加" onClick={() => addReceiptFileRef.current?.click()} style={{ width: 64, height: 64, borderRadius: 12, background: 'var(--kw-soft)', color: 'var(--kw-sub)', display: 'grid', placeItems: 'center' }}>
                    {addingReceipt ? <Loader2 className="animate-spin" style={{ width: 22, height: 22 }} /> : <ImagePlus style={{ width: 22, height: 22 }} />}
                  </button>
                  <button type="button" disabled={addingReceipt} aria-label="カメラで領収書を追加" onClick={() => addReceiptCameraRef.current?.click()} style={{ width: 64, height: 64, borderRadius: 12, background: 'var(--kw-soft)', color: 'var(--kw-sub)', display: 'grid', placeItems: 'center' }}>
                    <Camera style={{ width: 22, height: 22 }} />
                  </button>
                </div>
                <input ref={addReceiptFileRef} type="file" accept="image/*" multiple hidden onChange={handleAddReceipt} />
                <input ref={addReceiptCameraRef} type="file" accept="image/*" capture="environment" hidden onChange={handleAddReceipt} />
              </div>
            </section>
          )}

          {!isTransferFlow && (selectedExpense.status === 'settlement_pending' || purchases.length > 0) && (
            <section className="kw-sec">
              <div className="kw-sec-h">
                <h2>買い出し記録</h2>
                {canEditPurchase && !showPurchaseForm && (
                  <button className="kw-btn is-text" onClick={() => setShowPurchaseForm(true)}><Plus />追加</button>
                )}
              </div>
              {/* 予定額 / 使用済み / 残金 */}
              <div className="kw-card" style={{ flexDirection: 'row', gap: 8, padding: '16px 12px' }}>
                {([['予定額', selectedExpense.amount, undefined], ['使用済み', purchaseTotal, undefined], ['残金', purchaseRemaining, purchaseRemaining < 0 ? 'var(--kw-ng)' : 'var(--kw-ok)']] as [string, number, string | undefined][]).map(([label, value, color]) => (
                  <div key={label} style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2, alignItems: 'center' }}>
                    <span className="kw-sub" style={{ fontWeight: 600 }}>{label}</span>
                    <b className="kw-num" style={{ fontSize: 16, color }}>{formatCurrency(value)}</b>
                  </div>
                ))}
              </div>
              {/* 登録済み買い出し記録への領収書追加用の隠しinput（追加先は purchaseReceiptTargetRef で指定） */}
              <input
                ref={purchaseReceiptFileRef}
                type="file"
                accept="image/*"
                multiple
                hidden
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
                hidden
                onChange={e => {
                  const files = Array.from(e.target.files || []) as File[];
                  const target = purchaseReceiptTargetRef.current;
                  e.target.value = '';
                  if (target && files.length > 0) handleAddPurchaseReceipts(target, files);
                }}
              />
              {/* 買い出し回リスト */}
              {purchases.map((p, i) => {
                const pReceipts = (selectedExpense.receipts || []).filter(r => r.purchase_id === p.id);
                const editable = canEditPurchaseReceipts(p, selectedExpense);
                const busy = purchaseReceiptBusyId === p.id;
                return (
                  <div key={p.id} className="kw-card" style={{ gap: 10 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <span className="kw-pill">{i + 1}回目</span>
                      <b className="kw-num" style={{ fontSize: 18, flex: 1 }}>{formatCurrency(p.amount)}</b>
                      {canEditPurchase && (
                        <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)', width: 36, height: 36 }} onClick={() => handleDeletePurchase(p.id)} disabled={deletingPurchaseId === p.id} aria-label="削除">
                          {deletingPurchaseId === p.id ? <Loader2 className="animate-spin" /> : <Trash2 style={{ width: 18, height: 18 }} />}
                        </button>
                      )}
                    </div>
                    {p.note && accKv('購入場所', p.note)}
                    {p.memo && accKv('備考', <span style={{ whiteSpace: 'pre-wrap' }}>{p.memo}</span>)}
                    <span className="kw-sub">{p.created_by_name || '—'} ・ {formatDate(p.created_at)}</span>
                    {(pReceipts.length > 0 || editable) && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, paddingTop: 4 }}>
                        {pReceipts.map(r => thumb(r, 64, editable ? () => handleDeletePurchaseReceipt(p.id, r.id) : undefined, busy))}
                        {editable && (
                          <>
                            <button type="button" disabled={busy} aria-label="領収書を追加" onClick={() => { purchaseReceiptTargetRef.current = p.id; purchaseReceiptFileRef.current?.click(); }} style={{ width: 64, height: 64, borderRadius: 12, background: 'var(--kw-soft)', color: 'var(--kw-sub)', display: 'grid', placeItems: 'center' }}>
                              {busy ? <Loader2 className="animate-spin" style={{ width: 22, height: 22 }} /> : <ImagePlus style={{ width: 22, height: 22 }} />}
                            </button>
                            <button type="button" disabled={busy} aria-label="カメラで領収書を追加" onClick={() => { purchaseReceiptTargetRef.current = p.id; purchaseReceiptCameraRef.current?.click(); }} style={{ width: 64, height: 64, borderRadius: 12, background: 'var(--kw-soft)', color: 'var(--kw-sub)', display: 'grid', placeItems: 'center' }}>
                              <Camera style={{ width: 22, height: 22 }} />
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
              {/* 追加フォーム（会計・管理者・作成者、決算待ちのみ） */}
              {canEditPurchase && showPurchaseForm && (
                <div className="kw-swap" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div className="kw-form">
                    <div className="kw-form-row">
                      <label htmlFor="acc-purchase-amount">使った金額</label>
                      <span style={{ color: 'var(--kw-sub)' }}>¥</span>
                      <input id="acc-purchase-amount" type="number" inputMode="numeric" value={purchaseAmount} onChange={e => setPurchaseAmount(e.target.value)} placeholder="0" min="0" style={{ textAlign: 'right' }} />
                    </div>
                    <div className="kw-form-row">
                      <label htmlFor="acc-purchase-note">購入場所</label>
                      <input id="acc-purchase-note" type="text" value={purchaseNote} onChange={e => setPurchaseNote(e.target.value)} placeholder="例: ○○スーパー 高崎店" style={{ textAlign: 'right' }} />
                    </div>
                    <div className="kw-form-row">
                      <label htmlFor="acc-purchase-memo">備考</label>
                      <input id="acc-purchase-memo" type="text" value={purchaseMemo} onChange={e => setPurchaseMemo(e.target.value)} placeholder="任意" style={{ textAlign: 'right' }} />
                    </div>
                    <div className="kw-form-row">
                      <label>領収書</label>
                      <span style={{ flex: 1, textAlign: 'right', color: purchaseFiles.length > 0 ? undefined : '#9AA0AC' }}>{purchaseFiles.length > 0 ? `${purchaseFiles.length}件` : '任意'}</span>
                      <button type="button" className="kw-icon-btn" style={{ background: 'var(--kw-soft)', width: 40, height: 40 }} aria-label="ライブラリから選ぶ" onClick={() => purchaseFileRef.current?.click()}><ImagePlus /></button>
                      <button type="button" className="kw-icon-btn" style={{ background: 'var(--kw-soft)', width: 40, height: 40 }} aria-label="カメラで撮る" onClick={() => purchaseCameraRef.current?.click()}><Camera /></button>
                      {/* FileList は value='' でクリアされるため、先に配列へコピーしてから state に入れる（遅延評価だと空になる） */}
                      <input ref={purchaseFileRef} type="file" accept="image/*" multiple hidden onChange={e => { const files = Array.from(e.target.files || []) as File[]; if (files.length > 0) setPurchaseFiles(prev => [...prev, ...files]); e.target.value = ''; }} />
                      <input ref={purchaseCameraRef} type="file" accept="image/*" capture="environment" hidden onChange={e => { const files = Array.from(e.target.files || []) as File[]; if (files.length > 0) setPurchaseFiles(prev => [...prev, ...files]); e.target.value = ''; }} />
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 10 }}>
                    <button className="kw-btn is-white is-sm" style={{ flex: 1 }} onClick={() => { setShowPurchaseForm(false); setPurchaseAmount(''); setPurchaseNote(''); setPurchaseMemo(''); setPurchaseFiles([]); }}>キャンセル</button>
                    <button className="kw-btn is-tonal is-sm" style={{ flex: 1 }} onClick={handleAddPurchase} disabled={addingPurchase}>
                      {addingPurchase ? <><Loader2 className="animate-spin" />記録中...</> : '買い出しを記録'}
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}

          {/* 領収書（表示のみ）: 買い出し記録・決算で登録された領収書をまとめて表示。追加は買い出し記録/決算から行う */}
          {!canEditTransferReceipts && selectedExpense.receipts && selectedExpense.receipts.length > 0 && (
            <div className="kw-group">
              <button type="button" className="kw-row" style={{ width: '100%', textAlign: 'left' }} aria-expanded={showReceipts} onClick={() => setShowReceipts(!showReceipts)}>
                <Receipt style={{ width: 20, height: 20, color: 'var(--kw-sub)', flex: 'none' }} />
                <span className="kw-row-main"><b>領収書</b></span>
                <span className="kw-sub kw-num">{selectedExpense.receipts.length}件</span>
                <ChevronRight style={{ width: 18, height: 18, color: '#A3A9B5', flex: 'none', transform: showReceipts ? 'rotate(90deg)' : undefined, transition: 'transform .2s' }} />
              </button>
              {showReceipts && (
                <div className="kw-swap" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, padding: '4px 18px 18px' }}>
                  {selectedExpense.receipts.map((receipt) => thumb(receipt, 84))}
                </div>
              )}
            </div>
          )}

          {/* 出力: 決算承認後（決算済み）に決算報告書（KPAL: KPAL決算報告書 / それ以外: 藤龍祭決算報告書）。
              支出伺票のエクセル出力は支出伺いが承認された後のみ可能（承認待ちは無効表示、却下・未承認の削除待ちは非表示） */}
          {(selectedExpense.status === 'settled' || excelAvailable || selectedExpense.status === 'pending') && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {selectedExpense.status === 'settled' && (
                <>
                  <ExcelPagesNotice docLabel="決算報告書" rowLabel="買い出し記録" rowCount={Math.max(1, purchases.length)} rowsPerPage={KPAL_SETTLEMENT_ITEMS_PER_PAGE} />
                  <button className="kw-btn is-white is-block" onClick={() => handleExportSettlementExcel(selectedExpense)}><Download />決算報告書を出力</button>
                </>
              )}
              {excelAvailable ? (
                <>
                  <ExcelPagesNotice
                    docLabel={isKpalExcelFormat ? '予算案報告書' : '支出伺票'}
                    rowLabel="内訳"
                    rowCount={parsedItems.length}
                    rowsPerPage={isKpalExcelFormat ? KPAL_ITEMS_PER_PAGE : ITEMS_PER_EXCEL_PAGE}
                  />
                  <button className="kw-btn is-white is-block" onClick={() => handleExportExcel(selectedExpense)}><Download />エクセルで出力</button>
                </>
              ) : selectedExpense.status === 'pending' ? (
                <button className="kw-btn is-white is-block" disabled title="支出伺いが承認されるとエクセルで出力できます"><Download />エクセルで出力</button>
              ) : null}
            </div>
          )}

          {/* 自分が出した申請は別の人が承認する */}
          {selectedExpense.status === 'delete_requested' && (!isAdmin || isOwnDeleteBlocked(selectedExpense.delete_requested_by)) && (
            <div className="kw-note"><Clock />{isAdmin ? '別の管理者の承認待ちです' : '削除申請中です'}</div>
          )}
          </div>
        </main>

        {/* 画面下の主な操作 */}
        {canApprove && (
          <div className="kw-actionbar" style={accBar}>
            <button className="kw-btn is-danger" onClick={() => handleExpenseAction(selectedExpense.id, 'reject')}>却下する</button>
            <button className="kw-btn is-primary" onClick={() => handleExpenseAction(selectedExpense.id, 'approve')}>承認する</button>
          </div>
        )}
        {/* 決算待ち → 決算終了（管理者・会計・作成者）: 買い出し記録の登録を締め切り、決算承認待ちへ */}
        {canSettle && (
          <div className="kw-actionbar" style={accBar}>
            <button className="kw-btn is-primary" onClick={() => setShowSettlementForm(true)}><CheckCircle2 />決算終了</button>
          </div>
        )}
        {/* 決算承認待ち → 承認/取り消し（決算報告をした本人以外の管理者・会計） */}
        {canReview && (
          <div className="kw-actionbar" style={accBar}>
            <button className="kw-btn is-white" onClick={() => handleSettlementReview(selectedExpense.id, 'reject')} disabled={settling}>取り消す</button>
            <button className="kw-btn is-primary" onClick={() => handleSettlementReview(selectedExpense.id, 'approve')} disabled={settling}>
              {settling ? <Loader2 className="animate-spin" /> : null}承認する
            </button>
          </div>
        )}
        {/* 管理者の削除承認/却下 */}
        {canDecideDelete && (
          <div className="kw-actionbar" style={accBar}>
            <button className="kw-btn is-white" onClick={() => handleDeleteAction(selectedExpense.id, 'reject-delete')}>削除を却下</button>
            {!isOwnDeleteBlocked(selectedExpense.delete_requested_by) && (
              <button className="kw-btn is-danger" onClick={() => handleDeleteAction(selectedExpense.id, 'approve-delete')}>削除を承認</button>
            )}
          </div>
        )}

        {/* 「…」の操作 */}
        {expenseMenuModal.render && createPortal(
          <div className={`kw${expenseMenuModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
            <button className="kw-scrim" aria-label="閉じる" onClick={expenseMenuModal.requestClose} />
            <div className="kw-sheet" style={{ gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
              <span className="kw-grab" />
              <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
                {menuEdit && (
                  <button type="button" className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => closeMenuThen(() => startEditExpense(selectedExpense))}>
                    <Pencil style={{ width: 20, height: 20, flex: 'none' }} /><span className="kw-row-main"><b>編集して再提出</b></span>
                  </button>
                )}
                {menuCancelApproval && (
                  <button type="button" className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => closeMenuThen(() => handleCancelApproval(selectedExpense.id))}>
                    <RotateCcw style={{ width: 20, height: 20, flex: 'none' }} /><span className="kw-row-main"><b>承認を取り消す</b></span>
                  </button>
                )}
                {menuRequestDelete && (
                  <button type="button" className="kw-row" style={{ width: '100%', textAlign: 'left', color: 'var(--kw-ng)' }} onClick={() => closeMenuThen(() => handleRequestDelete(selectedExpense.id))}>
                    <Trash2 style={{ width: 20, height: 20, flex: 'none' }} /><span className="kw-row-main"><b>削除申請</b></span>
                  </button>
                )}
                {menuDeleteRejected && (
                  <button type="button" className="kw-row" style={{ width: '100%', textAlign: 'left', color: 'var(--kw-ng)' }} onClick={() => closeMenuThen(() => handleDeleteRejectedExpense(selectedExpense.id))}>
                    <Trash2 style={{ width: 20, height: 20, flex: 'none' }} /><span className="kw-row-main"><b>この支出伺いを削除</b></span>
                  </button>
                )}
              </div>
            </div>
          </div>
        , document.body)}

        {/* 決算終了の確認: 買い出し記録の合計から決算額・お釣りを自動算出して表示 */}
        {settleModal.render && canSettle && createPortal(
          <div className={`kw${settleModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
            <button className="kw-scrim" aria-label="閉じる" onClick={settleModal.requestClose} />
            <div className="kw-sheet" style={{ gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
              <span className="kw-grab" />
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <h2 style={{ flex: 1 }}>決算終了の確認</h2>
                <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={settleModal.requestClose}><X /></button>
              </div>
              {isTransferFlow ? (
                expenseReceipts.length === 0 ? (
                  <div className="kw-note"><AlertTriangle />領収書を登録してください</div>
                ) : (
                  <div className="kw-card" style={{ background: 'var(--kw-soft)', gap: 12 }}>
                    {accKv('支払方法', '振込')}
                    {accKv('決算額', formatCurrency(selectedExpense.amount))}
                    {accKv('領収書', `${expenseReceipts.length}件`)}
                  </div>
                )
              ) : noPurchases ? (
                <div className="kw-note"><AlertTriangle />買い出し記録がありません</div>
              ) : (
                <div className="kw-card" style={{ background: 'var(--kw-soft)', gap: 12 }}>
                  {accKv('予定額', formatCurrency(selectedExpense.amount))}
                  {accKv(`使った金額（買い出し ${purchases.length}回）`, formatCurrency(purchaseTotal))}
                  {accKv('決算額', formatCurrency(purchaseTotal))}
                  {accKv('お釣り（残金）', <span style={{ color: purchaseRemaining < 0 ? 'var(--kw-ng)' : 'var(--kw-ok)' }}>{formatCurrency(settleChange)}</span>)}
                  {purchaseRemaining < 0 && accKv('予定額からの超過', <span style={{ color: 'var(--kw-ng)' }}>{formatCurrency(-purchaseRemaining)}</span>)}
                </div>
              )}
              <button className="kw-btn is-primary is-block" onClick={() => handleSettle(selectedExpense.id)} disabled={settling || settleBlocked}>
                {settling ? <Loader2 className="animate-spin" /> : <CheckCircle2 />}
                {settling ? '処理中...' : '決算を終了して承認待ちにする'}
              </button>
            </div>
          </div>
        , document.body)}
        <ExpenseNumberDialog
          isOpen={showExpenseNumberDialog}
          currentNumber={selectedExpense.request_number}
          saving={savingExpenseNumber}
          onSave={(n) => handleChangeExpenseNumber(selectedExpense.id, n)}
          onCancel={() => { if (!savingExpenseNumber) setShowExpenseNumberDialog(false); }}
        />
      </div>
    );
    if (!isPc) return detailRoot;
    // PC: 左に支出伺いの一覧(選んでいた予算項目のもの。全体から開いたときは全体)、右に詳細
    const fromBudget = !!selectedBudget && selectedExpense.budget_item_id === selectedBudget.id;
    const sideRows = fromBudget ? detailExpenses : (searchData?.expenses ?? []);
    const sideList = sideRows.some(e => e.id === selectedExpense.id) ? sideRows : [selectedExpense, ...sideRows];
    return renderPcShell((
      <>
        {/* 一覧へ戻る操作は左上の文字つきの「戻る」に一本化する(詳細の右上の「閉じる」は置かない) */}
        <div className="pc-accws-ph pc-accws-ph-back">
          <button type="button" className="pc-acc-back" title={fromBudget ? '予算項目の一覧に戻る' : '一覧に戻る'} onClick={() => window.history.back()}><ChevronLeft />戻る</button>
          <h2 className="kw-ellip">{fromBudget ? selectedBudget!.name : 'すべての支出伺い'}</h2><small>{sideList.length}件</small>
        </div>
        <div className="pc-accws-scroll">
          {sideList.map((expense) => {
            const on = expense.id === selectedExpense.id;
            return (
              <button key={expense.id} type="button" className={`pc-accws-b${on ? ' is-on' : ''}`} aria-current={on ? 'true' : undefined} onClick={() => { if (!on) openExpenseDetail(expense, true); }}>
                <span className="pc-accws-b-top"><b>{expense.title}</b><em className="kw-num">{formatCurrency(expense.amount)}</em></span>
                <span className="pc-accws-b-sub">{expenseStatusBadge(on ? selectedExpense : expense)}<span>{formatExpenseNumber((on ? selectedExpense : expense).request_number) ? `${formatExpenseNumber((on ? selectedExpense : expense).request_number)} ・ ` : ''}{expense.created_by_name} ・ {formatDate(expense.created_at)}</span></span>
              </button>
            );
          })}
        </div>
      </>
    ), detailRoot);
  }

  return null;
}
