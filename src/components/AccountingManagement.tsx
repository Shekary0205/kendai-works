import React, { useState, useEffect } from 'react';
import { ArrowLeft, Plus, Loader2, Wallet, CheckCircle2, XCircle, Clock, ChevronRight, FileText, Trash2, Download, FileDown } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import ExcelJS from 'exceljs';
import { jsPDF } from 'jspdf';

interface BudgetItem {
  id: string;
  name: string;
  description: string | null;
  budget_amount: number;
  spent_amount: number;
  remaining: number;
  status: 'pending' | 'approved' | 'rejected';
  created_by: string;
  created_by_name: string | null;
  approved_by_name: string | null;
  approved_at: string | null;
  created_at: string;
}

interface ExpenseRequest {
  id: string;
  budget_item_id: string;
  budget_item_name?: string;
  title: string;
  items: string;
  amount: number;
  status: 'pending' | 'approved' | 'rejected' | 'delete_requested';
  created_by: string;
  created_by_name: string | null;
  approved_by_name: string | null;
  approved_at: string | null;
  created_at: string;
}

interface AccountingManagementProps {
  organizationName: string;
  organizationId: string;
  currentUserId: string;
  currentUserName: string;
  currentUserRole: 'admin' | 'member' | 'accountant';
  onBack: () => void;
}

type ViewType = 'list' | 'addBudget' | 'addExpense' | 'budgetDetail' | 'expenseDetail';

export function AccountingManagement({
  organizationName,
  organizationId,
  currentUserId,
  currentUserName,
  currentUserRole,
  onBack,
}: AccountingManagementProps) {
  const [view, setView] = useState<ViewType>('list');
  const [budgetItems, setBudgetItems] = useState<BudgetItem[]>([]);
  const [expenses, setExpenses] = useState<ExpenseRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  // 予算項目登録フォーム
  const [budgetForm, setBudgetForm] = useState({ name: '', description: '', budgetAmount: '' });

  // 支出伺いフォーム（表形式内訳）
  const [expenseTitle, setExpenseTitle] = useState('');
  const [expenseBudgetItemId, setExpenseBudgetItemId] = useState('');
  const [expenseItems, setExpenseItems] = useState<{ name: string; amount: string }[]>([{ name: '', amount: '' }]);

  // 詳細表示
  const [selectedBudget, setSelectedBudget] = useState<BudgetItem | null>(null);
  const [selectedExpense, setSelectedExpense] = useState<ExpenseRequest | null>(null);
  const [detailExpenses, setDetailExpenses] = useState<ExpenseRequest[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);

  const supabase = createClient();
  const isAdmin = currentUserRole === 'admin';
  const isAccountant = currentUserRole === 'accountant';

  const getSession = async () => {
    const { data: { session } } = await supabase.auth.getSession();
    return session;
  };

  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/accounting/${organizationId}`;

  // 予算項目一覧取得
  const fetchBudgetItems = async () => {
    try {
      const session = await getSession();
      if (!session) return;

      const response = await fetch(`${apiBase}/budget-items`, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });

      if (response.ok) {
        const result = await response.json();
        const items = result.items || [];
        setBudgetItems(items);

        // selectedBudgetがある場合は最新データで更新
        if (selectedBudget) {
          const updated = items.find((item: BudgetItem) => item.id === selectedBudget.id);
          if (updated) {
            setSelectedBudget(updated);
          }
        }
      }
    } catch (error) {
      console.error('Fetch budget items error:', error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchBudgetItems();
  }, [organizationId]);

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
      setView('list');
      fetchBudgetItems();
    } catch (error) {
      console.error('Create budget error:', error);
      alert('予算項目の登録に失敗しました');
    } finally {
      setSubmitting(false);
    }
  };

  // 支出伺い登録
  const handleCreateExpense = async () => {
    if (!expenseBudgetItemId || !expenseTitle) {
      alert('名目と支出項目を入力してください');
      return;
    }

    const validItems = expenseItems.filter(item => item.name.trim() && Number(item.amount) > 0);
    if (validItems.length === 0) {
      alert('品目と金額を1件以上入力してください');
      return;
    }

    setSubmitting(true);
    try {
      const session = await getSession();
      if (!session) return;

      const response = await fetch(`${apiBase}/expenses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          budgetItemId: expenseBudgetItemId,
          title: expenseTitle,
          items: validItems.map(item => ({ name: item.name.trim(), amount: Number(item.amount) })),
        }),
      });

      const result = await response.json();
      if (!response.ok) {
        alert(result.error || '登録に失敗しました');
        return;
      }

      alert('支出伺いを提出しました。会計担当の承認をお待ちください。');
      setExpenseTitle('');
      setExpenseBudgetItemId('');
      setExpenseItems([{ name: '', amount: '' }]);
      setView('list');
      fetchBudgetItems();
    } catch (error) {
      console.error('Create expense error:', error);
      alert('支出伺いの登録に失敗しました');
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

      alert(action === 'approve' ? '承認しました' : '却下しました');
      // 詳細画面にいる場合はリロード
      if (selectedBudget) {
        fetchBudgetDetail(selectedBudget.id);
      }
      if (selectedExpense) {
        setSelectedExpense({ ...selectedExpense, status: action === 'approve' ? 'approved' : 'rejected' });
      }
      fetchBudgetItems();
    } catch (error) {
      console.error(`Expense ${action} error:`, error);
      alert('処理に失敗しました');
    }
  };

  // 支出削除依頼
  const handleRequestDelete = async (expenseId: string) => {
    if (!confirm('この支出伺いの削除を依頼しますか？会計担当の承認が必要です。')) return;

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
        return;
      }

      alert('削除依頼を送信しました。会計担当の承認をお待ちください。');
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
        setView(selectedBudget ? 'budgetDetail' : 'list');
      } else {
        alert('削除依頼を却下しました。');
        if (selectedExpense) {
          setSelectedExpense({ ...selectedExpense, status: 'approved' });
        }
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

  // 予算項目詳細（支出一覧）
  const fetchBudgetDetail = async (budgetItemId: string) => {
    setDetailLoading(true);
    try {
      const session = await getSession();
      if (!session) return;

      const response = await fetch(`${apiBase}/expenses?budgetItemId=${budgetItemId}`, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });

      if (response.ok) {
        const result = await response.json();
        setDetailExpenses(result.expenses || []);
      }
    } catch (error) {
      console.error('Fetch budget detail error:', error);
    } finally {
      setDetailLoading(false);
    }
  };

  const openBudgetDetail = (item: BudgetItem) => {
    setSelectedBudget(item);
    fetchBudgetDetail(item.id);
    setView('budgetDetail');
  };

  const openExpenseDetail = async (expense: ExpenseRequest) => {
    // budget_item_nameがない場合はAPIから詳細取得
    if (!expense.budget_item_name) {
      try {
        const session = await getSession();
        if (session) {
          const response = await fetch(`${apiBase}/expenses/${expense.id}`, {
            headers: { 'Authorization': `Bearer ${session.access_token}` },
          });
          if (response.ok) {
            const result = await response.json();
            setSelectedExpense(result.expense);
            setView('expenseDetail');
            return;
          }
        }
      } catch (error) {
        console.error('Fetch expense detail error:', error);
      }
    }
    setSelectedExpense(expense);
    setView('expenseDetail');
  };

  const formatDate = (dateStr: string) => {
    return new Date(dateStr).toLocaleDateString('ja-JP', { year: 'numeric', month: 'short', day: 'numeric' });
  };

  const formatCurrency = (amount: number) => {
    return `¥${amount.toLocaleString()}`;
  };

  const statusBadge = (status: string) => {
    switch (status) {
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

  // 内訳データを解析
  const parseExpenseItems = (items: string): { name: string; amount: number }[] => {
    try {
      const parsed = JSON.parse(items);
      if (Array.isArray(parsed)) {
        return parsed.map((item: any) => ({ name: item.name || '', amount: Number(item.amount) || 0 }));
      }
    } catch {
      // 旧データ（テキスト形式）の場合はそのまま1行で返す
    }
    return [{ name: items, amount: 0 }];
  };

  // 内訳行の更新
  const updateExpenseItem = (index: number, field: 'name' | 'amount', value: string) => {
    const newItems = [...expenseItems];
    newItems[index] = { ...newItems[index], [field]: value };
    setExpenseItems(newItems);
  };

  const addExpenseItem = () => {
    setExpenseItems([...expenseItems, { name: '', amount: '' }]);
  };

  const removeExpenseItem = (index: number) => {
    if (expenseItems.length <= 1) return;
    setExpenseItems(expenseItems.filter((_, i) => i !== index));
  };

  const expenseTotal = expenseItems.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);

  // Excel出力
  const handleExportExcel = async (expense: ExpenseRequest) => {
    try {
      // テンプレートを取得
      const response = await fetch('/expense_template.xlsx');
      const arrayBuffer = await response.arrayBuffer();

      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(arrayBuffer);
      const ws = wb.worksheets[0];

      // 日付を入力 (R7, A7:E7 merged)
      const expenseDate = new Date(expense.created_at);
      const year = expenseDate.getFullYear() - 2018; // 令和年
      const month = expenseDate.getMonth() + 1;
      const day = expenseDate.getDate();
      const cellA7 = ws.getCell('A7');
      cellA7.value = `令和${year}年${month}月${day}日`;

      // 請求者氏名を入力 (R8, J8:O8 merged)
      const cellJ8 = ws.getCell('J8');
      cellJ8.value = expense.created_by_name || '';

      // 内訳データを解析
      const parsedItems = parseExpenseItems(expense.items);

      // 内訳を入力 (R10-R19)
      // 内容: A列 (A10:F10 merged), 金額: I列 (I10:L10 merged)
      parsedItems.forEach((item, index) => {
        if (index >= 10) return; // 最大10行
        const rowNum = 10 + index;
        // 内容（購入品目）
        const cellA = ws.getCell(`A${rowNum}`);
        cellA.value = item.name;
        // 金額
        const cellI = ws.getCell(`I${rowNum}`);
        cellI.value = item.amount;
      });

      // 支出事由を入力 (R21, C21:P21 merged)
      const cellC21 = ws.getCell('C21');
      cellC21.value = expense.title;

      // Excelファイルをダウンロード
      const buffer = await wb.xlsx.writeBuffer();
      const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `支出伺い票_${expense.title}_${expenseDate.getFullYear()}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}.xlsx`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (error) {
      console.error('Excel export error:', error);
      alert('Excel出力に失敗しました');
    }
  };

  // PDF出力
  const handleExportPdf = async (expense: ExpenseRequest) => {
    try {
      // フォントを取得
      const fontResponse = await fetch('/NotoSansJP-Regular.ttf');
      const fontBuffer = await fontResponse.arrayBuffer();
      const fontBase64 = btoa(
        new Uint8Array(fontBuffer).reduce((data, byte) => data + String.fromCharCode(byte), '')
      );

      const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });

      // フォント登録
      doc.addFileToVFS('NotoSansJP-Regular.ttf', fontBase64);
      doc.addFont('NotoSansJP-Regular.ttf', 'NotoSansJP', 'normal');
      doc.setFont('NotoSansJP');

      const pageWidth = 210;
      const margin = 15;
      const contentWidth = pageWidth - margin * 2;

      // 日付情報
      const expenseDate = new Date(expense.created_at);
      const reiwaYear = expenseDate.getFullYear() - 2018;
      const month = expenseDate.getMonth() + 1;
      const day = expenseDate.getDate();

      // ===== ヘッダー =====
      doc.setFontSize(10);
      doc.text('藤龍祭関係', margin, 15);

      doc.setFontSize(18);
      doc.text('藤龍祭支出伺票', pageWidth / 2, 28, { align: 'center' });

      doc.setFontSize(10);
      doc.text(`令和${reiwaYear}年${month}月${day}日`, margin, 38);

      // 請求者
      doc.text('請求者氏名:', pageWidth - margin - 70, 38);
      doc.text(expense.created_by_name || '', pageWidth - margin - 35, 38);
      doc.text('㊞', pageWidth - margin - 2, 38);

      // ===== 承認印・支出印エリア =====
      const stampY = 42;
      const stampW = contentWidth / 4;
      const stampH = 20;

      // 承認印
      doc.setFontSize(8);
      doc.setDrawColor(0);
      doc.rect(margin, stampY, stampW * 3, stampH);
      doc.text('承認印', margin + 2, stampY + 4);
      // 3列に分割
      doc.line(margin + stampW, stampY, margin + stampW, stampY + stampH);
      doc.line(margin + stampW * 2, stampY, margin + stampW * 2, stampY + stampH);

      doc.setFontSize(7);
      doc.text('藤龍祭委員長', margin + stampW * 0.5, stampY + 12, { align: 'center' });
      doc.text('藤龍祭会計', margin + stampW * 1.5, stampY + 12, { align: 'center' });
      doc.text('藤龍祭顧問', margin + stampW * 2.5, stampY + 12, { align: 'center' });

      // 支出印
      doc.rect(margin + stampW * 3, stampY, stampW, stampH);
      doc.setFontSize(8);
      doc.text('支出印', margin + stampW * 3 + 2, stampY + 4);
      doc.setFontSize(7);
      doc.text('事務局', margin + stampW * 3.5, stampY + 12, { align: 'center' });

      // ===== 内訳テーブル =====
      const tableY = 66;
      const parsedItems = parseExpenseItems(expense.items);

      // 列幅定義
      const colContent = contentWidth * 0.45; // 内容
      const colQty = contentWidth * 0.12;     // 数量
      const colAmount = contentWidth * 0.22;  // 金額
      const colNote = contentWidth * 0.21;    // 摘要

      const rowH = 8;
      const headerH = 8;

      // テーブルヘッダー
      doc.setFontSize(9);
      doc.setFillColor(240, 240, 240);
      doc.rect(margin, tableY, contentWidth, headerH, 'FD');
      doc.text('内　　容', margin + colContent / 2, tableY + 5.5, { align: 'center' });
      doc.text('数量', margin + colContent + colQty / 2, tableY + 5.5, { align: 'center' });
      doc.text('金　　額', margin + colContent + colQty + colAmount / 2, tableY + 5.5, { align: 'center' });
      doc.text('摘　要', margin + colContent + colQty + colAmount + colNote / 2, tableY + 5.5, { align: 'center' });

      // 縦線
      doc.line(margin + colContent, tableY, margin + colContent, tableY + headerH);
      doc.line(margin + colContent + colQty, tableY, margin + colContent + colQty, tableY + headerH);
      doc.line(margin + colContent + colQty + colAmount, tableY, margin + colContent + colQty + colAmount, tableY + headerH);

      // データ行（10行固定）
      const maxRows = 10;
      doc.setFontSize(9);
      for (let i = 0; i < maxRows; i++) {
        const y = tableY + headerH + i * rowH;
        doc.rect(margin, y, contentWidth, rowH);

        // 縦線
        doc.line(margin + colContent, y, margin + colContent, y + rowH);
        doc.line(margin + colContent + colQty, y, margin + colContent + colQty, y + rowH);
        doc.line(margin + colContent + colQty + colAmount, y, margin + colContent + colQty + colAmount, y + rowH);

        if (i < parsedItems.length) {
          const item = parsedItems[i];
          // 内容
          doc.text(item.name, margin + 2, y + 5.5);
          // 金額（右寄せ）
          if (item.amount > 0) {
            doc.text(
              `¥${item.amount.toLocaleString()}`,
              margin + colContent + colQty + colAmount - 2,
              y + 5.5,
              { align: 'right' }
            );
          }
        }
      }

      // 合計行
      const totalY = tableY + headerH + maxRows * rowH;
      doc.setFillColor(240, 240, 240);
      doc.rect(margin, totalY, contentWidth, rowH, 'FD');
      doc.setFontSize(9);
      doc.text('合　　計', margin + colContent / 2, totalY + 5.5, { align: 'center' });

      // 縦線
      doc.line(margin + colContent, totalY, margin + colContent, totalY + rowH);
      doc.line(margin + colContent + colQty, totalY, margin + colContent + colQty, totalY + rowH);
      doc.line(margin + colContent + colQty + colAmount, totalY, margin + colContent + colQty + colAmount, totalY + rowH);

      // 合計金額
      doc.setFontSize(10);
      doc.text(
        `¥${expense.amount.toLocaleString()}`,
        margin + colContent + colQty + colAmount - 2,
        totalY + 5.5,
        { align: 'right' }
      );

      // ===== 支出事由 =====
      const reasonY = totalY + rowH + 4;
      doc.setFontSize(9);
      doc.rect(margin, reasonY, contentWidth, 16);
      doc.text('支出事由', margin + 2, reasonY + 5);
      doc.line(margin + 22, reasonY, margin + 22, reasonY + 16);
      doc.text(expense.title, margin + 24, reasonY + 5);

      // PDFをBlobにしてビューワーで開く
      const pdfBlob = doc.output('blob');
      const pdfUrl = URL.createObjectURL(pdfBlob);
      window.open(pdfUrl, '_blank');
    } catch (error) {
      console.error('PDF export error:', error);
      alert('PDF出力に失敗しました');
    }
  };

  // ===== ビュー: 予算項目一覧 =====
  if (view === 'list') {
    return (
      <div className="max-w-4xl mx-auto">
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
          </div>

          {/* アクションボタン */}
          <div className="flex flex-wrap gap-2">
            {isAdmin && (
              <button
                onClick={() => setView('addBudget')}
                className="flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all text-sm"
              >
                <Plus className="w-4 h-4" />
                予算項目登録
              </button>
            )}
            <button
              onClick={() => setView('addExpense')}
              className="flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all text-sm"
            >
              <FileText className="w-4 h-4" />
              支出伺い登録
            </button>
          </div>
        </div>

        {/* 予算項目テーブル */}
        <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
          {loading ? (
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
                <p className="text-gray-400 text-sm mt-1">「予算項目登録」ボタンから登録してください</p>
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
                      <th className="text-center px-4 py-3 text-gray-600 text-sm font-medium">ステータス</th>
                      {isAccountant && <th className="text-center px-4 py-3 text-gray-600 text-sm font-medium">操作</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {budgetItems.map((item) => (
                      <tr
                        key={item.id}
                        onClick={() => item.status === 'approved' && openBudgetDetail(item)}
                        className={`border-b border-gray-100 ${item.status === 'approved' ? 'hover:bg-gray-50 cursor-pointer' : ''}`}
                      >
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            <span className="text-gray-900">{item.name}</span>
                            {item.status === 'approved' && <ChevronRight className="w-4 h-4 text-gray-400" />}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right text-gray-900 font-medium">{formatCurrency(item.budget_amount)}</td>
                        <td className="px-4 py-3 text-right text-gray-600">{item.status === 'approved' ? formatCurrency(item.spent_amount) : '-'}</td>
                        <td className={`px-4 py-3 text-right font-medium ${item.status === 'approved' ? (item.remaining < 0 ? 'text-red-600' : 'text-blue-600') : 'text-gray-400'}`}>
                          {item.status === 'approved' ? formatCurrency(item.remaining) : '-'}
                        </td>
                        <td className="px-4 py-3 text-center">{statusBadge(item.status)}</td>
                        {isAccountant && (
                          <td className="px-4 py-3 text-center" onClick={(e) => e.stopPropagation()}>
                            {item.status === 'pending' && (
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
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* モバイルカード */}
              <div className="md:hidden divide-y divide-gray-100">
                {budgetItems.map((item) => (
                  <div
                    key={item.id}
                    onClick={() => item.status === 'approved' && openBudgetDetail(item)}
                    className={`p-4 ${item.status === 'approved' ? 'active:bg-gray-50 cursor-pointer' : ''}`}
                  >
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-gray-900 font-medium">{item.name}</span>
                      {statusBadge(item.status)}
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
                    {isAccountant && item.status === 'pending' && (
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
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  // ===== ビュー: 予算項目登録 =====
  if (view === 'addBudget') {
    return (
      <div className="max-w-lg mx-auto">
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <div className="flex items-center gap-3 mb-6">
            <button onClick={() => setView('list')} className="p-2 hover:bg-gray-100 rounded-lg transition-colors">
              <ArrowLeft className="w-5 h-5 text-gray-600" />
            </button>
            <h2 className="text-gray-900 font-bold">予算項目登録</h2>
          </div>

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
                <input
                  type="number"
                  value={budgetForm.budgetAmount}
                  onChange={(e) => setBudgetForm({ ...budgetForm, budgetAmount: e.target.value })}
                  className="w-full pl-8 pr-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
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
              onClick={handleCreateBudget}
              disabled={submitting}
              className="w-full py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50"
            >
              {submitting ? '登録中...' : '予算項目を登録'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ===== ビュー: 支出伺い登録 =====
  if (view === 'addExpense') {
    const approvedItems = budgetItems.filter(item => item.status === 'approved');

    return (
      <div className="max-w-lg mx-auto">
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <div className="flex items-center gap-3 mb-6">
            <button onClick={() => setView('list')} className="p-2 hover:bg-gray-100 rounded-lg transition-colors">
              <ArrowLeft className="w-5 h-5 text-gray-600" />
            </button>
            <h2 className="text-gray-900 font-bold">支出伺い登録</h2>
          </div>

          <div className="space-y-4">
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
                    {item.name}（残高: {formatCurrency(item.remaining)}）
                  </option>
                ))}
              </select>
              {approvedItems.length === 0 && (
                <p className="text-orange-600 text-sm mt-1">承認済みの予算項目がありません</p>
              )}
            </div>

            {/* 内訳テーブル */}
            <div>
              <label className="block text-gray-700 mb-2">内訳 <span className="text-red-500">*</span></label>
              <div className="border-2 border-gray-200 rounded-lg overflow-hidden">
                {/* テーブルヘッダー */}
                <div className="flex items-center bg-gray-50 border-b border-gray-200">
                  <div className="flex-1 min-w-0 px-3 py-2 text-gray-600 text-sm font-medium">購入品目</div>
                  <div className="w-28 flex-shrink-0 px-3 py-2 text-gray-600 text-sm font-medium text-right">金額（円）</div>
                  <div className="w-10 flex-shrink-0"></div>
                </div>
                {/* テーブル行 */}
                {expenseItems.map((item, index) => (
                  <div key={index} className="flex items-center border-b border-gray-100 last:border-b-0">
                    <div className="flex-1 min-w-0 px-2 py-1.5">
                      <input
                        type="text"
                        value={item.name}
                        onChange={(e) => updateExpenseItem(index, 'name', e.target.value)}
                        className="w-full px-2 py-1.5 border border-gray-200 rounded focus:border-blue-500 focus:outline-none text-sm"
                        placeholder="品目名"
                      />
                    </div>
                    <div className="w-28 flex-shrink-0 px-2 py-1.5">
                      <input
                        type="number"
                        value={item.amount}
                        onChange={(e) => updateExpenseItem(index, 'amount', e.target.value)}
                        className="w-full px-2 py-1.5 border border-gray-200 rounded focus:border-blue-500 focus:outline-none text-sm text-right"
                        placeholder="0"
                        min="0"
                      />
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
                  <div className="w-28 flex-shrink-0 px-3 py-2 text-right font-bold text-gray-900">
                    {formatCurrency(expenseTotal)}
                  </div>
                  <div className="w-10 flex-shrink-0"></div>
                </div>
              </div>
            </div>

            <div className="bg-blue-50 border border-blue-200 rounded-lg p-3">
              <p className="text-blue-700 text-sm">
                提出後、会計担当の承認を経て予算残高に反映されます。
              </p>
            </div>

            <button
              onClick={handleCreateExpense}
              disabled={submitting || approvedItems.length === 0}
              className="w-full py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50"
            >
              {submitting ? '提出中...' : '支出伺いを提出'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ===== ビュー: 予算項目詳細 =====
  if (view === 'budgetDetail' && selectedBudget) {
    return (
      <div className="max-w-4xl mx-auto">
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 mb-6">
          <div className="flex items-center gap-3 mb-4">
            <button onClick={() => { setView('list'); setSelectedBudget(null); }} className="p-2 hover:bg-gray-100 rounded-lg transition-colors">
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
            <h3 className="text-gray-900 font-medium">支出伺い一覧</h3>
          </div>

          {detailLoading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
            </div>
          ) : detailExpenses.length === 0 ? (
            <div className="text-center py-12 text-gray-500">
              支出伺いはまだありません
            </div>
          ) : (
            <div className="divide-y divide-gray-100">
              {detailExpenses.map((expense) => (
                <div
                  key={expense.id}
                  onClick={() => openExpenseDetail(expense)}
                  className="p-4 hover:bg-gray-50 cursor-pointer flex items-center justify-between"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-gray-900 font-medium truncate">{expense.title}</span>
                      {statusBadge(expense.status)}
                    </div>
                    <p className="text-gray-500 text-sm">
                      {expense.created_by_name} / {formatDate(expense.created_at)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 flex-shrink-0 ml-3">
                    <span className="text-gray-900 font-medium">{formatCurrency(expense.amount)}</span>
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
    return (
      <div className="max-w-lg mx-auto">
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <div className="flex items-center gap-3 mb-6">
            <button
              onClick={() => {
                setView(selectedBudget ? 'budgetDetail' : 'list');
                setSelectedExpense(null);
              }}
              className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
            >
              <ArrowLeft className="w-5 h-5 text-gray-600" />
            </button>
            <h2 className="text-gray-900 font-bold">支出伺い詳細</h2>
          </div>

          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-gray-900 font-bold text-lg">{selectedExpense.title}</h3>
              {statusBadge(selectedExpense.status)}
            </div>

            <div className="grid grid-cols-1 gap-3 p-4 bg-gray-50 rounded-lg">
              <div>
                <p className="text-gray-500 text-sm">支出項目</p>
                <p className="text-gray-900">{selectedExpense.budget_item_name || '—'}</p>
              </div>

              {/* 内訳テーブル */}
              <div>
                <p className="text-gray-500 text-sm mb-2">内訳</p>
                {(() => {
                  const parsedItems = parseExpenseItems(selectedExpense.items);
                  const hasAmounts = parsedItems.some(item => item.amount > 0);
                  return (
                    <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
                      {hasAmounts && (
                        <div className="grid grid-cols-[1fr_100px] bg-gray-100 border-b border-gray-200">
                          <div className="px-3 py-1.5 text-gray-600 text-xs font-medium">品目</div>
                          <div className="px-3 py-1.5 text-gray-600 text-xs font-medium text-right">金額</div>
                        </div>
                      )}
                      {parsedItems.map((item, i) => (
                        <div key={i} className={`${hasAmounts ? 'grid grid-cols-[1fr_100px]' : ''} border-b border-gray-100 last:border-b-0`}>
                          <div className="px-3 py-2 text-gray-900 text-sm">{item.name}</div>
                          {hasAmounts && (
                            <div className="px-3 py-2 text-gray-900 text-sm text-right">{formatCurrency(item.amount)}</div>
                          )}
                        </div>
                      ))}
                      {hasAmounts && (
                        <div className="grid grid-cols-[1fr_100px] border-t border-gray-300 bg-gray-50">
                          <div className="px-3 py-2 text-gray-700 text-sm font-medium">合計</div>
                          <div className="px-3 py-2 text-gray-900 text-sm font-bold text-right">{formatCurrency(selectedExpense.amount)}</div>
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
              {selectedExpense.approved_by_name && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <p className="text-gray-500 text-sm">{selectedExpense.status === 'approved' ? '承認者' : '却下者'}</p>
                    <p className="text-gray-900">{selectedExpense.approved_by_name}</p>
                  </div>
                  {selectedExpense.approved_at && (
                    <div>
                      <p className="text-gray-500 text-sm">{selectedExpense.status === 'approved' ? '承認日' : '却下日'}</p>
                      <p className="text-gray-900">{formatDate(selectedExpense.approved_at)}</p>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* 出力ボタン */}
            <div className="flex gap-3">
              <button
                onClick={() => handleExportExcel(selectedExpense)}
                className="flex-1 py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all font-medium flex items-center justify-center gap-2"
              >
                <Download className="w-4 h-4" />
                エクセルで出力
              </button>
              <button
                onClick={() => handleExportPdf(selectedExpense)}
                className="flex-1 py-3 bg-gradient-to-r from-red-500 to-rose-600 text-white rounded-lg hover:from-red-600 hover:to-rose-700 transition-all font-medium flex items-center justify-center gap-2"
              >
                <FileDown className="w-4 h-4" />
                PDFで出力
              </button>
            </div>

            {/* 会計担当の承認/却下ボタン */}
            {isAccountant && selectedExpense.status === 'pending' && (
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

            {/* 承認済み → 削除依頼ボタン */}
            {selectedExpense.status === 'approved' && (
              <button
                onClick={() => handleRequestDelete(selectedExpense.id)}
                className="w-full py-3 bg-white border-2 border-red-300 text-red-600 rounded-lg hover:bg-red-50 transition-colors font-medium flex items-center justify-center gap-2"
              >
                <Trash2 className="w-4 h-4" />
                削除を依頼する
              </button>
            )}

            {/* 削除待ち表示 */}
            {selectedExpense.status === 'delete_requested' && !isAccountant && (
              <div className="bg-orange-50 border border-orange-200 rounded-lg p-3">
                <p className="text-orange-700 text-sm">
                  削除依頼中です。会計担当の承認をお待ちください。
                </p>
              </div>
            )}

            {/* 会計担当の削除承認/却下ボタン */}
            {isAccountant && selectedExpense.status === 'delete_requested' && (
              <div className="space-y-2">
                <div className="bg-orange-50 border border-orange-200 rounded-lg p-3">
                  <p className="text-orange-700 text-sm font-medium">
                    この支出伺いの削除が依頼されています。承認すると支出済み金額から差し引かれます。
                  </p>
                </div>
                <div className="flex gap-3">
                  <button
                    onClick={() => handleDeleteAction(selectedExpense.id, 'approve-delete')}
                    className="flex-1 py-3 bg-red-500 text-white rounded-lg hover:bg-red-600 transition-colors font-medium"
                  >
                    削除を承認
                  </button>
                  <button
                    onClick={() => handleDeleteAction(selectedExpense.id, 'reject-delete')}
                    className="flex-1 py-3 bg-gray-500 text-white rounded-lg hover:bg-gray-600 transition-colors font-medium"
                  >
                    削除を却下
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  return null;
}
