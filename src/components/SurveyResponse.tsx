import React, { useState, useEffect, useCallback } from 'react';
import { ClipboardList, Loader2, CheckCircle, Lock, Check } from 'lucide-react';
import { projectId, publicAnonKey } from '../utils/supabase/info';
import { kwToast } from '../utils/kwToast';

interface SurveyResponseProps {
  token: string;
  onExit?: () => void;
}

interface Question {
  id: string;
  type: 'text' | 'single' | 'multiple';
  question: string;
  options?: string[];
  required?: boolean;
  allow_other?: boolean;
}
// 「その他」は「その他: <記入>」の文字列で送る。入力中は OTHER を選択肢の代わりに持つ
const OTHER_PREFIX = 'その他: ';
const OTHER = '__other__';
interface Section { id: string; title: string; type?: string; questions: Question[]; }
interface PublicSurvey {
  id: string;
  title: string;
  description?: string;
  sections: Section[];
  is_active: boolean;
  createdByName?: string;
  anonymous?: boolean;
  deadline?: string | null;
  organizationName?: string;
}

const base = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;
const authHeader = { Authorization: `Bearer ${publicAnonKey}` };

// 端末ごとの重複回答防止用に、アンケートごとのランダムな回答者トークンを localStorage に保存する
function getRespondentToken(token: string): string | null {
  const storageKey = `survey_respondent_token:${token}`;
  try {
    let v = localStorage.getItem(storageKey);
    if (!v) {
      v = crypto.randomUUID();
      localStorage.setItem(storageKey, v);
    }
    return v;
  } catch {
    // localStorage が使えない環境ではトークンなしで送る (IP 制限のみ有効)
    return null;
  }
}

export function SurveyResponse({ token, onExit }: SurveyResponseProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [survey, setSurvey] = useState<PublicSurvey | null>(null);
  const [name, setName] = useState('');
  const [answers, setAnswers] = useState<{ [qid: string]: string | string[] }>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${base}/public-survey/${token}`, { headers: authHeader });
      const r = await res.json();
      if (res.ok && r.valid) { setSurvey(r.survey); setError(null); }
      else setError(r.error || '無効なリンクです');
    } catch (e) {
      console.error('[SurveyResponse] load error', e);
      setError('読み込みに失敗しました');
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => { load(); }, [load]);

  const setText = (qid: string, v: string) => setAnswers(prev => ({ ...prev, [qid]: v }));
  const setSingle = (qid: string, v: string) => setAnswers(prev => ({ ...prev, [qid]: v }));
  const toggleMulti = (qid: string, opt: string) => setAnswers(prev => {
    const cur = (prev[qid] as string[]) || [];
    return { ...prev, [qid]: cur.includes(opt) ? cur.filter(o => o !== opt) : [...cur, opt] };
  });

  const toast = { show: (m: string, kind: 'ok' | 'error' = 'ok') => kwToast(m, kind === 'error' ? 'error' : 'info') };
  const [missingIds, setMissingIds] = useState<string[]>([]);
  const [otherTexts, setOtherTexts] = useState<Record<string, string>>({});
  // 以前の日程調整セクションはこの画面では答えられないので出さない
  const shownSections = (survey?.sections || []).filter(sec => sec.type !== 'schedule');

  const submit = async () => {
    if (!survey?.anonymous && !name.trim()) { toast.show('お名前を入力してください', 'error'); return; }
    // 必須チェック (未回答の質問に印を付けて、最初の1つまで送る)
    const missing: string[] = [];
    const finalAnswers: Record<string, string | string[]> = {};
    for (const sec of shownSections) {
      for (const q of sec.questions) {
        let a = answers[q.id];
        const other = (otherTexts[q.id] || '').trim();
        let otherEmpty = false;
        if (a === OTHER) { a = OTHER_PREFIX + other; otherEmpty = !other; }
        else if (Array.isArray(a) && a.includes(OTHER)) { a = a.map(v => (v === OTHER ? OTHER_PREFIX + other : v)); otherEmpty = !other; }
        if (a !== undefined) finalAnswers[q.id] = a;
        const empty = a === undefined || (typeof a === 'string' && a.trim() === '') || (Array.isArray(a) && a.length === 0);
        if ((q.required && empty) || otherEmpty) missing.push(q.id);
      }
    }
    setMissingIds(missing);
    if (missing.length > 0) {
      toast.show(`未回答の質問が${missing.length}つあります`, 'error');
      document.getElementById(`psv-q-${missing[0]}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch(`${base}/public-survey/${token}/respond`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ respondentName: survey?.anonymous ? '' : name.trim(), answers: finalAnswers, respondentToken: getRespondentToken(token) }),
      });
      const r = await res.json();
      if (res.ok && r.success) setSubmitted(true);
      else if (res.status === 429) toast.show(r.error || '短時間に回答を送信しすぎです。しばらく時間をおいてからもう一度お試しください', 'error');
      else if (res.status === 409) toast.show(r.error || 'この端末からは既に回答済みです', 'error');
      else toast.show(r.error || '送信に失敗しました', 'error');
    } catch (e) {
      console.error('[SurveyResponse] submit error', e);
      toast.show('送信に失敗しました', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  // ログインなしの公開ページから使われるため、自身で .kw と灰色の地を持つ
  const wrap = (children: React.ReactNode) => (
    <div className="kw" style={{ background: 'transparent', overflow: 'visible' }}>
      <div style={{ minHeight: '100vh', width: '100%', background: 'var(--kw-bg)', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
        <div className="kw-enter" style={{ maxWidth: 672, margin: '0 auto', padding: '16px 16px 32px', display: 'flex', flexDirection: 'column', gap: 16 }}>{children}</div>
      </div>
    </div>
  );

  const optionRow = (kind: 'radio' | 'check', checked: boolean, label: string, onClick: () => void) => (
    <button
      key={label}
      type="button"
      role={kind === 'radio' ? 'radio' : 'checkbox'}
      aria-checked={checked}
      onClick={onClick}
      className="kw-press"
      style={{ background: 'var(--kw-soft)', display: 'flex', alignItems: 'center', gap: 12, minHeight: 52, padding: '8px 16px', borderRadius: 16, textAlign: 'left', width: '100%' }}
    >
      {kind === 'radio'
        ? <span className={`kw-radio${checked ? ' is-on' : ''}`} />
        : <span className={`kw-check${checked ? ' is-on' : ''}`}>{checked && <Check />}</span>}
      <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>{label}</span>
    </button>
  );

  if (loading) {
    return wrap(<div style={{ display: 'flex', justifyContent: 'center', padding: '30vh 0' }}><Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} /></div>);
  }
  if (error || !survey) {
    return wrap(
      <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '40px 20px', marginTop: 40 }}>
        <span className="kw-ic" style={{ width: 64, height: 64 }}><ClipboardList style={{ width: 30, height: 30 }} /></span>
        <div>
          <b>アンケートを開けませんでした</b>
          <p className="kw-sub">{error || '無効なリンクです'}</p>
        </div>
        {onExit && <button onClick={onExit} className="kw-btn is-primary">アプリを開く</button>}
      </div>
    );
  }
  if (submitted) {
    return wrap(
      <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '40px 20px', marginTop: 40 }}>
        <span className="kw-ic is-ok" style={{ width: 64, height: 64 }}><CheckCircle style={{ width: 32, height: 32 }} /></span>
        <div>
          <b style={{ fontSize: 17 }}>回答を送信しました</b>
          <p className="kw-sub">{survey.title}</p>
        </div>
        {onExit && <button onClick={onExit} className="kw-btn is-primary">アプリを開く</button>}
      </div>
    );
  }

  const closed = !survey.is_active;

  return wrap(
    <>
      {/* ヘッダー */}
      <div className="kw-card" style={{ gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span className="kw-ic is-p"><ClipboardList /></span>
          <div style={{ minWidth: 0 }}>
            <h1 style={{ fontSize: 17, fontWeight: 700 }}>{survey.title}</h1>
            {survey.organizationName && <p className="kw-sub">{survey.organizationName}</p>}
          </div>
        </div>
        {survey.description && <p className="kw-sub" style={{ whiteSpace: 'pre-wrap', fontSize: 14 }}>{survey.description}</p>}
        {survey.deadline && survey.is_active !== false && (
          <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--kw-wait)' }}>
            締切 {new Date(survey.deadline).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' })}
          </span>
        )}
        {closed && (
          <div className="kw-note"><Lock />このアンケートは締め切られました</div>
        )}
      </div>

      {closed ? null : (
        <>
          {/* 名前（匿名アンケートでは聞かない） */}
          {survey.anonymous ? (
            <div className="kw-note is-info">この回答は匿名で集計されます</div>
          ) : (
            <div className="kw-card">
              <div className="kw-field">
                <label>お名前<span className="kw-req">必須</span></label>
                <input
                  type="text" className="kw-input" value={name} onChange={(e) => setName(e.target.value)} maxLength={100}
                  placeholder="あなたの名前"
                />
              </div>
            </div>
          )}

          {/* 設問 */}
          {shownSections.map(sec => (
            <div key={sec.id} className="kw-sec">
              {sec.title.trim() && !/^セクション\s*\d+$/.test(sec.title.trim()) && <div className="kw-sec-h"><h2>{sec.title}</h2></div>}
              {sec.questions.map(q => (
                <div key={q.id} id={`psv-q-${q.id}`} className="kw-card" style={{ gap: 12, boxShadow: missingIds.includes(q.id) ? 'inset 0 0 0 2px var(--kw-ng)' : undefined }}>
                  <div style={{ fontWeight: 600 }}>
                    {q.question}{q.required && <span className="kw-req">必須</span>}
                  </div>
                  {q.type === 'text' && (
                    <textarea
                      className="kw-input is-area"
                      value={(answers[q.id] as string) || ''}
                      onChange={(e) => setText(q.id, e.target.value)}
                      maxLength={5000}
                      rows={2}
                    />
                  )}
                  {q.type === 'single' && (
                    <div role="radiogroup" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      {[...(q.options || []), ...(q.allow_other ? [OTHER] : [])].map(opt => optionRow('radio', answers[q.id] === opt, opt === OTHER ? 'その他' : opt, () => setSingle(q.id, opt)))}
                    </div>
                  )}
                  {q.type === 'multiple' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      {[...(q.options || []), ...(q.allow_other ? [OTHER] : [])].map(opt => optionRow('check', ((answers[q.id] as string[]) || []).includes(opt), opt === OTHER ? 'その他' : opt, () => toggleMulti(q.id, opt)))}
                    </div>
                  )}
                  {q.allow_other && (answers[q.id] === OTHER || (Array.isArray(answers[q.id]) && (answers[q.id] as string[]).includes(OTHER))) && (
                    <input type="text" className="kw-input" value={otherTexts[q.id] || ''} maxLength={400} placeholder="「その他」の内容を入力" aria-label="その他の内容"
                      onChange={(e) => setOtherTexts(prev => ({ ...prev, [q.id]: e.target.value }))} />
                  )}
                </div>
              ))}
            </div>
          ))}

          <button
            onClick={submit}
            disabled={submitting}
            className="kw-btn is-primary is-block"
          >
            {submitting ? '送信中...' : '回答を送信'}
          </button>
        </>
      )}

      {onExit && (
        <div style={{ textAlign: 'center' }}>
          <button onClick={onExit} className="kw-btn is-text is-sub">アプリを開く</button>
        </div>
      )}
    </>
  );
}
