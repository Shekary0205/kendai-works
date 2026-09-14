/**
 * 設問タイプ選択シート（UX 仕様 §2.4）
 *
 * - ラベル / アイコン / グループは schema.ts の ITEM_TYPE_META をそのまま使う（重複定義しない）。
 * - 新規作成できるのは CREATABLE_QUESTION_TYPES + 表示ブロック。legacy_schedule は出さない。
 * - 「最近使ったタイプ」は localStorage['kw-survey-recent-types']（最大 3）。
 *
 * 制約: 収録済み Tailwind クラスのみ（太字・サイズ・絶対位置は inline style）。
 */
import React from 'react';
import {
  AlignLeft, Calendar, CalendarRange, CheckSquare, ChevronDown, CircleDot, Clock,
  Grid3x3, Heading, Image as ImageIcon, LayoutGrid, SlidersHorizontal, Star, Type, Upload, Video,
} from 'lucide-react';
import { BottomSheet, Chip } from '../ui';
import { BLOCK_TYPES, CREATABLE_QUESTION_TYPES, ITEM_TYPE_META, type ItemType, type QuestionTypeMeta } from '../schema';

// ============================================================
// アイコン解決（ITEM_TYPE_META.icon -> lucide コンポーネント）
// ============================================================
type IconCmp = React.ComponentType<{ className?: string }>;

const ICONS: Record<string, IconCmp> = {
  Type, AlignLeft, CircleDot, CheckSquare, ChevronDown, SlidersHorizontal, Star,
  Grid3x3, LayoutGrid, Calendar, Clock, Upload, CalendarRange, Heading, Image: ImageIcon, Video,
};

export function ItemTypeIcon({ type, className = 'w-4 h-4' }: { type: ItemType; className?: string }) {
  const Cmp: IconCmp = ICONS[ITEM_TYPE_META[type]?.icon] || Type;
  return <Cmp className={className} />;
}

// ============================================================
// 最近使ったタイプ
// ============================================================
export const RECENT_TYPES_KEY = 'kw-survey-recent-types';
const RECENT_MAX = 3;

function isPickableType(t: unknown): t is ItemType {
  return typeof t === 'string' && t !== 'legacy_schedule' && !!ITEM_TYPE_META[t as ItemType];
}

export function loadRecentTypes(): ItemType[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(RECENT_TYPES_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isPickableType).slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

/** 使ったタイプを先頭に積んで保存し、保存後の一覧を返す */
export function pushRecentType(type: ItemType): ItemType[] {
  const next = [type, ...loadRecentTypes().filter((t) => t !== type)].slice(0, RECENT_MAX);
  try {
    window.localStorage.setItem(RECENT_TYPES_KEY, JSON.stringify(next));
  } catch {
    /* プライベートモード等では保存しない */
  }
  return next;
}

// ============================================================
// グループ
// ============================================================
const GROUP_LABEL: Record<QuestionTypeMeta['group'], string> = {
  text: '文章で答える',
  choice: '選択肢から選ぶ',
  scale: '点数をつける',
  grid: '表で答える',
  datetime: '日付・時刻',
  file: 'ファイル',
  block: '見せるだけ',
};
const GROUP_ORDER: QuestionTypeMeta['group'][] = ['text', 'choice', 'scale', 'grid', 'datetime', 'file', 'block'];

const PICKABLE: ItemType[] = [...CREATABLE_QUESTION_TYPES, ...BLOCK_TYPES];

// ============================================================
// シート本体
// ============================================================
export interface TypePickerSheetProps {
  open: boolean;
  onClose: () => void;
  onPick: (type: ItemType) => void;
  recent: ItemType[];
}

export function TypePickerSheet({ open, onClose, onPick, recent }: TypePickerSheetProps) {
  const groups = GROUP_ORDER
    .map((g) => ({ group: g, types: PICKABLE.filter((t) => ITEM_TYPE_META[t].group === g) }))
    .filter((g) => g.types.length > 0);
  const recentTypes = (recent || []).filter(isPickableType).slice(0, RECENT_MAX);

  return (
    <BottomSheet open={open} onClose={onClose} title="設問のタイプ">
      <div className="space-y-4">
        {recentTypes.length > 0 && (
          <div className="space-y-2">
            <p className="text-xs text-gray-500">最近使った</p>
            <div className="flex flex-wrap gap-2">
              {recentTypes.map((t) => (
                <Chip key={t} onClick={() => onPick(t)} style={{ minHeight: 44 }}>
                  <ItemTypeIcon type={t} className="w-4 h-4" />
                  {ITEM_TYPE_META[t].label}
                </Chip>
              ))}
            </div>
          </div>
        )}

        {groups.map(({ group, types }) => (
          <div key={group} className="space-y-2">
            <p className="text-xs text-gray-500">{GROUP_LABEL[group]}</p>
            <div className="grid grid-cols-3 gap-2">
              {types.map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => onPick(t)}
                  className="flex flex-col items-center justify-center gap-1 p-3 border border-gray-200 rounded-xl text-xs hover:bg-blue-50 transition-colors"
                  style={{ minHeight: 76 }}
                >
                  <ItemTypeIcon type={t} className="w-5 h-5 text-blue-500" />
                  <span className="text-center break-words" style={{ lineHeight: 1.2 }}>{ITEM_TYPE_META[t].label}</span>
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </BottomSheet>
  );
}

export default TypePickerSheet;
