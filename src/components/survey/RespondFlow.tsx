/**
 * アンケート回答エンジン（セクション/分岐/進捗/検証/途中保存/送信）
 *
 * アプリ内回答（SurveyRespond）・公開ページ（SurveyResponse）・ビルダーのプレビューで共用する。
 * 契約: docs/specs/survey-rebuild-frontend.md §4 / UX: docs/specs/survey-rebuild-ux.md §3
 *
 * 制約（必読）:
 *  - スクローラは window ではない（FullScreenView の body / 公開ページの body）。
 *    セクション遷移は祖先のスクロールコンテナを 0 に戻す。window.scrollTo は使わない。
 *  - ハードウェア戻るはビュー全体を閉じる（セクション単位で履歴を積まない）。
 *    ここでは history.pushState / back() を一切呼ばない。
 *  - 入力は sessionStorage（draftKey）に退避するので、閉じても失われない。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AnswerValue, Answers, FileAnswer, SurveyItem, SurveySchema, SurveySection, SurveySettings } from './schema';
import {
  coerceAnswers,
  isAnswerEmpty,
  isQuestionType,
  questionNumbers,
  resolveNextSection,
  validateAnswers,
  visibleQuestions,
  visibleSectionPath,
} from './schema';
import { Button, Field, ProgressBar, TextInput, isComposingEvent, toast, useLockedViewport } from './ui';
import { OTHER_REQUIRED_MESSAGE, QuestionInput, getPendingOtherIds, useUploadingFiles } from './QuestionInput';

// ============================================================
// 保存 / シャッフル用の純関数（フックより前に置く＝ TDZ 対策）
// ============================================================
const NAME_ERROR_KEY = '__name';
const EMAIL_ERROR_KEY = '__email';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BLUR_VALIDATE_TYPES = ['short_text', 'long_text', 'dropdown', 'date', 'time'];

function draftStorageKey(key: string): string {
  return `kw-survey-answers:${key}`;
}
function seedStorageKey(key: string): string {
  return `kw-survey-seed:${key}`;
}

function readDraft(key: string, schema: SurveySchema): Answers | null {
  try {
    const raw = sessionStorage.getItem(draftStorageKey(key));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const coerced = coerceAnswers(schema, parsed as Record<string, unknown>);
    return Object.keys(coerced).length ? coerced : null;
  } catch {
    return null;
  }
}
function writeDraft(key: string, answers: Answers): void {
  try { sessionStorage.setItem(draftStorageKey(key), JSON.stringify(answers)); } catch { /* noop */ }
}
function removeDraft(key: string): void {
  try { sessionStorage.removeItem(draftStorageKey(key)); } catch { /* noop */ }
}

function readSeed(key: string | undefined): number {
  const fallback = Math.floor(Math.random() * 2147483646) + 1;
  if (!key) return fallback;
  try {
    const raw = sessionStorage.getItem(seedStorageKey(key));
    if (raw) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n;
    }
    sessionStorage.setItem(seedStorageKey(key), String(fallback));
  } catch { /* noop */ }
  return fallback;
}

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffleWithSeed<T>(list: T[], seed: number): T[] {
  const out = [...list];
  const rnd = mulberry32(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}
/** 設問だけを入れ替える（表示ブロックは位置を保つ） */
function shuffleQuestionItems(items: SurveyItem[], seed: number): SurveyItem[] {
  const positions: number[] = [];
  const questions: SurveyItem[] = [];
  items.forEach((it, i) => {
    if (isQuestionType(it.type)) { positions.push(i); questions.push(it); }
  });
  if (questions.length < 2) return items;
  const mixed = shuffleWithSeed(questions, seed);
  const out = [...items];
  positions.forEach((pos, k) => { out[pos] = mixed[k]; });
  return out;
}
function withShuffledOptions(item: SurveyItem, seed: number): SurveyItem {
  if (!item.shuffle_options || !item.options || item.options.length < 2) return item;
  return { ...item, options: shuffleWithSeed(item.options, (seed ^ hashString(item.id)) >>> 0) };
}

function scrollToItem(itemId: string): void {
  if (typeof document === 'undefined') return;
  const el = document.getElementById(`item-${itemId}`);
  if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
/** 直近のスクロールコンテナ（無ければ要素自身）を先頭へ */
function scrollSectionTop(el: HTMLElement | null): void {
  if (!el || typeof window === 'undefined') return;
  let cur: HTMLElement | null = el;
  while (cur) {
    const oy = window.getComputedStyle(cur).overflowY;
    if (oy === 'auto' || oy === 'scroll') { cur.scrollTop = 0; return; }
    cur = cur.parentElement;
  }
  el.scrollIntoView({ block: 'start' });
}

function sectionLabel(sec: SurveySection | undefined, index: number): string {
  if (!sec) return `セクション ${index + 1}`;
  return sec.title && sec.title.trim() ? sec.title : `セクション ${index + 1}`;
}

// ============================================================
// Props
// ============================================================
export interface RespondNavState {
  canBack: boolean;
  isLast: boolean;
  submitting: boolean;
  disabled: boolean;
  label: string;
  back: () => void;
  next: () => void;
}

export interface RespondFlowProps {
  schema: SurveySchema;
  settings: Pick<SurveySettings, 'show_progress' | 'shuffle_questions' | 'confirmation_message'>;
  mode: 'app' | 'public' | 'preview';
  initialAnswers?: Answers;
  /** sessionStorage への途中保存キー（省略で保存しない） */
  draftKey?: string;
  respondent?: { name: string; email: string; askName: boolean; askEmail: boolean; onChange: (v: { name: string; email: string }) => void };
  submitting: boolean;
  submitLabel?: string;
  onSubmit: (answers: Answers) => Promise<void>;
  uploadFile?: (itemId: string, file: File) => Promise<FileAnswer>;
  onSectionChange?: (info: { index: number; total: number; path: string[] }) => void;
  fieldErrors?: Record<string, string>;
  /**
   * 任意（契約への追加）: ナビゲーション（戻る/次へ/送信）の描画場所。
   *  'auto'（既定） … app/preview は本文下部の sticky バー、public は末尾にインライン。
   *                    キーボード表示中は sticky をやめてインラインにする（フッターが隠れるため）。
   *  'inline' … 常に本文末尾。'none' … 描画しない（呼び出し側が onNavChange で自前描画する）。
   */
  navPlacement?: 'auto' | 'inline' | 'none';
  /** 任意（契約への追加）: 呼び出し側が独自フッターを描くための状態通知 */
  onNavChange?: (nav: RespondNavState) => void;
}

// ============================================================
// 本体
// ============================================================
export function RespondFlow({
  schema,
  settings,
  mode,
  initialAnswers,
  draftKey,
  respondent,
  submitting,
  submitLabel = '送信',
  onSubmit,
  uploadFile,
  onSectionChange,
  fieldErrors,
  navPlacement = 'auto',
  onNavChange,
}: RespondFlowProps) {
  const sections = schema.sections || [];
  const rootRef = useRef<HTMLDivElement | null>(null);
  const respondentRef = useRef<HTMLDivElement | null>(null);
  const { keyboardOpen } = useLockedViewport();
  const uploading = useUploadingFiles();

  // ---- 初期値（sessionStorage の下書きを復元）
  const initialRef = useRef<{ answers: Answers; restored: boolean } | null>(null);
  if (!initialRef.current) {
    const draft = draftKey ? readDraft(draftKey, schema) : null;
    initialRef.current = {
      answers: { ...(initialAnswers || {}), ...(draft || {}) },
      restored: !!draft,
    };
  }
  const [answers, setAnswers] = useState<Answers>(initialRef.current.answers);
  const [showResume, setShowResume] = useState(initialRef.current.restored);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [stack, setStack] = useState<string[]>(() => (sections[0] ? [sections[0].id] : []));
  const [seed] = useState<number>(() => readSeed(draftKey));
  // 「入力を消す」で設問側のローカル state（その他の選択など）も作り直すためのキー
  const [resetToken, setResetToken] = useState(0);

  const onSectionChangeRef = useRef(onSectionChange);
  onSectionChangeRef.current = onSectionChange;
  const onNavChangeRef = useRef(onNavChange);
  onNavChangeRef.current = onNavChange;

  // ---- 現在地
  const currentId = stack.length ? stack[stack.length - 1] : (sections[0] ? sections[0].id : '');
  const section = sections.find((s) => s.id === currentId);
  const index = Math.max(0, stack.length - 1);
  const path = useMemo(() => visibleSectionPath(schema, answers), [schema, answers]);
  const total = Math.max(1, Math.max(stack.length, path.length));
  const nextTarget = useMemo(
    () => (currentId ? resolveNextSection(schema, currentId, answers) : null),
    [schema, currentId, answers],
  );
  const isLast = !nextTarget || nextTarget === 'submit';
  const canBack = stack.length > 1;
  const numbers = useMemo(() => questionNumbers(schema), [schema]);

  // ---- 表示する設問（シャッフル適用）
  const items = useMemo(() => {
    if (!section) return [] as SurveyItem[];
    const base = settings.shuffle_questions
      ? shuffleQuestionItems(section.items || [], (seed ^ hashString(section.id)) >>> 0)
      : (section.items || []);
    return base.map((it) => withShuffledOptions(it, seed));
  }, [section, settings.shuffle_questions, seed]);

  const lastInputItemId = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) if (isQuestionType(items[i].type)) return items[i].id;
    return '';
  }, [items]);

  // ---- 途中保存
  useEffect(() => {
    if (!draftKey) return;
    const t = window.setTimeout(() => writeDraft(draftKey, answers), 500);
    return () => window.clearTimeout(t);
  }, [answers, draftKey]);

  // 復元の告知はインライン行（下の showResume）だけに出す（UX §3.7。トーストとの二重表示を避ける）

  // ---- 経路の通知（プレビューの分岐表示）
  const stackKey = stack.join('>');
  useEffect(() => {
    const cb = onSectionChangeRef.current;
    if (!cb) return;
    const labels = stack.map((id) => sectionLabel(sections.find((s) => s.id === id), sections.findIndex((s) => s.id === id)));
    cb({ index, total, path: labels });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stackKey, index, total]);

  // ---- 回答の更新
  const setAnswer = useCallback((itemId: string, v: AnswerValue | undefined) => {
    setAnswers((prev) => {
      const next: Answers = { ...prev };
      if (v === undefined) delete next[itemId];
      else next[itemId] = v;
      return next;
    });
    setErrors((prev) => {
      if (!prev[itemId]) return prev;
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
  }, []);

  const validateItemOnBlur = useCallback((item: SurveyItem, current: Answers) => {
    const msg = validateAnswers([item], current)[item.id] || '';
    setErrors((prev) => {
      if (!msg) {
        if (!prev[item.id]) return prev;
        const next = { ...prev };
        delete next[item.id];
        return next;
      }
      if (prev[item.id] === msg) return prev;
      return { ...prev, [item.id]: msg };
    });
  }, []);

  // ---- 検証・遷移（レンダーごとの素の関数。ref 経由で安定 API を公開する）
  function validateCurrentSection(): Record<string, string> {
    const errs: Record<string, string> = {};
    if (index === 0 && respondent) {
      if (respondent.askName && !respondent.name.trim()) errs[NAME_ERROR_KEY] = 'お名前を入力してください';
      if (respondent.askEmail && !EMAIL_RE.test((respondent.email || '').trim())) errs[EMAIL_ERROR_KEY] = 'メールアドレスを入力してください';
    }
    if (section) Object.assign(errs, validateAnswers(section.items || [], answers));
    // 「その他」を選んだのに内容が空（値が配列に入らないので validateAnswers では拾えない。UX §3.5）
    const pendingOther = getPendingOtherIds();
    if (pendingOther.length && section) {
      for (const it of section.items || []) {
        if (pendingOther.indexOf(it.id) >= 0 && !errs[it.id]) errs[it.id] = OTHER_REQUIRED_MESSAGE;
      }
    }
    return errs;
  }

  function reportErrors(errs: Record<string, string>) {
    setErrors((prev) => ({ ...prev, ...errs }));
    if (errs[NAME_ERROR_KEY] || errs[EMAIL_ERROR_KEY]) {
      if (respondentRef.current) respondentRef.current.scrollIntoView({ block: 'center', behavior: 'smooth' });
    } else {
      const firstItem = (section ? (section.items || []) : []).find((it) => !!errs[it.id]);
      const firstId = firstItem ? firstItem.id : Object.keys(errs)[0];
      if (firstId) scrollToItem(firstId);
    }
    toast('未入力の項目があります', { tone: 'error' });
  }

  function jumpToItem(itemId: string) {
    const sec = sections.find((s) => (s.items || []).some((it) => it.id === itemId));
    if (!sec) { scrollToItem(itemId); return; }
    if (sec.id !== currentId) {
      const i = path.findIndex((s) => s.id === sec.id);
      setStack(i >= 0 ? path.slice(0, i + 1).map((s) => s.id) : [sec.id]);
    }
    window.setTimeout(() => scrollToItem(itemId), 80);
  }

  function collectPayload(): Answers {
    const payload: Answers = {};
    for (const q of visibleQuestions(schema, answers)) {
      const v = answers[q.id];
      if (v !== undefined && !isAnswerEmpty(q, v)) payload[q.id] = v;
    }
    return payload;
  }

  async function doSubmit() {
    if (submitting) return;
    if (uploading) { toast('アップロードが完了するまでお待ちください', { tone: 'error' }); return; }
    const local = validateCurrentSection();
    if (Object.keys(local).length) { reportErrors(local); return; }
    const all = validateAnswers(visibleQuestions(schema, answers), answers);
    if (Object.keys(all).length) {
      setErrors((prev) => ({ ...prev, ...all }));
      toast('未入力の項目があります', { tone: 'error' });
      jumpToItem(Object.keys(all)[0]);
      return;
    }
    try {
      await onSubmit(collectPayload());
      if (draftKey) removeDraft(draftKey);
    } catch {
      /* 失敗表示は呼び出し側（Banner）が行う */
    }
  }

  function goNext() {
    if (submitting) return;
    const errs = validateCurrentSection();
    if (Object.keys(errs).length) { reportErrors(errs); return; }
    if (isLast) { void doSubmit(); return; }
    const target = nextTarget as string;
    setStack((prev) => [...prev, target]);
    window.setTimeout(() => scrollSectionTop(rootRef.current), 0);
  }

  function goBack() {
    if (submitting || stack.length <= 1) return;
    setStack((prev) => prev.slice(0, -1));
    window.setTimeout(() => scrollSectionTop(rootRef.current), 0);
  }

  const goNextRef = useRef<() => void>(() => {});
  const goBackRef = useRef<() => void>(() => {});
  goNextRef.current = goNext;
  goBackRef.current = goBack;
  const stableNext = useCallback(() => goNextRef.current(), []);
  const stableBack = useCallback(() => goBackRef.current(), []);

  // ---- サーバー検証エラー（fieldErrors）の取り込み
  const fieldErrorsKey = JSON.stringify(fieldErrors || {});
  useEffect(() => {
    const fe = fieldErrors || {};
    const keys = Object.keys(fe);
    if (!keys.length) return;
    setErrors((prev) => ({ ...prev, ...fe }));
    const first = keys[0];
    const sec = sections.find((s) => (s.items || []).some((it) => it.id === first));
    if (sec && sec.id !== currentId) {
      const i = path.findIndex((s) => s.id === sec.id);
      setStack(i >= 0 ? path.slice(0, i + 1).map((s) => s.id) : [sec.id]);
    }
    window.setTimeout(() => scrollToItem(first), 80);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fieldErrorsKey]);

  // ---- ナビ状態の通知
  const navLabel = submitting ? '送信しています…' : isLast ? submitLabel : '次へ';
  const navDisabled = submitting || uploading;
  useEffect(() => {
    const cb = onNavChangeRef.current;
    if (!cb) return;
    cb({ canBack, isLast, submitting, disabled: navDisabled, label: navLabel, back: stableBack, next: stableNext });
  }, [canBack, isLast, submitting, navDisabled, navLabel, stableBack, stableNext]);

  // ---- Enter で次の入力へ
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Enter' || isComposingEvent(e)) return;
    const target = e.target as HTMLElement | null;
    if (!target || target.tagName !== 'INPUT') return;
    const type = (target as HTMLInputElement).type;
    if (type === 'checkbox' || type === 'radio' || type === 'file' || type === 'button' || type === 'submit' || type === 'range') return;
    e.preventDefault();
    const root = rootRef.current;
    if (!root) return;
    const all = Array.from(root.querySelectorAll<HTMLElement>('input,textarea,select')).filter((el) => {
      const input = el as HTMLInputElement;
      if (input.disabled) return false;
      if (el.offsetParent === null) return false;
      const t = input.type;
      return t !== 'checkbox' && t !== 'radio' && t !== 'file' && t !== 'button';
    });
    const i = all.indexOf(target);
    if (i >= 0 && i + 1 < all.length) all[i + 1].focus();
    else (target as HTMLInputElement).blur();
  };

  const clearSavedAnswers = () => {
    setAnswers(initialAnswers || {});
    setErrors({});
    setShowResume(false);
    setResetToken((n) => n + 1);
    if (draftKey) removeDraft(draftKey);
    if (sections[0]) setStack([sections[0].id]);
    window.setTimeout(() => scrollSectionTop(rootRef.current), 0);
  };

  const showProgress = !!settings.show_progress && sections.length > 1;
  const showRespondentCard = index === 0 && !!respondent && (respondent.askName || respondent.askEmail);

  const navButtons = (
    <>
      {canBack ? (
        <Button variant="secondary" onClick={goBack} disabled={submitting} className="flex-shrink-0">戻る</Button>
      ) : (
        <div className="flex-shrink-0" style={{ width: 1 }} />
      )}
      <Button
        variant="primary"
        className="flex-1"
        onClick={goNext}
        loading={submitting}
        disabled={navDisabled}
      >
        {navLabel}
      </Button>
    </>
  );

  const inlineNav = navPlacement === 'none' ? null : (
    <div className="flex gap-2 mt-4">{navButtons}</div>
  );
  const stickyNav = navPlacement === 'none' ? null : (
    <div
      className="sticky bottom-0 z-10 bg-white border-t border-gray-200 flex gap-2 px-4 py-3"
      style={{ paddingBottom: 'calc(12px + env(safe-area-inset-bottom, 0px))' }}
    >
      {navButtons}
    </div>
  );
  const useSticky = navPlacement === 'auto' && mode !== 'public' && !keyboardOpen;

  return (
    <div ref={rootRef} className="space-y-4" onKeyDown={onKeyDown}>
      {showProgress && (
        <ProgressBar value={Math.round(((index + 1) / total) * 100)} label={`${index + 1} / ${total}`} />
      )}

      {showResume && (
        <div className="text-xs text-gray-500 text-center flex items-center justify-center gap-2 flex-wrap">
          <span>前回の続きから再開しました</span>
          <button type="button" className="text-blue-600" style={{ minHeight: 44, padding: '0 8px' }} onClick={clearSavedAnswers}>
            入力を消す
          </button>
        </div>
      )}

      {showRespondentCard && respondent && (
        <div ref={respondentRef} className="bg-white rounded-2xl shadow-lg p-4 space-y-3">
          {respondent.askName && (
            <Field label="お名前" required error={errors[NAME_ERROR_KEY] || null}>
              <TextInput
                value={respondent.name}
                autoComplete="name"
                enterKeyHint="next"
                disabled={submitting}
                error={!!errors[NAME_ERROR_KEY]}
                onChange={(e) => {
                  respondent.onChange({ name: e.target.value, email: respondent.email });
                  setErrors((prev) => (prev[NAME_ERROR_KEY] ? { ...prev, [NAME_ERROR_KEY]: '' } : prev));
                }}
              />
            </Field>
          )}
          {respondent.askEmail && (
            <Field
              label="メールアドレス"
              required
              hint="回答の確認・編集と、重複回答の判定に使います"
              error={errors[EMAIL_ERROR_KEY] || null}
            >
              <TextInput
                type="email"
                inputMode="email"
                autoCapitalize="off"
                autoComplete="email"
                enterKeyHint="next"
                value={respondent.email}
                disabled={submitting}
                error={!!errors[EMAIL_ERROR_KEY]}
                onChange={(e) => {
                  respondent.onChange({ name: respondent.name, email: e.target.value });
                  setErrors((prev) => (prev[EMAIL_ERROR_KEY] ? { ...prev, [EMAIL_ERROR_KEY]: '' } : prev));
                }}
              />
            </Field>
          )}
        </div>
      )}

      {section && (!!section.title || !!section.description) && (
        <div className="bg-white rounded-2xl shadow-lg p-4">
          {!!section.title && (
            <p className="text-gray-900 break-words" style={{ fontSize: 16, fontWeight: 700 }}>{section.title}</p>
          )}
          {!!section.description && (
            <p className="text-sm text-gray-600 whitespace-pre-wrap break-words mt-1">{section.description}</p>
          )}
        </div>
      )}

      {items.map((it) => (
        <div
          key={`${it.id}:${resetToken}`}
          onBlur={BLUR_VALIDATE_TYPES.includes(it.type) ? () => validateItemOnBlur(it, answers) : undefined}
        >
          <QuestionInput
            item={it}
            questionNumber={isQuestionType(it.type) ? (numbers[it.id] ?? null) : null}
            value={answers[it.id]}
            onChange={(v) => setAnswer(it.id, v)}
            error={errors[it.id] || null}
            disabled={submitting}
            mode={mode}
            enterKeyHint={it.id === lastInputItemId ? 'done' : 'next'}
            uploadFile={uploadFile ? (file: File) => uploadFile(it.id, file) : undefined}
          />
        </div>
      ))}

      {!section && (
        <div className="bg-white rounded-2xl shadow-lg p-4">
          <p className="text-sm text-gray-500">表示できる設問がありません</p>
        </div>
      )}

      {useSticky ? stickyNav : inlineNav}
    </div>
  );
}

export default RespondFlow;
