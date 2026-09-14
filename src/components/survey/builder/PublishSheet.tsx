/**
 * 公開シート（UX 仕様 §2.11）
 *
 * 2 つの顔を持つ:
 *  1. 検証エラーがあるとき … 「公開できません（n 件）」＋ 行タップで該当設問へジャンプ。
 *  2. エラーが無いとき     … 送信先 / 締切 / 結果 / 回答方法の確認 ＋「公開してリンクをコピー」。
 *
 * 絶対規則: 収録済み Tailwind クラスのみ／history 直接操作なし／通信は呼び出し側（api.ts 経由）。
 */
import React, { useEffect, useState } from 'react';
import { AlertCircle, ChevronRight } from 'lucide-react';
import { Banner, BottomSheet, Button, COLORS, deadlineLabel, formatDateTimeJa, Toggle } from '../ui';
import { allQuestions, type Survey, type SurveySettings } from '../schema';

export type SettingsFocusGroup = 'accepting' | 'method' | 'respondent' | 'display' | 'results' | 'notify';

export interface PublishIssue {
  itemId?: string;
  message: string;
}

export interface PublishSheetProps {
  open: boolean;
  onClose: () => void;
  survey: Survey;
  issues: PublishIssue[];
  publishing: boolean;
  onPublish: () => Promise<void>;
  onJumpToIssue: (itemId?: string) => void;
  /** 任意（契約への追加）: 主ボタン「公開してリンクをコピー」 */
  onPublishAndCopy?: () => Promise<void>;
  /** 任意（契約への追加）: 「変更 →」で設定シートへ切り替える */
  onOpenSettings?: (group: SettingsFocusGroup) => void;
  /** 任意（契約への追加）: 公開直前に「送信先に通知を送る」を切り替える（UX §2.11） */
  onChangeSettings?: (next: SurveySettings) => void;
}

function InfoRow({ label, value, onChange, changeLabel = '変更' }: { label: string; value: string; onChange?: () => void; changeLabel?: string }) {
  return (
    <div className="flex items-center gap-2" style={{ minHeight: 44 }}>
      <span className="text-sm text-gray-500 flex-shrink-0" style={{ width: 72 }}>{label}</span>
      <span className="text-sm text-gray-900 flex-1 min-w-0 truncate">{value}</span>
      {onChange && (
        <button type="button" className="text-sm text-blue-600 flex items-center gap-1 flex-shrink-0" style={{ minHeight: 44 }} onClick={onChange}>
          {changeLabel}
          <ChevronRight className="w-4 h-4" />
        </button>
      )}
    </div>
  );
}

export function PublishSheet({
  open, onClose, survey, issues, publishing, onPublish, onJumpToIssue, onPublishAndCopy, onOpenSettings, onChangeSettings,
}: PublishSheetProps) {
  const [error, setError] = useState<string | null>(null);
  const [lastCopy, setLastCopy] = useState(false);

  useEffect(() => { if (open) setError(null); }, [open]);

  const questions = allQuestions(survey.schema);
  const sectionCount = (survey.schema.sections || []).length;
  const settings = survey.settings;

  const warnings: string[] = [];
  (survey.schema.sections || []).forEach((s, i) => {
    if ((s.items || []).length === 0) warnings.push(`セクション ${i + 1} に設問がありません`);
  });
  if (settings.target_type === 'members' && settings.target_members.length === 0) {
    warnings.push('送信先が 0 人です（公開リンクだけで回答を集めます）');
  }

  const run = async (copy: boolean) => {
    setLastCopy(copy);
    setError(null);
    try {
      if (copy && onPublishAndCopy) await onPublishAndCopy();
      else await onPublish();
    } catch {
      setError('公開できませんでした');
    }
  };

  const targetText = settings.target_type === 'members'
    ? `指定メンバー（${settings.target_members.length} 人）`
    : '全員';
  const deadline = deadlineLabel(settings.deadline);
  const deadlineText = settings.deadline ? `${formatDateTimeJa(settings.deadline)}${deadline && deadline.urgent ? `（${deadline.text}）` : ''}` : '未設定';
  const viewerCount = settings.result_viewers.length;
  const viewerText = viewerCount > 0 ? `あなた ＋ 閲覧者 ${viewerCount} 人` : 'あなたのみ';
  const methodText = [settings.allow_app_response ? 'アプリ内' : '', settings.allow_public_response ? '公開リンク' : '']
    .filter(Boolean).join('・') || 'なし';

  // ---------- 検証エラー ----------
  if (issues.length > 0) {
    return (
      <BottomSheet open={open} onClose={onClose} title={`公開できません（${issues.length} 件）`}>
        <div className="space-y-1">
          {issues.map((iss, i) => (
            <button
              key={`${iss.itemId || 'form'}-${i}`}
              type="button"
              className="w-full text-left px-4 py-3 hover:bg-gray-50 rounded-lg flex items-center gap-2 transition-colors"
              style={{ minHeight: 44 }}
              onClick={() => { onClose(); onJumpToIssue(iss.itemId); }}
            >
              <AlertCircle className="w-4 h-4 flex-shrink-0" style={{ color: COLORS.danger }} />
              <span className="text-sm text-gray-900 flex-1 min-w-0">{iss.message}</span>
              {iss.itemId && <ChevronRight className="w-4 h-4 text-gray-400 flex-shrink-0" />}
            </button>
          ))}
        </div>
      </BottomSheet>
    );
  }

  // ---------- 公開確認 ----------
  const showCopyButton = !!onPublishAndCopy && settings.allow_public_response !== false;

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="公開しますか？"
      subtitle={survey.title || '無題のアンケート'}
      footer={
        <div className="space-y-2">
          {showCopyButton ? (
            <>
              <Button variant="primary" full loading={publishing && lastCopy} disabled={publishing} onClick={() => { void run(true); }}>
                公開してリンクをコピー
              </Button>
              <Button variant="secondary" full loading={publishing && !lastCopy} disabled={publishing} onClick={() => { void run(false); }}>
                公開のみ
              </Button>
            </>
          ) : (
            <Button variant="primary" full loading={publishing} onClick={() => { void run(false); }}>公開する</Button>
          )}
          {publishing && <p className="text-xs text-gray-500 text-center">公開しています…</p>}
        </div>
      }
    >
      <div className="space-y-2">
        <p className="text-xs text-gray-500">{`設問 ${questions.length} · セクション ${sectionCount}`}</p>

        <div className="border border-gray-200 rounded-xl px-4 py-2">
          <InfoRow label="送信先" value={targetText} onChange={onOpenSettings ? () => onOpenSettings('respondent') : undefined} />
          <InfoRow label="締切" value={deadlineText} changeLabel={settings.deadline ? '変更' : '設定'} onChange={onOpenSettings ? () => onOpenSettings('accepting') : undefined} />
          <InfoRow label="結果" value={viewerText} onChange={onOpenSettings ? () => onOpenSettings('results') : undefined} />
          <InfoRow label="回答方法" value={methodText} onChange={onOpenSettings ? () => onOpenSettings('method') : undefined} />
        </div>

        {/* 公開の直前に通知の有無を確認・変更できるようにする（UX §2.11 / §9.1 notify_on_publish） */}
        {onChangeSettings ? (
          <Toggle
            on={settings.notify_on_publish !== false}
            onChange={(v) => onChangeSettings({ ...settings, notify_on_publish: v })}
            label="送信先に通知を送る"
            hint="公開と同時に、送信先のメンバーへお知らせを送ります"
          />
        ) : (
          <InfoRow
            label="通知"
            value={settings.notify_on_publish !== false ? '送信先に通知を送る' : '通知しない'}
            onChange={onOpenSettings ? () => onOpenSettings('notify') : undefined}
          />
        )}

        {warnings.length > 0 && (
          <Banner tone="warning">
            <div className="space-y-1">
              {warnings.map((w) => <div key={w}>{w}</div>)}
            </div>
          </Banner>
        )}

        {error && (
          <Banner tone="error" action={<Button size="sm" onClick={() => { void run(lastCopy); }}>再試行</Button>}>
            {error}
          </Banner>
        )}
      </div>
    </BottomSheet>
  );
}

export default PublishSheet;
