import React, { useState, useEffect, useCallback } from 'react';
import { ClipboardList, Loader2, CheckCircle, Lock } from 'lucide-react';
import { projectId, publicAnonKey } from '../utils/supabase/info';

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
}
interface Section { id: string; title: string; questions: Question[]; }
interface PublicSurvey {
  id: string;
  title: string;
  description?: string;
  sections: Section[];
  is_active: boolean;
  createdByName?: string;
  anonymous?: boolean;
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

  const submit = async () => {
    if (!survey?.anonymous && !name.trim()) { alert('お名前を入力してください'); return; }
    // 必須チェック
    for (const sec of survey?.sections || []) {
      for (const q of sec.questions) {
        if (!q.required) continue;
        const a = answers[q.id];
        const empty = a === undefined || a === '' || (Array.isArray(a) && a.length === 0);
        if (empty) { alert(`「${q.question}」は必須です`); return; }
      }
    }
    setSubmitting(true);
    try {
      const res = await fetch(`${base}/public-survey/${token}/respond`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ respondentName: survey?.anonymous ? '' : name.trim(), answers, respondentToken: getRespondentToken(token) }),
      });
      const r = await res.json();
      if (res.ok && r.success) setSubmitted(true);
      else if (res.status === 429) alert(r.error || '短時間に回答を送信しすぎです。しばらく時間をおいてからもう一度お試しください');
      else if (res.status === 409) alert(r.error || 'この端末からは既に回答済みです');
      else alert(r.error || '送信に失敗しました');
    } catch (e) {
      console.error('[SurveyResponse] submit error', e);
      alert('送信に失敗しました');
    } finally {
      setSubmitting(false);
    }
  };

  const wrap = (children: React.ReactNode) => (
    <div className="min-h-screen w-full bg-gradient-to-br from-blue-50 via-indigo-50 to-purple-50" style={{ minHeight: '100vh' }}>
      <div className="max-w-2xl mx-auto px-4 py-8 space-y-4">{children}</div>
    </div>
  );

  if (loading) {
    return wrap(<div className="flex items-center justify-center" style={{ minHeight: '70vh' }}><Loader2 className="w-8 h-8 animate-spin text-indigo-600" /></div>);
  }
  if (error || !survey) {
    return wrap(
      <div className="bg-white rounded-2xl shadow-lg p-8 text-center mt-10">
        <ClipboardList className="w-14 h-14 text-gray-300 mx-auto mb-3" />
        <p className="text-gray-700 font-bold mb-1">アンケートを開けませんでした</p>
        <p className="text-gray-500 text-sm">{error || '無効なリンクです'}</p>
        {onExit && <button onClick={onExit} className="mt-5 px-4 py-2 text-white rounded-lg text-sm" style={{ backgroundColor: 'var(--color-indigo-600)' }}>アプリを開く</button>}
      </div>
    );
  }
  if (submitted) {
    return wrap(
      <div className="bg-white rounded-2xl shadow-lg p-8 text-center mt-10">
        <CheckCircle className="w-16 h-16 mx-auto mb-3" style={{ color: '#16a34a' }} />
        <p className="text-gray-900 font-bold text-lg mb-1">回答を送信しました</p>
        <p className="text-gray-500 text-sm">{survey.title}</p>
        {onExit && <button onClick={onExit} className="mt-5 px-4 py-2 text-white rounded-lg text-sm" style={{ backgroundColor: 'var(--color-indigo-600)' }}>アプリを開く</button>}
      </div>
    );
  }

  const closed = !survey.is_active;

  return wrap(
    <div className="space-y-4">
      {/* ヘッダー */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center gap-2 mb-2">
          <div className="w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0" style={{ backgroundColor: 'var(--color-indigo-50)' }}>
            <ClipboardList className="w-5 h-5" style={{ color: 'var(--color-indigo-600)' }} />
          </div>
          <div className="min-w-0">
            <h1 className="text-gray-900 font-bold truncate">{survey.title}</h1>
            {survey.organizationName && <p className="text-gray-500 text-xs">{survey.organizationName}</p>}
          </div>
        </div>
        {survey.description && <p className="text-gray-700 text-sm whitespace-pre-wrap mt-2">{survey.description}</p>}
        {closed && (
          <div className="mt-3 flex items-center gap-1.5 text-sm" style={{ color: '#6b7280' }}>
            <Lock className="w-4 h-4" />このアンケートは締め切られました
          </div>
        )}
      </div>

      {closed ? null : (
        <>
          {/* 名前（匿名アンケートでは聞かない） */}
          <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
            {survey.anonymous ? (
              <p className="text-sm text-gray-600">この回答は匿名で集計され、名前は保存されません</p>
            ) : (
              <>
                <label className="block text-sm text-gray-600 mb-2">お名前 <span style={{ color: '#ef4444' }}>*</span></label>
                <input
                  type="text" value={name} onChange={(e) => setName(e.target.value)} maxLength={100}
                  placeholder="あなたの名前"
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg" style={{ fontSize: '16px' }}
                />
                <p className="text-xs text-gray-500 mt-2">回答者の名前は作成者と閲覧者に表示されます</p>
              </>
            )}
          </div>

          {/* 設問 */}
          {survey.sections.map(sec => (
            <div key={sec.id} className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 space-y-5">
              {sec.title && <h2 className="font-bold text-gray-900">{sec.title}</h2>}
              {sec.questions.map(q => (
                <div key={q.id}>
                  <p className="text-sm font-medium text-gray-900 mb-2">
                    {q.question}{q.required && <span style={{ color: '#ef4444' }}> *</span>}
                  </p>
                  {q.type === 'text' && (
                    <textarea
                      value={(answers[q.id] as string) || ''}
                      onChange={(e) => setText(q.id, e.target.value)}
                      maxLength={5000}
                      rows={2}
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg" style={{ fontSize: '16px' }}
                    />
                  )}
                  {q.type === 'single' && (
                    <div className="space-y-2">
                      {(q.options || []).map(opt => (
                        <label key={opt} className="flex items-center gap-2 px-3 py-2 border border-gray-200 rounded-lg cursor-pointer">
                          <input type="radio" name={q.id} value={opt} checked={answers[q.id] === opt} onChange={() => setSingle(q.id, opt)} className="w-4 h-4" />
                          <span className="text-sm text-gray-800">{opt}</span>
                        </label>
                      ))}
                    </div>
                  )}
                  {q.type === 'multiple' && (
                    <div className="space-y-2">
                      {(q.options || []).map(opt => {
                        const checked = ((answers[q.id] as string[]) || []).includes(opt);
                        return (
                          <label key={opt} className="flex items-center gap-2 px-3 py-2 border border-gray-200 rounded-lg cursor-pointer">
                            <input type="checkbox" checked={checked} onChange={() => toggleMulti(q.id, opt)} className="w-4 h-4" />
                            <span className="text-sm text-gray-800">{opt}</span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
            </div>
          ))}

          <button
            onClick={submit}
            disabled={submitting || !name.trim()}
            className="w-full py-3 text-white rounded-xl font-bold disabled:opacity-50"
            style={{ backgroundColor: 'var(--color-indigo-600)' }}
          >
            {submitting ? '送信中...' : '回答を送信'}
          </button>
        </>
      )}

      {onExit && (
        <div className="text-center pb-6">
          <button onClick={onExit} className="text-sm text-gray-500 hover:underline">アプリを開く</button>
        </div>
      )}
    </div>
  );
}
