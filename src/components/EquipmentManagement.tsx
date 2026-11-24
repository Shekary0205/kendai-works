import React, { useState, useEffect, useRef } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  MoreHorizontal,
  Tag,
  Plus,
  Pencil,
  Trash2,
  Package,
  Search,
  X,
  Loader2,
  History,
  Clock,
  Camera,
  Image as ImageIcon
} from 'lucide-react';
import { createPortal } from 'react-dom';
import { createClient } from '../utils/supabase/client';
import { compressImage, PHOTO_OPTIONS } from '../utils/imageCompress';
import { projectId } from '../utils/supabase/info';
import { ConfirmDialog } from './ConfirmDialog';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { usePcLayout } from '../hooks/usePcLayout';
import { PcPageHead, pcWide } from './PcPageHead';
import { PcMenuButton } from './PcMenuButton';
import { kwToast } from '../utils/kwToast';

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

const statusPill: Record<Equipment['status'], string> = {
  available: 'is-ok',
  lending: 'is-info',
  broken: 'is-ng',
  disposed: '',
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
  const isPc = usePcLayout();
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
  const [categoryDeleteTarget, setCategoryDeleteTarget] = useState<EquipmentCategory | null>(null);
  const categoryApiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/equipment-categories/${organizationId}`;
  const [statusFilter, setStatusFilter] = useState<string>('all');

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
    if (!showDetailModal) setSelectedEquipment(null);
  });
  // 開閉アニメーション付きモーダル（履歴・カテゴリ管理）
  const historyModal = useAnimatedModal(showHistoryModal, () => {
    setShowHistoryModal(false);
    setHistoryEquipment(null);
  });
  const categoryModal = useAnimatedModal(showCategoryModal, () => setShowCategoryModal(false));
  // 状態の変更シート
  const statusModal = useAnimatedModal(!!(showStatusDropdown || showLendingToInput), () => {
    setShowStatusDropdown(null);
    setShowLendingToInput(null);
    setLendingToInput('');
  });
  const lastStatusTargetRef = useRef<string | null>(null);
  const lastStatusStepRef = useRef<'list' | 'lending'>('list');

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
        kwToast(result.error || 'カテゴリの追加に失敗しました', 'error');
        return;
      }
      setNewCategoryName('');
      await fetchCategories();
    } catch (err) {
      console.error('Add equipment category error:', err);
      kwToast('カテゴリの追加に失敗しました', 'error');
    } finally {
      setAddingCategory(false);
    }
  };

  // カテゴリ削除（管理者）
  const handleDeleteCategory = async (category: EquipmentCategory) => {
    setCategoryDeleteTarget(null);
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
        kwToast(result.error || 'カテゴリの削除に失敗しました', 'error');
        return;
      }
      await fetchCategories();
    } catch (err) {
      console.error('Delete equipment category error:', err);
      kwToast('カテゴリの削除に失敗しました', 'error');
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
      kwToast('備品名を入力してください', 'error');
      return;
    }

    if (formData.status === 'lending' && !formData.lendingTo.trim()) {
      kwToast('貸し出し先団体を入力してください', 'error');
      return;
    }

    setIsSubmitting(true);

    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) {
        kwToast('ログインセッションが切れています', 'error');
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
        kwToast('備品を登録しました');
      } else {
        kwToast(result.error || '操作に失敗しました', 'error');
      }
    } catch (err) {
      console.error('Add equipment error:', err);
      kwToast('備品の登録に失敗しました', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  // 備品を更新
  const handleEdit = async () => {
    if (!selectedEquipment) return;
    if (!formData.name.trim()) {
      kwToast('備品名を入力してください', 'error');
      return;
    }

    if (formData.status === 'lending' && !formData.lendingTo.trim()) {
      kwToast('貸し出し先団体を入力してください', 'error');
      return;
    }

    setIsSubmitting(true);

    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) {
        kwToast('ログインセッションが切れています', 'error');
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
        if (!showDetailModal) setSelectedEquipment(null);
        resetForm();
        clearImageSelection();
        kwToast('備品を更新しました');
      } else {
        kwToast(result.error || '操作に失敗しました', 'error');
      }
    } catch (err) {
      console.error('Edit equipment error:', err);
      kwToast('備品の更新に失敗しました', 'error');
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
        kwToast('ログインセッションが切れています', 'error');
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
        kwToast('備品を削除しました');
      } else {
        kwToast(result.error || '操作に失敗しました', 'error');
      }
    } catch (err) {
      console.error('Delete equipment error:', err);
      kwToast('備品の削除に失敗しました', 'error');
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
        kwToast('ログインセッションが切れています', 'error');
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
        kwToast('ほかの人が先に状態を変更したため、最新の状態を読み込みました', 'error');
        setShowStatusDropdown(null);
        setShowLendingToInput(null);
        setLendingToInput('');
        await fetchEquipment();
      } else {
        kwToast(result.error || '操作に失敗しました', 'error');
      }
    } catch (err) {
      console.error('Quick status change error:', err);
      kwToast('状態の更新に失敗しました', 'error');
    } finally {
      setIsUpdatingStatus(false);
    }
  };

  // 履歴を取得
  const fetchHistory = async (item: Equipment) => {
    setHistoryEquipment(item);
    setShowHistoryModal(true);
    await loadHistory(item);
  };

  // 履歴の中身だけを読み込む（PC版の詳細では右の列にそのまま出す）
  const loadHistory = async (item: Equipment) => {
    setHistoryData([]);
    setLoadingHistory(true);

    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) {
        kwToast('ログインセッションが切れています', 'error');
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
        kwToast(result.error || '操作に失敗しました', 'error');
      }
    } catch (err) {
      console.error('Fetch history error:', err);
      kwToast('履歴の取得に失敗しました', 'error');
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
      // 送る前に端末の中で縮める (長い辺 1600px)。数 MB の写真のままだと、一覧の小さな枠でも
      // 毎回その大きさを読み込むことになり、表示まで時間がかかる
      const image = await compressImage(imageFile, PHOTO_OPTIONS);
      formDataUpload.append('image', image, image.name);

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

  const openDeleteConfirm = (item: Equipment, e?: React.MouseEvent) => {
    e?.stopPropagation();
    setDeleteTarget(item);
    setShowDeleteConfirm(true);
  };

  const handleEditFromDetail = () => {
    if (!selectedEquipment) return;
    const target = equipment.find(e => e.id === selectedEquipment.id) || selectedEquipment;
    // PC版は詳細を開いたまま、上に編集の窓を重ねる
    if (isPc) { openEditModal(target); return; }
    // 詳細モーダルを戻るボタン経由で閉じる (history と同期させる)
    window.history.back();
    // popstate 処理を待ってから edit モーダルを開く
    setTimeout(() => openEditModal(target), 80);
  };

  const handleDeleteFromDetail = () => {
    if (!selectedEquipment) return;
    const target = selectedEquipment;
    window.history.back();
    setTimeout(() => openDeleteConfirm(target), 80);
  };

  // 変更履歴は備品詳細の上に重ねて開き、閉じたら詳細に戻る
  const handleHistoryFromDetail = () => {
    if (!selectedEquipment) return;
    fetchHistory(equipment.find(e => e.id === selectedEquipment.id) || selectedEquipment);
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
  const lendingCount = equipment.filter(e => e.status === 'lending').length;
  const brokenCount = equipment.filter(e => e.status === 'broken').length;

  // PC版の詳細を開いたとき（と、その備品が更新されたとき）に変更履歴を読み込む
  const pcDetailId = isPc && showDetailModal ? selectedEquipment?.id ?? null : null;
  const pcDetailUpdatedAt = pcDetailId ? equipment.find(e => e.id === pcDetailId)?.updated_at : undefined;
  useEffect(() => {
    if (!pcDetailId) return;
    const item = equipment.find(e => e.id === pcDetailId);
    if (item) loadHistory(item);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pcDetailId, pcDetailUpdatedAt]);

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

  // ===== 画面の土台 =====
  const rootBase: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };
  const root = isPc ? pcWide(rootBase) : rootBase;

  const header = (right?: React.ReactNode, pcRight?: React.ReactNode) => isPc ? (
    <PcPageHead title="備品管理">{pcRight}</PcPageHead>
  ) : (
    <header className="kw-top is-sub">
      <button className="kw-icon-btn" aria-label="戻る" onClick={onBack}><ChevronLeft /></button>
      <h1>備品管理</h1>
      {right ?? <span className="kw-top-space" />}
    </header>
  );

  if (loading) {
    return (
      <div className="kw kw-enter" style={root}>
        {header()}
        <main className="kw-body" style={{ gap: 16 }}>
          <div style={{ display: 'grid', placeItems: 'center', padding: 32, color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" /></div>
        </main>
      </div>
    );
  }

  if (error) {
    return (
      <div className="kw kw-enter" style={root}>
        {header()}
        <main className="kw-body" style={{ gap: 16 }}>
          <div className="kw-note" style={{ background: 'var(--kw-ng-soft)', color: 'var(--kw-ng)' }}>{error}</div>
        </main>
      </div>
    );
  }

  // PC版の備品詳細は窓でなく、この画面の中に1画面で出す（右の列に変更履歴）
  const pcDetail = isPc && showDetailModal && selectedEquipment
    ? (equipment.find(e => e.id === selectedEquipment.id) || selectedEquipment)
    : null;

  const filterActive = categoryFilter !== 'all' || statusFilter !== 'all';
  const noFilter = !searchQuery && !filterActive;

  // 状態の変更シートの対象（閉じるアニメ中も内容を保つ）
  const statusTargetId = showStatusDropdown || showLendingToInput;
  if (statusTargetId) {
    lastStatusTargetRef.current = statusTargetId;
    lastStatusStepRef.current = showLendingToInput ? 'lending' : 'list';
  }
  const statusTarget = equipment.find(e => e.id === lastStatusTargetRef.current) || null;
  const statusStep = lastStatusStepRef.current;

  return (
    <div className="kw kw-enter" style={root}>
      {pcDetail ? (
        <PcEquipmentDetail
          key={pcDetail.id}
          equipment={pcDetail}
          onBack={() => window.history.back()}
          onEdit={handleEditFromDetail}
          onDelete={handleDeleteFromDetail}
          canDelete={canDeleteEquipment(pcDetail)}
          onChangeStatus={() => { setShowStatusDropdown(pcDetail.id); setShowLendingToInput(null); }}
          history={historyData}
          loadingHistory={loadingHistory}
          formatDate={formatDate}
          formatPrice={formatPrice}
        />
      ) : (<>
      {header(
        isAdmin ? (
          <button className="kw-icon-btn" aria-label="カテゴリ管理" onClick={() => setShowCategoryModal(true)}><Tag /></button>
        ) : undefined,
        <>
          {isAdmin && (
            <button className="kw-btn is-tonal" onClick={() => setShowCategoryModal(true)}><Tag />カテゴリ管理</button>
          )}
          <button className="kw-btn is-primary" onClick={() => { resetForm(); setShowAddModal(true); }}>
            <Plus />備品を登録
          </button>
        </>
      )}

      <main className="kw-body" style={{ gap: 14 }}>
        {/* 検索 */}
        <div className="kw-search">
          <Search />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="備品名・カテゴリ・保管場所"
            aria-label="備品を検索"
          />
        </div>

        {/* 絞り込み: カテゴリと状態 */}
        <div className={`kw-chips is-white${isPc ? '' : ' is-scroll'}`} style={isPc ? { flexWrap: 'wrap' } : { margin: '0 -16px', padding: '0 16px' }} aria-label="カテゴリで絞り込み">
          {['all', ...categories].map((cat) => (
            <button key={cat} type="button" className={`kw-chip${categoryFilter === cat ? ' is-on' : ''}`} aria-pressed={categoryFilter === cat} onClick={() => setCategoryFilter(cat)}>{cat === 'all' ? 'すべて' : cat}</button>
          ))}
        </div>
        <div className={`kw-chips is-white${isPc ? '' : ' is-scroll'}`} style={isPc ? { flexWrap: 'wrap', marginTop: -4 } : { margin: '-4px -16px 0', padding: '0 16px' }} aria-label="状態で絞り込み">
          {[['all', 'すべての状態'], ...Object.entries(statusLabels)].map(([key, label]) => (
            <button key={key} type="button" className={`kw-chip${statusFilter === key ? ' is-on' : ''}`} aria-pressed={statusFilter === key} onClick={() => setStatusFilter(key)}>{label}</button>
          ))}
        </div>

        {/* 件数 */}
        {equipment.length > 0 && (
          <div className="kw-sub" style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap', fontSize: 13, padding: '0 4px', marginTop: -2 }}>
            <span>
              <b className="kw-num" style={{ fontSize: 15, color: 'var(--kw-text)' }}>{filteredEquipment.length}</b>件
              {filteredEquipment.length !== equipment.length && <span>（全{equipment.length}件）</span>}
            </span>
            <span style={{ flex: 1 }} />
            {lendingCount > 0 && <span>貸し出し中 <b className="kw-num" style={{ color: 'var(--kw-text)' }}>{lendingCount}</b>件</span>}
            {brokenCount > 0 && <span>故障 <b className="kw-num" style={{ color: 'var(--kw-text)' }}>{brokenCount}</b>件</span>}
          </div>
        )}

        {filteredEquipment.length === 0 ? (
          <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '32px 20px' }}>
            <span className="kw-ic" style={{ width: 56, height: 56 }}><Package /></span>
            <span className="kw-sub" style={{ fontSize: 15 }}>
              {!noFilter ? '該当する備品が見つかりません' : '備品が登録されていません'}
            </span>
            {noFilter && (
              <button className="kw-btn is-tonal is-sm" onClick={() => { resetForm(); setShowAddModal(true); }}>
                最初の備品を登録
              </button>
            )}
          </div>
        ) : isPc ? (
          <div className="kw-card kw-swap" key={`${categoryFilter}-${statusFilter}`} style={{ padding: 0, overflow: 'hidden' }}>
            <table className="pc-tbl">
              <thead>
                <tr><th style={{ width: '36%' }}>備品名</th><th>カテゴリ</th><th className="is-num">数量</th><th>保管場所</th><th>状態</th></tr>
              </thead>
              <tbody>
                {filteredEquipment.map((item) => (
                  <tr key={item.id} onClick={() => openDetailModal(item)}>
                    <td>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 14, minWidth: 0 }}>
                        <EquipmentThumb url={item.image_url} size={44} />
                        <b style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{item.name}</b>
                      </span>
                    </td>
                    <td>{item.category || ''}</td>
                    <td className="is-num">{item.quantity}{item.unit}</td>
                    <td>{item.location || ''}</td>
                    <td>
                      <span className={`kw-pill ${statusPill[item.status]}`}>{statusLabels[item.status]}</span>
                      {item.status === 'lending' && item.lending_to && (
                        <span style={{ marginLeft: 10, fontSize: 13, color: 'var(--kw-p)' }}>{item.lending_to}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="kw-group kw-swap" key={`${categoryFilter}-${statusFilter}`}>
            {/* 状態の変更は詳細の「状態を変更」から行う（一覧の札は表示だけ。押し間違いを防ぐ） */}
            {filteredEquipment.map((item) => (
              <button
                key={item.id}
                type="button"
                className="kw-row"
                onClick={() => openDetailModal(item)}
                style={{ width: '100%', textAlign: 'left', gap: 14 }}
              >
                <EquipmentThumb url={item.image_url} size={52} />
                <span className="kw-row-main">
                  <b className="kw-ellip">{item.name}</b>
                  <span className="kw-ellip">
                    {[item.category, `${item.quantity}${item.unit}`, item.location].filter(Boolean).join(' ・ ')}
                  </span>
                  {item.status === 'lending' && item.lending_to && (
                    <span className="kw-ellip" style={{ color: 'var(--kw-p)' }}>{item.lending_to}</span>
                  )}
                </span>
                <span className={`kw-pill ${statusPill[item.status]}`}>{statusLabels[item.status]}</span>
              </button>
            ))}
          </div>
        )}
      </main>

      {!isPc && (
      <div className="kw-actionbar" style={actionBarStyle}>
        <button
          className="kw-btn is-primary"
          onClick={() => {
            resetForm();
            setShowAddModal(true);
          }}
        >
          <Plus />備品を登録
        </button>
      </div>
      )}
      </>)}

      {/* 追加フォーム */}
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

      {/* 編集フォーム */}
      {showEditModal && (
        <EquipmentModal
          title="備品を編集"
          categories={categories}
          formData={formData}
          setFormData={setFormData}
          onSubmit={handleEdit}
          onClose={() => {
            setShowEditModal(false);
            if (!showDetailModal) setSelectedEquipment(null);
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

      {/* 詳細（状態の変更は最新の一覧の値を表示する） */}
      {!isPc && showDetailModal && selectedEquipment && (
        <DetailModal
          equipment={equipment.find(e => e.id === selectedEquipment.id) || selectedEquipment}
          onClose={() => {
            setShowDetailModal(false);
            setSelectedEquipment(null);
          }}
          onEdit={handleEditFromDetail}
          onHistory={handleHistoryFromDetail}
          onDelete={handleDeleteFromDetail}
          canDelete={canDeleteEquipment(selectedEquipment)}
          onChangeStatus={() => {
            setShowStatusDropdown(selectedEquipment.id);
            setShowLendingToInput(null);
          }}
          formatDate={formatDate}
          formatPrice={formatPrice}
        />
      )}

      {/* 状態の変更シート */}
      {statusModal.render && statusTarget && createPortal(
        <div className={`kw${statusModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 65, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={statusModal.requestClose} />
          <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <h2 style={{ flex: 1 }}>状態</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={statusModal.requestClose}><X /></button>
            </div>
            <span className="kw-sub kw-ellip" style={{ marginTop: -8 }}>{statusTarget.name}</span>
            {statusStep === 'lending' ? (
              <>
                <div className="kw-field">
                  <div className="kw-label">貸し出し先団体</div>
                  <input
                    type="text"
                    className="kw-input"
                    value={lendingToInput}
                    onChange={(e) => setLendingToInput(e.target.value)}
                    placeholder="団体名を入力"
                    autoFocus
                  />
                </div>
                <div style={{ display: 'flex', gap: 10 }}>
                  <button
                    className="kw-btn is-secondary"
                    style={{ flex: 1 }}
                    onClick={() => {
                      setShowLendingToInput(null);
                      setLendingToInput('');
                    }}
                  >
                    キャンセル
                  </button>
                  <button
                    className="kw-btn is-primary"
                    style={{ flex: 1 }}
                    disabled={!lendingToInput.trim() || isUpdatingStatus}
                    onClick={() => {
                      if (lendingToInput.trim()) {
                        handleQuickStatusChange(statusTarget, 'lending', lendingToInput.trim());
                      }
                    }}
                  >
                    確定
                  </button>
                </div>
              </>
            ) : (
              <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
                {Object.entries(statusLabels).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className="kw-row"
                    style={{ width: '100%', textAlign: 'left' }}
                    disabled={isUpdatingStatus}
                    onClick={() => handleQuickStatusChange(statusTarget, key as Equipment['status'])}
                  >
                    <span className="kw-row-main"><b>{label}</b></span>
                    <span className={`kw-radio${statusTarget.status === key ? ' is-on' : ''}`} />
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      , document.body)}

      {/* カテゴリ管理シート（管理者） */}
      {categoryModal.render && isAdmin && createPortal(
        <div className={`kw${categoryModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 65, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={categoryModal.requestClose} />
          <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <h2 style={{ flex: 1 }}>カテゴリ管理</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={categoryModal.requestClose}><X /></button>
            </div>
            <div className="kw-scroll" style={{ gap: 16 }}>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="text"
                  className="kw-input"
                  style={{ flex: 1, minWidth: 0 }}
                  value={newCategoryName}
                  onChange={(e) => setNewCategoryName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleAddCategory(); }}
                  placeholder="新しいカテゴリ名"
                  maxLength={30}
                  aria-label="新しいカテゴリ名"
                />
                <button
                  className="kw-btn is-tonal"
                  style={{ flex: 'none', height: 56 }}
                  onClick={handleAddCategory}
                  disabled={addingCategory || !newCategoryName.trim()}
                >
                  <Plus />追加
                </button>
              </div>
              <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
                {categoryList.length === 0 ? (
                  <div className="kw-row"><span className="kw-row-main"><span>カテゴリがありません</span></span></div>
                ) : categoryList.map((cat) => (
                  <div key={cat.id} className="kw-row" style={{ minHeight: 56 }}>
                    <span className="kw-row-main"><b>{cat.name}</b></span>
                    <button
                      className="kw-icon-btn is-bare"
                      style={{ color: 'var(--kw-ng)' }}
                      aria-label={`カテゴリ「${cat.name}」を削除`}
                      onClick={() => setCategoryDeleteTarget(cat)}
                      disabled={deletingCategoryId === cat.id}
                    >
                      {deletingCategoryId === cat.id ? <Loader2 className="animate-spin" /> : <Trash2 />}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      , document.body)}

      {/* カテゴリ削除の確認 */}
      <ConfirmDialog
        isOpen={!!categoryDeleteTarget}
        title="カテゴリの削除"
        message={`カテゴリ「${categoryDeleteTarget?.name ?? ''}」を削除しますか？\nこのカテゴリの備品は削除されません。`}
        confirmText="削除する"
        cancelText="キャンセル"
        onConfirm={() => { if (categoryDeleteTarget) handleDeleteCategory(categoryDeleteTarget); }}
        onCancel={() => setCategoryDeleteTarget(null)}
      />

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

      {/* 変更履歴シート */}
      {historyModal.render && historyEquipment && createPortal(
        <div className={`kw${historyModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 60, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={historyModal.requestClose} />
          <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <h2>変更履歴</h2>
                <div className="kw-sub kw-ellip">{historyEquipment.name}</div>
              </div>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={historyModal.requestClose}><X /></button>
            </div>
            <div className="kw-scroll" style={{ gap: 12 }}>
              <HistoryList history={historyData} loading={loadingHistory} />
            </div>
          </div>
        </div>
      , document.body)}
    </div>
  );
}

// ===== 共通の部品 =====

const actionBarStyle: React.CSSProperties = {
  position: 'sticky',
  bottom: 0,
  zIndex: 2,
  background: 'linear-gradient(to top, var(--kw-bg) 70%, transparent)',
  paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))',
};

// 備品の写真（無いときはアイコン）
function EquipmentThumb({ url, size }: { url: string | null; size: number }) {
  return (
    <span style={{ width: size, height: size, borderRadius: 14, background: 'var(--kw-fill)', color: '#A3A9B5', display: 'grid', placeItems: 'center', flex: 'none', overflow: 'hidden' }}>
      {url ? (
        <img src={url} alt="" loading="lazy" decoding="async" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
      ) : (
        <Package />
      )}
    </span>
  );
}

// 変更履歴の時刻（今年は「11月20日 12:00」、それより前は年も付ける）
function formatHistoryTime(iso: string) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  const md = `${d.getMonth() + 1}月${d.getDate()}日`;
  return d.getFullYear() === new Date().getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}年${md} ${hm}`;
}

// 変更履歴の一覧（スマホの窓と PC の右の列で共通）
function HistoryList({ history, loading }: { history: EquipmentHistory[]; loading: boolean }) {
  if (loading) {
    return <div style={{ display: 'grid', placeItems: 'center', padding: 32, color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" /></div>;
  }
  if (history.length === 0) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', gap: 8, padding: 32, color: 'var(--kw-sub)' }}>
        <History />
        <span>変更履歴がありません</span>
      </div>
    );
  }
  return (
    <>
      {history.map((h) => (
        <div key={h.id} style={{ background: 'var(--kw-soft)', borderRadius: 20, padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <span className="kw-ic is-p"><Clock /></span>
            <span className="kw-row-main" style={{ minWidth: 0 }}>
              <b style={{ fontSize: 15, fontWeight: 600 }}>{h.changed_by_name}</b>
              <span className="kw-num" style={{ fontSize: 13, color: 'var(--kw-sub)' }}>{formatHistoryTime(h.created_at)}</span>
            </span>
          </div>
          {h.changes.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {h.changes.map((change, idx) => (
                <div key={idx} style={{ fontSize: 14, overflowWrap: 'anywhere' }}>
                  <b style={{ fontWeight: 600 }}>{change.field_label}</b>
                  <span style={{ color: 'var(--kw-ng)', textDecoration: 'line-through', marginLeft: 8 }}>{change.old_value}</span>
                  <span style={{ margin: '0 6px', color: 'var(--kw-sub)' }}>→</span>
                  <span style={{ color: 'var(--kw-ok)' }}>{change.new_value}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </>
  );
}

// 備品の写真（あるときだけ大きく出す。押すと全画面で拡大）
function EquipmentPhoto({ equipment, height }: { equipment: Equipment; height: number }) {
  const [full, setFull] = useState(false);
  if (!equipment.image_url) return null;
  return (
    <>
      <button
        type="button"
        aria-label="写真を拡大"
        onClick={() => setFull(true)}
        style={{ height, borderRadius: 20, overflow: 'hidden', background: 'var(--kw-fill)', display: 'block', width: '100%', flex: 'none' }}
      >
        <img src={equipment.image_url} alt={equipment.name} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
      </button>
      {full && createPortal(
        <div
          className="kw kw-swap"
          style={{ position: 'fixed', inset: 0, zIndex: 70, background: '#000', display: 'grid', placeItems: 'center' }}
          onClick={() => setFull(false)}
        >
          <button
            onClick={() => setFull(false)}
            className="kw-icon-btn"
            aria-label="閉じる"
            style={{ position: 'absolute', top: 'calc(12px + env(safe-area-inset-top, 0px))', right: 12, background: 'rgba(255,255,255,.2)', color: '#fff' }}
          >
            <X />
          </button>
          <img src={equipment.image_url} alt={equipment.name} style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} />
        </div>
      , document.body)}
    </>
  );
}

// 備品の中身（状態・名前・項目）。写真が無いときは名前の横に小さなアイコンを出す
function EquipmentInfoCard({ equipment, formatDate, formatPrice, hideName }: { equipment: Equipment; hideName?: boolean; formatDate: (d: string | null) => string; formatPrice: (p: number | null) => string }) {
  const kv = (label: string, value: React.ReactNode) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, fontSize: 15 }}>
      <span style={{ color: 'var(--kw-sub)', flex: 'none' }}>{label}</span>
      <b className="kw-num" style={{ fontWeight: 600, textAlign: 'right', minWidth: 0, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{value}</b>
    </div>
  );
  return (
    <div className="kw-card" style={{ gap: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
        {!equipment.image_url && <EquipmentThumb url={null} size={56} />}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start', minWidth: 0 }}>
          <span className={`kw-pill ${statusPill[equipment.status]}`}>{statusLabels[equipment.status]}</span>
          {!hideName && <h2 style={{ fontSize: 22, lineHeight: 1.4, overflowWrap: 'anywhere' }}>{equipment.name}</h2>}
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {equipment.status === 'lending' && equipment.lending_to && kv('貸し出し先団体', equipment.lending_to)}
        {kv('カテゴリ', equipment.category || '未設定')}
        {kv('数量', `${equipment.quantity} ${equipment.unit}`)}
        {kv('保管場所', equipment.location || '未設定')}
        {kv('購入日', formatDate(equipment.purchase_date))}
        {kv('購入価格', formatPrice(equipment.purchase_price))}
        {equipment.notes && kv('備考', equipment.notes)}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 14, borderTop: '1px solid var(--kw-line)', fontSize: 13, color: 'var(--kw-sub)' }}>
        <span>登録日: {formatDate(equipment.created_at)}</span>
        <span>更新日: {formatDate(equipment.updated_at)}</span>
      </div>
    </div>
  );
}

// PC版の備品詳細（1画面。左に写真と中身、右に変更履歴）
function PcEquipmentDetail({ equipment, onBack, onEdit, onDelete, canDelete, onChangeStatus, history, loadingHistory, formatDate, formatPrice }: {
  equipment: Equipment;
  onBack: () => void;
  onEdit: () => void;
  onDelete: () => void;
  canDelete: boolean;
  onChangeStatus: () => void;
  history: EquipmentHistory[];
  loadingHistory: boolean;
  formatDate: (d: string | null) => string;
  formatPrice: (p: number | null) => string;
}) {
  return (
    <div className="kw-enter" style={{ display: 'flex', flexDirection: 'column' }}>
      <PcPageHead title={equipment.name} backLabel="備品" onBack={onBack}>
        {canDelete ? (
          <PcMenuButton
            label="メニュー"
            className="kw-btn is-tonal"
            items={[
              { label: '編集', icon: <Pencil />, onSelect: onEdit },
              { label: '削除', icon: <Trash2 />, danger: true, onSelect: onDelete },
            ]}
          />
        ) : (
          <button className="kw-btn is-tonal" onClick={onEdit}><Pencil />編集</button>
        )}
        <button className="kw-btn is-primary" onClick={onChangeStatus}>状態を変更</button>
      </PcPageHead>
      <main className="kw-body" style={{ paddingTop: 4 }}>
        <div className="pc-eq-cols">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
            <EquipmentPhoto equipment={equipment} height={280} />
            <EquipmentInfoCard equipment={equipment} formatDate={formatDate} formatPrice={formatPrice} hideName />
          </div>
          <section className="kw-card" style={{ gap: 12, minWidth: 0 }}>
            <h2 style={{ fontSize: 17, display: 'flex', alignItems: 'center', gap: 8 }}><History style={{ width: 20, height: 20 }} />変更履歴</h2>
            <HistoryList history={history} loading={loadingHistory} />
          </section>
        </div>
      </main>
    </div>
  );
}

// 全画面の画面（詳細・フォーム）。body 直下に出して、画面ごと縦にスクロールする
function FullScreen({ children, wide }: { children: React.ReactNode; wide?: boolean }) {
  return createPortal(
    <div
      className={`kw kw-full kw-enter${wide ? ' is-wide' : ''}`}
      style={{ position: 'fixed', inset: 0, zIndex: 50, overflowX: 'hidden', overflowY: 'auto', overscrollBehavior: 'contain', paddingTop: 'env(safe-area-inset-top, 0px)' }}
    >
      <div style={{ width: '100%', maxWidth: 672, margin: '0 auto', minHeight: '100%', display: 'flex', flexDirection: 'column', flex: 1 }}>
        {children}
      </div>
    </div>,
    document.body
  );
}

// 備品詳細（全画面）
interface DetailModalProps {
  equipment: Equipment;
  onClose: () => void;
  onEdit: () => void;
  onHistory: () => void;
  onDelete: () => void;
  canDelete: boolean;
  onChangeStatus: () => void;
  formatDate: (date: string | null) => string;
  formatPrice: (price: number | null) => string;
}

function DetailModal({ equipment, onClose, onEdit, onHistory, onDelete, canDelete, onChangeStatus, formatDate, formatPrice }: DetailModalProps) {
  const [menu, setMenu] = useState(false);
  const menuModal = useAnimatedModal(menu, () => setMenu(false));
  // 「…」を閉じて履歴の整合が取れてから、親の「詳細を閉じて次へ進む」処理を呼ぶ
  const closeMenuThen = (fn: () => void) => {
    menuModal.requestClose();
    setTimeout(fn, 260);
  };
  const menuRow: React.CSSProperties = { width: '100%', textAlign: 'left' };


  return (
    <FullScreen wide>
      <header className="kw-top is-sub">
        <button className="kw-icon-btn" aria-label="戻る" onClick={onClose}><ChevronLeft /></button>
        <h1>備品詳細</h1>
        {canDelete ? (
          <button className="kw-icon-btn" aria-label="この備品の操作" onClick={() => setMenu(true)}><MoreHorizontal /></button>
        ) : (
          <button className="kw-icon-btn" aria-label="編集" onClick={onEdit}><Pencil /></button>
        )}
      </header>

      <main className="kw-body" style={{ gap: 16 }}>
        <EquipmentPhoto equipment={equipment} height={220} />
        <EquipmentInfoCard equipment={equipment} formatDate={formatDate} formatPrice={formatPrice} />

        <div className="kw-group">
          <button type="button" className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={onHistory}>
            <span className="kw-ic"><History /></span>
            <span className="kw-row-main"><b>変更履歴</b></span>
            <ChevronRight className="kw-chev" />
          </button>
        </div>
      </main>

      <div className="kw-actionbar" style={actionBarStyle}>
        <button className="kw-btn is-primary" onClick={onChangeStatus}>状態を変更</button>
      </div>

      {/* 「…」の操作: 編集・削除 */}
      {menuModal.render && createPortal(
        <div className={`kw${menuModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 60, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={menuModal.requestClose} />
          <div className="kw-sheet" style={{ gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
              <button type="button" className="kw-row" style={menuRow} onClick={() => closeMenuThen(onEdit)}>
                <Pencil style={{ width: 20, height: 20, flex: 'none' }} /><span className="kw-row-main"><b>編集</b></span>
              </button>
              {canDelete && (
                <button type="button" className="kw-row" style={{ ...menuRow, color: 'var(--kw-ng)' }} onClick={() => closeMenuThen(onDelete)}>
                  <Trash2 style={{ width: 20, height: 20, flex: 'none' }} /><span className="kw-row-main"><b>削除</b></span>
                </button>
              )}
            </div>
          </div>
        </div>
      , document.body)}

    </FullScreen>
  );
}

// 備品フォーム（全画面）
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

  const lbl: React.CSSProperties = { width: 'auto', minWidth: 96, whiteSpace: 'nowrap' };
  const photoTile: React.CSSProperties = { flex: 1, height: 112, borderRadius: 20, background: 'var(--kw-surface)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 6, color: 'var(--kw-p)', fontWeight: 700, fontSize: 14 };

  return (
    <FullScreen wide>
      <header className="kw-top is-sub">
        <button className="kw-icon-btn" aria-label="閉じる" onClick={onClose}><X /></button>
        <h1>{title}</h1>
        <span className="kw-top-space" />
      </header>

      <main className="kw-body" style={{ gap: 16 }}>
        <div className="kw-cols is-even">
        <div>
        {/* 写真 */}
        <div className="kw-field">
          <div className="kw-label">写真</div>
          {/* カメラ用input（capture属性付き） */}
          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            onChange={onImageSelect}
            style={{ display: 'none' }}
          />
          {/* ライブラリ用input（capture属性なし） */}
          <input
            ref={libraryInputRef}
            type="file"
            accept="image/*"
            onChange={onImageSelect}
            style={{ display: 'none' }}
          />
          {imagePreview || existingImageUrl ? (
            <>
              <img
                src={imagePreview || existingImageUrl || ''}
                alt="備品写真"
                style={{ width: '100%', height: 200, objectFit: 'cover', borderRadius: 20, display: 'block' }}
              />
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="kw-btn is-white is-sm" style={{ flex: 1, padding: '0 8px' }} onClick={() => cameraInputRef.current?.click()}>
                  <Camera />撮影
                </button>
                <button type="button" className="kw-btn is-white is-sm" style={{ flex: 1, padding: '0 8px' }} onClick={() => libraryInputRef.current?.click()}>
                  <ImageIcon />選択
                </button>
                {/* 既存画像の削除は管理者または登録者のみ（新しく選んだ画像の取り消しは誰でも可） */}
                {(canRemoveImage || imagePreview) && (
                  <button
                    type="button"
                    className="kw-btn is-danger is-sm"
                    style={{ flex: 1, padding: '0 8px' }}
                    onClick={() => {
                      onClearImage();
                      if (existingImageUrl && !imagePreview) {
                        onRemoveExistingImage();
                      }
                    }}
                  >
                    <Trash2 />削除
                  </button>
                )}
              </div>
            </>
          ) : (
            <div style={{ display: 'flex', gap: 12 }}>
              <button type="button" style={photoTile} onClick={() => cameraInputRef.current?.click()}>
                <Camera />カメラで撮影
              </button>
              <button type="button" style={photoTile} onClick={() => libraryInputRef.current?.click()}>
                <ImageIcon />ライブラリから選択
              </button>
            </div>
          )}
        </div>

        {/* 備品名 */}
        <div className="kw-field">
          <label>備品名<span className="kw-req">必須</span></label>
          <input
            type="text"
            className="kw-input"
            value={formData.name}
            onChange={(e) => setFormData({ ...formData, name: e.target.value })}
            placeholder="例: ノートパソコン"
          />
        </div>

        </div>
        <div>
        <div className="kw-form">
          <div className="kw-form-row">
            <label style={lbl}>カテゴリ</label>
            <select
              value={formData.category}
              onChange={(e) => setFormData({ ...formData, category: e.target.value })}
              aria-label="カテゴリ"
            >
              <option value="">選択してください</option>
              {categories.map(cat => (
                <option key={cat} value={cat}>{cat}</option>
              ))}
            </select>
          </div>
          <div className="kw-form-row">
            <label style={lbl}>数量</label>
            <input
              type="text"
              inputMode="numeric"
              value={formData.quantity}
              onChange={handleQuantityChange}
              placeholder="1"
              aria-label="数量"
            />
          </div>
          <div className="kw-form-row">
            <label style={lbl}>単位</label>
            <input
              type="text"
              value={formData.unit}
              onChange={(e) => setFormData({ ...formData, unit: e.target.value })}
              placeholder="個"
              aria-label="単位"
            />
          </div>
          <div className="kw-form-row">
            <label style={lbl}>保管場所</label>
            <input
              type="text"
              value={formData.location}
              onChange={(e) => setFormData({ ...formData, location: e.target.value })}
              placeholder="例: 第1倉庫 棚A"
              aria-label="保管場所"
            />
          </div>
          <div className="kw-form-row">
            <label style={lbl}>状態</label>
            <select
              value={formData.status}
              onChange={(e) => setFormData({ ...formData, status: e.target.value as Equipment['status'] })}
              aria-label="状態"
            >
              {Object.entries(statusLabels).map(([key, label]) => (
                <option key={key} value={key}>{label}</option>
              ))}
            </select>
          </div>
          {/* 貸し出し先団体（貸し出し中の場合のみ表示） */}
          {formData.status === 'lending' && (
            <div className="kw-form-row">
              <label style={lbl}>貸し出し先団体<span className="kw-req">必須</span></label>
              <input
                type="text"
                value={formData.lendingTo}
                onChange={(e) => setFormData({ ...formData, lendingTo: e.target.value })}
                placeholder="例: ○○サークル"
                aria-label="貸し出し先団体"
              />
            </div>
          )}
          <div className="kw-form-row">
            <label style={lbl}>購入日</label>
            <input
              type="date"
              value={formData.purchaseDate}
              onChange={(e) => setFormData({ ...formData, purchaseDate: e.target.value })}
              style={{ WebkitAppearance: 'none', appearance: 'none', minWidth: 0 }}
              aria-label="購入日"
            />
          </div>
          <div className="kw-form-row">
            <label style={lbl}>購入価格 (円)</label>
            <input
              type="text"
              inputMode="numeric"
              value={formData.purchasePrice}
              onChange={handlePriceChange}
              placeholder="0"
              aria-label="購入価格 (円)"
            />
          </div>
        </div>

        {/* 備考 */}
        <div className="kw-field">
          <label>備考</label>
          <textarea
            className="kw-input is-area"
            value={formData.notes}
            onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
            rows={3}
            style={{ background: 'var(--kw-surface)' }}
            placeholder="備品に関するメモ..."
          />
        </div>
        </div>
        </div>
      </main>

      <div className="kw-actionbar" style={actionBarStyle}>
        <button
          className="kw-btn is-primary"
          onClick={onSubmit}
          disabled={isSubmitting || !formData.name.trim() || (formData.status === 'lending' && !formData.lendingTo.trim())}
        >
          {isSubmitting && <Loader2 className="animate-spin" />}
          {submitText}
        </button>
      </div>
    </FullScreen>
  );
}
