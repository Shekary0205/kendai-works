/**
 * 回答者ごとの詳細（UX 仕様 §4.5 の全画面ビュー）
 *
 *  - 渡された順序付きリストの上を「前の回答者 / 次の回答者」で移動する。
 *  - 戻るボタンは useBackButtonClose に委譲（history を直接触らない）。
 *  - 削除は can_edit のときだけ。ConfirmDialog は自分で持つ（実処理は onDelete）。
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Trash2 } from 'lucide-react';
import { useBackButtonClose } from '../../../hooks/useBackButtonClose';
import { ConfirmDialog } from '../../ConfirmDialog';
import {
  allQuestions,
  formatAnswer,
  isAnswerEmpty,
  questionNumbers,
  type FileAnswer,
  type SurveyItem,
  type SurveyResponse,
  type SurveySchema,
} from '../schema';
import {
  Avatar,
  Badge,
  Button,
  FullScreenView,
  IconButton,
  ViewHeader,
  formatDateTimeJa,
} from '../ui';
import { FileList } from './Charts';

const CHANNEL_LABEL: Record<SurveyResponse['channel'], string> = {
  app: 'アプリ',
  public: '公開リンク',
  google_form: 'Google フォーム',
};

export interface RespondentViewProps {
  open: boolean;
  schema: SurveySchema;
  /** 一覧と同じ順序・同じ絞り込みの回答リスト */
  responses: SurveyResponse[];
  /** 表示中の位置（0 始まり） */
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  /** 呼び出しユーザーの団体 ID（他団体バッジの判定） */
  organizationId?: string;
  /** 匿名集計（名前を出さない） */
  anonymous?: boolean;
  /** 削除できる（can_edit） */
  canDelete?: boolean;
  /** Google フォーム由来（削除させない） */
  googleSourced?: boolean;
  onDelete?: (response: SurveyResponse) => Promise<void> | void;
}

function displayName(r: SurveyResponse, index: number, anonymous?: boolean): string {
  if (anonymous) return `回答 #${index + 1}`;
  return r.respondent_name || `回答 #${index + 1}`;
}

/** 1 設問の値 */
function AnswerBlock({ item, response, number }: { item: SurveyItem; response: SurveyResponse; number: number | null }) {
  const value = response.answers[item.id];
  const empty = isAnswerEmpty(item, value);
  const label = number === null ? item.title : `Q${number} ${item.title}`;

  let body: React.ReactNode;
  if (empty) {
    body = <p className="text-sm text-gray-400">（未回答）</p>;
  } else if (item.type === 'file') {
    const files = (value as FileAnswer[]).map((f) => ({ ...f, respondent: '' }));
    body = <FileList files={files} />;
  } else if (item.type === 'grid_single' || item.type === 'grid_multiple' || item.type === 'legacy_schedule') {
    const rec = (value || {}) as Record<string, string | string[]>;
    const rows = (item.rows || []).filter((r) => {
      const cell = rec[r.id];
      if (cell === undefined || cell === null || cell === '') return false;
      return Array.isArray(cell) ? cell.length > 0 : true;
    });
    body = (
      <div className="space-y-1">
        {rows.map((r) => {
          const cell = rec[r.id];
          return (
            <p key={r.id} className="text-sm text-gray-900 break-words">
              <span className="text-gray-500">{r.label}: </span>
              {Array.isArray(cell) ? cell.join('、') : cell}
            </p>
          );
        })}
      </div>
    );
  } else if (item.type === 'linear_scale' || item.type === 'rating') {
    const max = item.type === 'rating' ? (item.rating_max ?? 5) : (item.scale_max ?? 5);
    body = <p className="text-sm text-gray-900">{String(value)} / {max}</p>;
  } else if (item.type === 'multiple') {
    body = <p className="text-sm text-gray-900 whitespace-pre-wrap break-words">{(value as string[]).join('、')}</p>;
  } else {
    body = <p className="text-sm text-gray-900 whitespace-pre-wrap break-words">{formatAnswer(item, value)}</p>;
  }

  return (
    <div className="py-3 border-b border-gray-100">
      <p className="text-xs text-gray-500 mb-1 break-words">{label}</p>
      {body}
    </div>
  );
}

export function RespondentView({
  open,
  schema,
  responses,
  index,
  onIndexChange,
  onClose,
  organizationId,
  anonymous,
  canDelete,
  googleSourced,
  onDelete,
}: RespondentViewProps) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useBackButtonClose(open, onClose);

  // 前後に移動したら本文を先頭へ（viewKey は変えない。変えると全画面ごと再マウントして背景が一瞬見える）
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [index]);

  const questions = useMemo(() => allQuestions(schema), [schema]);
  const numbers = useMemo(() => questionNumbers(schema), [schema]);

  const response = responses[index];
  if (!open || !response) return null;

  const name = displayName(response, index, anonymous);
  const isForeign = !anonymous
    && !!organizationId
    && !!response.respondent_organization_id
    && response.respondent_organization_id !== organizationId;
  const updated = !!response.updated_at && response.updated_at !== response.submitted_at;
  const meta = [
    formatDateTimeJa(response.submitted_at),
    anonymous ? '' : (response.respondent_organization_name || ''),
    CHANNEL_LABEL[response.channel],
  ].filter(Boolean).join(' · ');

  const canGoPrev = index > 0;
  const canGoNext = index < responses.length - 1;
  const allowDelete = !!canDelete && !googleSourced && !!onDelete;

  const runDelete = async () => {
    if (!onDelete) return;
    setDeleting(true);
    try {
      await onDelete(response);
      setConfirming(false);
      onClose();
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <FullScreenView
        viewKey="kw-survey-respondent"
        bodyRef={bodyRef}
        header={(
          <ViewHeader
            onBack={onClose}
            backLabel="戻る"
            title={name}
            subtitle={`${index + 1} / ${responses.length}`}
            right={allowDelete ? (
              <IconButton label="この回答を削除" tone="red" disabled={deleting} onClick={() => setConfirming(true)}>
                <Trash2 className="w-5 h-5" />
              </IconButton>
            ) : undefined}
          />
        )}
        footer={(
          <div className="flex items-center gap-2 px-4 py-3">
            <div className="flex-1 min-w-0">
              <Button
                variant="secondary"
                full
                disabled={!canGoPrev}
                icon={<ChevronLeft className="w-4 h-4" />}
                onClick={() => { if (canGoPrev) onIndexChange(index - 1); }}
              >
                前の回答者
              </Button>
            </div>
            <div className="flex-1 min-w-0">
              <Button
                variant="secondary"
                full
                disabled={!canGoNext}
                onClick={() => { if (canGoNext) onIndexChange(index + 1); }}
              >
                次の回答者
                <ChevronRight className="w-4 h-4" />
              </Button>
            </div>
          </div>
        )}
      >
        <div className="p-4" style={{ maxWidth: 720, margin: '0 auto' }}>
          <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
            <div className="flex items-center gap-3">
              <Avatar name={name} url={anonymous ? null : response.respondent_avatar_url} size={40} />
              <div className="flex-1 min-w-0">
                <p className="text-gray-900 truncate" style={{ fontSize: 15, fontWeight: 700 }}>{name}</p>
                <p className="text-xs text-gray-500 truncate">{meta}</p>
              </div>
            </div>
            <div className="flex items-center flex-wrap gap-1 mt-2">
              {isForeign && <Badge tone="purple">他団体</Badge>}
              {response.channel === 'public' && <Badge tone="gray">リンク</Badge>}
              {response.channel === 'google_form' && <Badge tone="gray">Google フォーム</Badge>}
              {updated && <Badge tone="blue">更新済み</Badge>}
            </div>

            <div className="mt-2">
              {questions.map((q) => (
                <AnswerBlock key={q.id} item={q} response={response} number={numbers[q.id] ?? null} />
              ))}
              {!questions.length && <p className="text-sm text-gray-400 py-3">設問がありません</p>}
            </div>

            {googleSourced && (
              <p className="text-xs text-gray-500" style={{ marginTop: 12 }}>Google 側で編集・削除してください</p>
            )}
          </div>
        </div>
      </FullScreenView>

      <ConfirmDialog
        isOpen={confirming}
        title="回答を削除しますか？"
        message={`${name} の回答を削除します。この操作は取り消せません。`}
        confirmText="削除する"
        cancelText="キャンセル"
        onConfirm={() => { void runDelete(); }}
        onCancel={() => setConfirming(false)}
      />
    </>
  );
}
