/**
 * フォーム設定シート（UX 仕様 §7 / §7.1 送信先メンバー選択）
 *
 * - フッターは無し。変更は即 onChange → ビルダーの自動保存に乗る。
 * - SurveySettings の全項目を扱う。Google 連携は参照と外部リンクのみ（登録・再マッピングは GoogleFormRegister）。
 *
 * 絶対規則: 収録済み Tailwind クラスのみ／history 直接操作なし（BottomSheet = useAnimatedModal）／
 *          日時入力は fontSize 16 ＋ WebkitAppearance none（iOS のズーム・幅溢れ対策）。
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Building2, ChevronRight, ExternalLink, Search, Users, X } from 'lucide-react';
import {
  Avatar, BottomSheet, Button, COLORS, Field, IconButton, Segmented, TextArea, TextInput, Toggle,
  formatDateTimeJa, openExternal, toast,
} from '../ui';
import type { Survey, SurveySettings } from '../schema';
import { DEFAULT_CONFIRMATION_MESSAGE } from '../schema';
import type { SettingsFocusGroup } from './PublishSheet';

export interface SettingsSheetProps {
  open: boolean;
  onClose: () => void;
  survey: Survey;
  settings: SurveySettings;
  onChange: (s: SurveySettings) => void;
  members: { id: string; name: string }[];
  crossOrgMemberGroups: { organizationName: string; members: { id: string; name: string }[] }[];
  onOpenViewers: () => void;
  /** 任意（契約への追加）: 開いたときにこのグループへスクロールする（公開シートの「変更 →」） */
  focusGroup?: SettingsFocusGroup | null;
}

// ============================================================
// 日時（datetime-local ↔ ISO）
// ============================================================
const pad = (n: number) => String(n).padStart(2, '0');

export function isoToLocalInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function localInputToIso(v: string): string | null {
  if (!v) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

const DATETIME_STYLE: React.CSSProperties = {
  fontSize: 16,
  minHeight: 44,
  width: '100%',
  minWidth: 0,
  maxWidth: '100%',
  boxSizing: 'border-box',
  WebkitAppearance: 'none',
  appearance: 'none',
};

function GroupTitle({ children }: { children: React.ReactNode }) {
  return <p className="text-xs text-gray-500">{children}</p>;
}

// ============================================================
// 送信先メンバー選択シート（§7.1）
// ============================================================
function TargetMemberSheet({
  open, onClose, members, selected, onDecide,
}: {
  open: boolean;
  onClose: () => void;
  members: { id: string; name: string }[];
  selected: string[];
  onDecide: (ids: string[]) => void;
}) {
  const [ids, setIds] = useState<string[]>(selected);
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (open) { setIds(selected); setQuery(''); }
    // 開いた瞬間の値だけを見る
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const rows = useMemo(
    () => members.filter((m) => !query || m.name.toLowerCase().includes(query.toLowerCase())),
    [members, query],
  );
  const allSelected = rows.length > 0 && rows.every((m) => ids.includes(m.id));

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="送信先を選ぶ"
      footer={<Button variant="primary" full onClick={() => { onDecide(ids); onClose(); }}>{`決定（${ids.length} 人）`}</Button>}
    >
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="relative flex-1 min-w-0">
            <Search className="w-4 h-4 text-gray-400 absolute pointer-events-none" style={{ left: 12, top: '50%', transform: 'translateY(-50%)' }} />
            <TextInput value={query} onChange={(e) => setQuery(e.target.value)} placeholder="名前で検索" className="pl-10" autoComplete="off" />
          </div>
          <button
            type="button"
            className="text-sm text-blue-600 flex-shrink-0"
            style={{ minHeight: 44, paddingLeft: 8, paddingRight: 8 }}
            onClick={() => setIds(allSelected ? ids.filter((id) => !rows.some((m) => m.id === id)) : Array.from(new Set([...ids, ...rows.map((m) => m.id)])))}
          >
            {allSelected ? '全解除' : '全選択'}
          </button>
        </div>

        {rows.length === 0 ? (
          <p className="text-sm text-gray-500 text-center py-8">メンバーが見つかりません</p>
        ) : (
          <div className="border border-gray-200 rounded-xl overflow-hidden">
            {rows.map((m) => (
              <label key={m.id} className="flex items-center gap-3 px-4 py-3 cursor-pointer" style={{ minHeight: 44, borderBottom: '1px solid var(--color-gray-100)' }}>
                <input
                  type="checkbox"
                  className="w-5 h-5 flex-shrink-0"
                  checked={ids.includes(m.id)}
                  onChange={() => setIds((prev) => (prev.includes(m.id) ? prev.filter((x) => x !== m.id) : [...prev, m.id]))}
                />
                <Avatar name={m.name} size={32} />
                <span className="text-sm text-gray-900 truncate">{m.name}</span>
              </label>
            ))}
          </div>
        )}
      </div>
    </BottomSheet>
  );
}

// ============================================================
// 本体
// ============================================================
export function SettingsSheet({
  open, onClose, survey, settings, onChange, members, crossOrgMemberGroups, onOpenViewers, focusGroup,
}: SettingsSheetProps) {
  const [targetOpen, setTargetOpen] = useState(false);
  const groupRefs = useRef<Record<string, HTMLDivElement | null>>({});

  // 公開シートの「変更 →」から開いたときは該当グループへ
  useEffect(() => {
    if (!open || !focusGroup) return;
    const r = window.requestAnimationFrame(() => {
      const el = groupRefs.current[focusGroup];
      if (el) el.scrollIntoView({ block: 'start' });
    });
    return () => window.cancelAnimationFrame(r);
  }, [open, focusGroup]);

  const set = <K extends keyof SurveySettings>(key: K, value: SurveySettings[K]) => {
    onChange({ ...settings, [key]: value });
  };

  const deadlinePast = !!settings.deadline && Date.parse(settings.deadline) <= Date.now();
  const hasResponses = (survey.response_count || 0) > 0;
  const viewerCount = settings.result_viewers.length;
  const crossCount = crossOrgMemberGroups.reduce((n, g) => n + g.members.length, 0);
  const google = survey.google_form;

  return (
    <BottomSheet open={open} onClose={onClose} title="設定" maxHeight="90vh">
      <div className="space-y-6">
        {/* 回答の受付 */}
        <div className="space-y-2" ref={(el) => { groupRefs.current.accepting = el; }}>
          <GroupTitle>回答の受付</GroupTitle>
          <Toggle
            label="回答を受け付ける"
            hint="OFF にすると一覧では「受付終了」と表示されます"
            on={settings.accepting_responses}
            onChange={(v) => set('accepting_responses', v)}
          />
          <Field label="締切日時" hint="締切を過ぎると自動で受付を終了します" error={deadlinePast ? '過去の日時です。公開するとすぐに受付終了になります' : null}>
            <div className="flex items-center gap-2">
              <input
                type="datetime-local"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent focus:outline-none bg-white text-gray-900"
                style={DATETIME_STYLE}
                value={isoToLocalInput(settings.deadline)}
                onChange={(e) => set('deadline', localInputToIso(e.target.value))}
              />
              {settings.deadline && (
                <IconButton label="締切を消す" onClick={() => set('deadline', null)}><X className="w-5 h-5" /></IconButton>
              )}
            </div>
          </Field>
        </div>

        {/* 回答方法 */}
        <div className="space-y-2" ref={(el) => { groupRefs.current.method = el; }}>
          <GroupTitle>回答方法</GroupTitle>
          <Toggle
            label="アプリ内で回答を受け付ける"
            hint="送信先のメンバーがアプリから回答できます"
            on={settings.allow_app_response}
            onChange={(v) => set('allow_app_response', v)}
          />
          <Toggle
            label="公開リンクで回答を受け付ける"
            hint="ログイン不要のリンクで団体外の人も回答できます"
            on={settings.allow_public_response}
            onChange={(v) => set('allow_public_response', v)}
          />
          <Toggle
            label="メールアドレスも入力してもらう"
            hint="公開リンクの回答で、同じメールアドレスからの重複を防げます"
            on={settings.collect_email}
            onChange={(v) => set('collect_email', v)}
          />
        </div>

        {/* 回答者 */}
        <div className="space-y-2" ref={(el) => { groupRefs.current.respondent = el; }}>
          <GroupTitle>回答者</GroupTitle>
          <Toggle
            label="1 人 1 回まで"
            hint="アプリ内はアカウント、公開リンクは端末（とメールアドレス）で判定します"
            on={settings.limit_one_response}
            onChange={(v) => set('limit_one_response', v)}
          />
          <Toggle
            label="送信後の編集を許可"
            hint="締切まで自分の回答を直せます"
            on={settings.allow_edit_after_submit}
            onChange={(v) => set('allow_edit_after_submit', v)}
          />
          <Field label="送信先" hint="一覧に表示する相手と、未回答者の集計対象になります">
            <Segmented
              value={settings.target_type}
              onChange={(v) => {
                if (v === 'members') { onChange({ ...settings, target_type: 'members' }); setTargetOpen(true); }
                else onChange({ ...settings, target_type: 'all', target_members: [] });
              }}
              options={[{ value: 'all', label: '全員' }, { value: 'members', label: '指定メンバー' }]}
            />
          </Field>
          {settings.target_type === 'members' && (
            <button
              type="button"
              className="w-full text-left px-4 py-3 border border-gray-200 rounded-xl hover:bg-gray-50 transition-colors flex items-center gap-2"
              style={{ minHeight: 44 }}
              onClick={() => setTargetOpen(true)}
            >
              <Users className="w-4 h-4 text-gray-500 flex-shrink-0" />
              <span className="text-sm text-gray-900 flex-1 min-w-0">{`${settings.target_members.length} 人を選択中`}</span>
              <ChevronRight className="w-4 h-4 text-gray-400 flex-shrink-0" />
            </button>
          )}
        </div>

        {/* 表示 */}
        <div className="space-y-2" ref={(el) => { groupRefs.current.display = el; }}>
          <GroupTitle>表示</GroupTitle>
          <Toggle
            label="進捗バーを表示"
            hint="セクションが 2 つ以上のときに表示されます"
            on={settings.show_progress}
            onChange={(v) => set('show_progress', v)}
          />
          <Toggle
            label="設問の順番をシャッフル"
            hint="セクション内の順番をランダムにします（分岐のある設問は固定されます）"
            on={settings.shuffle_questions}
            onChange={(v) => set('shuffle_questions', v)}
          />
          <Field label="送信後のメッセージ">
            <TextArea
              rows={2}
              maxLength={500}
              value={settings.confirmation_message}
              placeholder={DEFAULT_CONFIRMATION_MESSAGE}
              onChange={(e) => set('confirmation_message', e.target.value)}
            />
          </Field>
        </div>

        {/* 結果 */}
        <div className="space-y-2" ref={(el) => { groupRefs.current.results = el; }}>
          <GroupTitle>結果</GroupTitle>
          <button
            type="button"
            className="w-full text-left px-4 py-3 border border-gray-200 rounded-xl hover:bg-gray-50 transition-colors flex items-center gap-2"
            style={{ minHeight: 44 }}
            onClick={onOpenViewers}
          >
            <div className="flex-1 min-w-0">
              <div className="text-sm text-gray-900" style={{ fontWeight: 600 }}>結果の閲覧者</div>
              <div className="text-xs text-gray-500">
                {viewerCount > 0 ? `あなた ＋ ${viewerCount} 人` : '自分のみ'}
                {crossCount > 0 ? '・接続団体のメンバーも選べます' : ''}
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-gray-400 flex-shrink-0" />
          </button>
          <Toggle
            label="匿名で集計する"
            hint={hasResponses ? '回答が集まった後は変更できません' : '結果・表・出力に回答者名を出しません（重複の判定にだけ使います）'}
            on={settings.anonymous_results}
            disabled={hasResponses}
            onChange={(v) => set('anonymous_results', v)}
          />
          <Toggle
            label="回答者に集計を公開"
            hint="回答した人が「質問ごと」の集計を見られます（名前と自由記述は表示しません）"
            on={settings.show_summary_to_respondents}
            onChange={(v) => set('show_summary_to_respondents', v)}
          />
        </div>

        {/* 通知 */}
        <div className="space-y-2" ref={(el) => { groupRefs.current.notify = el; }}>
          <GroupTitle>通知</GroupTitle>
          <Toggle
            label="公開時に送信先へ通知する"
            hint="初回公開のときだけ送ります。オフにすると、すでに周知済みのフォームを静かに公開できます"
            on={settings.notify_on_publish !== false}
            onChange={(v) => set('notify_on_publish', v)}
          />
          <Toggle
            label="新着回答を通知"
            hint="作成者と閲覧者に通知します（1 時間に 1 回にまとめます）"
            on={settings.notify_on_response}
            onChange={(v) => set('notify_on_response', v)}
          />
        </div>

        {/* Google 連携 */}
        {survey.source_type === 'google_form' && google && (
          <div className="space-y-2">
            <GroupTitle>Google 連携</GroupTitle>
            <p className="text-xs text-gray-500 break-words">{google.form_url}</p>
            {google.last_synced_at && (
              <p className="text-xs text-gray-500">{`最終同期: ${formatDateTimeJa(google.last_synced_at)}`}</p>
            )}
            {google.last_sync_error && (
              <p className="text-xs break-words" style={{ color: COLORS.danger }}>{google.last_sync_error}</p>
            )}
            <div className="flex items-center gap-2 flex-wrap">
              <Button size="sm" variant="secondary" icon={<ExternalLink className="w-4 h-4" />} onClick={() => openExternal(google.form_url)}>
                フォームを開く
              </Button>
              {google.spreadsheet_url && (
                <Button size="sm" variant="secondary" icon={<ExternalLink className="w-4 h-4" />} onClick={() => openExternal(google.spreadsheet_url || '')}>
                  スプレッドシートを開く
                </Button>
              )}
            </div>
          </div>
        )}
      </div>

      <TargetMemberSheet
        open={targetOpen}
        onClose={() => setTargetOpen(false)}
        members={members}
        selected={settings.target_members}
        onDecide={(ids) => {
          if (ids.length === 0) {
            onChange({ ...settings, target_type: 'all', target_members: [] });
            toast('全員に送信します');
          } else {
            onChange({ ...settings, target_type: 'members', target_members: ids });
          }
        }}
      />
    </BottomSheet>
  );
}

export default SettingsSheet;
