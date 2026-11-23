import React, { useState, useEffect, useRef } from 'react';
import {
  ArrowLeft,
  Plus,
  Pencil,
  Trash2,
  Package,
  Search,
  X,
  Loader2,
  Filter,
  ChevronDown,
  Calendar,
  MapPin,
  Tag,
  Hash,
  FileText,
  Building2,
  History,
  Clock,
  Camera,
  Image as ImageIcon
} from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { ConfirmDialog } from './ConfirmDialog';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { useAnimatedModal } from '../hooks/useAnimatedModal';

interface Equipment {
  id: string;
  name: string;
  category: string | null;
  quantity: number;
  unit: string;
  location: string | null;
  status: 'available' | 'lending' | 'broken' | 'disposed';
  lending_to: string | null;
  purchase_date: string | null;
  purchase_price: number | null;
  notes: string | null;
  image_url: string | null;
  created_at: string;
  updated_at: string;
  created_by?: string | null;
}

interface EquipmentHistoryChange {
  field: string;
  field_label: string;
  old_value: string;
  new_value: string;
}

interface EquipmentHistory {
  id: string;
  equipment_id: string;
  organization_id: string;
  changed_by: string;
  changed_by_name: string;
  change_type: 'create' | 'update' | 'delete';
  changes: EquipmentHistoryChange[];
  created_at: string;
}

interface EquipmentManagementProps {
  organizationName: string;
  organizationId: string;
  currentUserRole?: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  onBack: () => void;
  onModalOpenChange?: (open: boolean) => void;
}

interface EquipmentCategory {
  id: string;
  name: string;
}

const statusLabels: Record<Equipment['status'], string> = {
  available: '利用可能',
  lending: '貸し出し中',
  broken: '故障',
  disposed: '廃棄済み',
};

const statusColors: Record<Equipment['status'], string> = {
  available: 'bg-green-100 text-green-700',
  lending: 'bg-blue-100 text-blue-700',
  broken: 'bg-red-100 text-red-700',
  disposed: 'bg-gray-100 text-gray-500',
};

// 既定カテゴリ（新規団体や未取得時のフォールバック用。実際の一覧はサーバーから取得）
const DEFAULT_EQUIPMENT_CATEGORIES = [
  '会室備品',
  '設備',
  '消耗品',
  '貸出品',
  '学祭関係',
  '重要品',
  'その他',
];

// 全角数字を半角数字に変換する関数
const convertToHalfWidth = (str: string): string => {
  return str.replace(/[０-９]/g, (s) => {
    return String.fromCharCode(s.charCodeAt(0) - 0xFEE0);
  });
};

// 数値入力のバリデーションとクリーニング
const parseQuantity = (value: string): number => {
  const converted = convertToHalfWidth(value);
  const parsed = parseInt(converted, 10);
  return isNaN(parsed) || parsed < 1 ? 1 : parsed;
};

export function EquipmentManagement({
  organizationName,
  organizationId,
  currentUserRole,
  onBack,
  onModalOpenChange,
}: EquipmentManagementProps) {
  const isAdmin = currentUserRole === 'admin';
  // 削除は管理者または登録者のみ（サーバー側でも同じ条件で制限している）
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  useEffect(() => {
    createClient().auth.getSession().then(({ data: { session } }) => {
      setCurrentUserId(session?.user?.id ?? null);
    }).catch(() => {});
  }, []);
  const canDeleteEquipment = (item: Equipment | null | undefined) =>
    !!item && (isAdmin || (!!currentUserId && item.created_by === currentUserId));
  const [equipment, setEquipment] = useState<Equipment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');

  // カテゴリ（団体ごとに管理者が登録・管理）
  const [categoryList, setCategoryList] = useState<EquipmentCategory[]>([]);
  const categories = categoryList.length > 0 ? categoryList.map(c => c.name) : DEFAULT_EQUIPMENT_CATEGORIES;
  const [showCategoryModal, setShowCategoryModal] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState('');
  const [addingCategory, setAddingCategory] = useState(false);
  const [deletingCategoryId, setDeletingCategoryId] = useState<string | null>(null);
  const categoryApiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/equipment-categories/${organizationId}`;
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [showFilterDropdown, setShowFilterDropdown] = useState(false);

  // モーダル状態
  const [showAddModal, setShowAddModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [showDetailModal, setShowDetailModal] = useState(false);
  const [selectedEquipment, setSelectedEquipment] = useState<Equipment | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // 削除確認ダイアログ
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Equipment | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // クイック状態変更
  const [showStatusDropdown, setShowStatusDropdown] = useState<string | null>(null);
  const [isUpdatingStatus, setIsUpdatingStatus] = useState(false);
  const [showLendingToInput, setShowLendingToInput] = useState<string | null>(null);
  const [lendingToInput, setLendingToInput] = useState('');

  // 履歴モーダル
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [historyEquipment, setHistoryEquipment] = useState<Equipment | null>(null);
  const [historyData, setHistoryData] = useState<EquipmentHistory[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);

  // 戻るボタンで現在開いているモーダル/詳細を閉じる
  useBackButtonClose(showDetailModal, () => {
    setShowDetailModal(false);
    setSelectedEquipment(null);
  });
  useBackButtonClose(showAddModal, () => setShowAddModal(false));
  useBackButtonClose(showEditModal, () => {
    setShowEditModal(false);
    setSelectedEquipment(null);
  });
  // 開閉アニメーション付きモーダル（履歴・カテゴリ管理）
  const historyModal = useAnimatedModal(showHistoryModal, () => {
    setShowHistoryModal(false);
    setHistoryEquipment(null);
  });
  const categoryModal = useAnimatedModal(showCategoryModal, () => setShowCategoryModal(false));

  // モーダル/詳細表示中はタブバーを非表示にする (Dashboard 経由)
  useEffect(() => {
    const anyOpen = showAddModal || showEditModal || showDetailModal || showHistoryModal || showCategoryModal;
    onModalOpenChange?.(anyOpen);
  }, [showAddModal, showEditModal, showDetailModal, showHistoryModal, showCategoryModal, onModalOpenChange]);

  useEffect(() => {
    return () => onModalOpenChange?.(false);
  }, [onModalOpenChange]);

  // 画像アップロード
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [isUploadingImage, setIsUploadingImage] = useState(false);
  const [removeExistingImage, setRemoveExistingImage] = useState(false);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const libraryInputRef = useRef<HTMLInputElement>(null);

  // フォーム状態
  const [formData, setFormData] = useState({
    name: '',
    category: '',
    quantity: '1',
    unit: '個',
    location: '',
    status: 'available' as Equipment['status'],
    lendingTo: '',
    purchaseDate: '',
    purchasePrice: '',
    notes: '',
  });

  // 備品一覧・カテゴリを取得
  useEffect(() => {
    fetchEquipment();
    fetchCategories();
  }, [organizationId]);

  // 更新ボタン/プルダウン更新で再取得
  useEffect(() => {
    const onRefresh = () => { fetchEquipment(); fetchCategories(); };
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [organizationId]);

  // カテゴリ一覧を取得
  const fetchCategories = async () => {
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      const response = await fetch(categoryApiBase, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      const result = await response.json();
      if (response.ok && result.success) {
        setCategoryList(result.categories || []);
      }
    } catch (err) {
      console.error('Fetch equipment categories error:', err);
    }
  };

  // カテゴリ追加（管理者）
  const handleAddCategory = async () => {
    const name = newCategoryName.trim();
    if (!name) return;
    setAddingCategory(true);
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      const response = await fetch(categoryApiBase, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const result = await response.json();
      if (!response.ok) {
        alert(result.error || 'カテゴリの追加に失敗しました');
        return;
      }
      setNewCategoryName('');
      await fetchCategories();
    } catch (err) {
      console.error('Add equipment category error:', err);
      alert('カテゴリの追加に失敗しました');
    } finally {
      setAddingCategory(false);
    }
  };

  // カテゴリ削除（管理者）
  const handleDeleteCategory = async (category: EquipmentCategory) => {
    if (!confirm(`カテゴリ「${category.name}」を削除しますか？\n（この操作では既存の備品は削除されません）`)) return;
    setDeletingCategoryId(category.id);
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      const response = await fetch(`${categoryApiBase}/${category.id}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      const result = await response.json();
      if (!response.ok) {
        alert(result.error || 'カテゴリの削除に失敗しました');
        return;
      }
      await fetchCategories();
    } catch (err) {
      console.error('Delete equipment category error:', err);
      alert('カテゴリの削除に失敗しました');
    } finally {
      setDeletingCategoryId(null);
    }
  };

  const fetchEquipment = async () => {
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) {
        setError('ログインセッションが切れています');
        setLoading(false);
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/equipment/${organizationId}`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();

      if (response.ok && result.equipment) {
        setEquipment(result.equipment);
      } else {
        setError(result.error || '備品の取得に失敗しました');
      }
    } catch (err) {
      console.error('Fetch equipment error:', err);
      setError('備品の取得に失敗しました');
    } finally {
      setLoading(false);
    }
  };

  // 備品を登録
  const handleAdd = async () => {
    if (!formData.name.trim()) {
      alert('備品名を入力してください');
      return;
    }

    if (formData.status === 'lending' && !formData.lendingTo.trim()) {
      alert('貸し出し先団体を入力してください');
      return;
    }

    setIsSubmitting(true);

    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) {
        alert('ログインセッションが切れています');
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/equipment/${organizationId}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({
            name: formData.name,
            category: formData.category || null,
            quantity: parseQuantity(formData.quantity),
            unit: formData.unit,
            location: formData.location || null,
            status: formData.status,
            lendingTo: formData.status === 'lending' ? formData.lendingTo : null,
            purchaseDate: formData.purchaseDate || null,
            purchasePrice: formData.purchasePrice ? parseInt(convertToHalfWidth(formData.purchasePrice)) : null,
            notes: formData.notes || null,
          }),
        }
      );

      const result = await response.json();

      if (response.ok && result.equipment) {
        let newEquipment = result.equipment;
        // 画像がある場合はアップロード
        if (imageFile) {
          const uploaded = await uploadEquipmentImage(result.equipment.id);
          if (uploaded) newEquipment = { ...newEquipment, image_url: uploaded };
        }
        setEquipment(prev => [newEquipment, ...prev]);
        setShowAddModal(false);
        resetForm();
        clearImageSelection();
        alert('備品を登録しました');
      } else {
        alert(`エラー: ${result.error}`);
      }
    } catch (err) {
      console.error('Add equipment error:', err);
      alert('備品の登録に失敗しました');
    } finally {
      setIsSubmitting(false);
    }
  };

  // 備品を更新
  const handleEdit = async () => {
    if (!selectedEquipment) return;
    if (!formData.name.trim()) {
      alert('備品名を入力してください');
      return;
    }

    if (formData.status === 'lending' && !formData.lendingTo.trim()) {
      alert('貸し出し先団体を入力してください');
      return;
    }

    setIsSubmitting(true);

    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) {
        alert('ログインセッションが切れています');
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/equipment/${organizationId}/${selectedEquipment.id}`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({
            name: formData.name,
            category: formData.category || null,
            quantity: parseQuantity(formData.quantity),
            unit: formData.unit,
            location: formData.location || null,
            status: formData.status,
            lendingTo: formData.status === 'lending' ? formData.lendingTo : null,
            purchaseDate: formData.purchaseDate || null,
            purchasePrice: formData.purchasePrice ? parseInt(convertToHalfWidth(formData.purchasePrice)) : null,
            notes: formData.notes || null,
          }),
        }
      );

      const result = await response.json();

      if (response.ok && result.equipment) {
        let updatedEquipment = result.equipment;
        // 既存画像を削除する場合
        if (removeExistingImage && !imageFile && selectedEquipment.image_url) {
          await deleteEquipmentImage(selectedEquipment.id);
          updatedEquipment = { ...updatedEquipment, image_url: null };
        }
        // 新しい画像がある場合はアップロード
        if (imageFile) {
          const uploaded = await uploadEquipmentImage(result.equipment.id);
          if (uploaded) updatedEquipment = { ...updatedEquipment, image_url: uploaded };
        }
        setEquipment(equipment.map(e =>
          e.id === selectedEquipment.id ? updatedEquipment : e
        ));
        setShowEditModal(false);
        setSelectedEquipment(null);
        resetForm();
        clearImageSelection();
        alert('備品を更新しました');
      } else {
        alert(`エラー: ${result.error}`);
      }
    } catch (err) {
      console.error('Edit equipment error:', err);
      alert('備品の更新に失敗しました');
    } finally {
      setIsSubmitting(false);
    }
  };

  // 備品を削除
  const handleDelete = async () => {
    if (!deleteTarget) return;

    setIsDeleting(true);

    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) {
        alert('ログインセッションが切れています');
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/equipment/${organizationId}/${deleteTarget.id}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();

      if (response.ok) {
        setEquipment(equipment.filter(e => e.id !== deleteTarget.id));
        setShowDeleteConfirm(false);
        setDeleteTarget(null);
        alert('備品を削除しました');
      } else {
        alert(`エラー: ${result.error}`);
      }
    } catch (err) {
      console.error('Delete equipment error:', err);
      alert('備品の削除に失敗しました');
    } finally {
      setIsDeleting(false);
    }
  };

  // クイック状態変更
  const handleQuickStatusChange = async (item: Equipment, newStatus: Equipment['status'], lendingTo?: string) => {
    if (newStatus === 'lending' && !lendingTo) {
      // 貸し出し中を選択した場合、貸し出し先入力を表示
      setShowLendingToInput(item.id);
      setLendingToInput(item.lending_to || '');
      setShowStatusDropdown(null);
      return;
    }

    setIsUpdatingStatus(true);

    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) {
        alert('ログインセッションが切れています');
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/equipment/${organizationId}/${item.id}/status`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({
            status: newStatus,
            lendingTo: lendingTo,
          }),
        }
      );

      const result = await response.json();

      if (response.ok && result.equipment) {
        setEquipment(prev => prev.map(e =>
          e.id === item.id ? result.equipment : e
        ));
        setShowStatusDropdown(null);
        setShowLendingToInput(null);
        setLendingToInput('');
      } else if (response.status === 409) {
        // 他の人が先に状態を変更した: メッセージを出して最新の一覧を読み込み直す
        alert(result.error || '他の人が先に状態を変更しました。画面を更新してください');
        setShowStatusDropdown(null);
        setShowLendingToInput(null);
        setLendingToInput('');
        await fetchEquipment();
      } else {
        alert(`エラー: ${result.error}`);
      }
    } catch (err) {
      console.error('Quick status change error:', err);
      alert('状態の更新に失敗しました');
    } finally {
      setIsUpdatingStatus(false);
    }
  };

  // 履歴を取得
  const fetchHistory = async (item: Equipment) => {
    setHistoryEquipment(item);
    setShowHistoryModal(true);
    setLoadingHistory(true);

    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) {
        alert('ログインセッションが切れています');
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/equipment/${organizationId}/${item.id}/history`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();

      if (response.ok && result.history) {
        setHistoryData(result.history);
      } else {
        alert(`エラー: ${result.error}`);
      }
    } catch (err) {
      console.error('Fetch history error:', err);
      alert('履歴の取得に失敗しました');
    } finally {
      setLoadingHistory(false);
    }
  };

  const resetForm = () => {
    setFormData({
      name: '',
      category: '',
      quantity: '1',
      unit: '個',
      location: '',
      status: 'available',
      lendingTo: '',
      purchaseDate: '',
      purchasePrice: '',
      notes: '',
    });
  };

  // 画像選択ハンドラ
  const handleImageSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImageFile(file);
    const reader = new FileReader();
    reader.onload = () => setImagePreview(reader.result as string);
    reader.readAsDataURL(file);
  };

  const clearImageSelection = () => {
    setImageFile(null);
    setImagePreview(null);
    setRemoveExistingImage(false);
    if (cameraInputRef.current) cameraInputRef.current.value = '';
    if (libraryInputRef.current) libraryInputRef.current.value = '';
  };

  // 備品に画像をアップロード（アップロード後の画像URLを返す）
  const uploadEquipmentImage = async (equipmentId: string): Promise<string | null> => {
    if (!imageFile) return null;
    setIsUploadingImage(true);
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return null;

      const formDataUpload = new FormData();
      formDataUpload.append('image', imageFile);

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/equipment/${organizationId}/${equipmentId}/image`,
        {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${session.access_token}` },
          body: formDataUpload,
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        return result.imageUrl;
      }
      return null;
    } catch (err) {
      console.error('Image upload error:', err);
      return null;
    } finally {
      setIsUploadingImage(false);
    }
  };

  // 備品の画像を削除
  const deleteEquipmentImage = async (equipmentId: string) => {
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/equipment/${organizationId}/${equipmentId}/image`,
        {
          method: 'DELETE',
          headers: { 'Authorization': `Bearer ${session.access_token}` },
        }
      );

      if (response.ok) {
        setEquipment(prev => prev.map(e =>
          e.id === equipmentId ? { ...e, image_url: null } : e
        ));
      }
    } catch (err) {
      console.error('Image delete error:', err);
    }
  };

  const openEditModal = (item: Equipment) => {
    setSelectedEquipment(item);
    setFormData({
      name: item.name,
      category: item.category || '',
      quantity: item.quantity.toString(),
      unit: item.unit,
      location: item.location || '',
      status: item.status,
      lendingTo: item.lending_to || '',
      purchaseDate: item.purchase_date || '',
      purchasePrice: item.purchase_price?.toString() || '',
      notes: item.notes || '',
    });
    setShowEditModal(true);
  };

  const openDetailModal = (item: Equipment) => {
    setSelectedEquipment(item);
    setShowDetailModal(true);
  };

  const openDeleteConfirm = (item: Equipment, e: React.MouseEvent) => {
    e.stopPropagation();
    setDeleteTarget(item);
    setShowDeleteConfirm(true);
  };

  const handleEditFromDetail = () => {
    if (!selectedEquipment) return;
    const target = selectedEquipment;
    // 詳細モーダルを戻るボタン経由で閉じる (history と同期させる)
    window.history.back();
    // popstate 処理を待ってから edit モーダルを開く
    setTimeout(() => openEditModal(target), 80);
  };

  const handleHistoryFromDetail = () => {
    if (!selectedEquipment) return;
    const target = selectedEquipment;
    window.history.back();
    setTimeout(() => fetchHistory(target), 80);
  };

  // フィルタリング
  const filteredEquipment = equipment.filter(item => {
    const matchesSearch = item.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (item.category?.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (item.location?.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (item.lending_to?.toLowerCase().includes(searchQuery.toLowerCase()));
    const matchesCategory = categoryFilter === 'all' || item.category === categoryFilter;
    const matchesStatus = statusFilter === 'all' || item.status === statusFilter;
    return matchesSearch && matchesCategory && matchesStatus;
  });

  // 統計情報
  const totalItems = equipment.reduce((sum, item) => sum + item.quantity, 0);
  const availableCount = equipment.filter(e => e.status === 'available').length;
  const lendingCount = equipment.filter(e => e.status === 'lending').length;

  // 日付フォーマット
  const formatDate = (dateString: string | null) => {
    if (!dateString) return '-';
    const date = new Date(dateString);
    return date.toLocaleDateString('ja-JP');
  };

  // 価格フォーマット
  const formatPrice = (price: number | null) => {
    if (price === null) return '-';
    return `¥${price.toLocaleString()}`;
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="text-center">
          <Loader2 className="w-8 h-8 animate-spin text-indigo-600 mx-auto mb-2" />
          <p className="text-gray-600">備品情報を読み込み中...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="bg-white rounded-2xl shadow-lg p-6">
        <button
          onClick={onBack}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />
          ダッシュボードに戻る
        </button>
        <div className="text-center py-8">
          <p className="text-red-600">{error}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* ヘッダー */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <button
          onClick={onBack}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />
          ダッシュボードに戻る
        </button>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-gray-900 text-xl font-bold">備品管理</h2>
            <p className="text-gray-600 mt-1 text-sm sm:text-base">
              {organizationName}の備品を管理
            </p>
          </div>
          <div className="flex items-center gap-2">
            {isAdmin && (
              <button
                onClick={() => setShowCategoryModal(true)}
                className="flex items-center gap-2 px-4 py-2 bg-white border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors shadow-sm"
              >
                <Tag className="w-5 h-5" />
                <span className="hidden sm:inline">カテゴリ管理</span>
              </button>
            )}
            <button
              onClick={() => {
                resetForm();
                setShowAddModal(true);
              }}
              className="flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md"
            >
              <Plus className="w-5 h-5" />
              備品を登録
            </button>
          </div>
        </div>
      </div>

      {/* 検索・フィルター */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex flex-col sm:flex-row gap-4">
          {/* 検索 */}
          <div className="flex-1 relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="備品名、カテゴリ、保管場所で検索..."
              className="w-full pl-10 pr-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
            />
          </div>

          {/* フィルター */}
          <div className="relative">
            <button
              onClick={() => setShowFilterDropdown(!showFilterDropdown)}
              className="w-full sm:w-auto flex items-center justify-center gap-2 px-4 py-2 border-2 border-gray-200 rounded-lg hover:border-gray-300 transition-colors"
            >
              <Filter className="w-5 h-5 text-gray-500" />
              フィルター
              <ChevronDown className="w-4 h-4 text-gray-500" />
            </button>

            {showFilterDropdown && (
              <>
                {/* モバイル用クリック外しオーバーレイ */}
                <div
                  className="fixed inset-0 z-40"
                  onClick={() => setShowFilterDropdown(false)}
                />
                <div className="absolute left-0 right-0 sm:left-auto sm:right-0 sm:w-64 mt-2 bg-white rounded-lg shadow-xl border border-gray-200 z-50 p-4">
                  <div className="mb-4">
                    <label className="block text-sm text-gray-600 mb-2">カテゴリ</label>
                    <select
                      value={categoryFilter}
                      onChange={(e) => setCategoryFilter(e.target.value)}
                      className="w-full px-3 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
                    >
                      <option value="all">すべて</option>
                      {categories.map(cat => (
                        <option key={cat} value={cat}>{cat}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-sm text-gray-600 mb-2">状態</label>
                    <select
                      value={statusFilter}
                      onChange={(e) => setStatusFilter(e.target.value)}
                      className="w-full px-3 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
                    >
                      <option value="all">すべて</option>
                      {Object.entries(statusLabels).map(([key, label]) => (
                        <option key={key} value={key}>{label}</option>
                      ))}
                    </select>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {/* 備品テーブル */}
      <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
        {filteredEquipment.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 px-4">
            <div className="p-4 bg-gray-100 rounded-full mb-4">
              <Package className="w-8 h-8 text-gray-400" />
            </div>
            <p className="text-gray-600 text-center">
              {searchQuery || categoryFilter !== 'all' || statusFilter !== 'all'
                ? '該当する備品が見つかりません'
                : '備品が登録されていません'}
            </p>
            {!searchQuery && categoryFilter === 'all' && statusFilter === 'all' && (
              <button
                onClick={() => {
                  resetForm();
                  setShowAddModal(true);
                }}
                className="mt-4 px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 transition-colors"
              >
                最初の備品を登録
              </button>
            )}
          </div>
        ) : (
          <>
            {/* スマホ版: カード形式 */}
            <div className="md:hidden divide-y divide-gray-200">
              {filteredEquipment.map((item) => (
                <div
                  key={item.id}
                  onClick={() => openDetailModal(item)}
                  className="p-4 hover:bg-gray-50 transition-colors cursor-pointer"
                >
                  <div className="flex items-start justify-between mb-2">
                    <div className="flex-1 min-w-0">
                      <p className="text-gray-900 font-medium text-sm truncate">{item.name}</p>
                      {/* 状態バッジ（クリックでプルダウン表示） */}
                      <div className="relative inline-block mt-1">
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setShowStatusDropdown(showStatusDropdown === item.id ? null : item.id);
                            setShowLendingToInput(null);
                          }}
                          className={`px-2 py-0.5 rounded text-xs flex items-center gap-1 ${statusColors[item.status]}`}
                          disabled={isUpdatingStatus}
                        >
                          {statusLabels[item.status]}
                          <ChevronDown className="w-3 h-3" />
                        </button>
                        {showStatusDropdown === item.id && (
                          <div className="absolute top-full left-0 mt-1 bg-white rounded-lg shadow-xl border border-gray-200 z-20 min-w-[180px]">
                            {Object.entries(statusLabels).map(([key, label]) => (
                              <button
                                key={key}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleQuickStatusChange(item, key as Equipment['status']);
                                }}
                                className={`w-full text-left px-4 py-2 text-sm hover:bg-gray-50 first:rounded-t-lg last:rounded-b-lg ${
                                  item.status === key ? 'bg-blue-50 text-blue-600 font-medium' : 'text-gray-700'
                                }`}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                        )}
                        {showLendingToInput === item.id && (
                          <div className="absolute top-full left-0 mt-1 bg-white rounded-lg shadow-xl border border-gray-200 z-20 p-4 w-80">
                            <p className="text-xs text-gray-600 mb-2">貸し出し先団体</p>
                            <input
                              type="text"
                              value={lendingToInput}
                              onChange={(e) => setLendingToInput(e.target.value)}
                              onClick={(e) => e.stopPropagation()}
                              className="w-full px-2 py-1 border border-gray-300 rounded text-sm mb-2"
                              placeholder="団体名を入力"
                              autoFocus
                            />
                            <div className="flex gap-2">
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setShowLendingToInput(null);
                                  setLendingToInput('');
                                }}
                                className="flex-1 px-2 py-1 text-xs border border-gray-300 rounded hover:bg-gray-50"
                              >
                                キャンセル
                              </button>
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (lendingToInput.trim()) {
                                    handleQuickStatusChange(item, 'lending', lendingToInput.trim());
                                  }
                                }}
                                className="flex-1 px-2 py-1 text-xs bg-blue-500 text-white rounded hover:bg-blue-600"
                                disabled={!lendingToInput.trim()}
                              >
                                確定
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 ml-2">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          fetchHistory(item);
                        }}
                        className="p-1.5 text-gray-500 hover:bg-gray-100 rounded-lg transition-colors"
                        title="履歴"
                      >
                        <History className="w-4 h-4" />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          openEditModal(item);
                        }}
                        className="p-1.5 text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
                        title="編集"
                      >
                        <Pencil className="w-4 h-4" />
                      </button>
                      {canDeleteEquipment(item) && (
                      <button
                        onClick={(e) => openDeleteConfirm(item, e)}
                        className="p-1.5 text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                        title="削除"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                      )}
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                    <div className="flex items-center gap-1">
                      <span className="text-gray-500">カテゴリ:</span>
                      <span className="text-gray-700">{item.category || '-'}</span>
                    </div>
                    <div className="flex items-center gap-1">
                      <span className="text-gray-500">数量:</span>
                      <span className="text-gray-700">{item.quantity} {item.unit}</span>
                    </div>
                    <div className="flex items-center gap-1">
                      <span className="text-gray-500">保管場所:</span>
                      <span className="text-gray-700">{item.location || '-'}</span>
                    </div>
                    {item.status === 'lending' && item.lending_to && (
                      <div className="flex items-center gap-1 col-span-2">
                        <Building2 className="w-3 h-3 text-blue-600" />
                        <span className="text-blue-600">{item.lending_to}</span>
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {/* PC版: テーブル形式 */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full">
                <thead className="bg-gray-50 border-b border-gray-200">
                  <tr>
                    <th className="px-4 py-3 text-left text-sm font-medium text-gray-600">備品名</th>
                    <th className="px-4 py-3 text-left text-sm font-medium text-gray-600">カテゴリ</th>
                    <th className="px-4 py-3 text-center text-sm font-medium text-gray-600">数量</th>
                    <th className="px-4 py-3 text-left text-sm font-medium text-gray-600">保管場所</th>
                    <th className="px-4 py-3 text-center text-sm font-medium text-gray-600">状態</th>
                    <th className="px-4 py-3 text-right text-sm font-medium text-gray-600">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200">
                  {filteredEquipment.map((item) => (
                    <tr
                      key={item.id}
                      onClick={() => openDetailModal(item)}
                      className="hover:bg-gray-50 transition-colors cursor-pointer"
                    >
                      <td className="px-4 py-4">
                        <div>
                          <p className="text-gray-900 font-medium">{item.name}</p>
                          {item.status === 'lending' && item.lending_to && (
                            <p className="text-blue-600 text-sm flex items-center gap-1">
                              <Building2 className="w-3 h-3" />
                              {item.lending_to}
                            </p>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-4 text-gray-600">
                        {item.category || '-'}
                      </td>
                      <td className="px-4 py-4 text-center text-gray-900">
                        {item.quantity} {item.unit}
                      </td>
                      <td className="px-4 py-4 text-gray-600">
                        {item.location || '-'}
                      </td>
                      <td className="px-4 py-4 text-center">
                        {/* 状態バッジ（クリックでプルダウン表示） */}
                        <div className="relative inline-block">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setShowStatusDropdown(showStatusDropdown === item.id ? null : item.id);
                              setShowLendingToInput(null);
                            }}
                            className={`px-2 py-1 rounded text-xs flex items-center gap-1 ${statusColors[item.status]}`}
                            disabled={isUpdatingStatus}
                          >
                            {statusLabels[item.status]}
                            <ChevronDown className="w-3 h-3" />
                          </button>
                          {showStatusDropdown === item.id && (
                            <div className="absolute top-full left-1/2 -translate-x-1/2 mt-1 bg-white rounded-lg shadow-xl border border-gray-200 z-20 min-w-[180px]">
                              {Object.entries(statusLabels).map(([key, label]) => (
                                <button
                                  key={key}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleQuickStatusChange(item, key as Equipment['status']);
                                  }}
                                  className={`w-full text-left px-4 py-2 text-sm hover:bg-gray-50 first:rounded-t-lg last:rounded-b-lg ${
                                    item.status === key ? 'bg-blue-50 text-blue-600 font-medium' : 'text-gray-700'
                                  }`}
                                >
                                  {label}
                                </button>
                              ))}
                            </div>
                          )}
                          {showLendingToInput === item.id && (
                            <div className="absolute top-full left-1/2 -translate-x-1/2 mt-1 bg-white rounded-lg shadow-xl border border-gray-200 z-20 p-4 w-80">
                              <p className="text-xs text-gray-600 mb-2">貸し出し先団体</p>
                              <input
                                type="text"
                                value={lendingToInput}
                                onChange={(e) => setLendingToInput(e.target.value)}
                                onClick={(e) => e.stopPropagation()}
                                className="w-full px-2 py-1 border border-gray-300 rounded text-sm mb-2"
                                placeholder="団体名を入力"
                                autoFocus
                              />
                              <div className="flex gap-2">
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setShowLendingToInput(null);
                                    setLendingToInput('');
                                  }}
                                  className="flex-1 px-2 py-1 text-xs border border-gray-300 rounded hover:bg-gray-50"
                                >
                                  キャンセル
                                </button>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (lendingToInput.trim()) {
                                      handleQuickStatusChange(item, 'lending', lendingToInput.trim());
                                    }
                                  }}
                                  className="flex-1 px-2 py-1 text-xs bg-blue-500 text-white rounded hover:bg-blue-600"
                                  disabled={!lendingToInput.trim()}
                                >
                                  確定
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-4 text-right">
                        <div className="flex items-center justify-end gap-2">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              fetchHistory(item);
                            }}
                            className="p-2 text-gray-500 hover:bg-gray-100 rounded-lg transition-colors"
                            title="履歴"
                          >
                            <History className="w-4 h-4" />
                          </button>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              openEditModal(item);
                            }}
                            className="p-2 text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
                            title="編集"
                          >
                            <Pencil className="w-4 h-4" />
                          </button>
                          {canDeleteEquipment(item) && (
                          <button
                            onClick={(e) => openDeleteConfirm(item, e)}
                            className="p-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                            title="削除"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* 追加モーダル */}
      {showAddModal && (
        <EquipmentModal
          title="備品を登録"
          categories={categories}
          formData={formData}
          setFormData={setFormData}
          onSubmit={handleAdd}
          onClose={() => {
            setShowAddModal(false);
            resetForm();
            clearImageSelection();
          }}
          isSubmitting={isSubmitting}
          submitText="登録"
          imagePreview={imagePreview}
          existingImageUrl={null}
          onImageSelect={handleImageSelect}
          onClearImage={clearImageSelection}
          onRemoveExistingImage={() => setRemoveExistingImage(true)}
          cameraInputRef={cameraInputRef as React.RefObject<HTMLInputElement>}
          libraryInputRef={libraryInputRef as React.RefObject<HTMLInputElement>}
        />
      )}

      {/* 編集モーダル */}
      {showEditModal && (
        <EquipmentModal
          title="備品を編集"
          categories={categories}
          formData={formData}
          setFormData={setFormData}
          onSubmit={handleEdit}
          onClose={() => {
            setShowEditModal(false);
            setSelectedEquipment(null);
            resetForm();
            clearImageSelection();
          }}
          isSubmitting={isSubmitting}
          submitText="更新"
          imagePreview={imagePreview}
          existingImageUrl={removeExistingImage ? null : (selectedEquipment?.image_url || null)}
          onImageSelect={handleImageSelect}
          onClearImage={clearImageSelection}
          onRemoveExistingImage={() => setRemoveExistingImage(true)}
          canRemoveImage={canDeleteEquipment(selectedEquipment)}
          cameraInputRef={cameraInputRef as React.RefObject<HTMLInputElement>}
          libraryInputRef={libraryInputRef as React.RefObject<HTMLInputElement>}
        />
      )}

      {/* 詳細モーダル */}
      {showDetailModal && selectedEquipment && (
        <DetailModal
          equipment={selectedEquipment}
          onClose={() => {
            setShowDetailModal(false);
            setSelectedEquipment(null);
          }}
          onEdit={handleEditFromDetail}
          onHistory={handleHistoryFromDetail}
          formatDate={formatDate}
          formatPrice={formatPrice}
        />
      )}

      {/* カテゴリ管理モーダル（管理者） */}
      {categoryModal.render && isAdmin && (
        <div
          className={`fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 ${categoryModal.closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
          onClick={() => setShowCategoryModal(false)}
        >
          <div
            className={`bg-white w-full max-w-md rounded-2xl shadow-2xl max-h-[85vh] flex flex-col ${categoryModal.closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200">
              <div className="flex items-center gap-2">
                <Tag className="w-5 h-5 text-blue-600" />
                <h3 className="text-gray-900 font-bold">カテゴリ管理</h3>
              </div>
              <button onClick={() => setShowCategoryModal(false)} className="p-2 hover:bg-gray-100 rounded-full transition-colors">
                <X className="w-5 h-5 text-gray-500" />
              </button>
            </div>

            <div className="overflow-y-auto px-6 py-4 flex-1">
              {/* 追加フォーム */}
              <div className="flex gap-2 mb-4">
                <input
                  type="text"
                  value={newCategoryName}
                  onChange={(e) => setNewCategoryName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleAddCategory(); }}
                  placeholder="新しいカテゴリ名"
                  maxLength={30}
                  className="flex-1 px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none"
                  style={{ fontSize: '16px' }}
                />
                <button
                  onClick={handleAddCategory}
                  disabled={addingCategory || !newCategoryName.trim()}
                  className="px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 flex items-center gap-1 whitespace-nowrap"
                >
                  <Plus className="w-4 h-4" />
                  追加
                </button>
              </div>

              {/* カテゴリ一覧 */}
              {categoryList.length === 0 ? (
                <p className="text-gray-400 text-sm text-center py-6">カテゴリがありません。上の入力欄から追加してください。</p>
              ) : (
                <div className="space-y-2">
                  {categoryList.map((cat) => (
                    <div key={cat.id} className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
                      <span className="text-gray-800">{cat.name}</span>
                      <button
                        onClick={() => handleDeleteCategory(cat)}
                        disabled={deletingCategoryId === cat.id}
                        className="p-1 text-gray-400 hover:text-red-600 transition-colors disabled:opacity-50"
                        title="削除"
                      >
                        {deletingCategoryId === cat.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <p className="text-gray-400 text-xs mt-4">
                カテゴリを削除しても、既存の備品自体は削除されません。
              </p>
            </div>
          </div>
        </div>
      )}

      {/* 削除確認ダイアログ */}
      <ConfirmDialog
        isOpen={showDeleteConfirm}
        title="備品の削除"
        message={`「${deleteTarget?.name}」を削除してよろしいですか？\nこの操作は取り消せません。`}
        confirmText={isDeleting ? '削除中...' : '削除する'}
        cancelText="キャンセル"
        onConfirm={handleDelete}
        onCancel={() => {
          setShowDeleteConfirm(false);
          setDeleteTarget(null);
        }}
      />

      {/* 履歴モーダル */}
      {historyModal.render && historyEquipment && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className={`absolute inset-0 bg-black bg-opacity-50 ${historyModal.closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`} onClick={() => {
            setShowHistoryModal(false);
            setHistoryEquipment(null);
            setHistoryData([]);
          }} />
          <div className={`bg-white rounded-2xl shadow-2xl max-w-lg w-full max-h-[90vh] overflow-hidden relative z-10 ${historyModal.closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}>
            <div className="sticky top-0 bg-white border-b border-gray-200 px-6 py-4 flex items-center justify-between">
              <div>
                <h3 className="text-lg font-bold text-gray-900">変更履歴</h3>
                <p className="text-sm text-gray-500 truncate">{historyEquipment.name}</p>
              </div>
              <button
                onClick={() => {
                  setShowHistoryModal(false);
                  setHistoryEquipment(null);
                  setHistoryData([]);
                }}
                className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
              >
                <X className="w-5 h-5 text-gray-600" />
              </button>
            </div>

            <div className="p-6 overflow-y-auto max-h-[calc(90vh-80px)]">
              {loadingHistory ? (
                <div className="flex items-center justify-center py-12">
                  <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
                </div>
              ) : historyData.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-12 text-gray-500">
                  <History className="w-12 h-12 mb-3 text-gray-300" />
                  <p>変更履歴がありません</p>
                </div>
              ) : (
                <div className="space-y-4">
                  {historyData.map((history) => (
                    <div key={history.id} className="border border-gray-200 rounded-lg p-4">
                      <div className="flex items-start gap-3 mb-3">
                        <div className="w-8 h-8 bg-blue-100 rounded-full flex items-center justify-center flex-shrink-0">
                          <Clock className="w-4 h-4 text-blue-600" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium text-gray-900">{history.changed_by_name}</p>
                          <p className="text-xs text-gray-500">
                            {new Date(history.created_at).toLocaleString('ja-JP')}
                          </p>
                        </div>
                      </div>
                      <div className="space-y-2 ml-11">
                        {history.changes.map((change, idx) => (
                          <div key={idx} className="text-sm">
                            <span className="font-medium text-gray-700">{change.field_label}:</span>
                            <span className="text-red-500 line-through ml-2">{change.old_value}</span>
                            <span className="mx-2 text-gray-400">→</span>
                            <span className="text-green-600">{change.new_value}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// 備品詳細モーダル（全画面）
interface DetailModalProps {
  equipment: Equipment;
  onClose: () => void;
  onEdit: () => void;
  onHistory: () => void;
  formatDate: (date: string | null) => string;
  formatPrice: (price: number | null) => string;
}

function DetailModal({ equipment, onClose, onEdit, onHistory, formatDate, formatPrice }: DetailModalProps) {
  const [showFullImage, setShowFullImage] = useState(false);

  return (
    <div className="fixed inset-0 z-50 bg-white flex flex-col animate-modal-slide-up">
      {/* ヘッダー */}
      <div className="bg-white border-b border-gray-200 px-4 py-3 flex items-center justify-between flex-shrink-0">
        <button
          onClick={onClose}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />
          <span className="text-sm">戻る</span>
        </button>
        <h3 className="text-lg font-bold text-gray-900">備品詳細</h3>
        <div className="flex gap-2">
          <button
            onClick={onHistory}
            className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
            title="変更履歴"
          >
            <History className="w-5 h-5 text-gray-600" />
          </button>
          <button
            onClick={onEdit}
            className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
            title="編集"
          >
            <Pencil className="w-5 h-5 text-blue-600" />
          </button>
        </div>
      </div>

      {/* コンテンツ */}
      <div className="flex-1 overflow-y-auto">
        {/* 写真 */}
        {equipment.image_url ? (
          <div
            className="w-full h-64 bg-gray-100 cursor-pointer"
            onClick={() => setShowFullImage(true)}
          >
            <img
              src={equipment.image_url}
              alt={equipment.name}
              className="w-full h-full object-cover"
            />
          </div>
        ) : (
          <div className="w-full h-40 bg-gray-50 flex flex-col items-center justify-center">
            <Package className="w-16 h-16 text-gray-300" />
            <p className="text-sm text-gray-400 mt-2">写真なし</p>
          </div>
        )}

        <div className="p-6">
          {/* 備品名とステータス */}
          <div className="mb-6">
            <h4 className="text-xl font-bold text-gray-900 mb-2">{equipment.name}</h4>
            <span className={`px-3 py-1 rounded-lg text-sm ${statusColors[equipment.status]}`}>
              {statusLabels[equipment.status]}
            </span>
          </div>

          {/* 詳細情報 */}
          <div className="space-y-4">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center flex-shrink-0">
                <Tag className="w-5 h-5 text-gray-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">カテゴリ</p>
                <p className="text-gray-900">{equipment.category || '未設定'}</p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <div className="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center flex-shrink-0">
                <Hash className="w-5 h-5 text-gray-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">数量</p>
                <p className="text-gray-900">{equipment.quantity} {equipment.unit}</p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <div className="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center flex-shrink-0">
                <MapPin className="w-5 h-5 text-gray-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">保管場所</p>
                <p className="text-gray-900">{equipment.location || '未設定'}</p>
              </div>
            </div>

            {equipment.status === 'lending' && equipment.lending_to && (
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 bg-blue-100 rounded-lg flex items-center justify-center flex-shrink-0">
                  <Building2 className="w-5 h-5 text-blue-600" />
                </div>
                <div>
                  <p className="text-sm text-gray-500">貸し出し先団体</p>
                  <p className="text-blue-600 font-medium">{equipment.lending_to}</p>
                </div>
              </div>
            )}

            <div className="flex items-start gap-3">
              <div className="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center flex-shrink-0">
                <Calendar className="w-5 h-5 text-gray-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">購入日</p>
                <p className="text-gray-900">{formatDate(equipment.purchase_date)}</p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <div className="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center flex-shrink-0">
                <span className="text-gray-600 font-bold">¥</span>
              </div>
              <div>
                <p className="text-sm text-gray-500">購入価格</p>
                <p className="text-gray-900">{formatPrice(equipment.purchase_price)}</p>
              </div>
            </div>

            {equipment.notes && (
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center flex-shrink-0">
                  <FileText className="w-5 h-5 text-gray-600" />
                </div>
                <div className="flex-1">
                  <p className="text-sm text-gray-500">備考</p>
                  <p className="text-gray-900 whitespace-pre-wrap">{equipment.notes}</p>
                </div>
              </div>
            )}

            <div className="pt-4 border-t border-gray-200 text-sm text-gray-500">
              <p>登録日: {formatDate(equipment.created_at)}</p>
              <p>更新日: {formatDate(equipment.updated_at)}</p>
            </div>
          </div>
        </div>
      </div>

      {/* 画像フルスクリーン表示 */}
      {showFullImage && equipment.image_url && (
        <div
          className="fixed inset-0 z-[60] bg-black flex items-center justify-center animate-modal-fade-in"
          onClick={() => setShowFullImage(false)}
        >
          <button
            onClick={() => setShowFullImage(false)}
            className="absolute top-4 right-4 p-2 bg-black bg-opacity-50 rounded-full"
          >
            <X className="w-6 h-6 text-white" />
          </button>
          <img
            src={equipment.image_url}
            alt={equipment.name}
            className="max-w-full max-h-full object-contain"
          />
        </div>
      )}
    </div>
  );
}

// 備品フォームモーダル
interface EquipmentModalProps {
  title: string;
  // カテゴリ名一覧（親の管理カテゴリから渡す）。
  // ※ 以前はモジュール定数を直接参照していたが、カテゴリを管理者管理制(親のstate)に
  //    変更した際に受け渡しが漏れ、モーダル描画時に ReferenceError → ホワイトアウトしていた。
  categories: string[];
  formData: {
    name: string;
    category: string;
    quantity: string;
    unit: string;
    location: string;
    status: Equipment['status'];
    lendingTo: string;
    purchaseDate: string;
    purchasePrice: string;
    notes: string;
  };
  setFormData: React.Dispatch<React.SetStateAction<EquipmentModalProps['formData']>>;
  onSubmit: () => void;
  onClose: () => void;
  isSubmitting: boolean;
  submitText: string;
  imagePreview: string | null;
  existingImageUrl: string | null;
  onImageSelect: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onClearImage: () => void;
  onRemoveExistingImage: () => void;
  canRemoveImage?: boolean;
  cameraInputRef: React.RefObject<HTMLInputElement>;
  libraryInputRef: React.RefObject<HTMLInputElement>;
}

function EquipmentModal({
  title,
  categories,
  formData,
  setFormData,
  onSubmit,
  onClose,
  isSubmitting,
  submitText,
  imagePreview,
  existingImageUrl,
  onImageSelect,
  onClearImage,
  onRemoveExistingImage,
  canRemoveImage = true,
  cameraInputRef,
  libraryInputRef
}: EquipmentModalProps) {
  // 数量入力時の全角→半角変換
  const handleQuantityChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    const converted = convertToHalfWidth(value);
    // 数字以外の文字を除去
    const cleaned = converted.replace(/[^0-9]/g, '');
    setFormData({ ...formData, quantity: cleaned || '' });
  };

  // 価格入力時の全角→半角変換
  const handlePriceChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    const converted = convertToHalfWidth(value);
    // 数字以外の文字を除去
    const cleaned = converted.replace(/[^0-9]/g, '');
    setFormData({ ...formData, purchasePrice: cleaned });
  };

  return (
    <div className="fixed inset-0 z-50 bg-white flex flex-col animate-modal-slide-up" style={{ paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
      <div className="flex items-center justify-between px-4 sm:px-6 py-3 sm:py-4 border-b border-gray-200 flex-shrink-0">
        <h3 className="text-lg font-bold text-gray-900">{title}</h3>
        <button
          onClick={onClose}
          className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
        >
          <X className="w-5 h-5 text-gray-600" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="space-y-4 max-w-lg mx-auto">
          {/* 写真 */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">写真</label>
            {/* カメラ用input（capture属性付き） */}
            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              onChange={onImageSelect}
              className="hidden"
            />
            {/* ライブラリ用input（capture属性なし） */}
            <input
              ref={libraryInputRef}
              type="file"
              accept="image/*"
              onChange={onImageSelect}
              className="hidden"
            />
            {imagePreview || existingImageUrl ? (
              <div>
                <img
                  src={imagePreview || existingImageUrl || ''}
                  alt="備品写真"
                  className="w-full h-48 object-cover rounded-lg border-2 border-gray-200"
                />
                <div className="flex gap-2 mt-2">
                  <button
                    type="button"
                    onClick={() => cameraInputRef.current?.click()}
                    className="flex-1 py-2 border border-gray-300 rounded-lg flex items-center justify-center gap-1.5 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
                  >
                    <Camera className="w-4 h-4" />
                    撮影
                  </button>
                  <button
                    type="button"
                    onClick={() => libraryInputRef.current?.click()}
                    className="flex-1 py-2 border border-gray-300 rounded-lg flex items-center justify-center gap-1.5 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
                  >
                    <ImageIcon className="w-4 h-4" />
                    選択
                  </button>
                  {/* 既存画像の削除は管理者または登録者のみ（新しく選んだ画像の取り消しは誰でも可） */}
                  {(canRemoveImage || imagePreview) && (
                  <button
                    type="button"
                    onClick={() => {
                      onClearImage();
                      if (existingImageUrl && !imagePreview) {
                        onRemoveExistingImage();
                      }
                    }}
                    className="py-2 px-4 border border-red-300 rounded-lg flex items-center justify-center gap-1.5 text-sm text-red-600 hover:bg-red-50 transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                    削除
                  </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => cameraInputRef.current?.click()}
                  className="flex-1 h-24 border-2 border-dashed border-gray-300 rounded-lg flex flex-col items-center justify-center gap-1.5 hover:border-blue-400 hover:bg-blue-50 transition-colors"
                >
                  <Camera className="w-7 h-7 text-gray-400" />
                  <span className="text-xs text-gray-500">カメラで撮影</span>
                </button>
                <button
                  type="button"
                  onClick={() => libraryInputRef.current?.click()}
                  className="flex-1 h-24 border-2 border-dashed border-gray-300 rounded-lg flex flex-col items-center justify-center gap-1.5 hover:border-blue-400 hover:bg-blue-50 transition-colors"
                >
                  <ImageIcon className="w-7 h-7 text-gray-400" />
                  <span className="text-xs text-gray-500">ライブラリから選択</span>
                </button>
              </div>
            )}
          </div>

          {/* 備品名 */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              備品名 <span className="text-red-500">*</span>
            </label>
            <input
              type="text"
              value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              className="w-full px-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
              placeholder="例: ノートパソコン"
            />
          </div>

          {/* カテゴリ */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">カテゴリ</label>
            <select
              value={formData.category}
              onChange={(e) => setFormData({ ...formData, category: e.target.value })}
              className="w-full px-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
            >
              <option value="">選択してください</option>
              {categories.map(cat => (
                <option key={cat} value={cat}>{cat}</option>
              ))}
            </select>
          </div>

          {/* 数量・単位 */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">数量</label>
              <input
                type="text"
                inputMode="numeric"
                value={formData.quantity}
                onChange={handleQuantityChange}
                className="w-full px-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
                placeholder="1"
              />
              <p className="text-xs text-gray-500 mt-1">※全角数字は自動で半角に変換されます</p>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">単位</label>
              <input
                type="text"
                value={formData.unit}
                onChange={(e) => setFormData({ ...formData, unit: e.target.value })}
                className="w-full px-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
                placeholder="個"
              />
            </div>
          </div>

          {/* 保管場所 */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">保管場所</label>
            <input
              type="text"
              value={formData.location}
              onChange={(e) => setFormData({ ...formData, location: e.target.value })}
              className="w-full px-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
              placeholder="例: 第1倉庫 棚A"
            />
          </div>

          {/* 状態 */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">状態</label>
            <select
              value={formData.status}
              onChange={(e) => setFormData({ ...formData, status: e.target.value as Equipment['status'] })}
              className="w-full px-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
            >
              {Object.entries(statusLabels).map(([key, label]) => (
                <option key={key} value={key}>{label}</option>
              ))}
            </select>
          </div>

          {/* 貸し出し先団体（貸し出し中の場合のみ表示） */}
          {formData.status === 'lending' && (
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                貸し出し先団体 <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                value={formData.lendingTo}
                onChange={(e) => setFormData({ ...formData, lendingTo: e.target.value })}
                className="w-full px-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
                placeholder="例: ○○サークル"
              />
            </div>
          )}

          {/* 購入日・購入価格 */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">購入日</label>
              <input
                type="date"
                value={formData.purchaseDate}
                onChange={(e) => setFormData({ ...formData, purchaseDate: e.target.value })}
                className="w-[60%] px-2 py-1.5 text-sm text-center border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">購入価格 (円)</label>
              <input
                type="text"
                inputMode="numeric"
                value={formData.purchasePrice}
                onChange={handlePriceChange}
                className="w-full px-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
                placeholder="0"
              />
            </div>
          </div>

          {/* 備考 */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">備考</label>
            <textarea
              value={formData.notes}
              onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
              rows={3}
              className="w-full px-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none resize-none"
              placeholder="備品に関するメモ..."
            />
          </div>
        </div>
      </div>

      <div className="bg-white border-t border-gray-200 px-4 sm:px-6 py-4 flex gap-3 flex-shrink-0">
          <button
            onClick={onClose}
            className="flex-1 px-4 py-2 border-2 border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
          >
            キャンセル
          </button>
          <button
            onClick={onSubmit}
            disabled={isSubmitting || !formData.name.trim() || (formData.status === 'lending' && !formData.lendingTo.trim())}
            className="flex-1 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
          >
            {isSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
            {submitText}
          </button>
        </div>
    </div>
  );
}
