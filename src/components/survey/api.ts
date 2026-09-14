/**
 * アンケート機能 API クライアント（docs/specs/survey-rebuild-api.md に対応）
 *
 * - 認証付きは authedFetch（期限前リフレッシュ・401 リトライ込み）
 * - 公開ページは anon key の Bearer（ログイン中なら access_token を優先して渡す）
 * - 一覧はローカルキャッシュ（kw-cache:<url>）で即時描画できるよう URL を公開する
 */
import { authedFetch } from '../../utils/authedFetch';
import { createClient } from '../../utils/supabase/client';
import { projectId, publicAnonKey } from '../../utils/supabase/info';
import type {
  Answers,
  ColumnOverride,
  FileAnswer,
  GoogleFormLink,
  QuestionSummary,
  Survey,
  SurveyResponse,
  SurveySchema,
  SurveySettings,
} from './schema';

export const API_BASE = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

export class ApiError extends Error {
  status: number;
  fieldErrors?: Record<string, string>;
  responseId?: string;
  retryAfter?: number;
  constructor(message: string, status: number, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    if (extra) {
      if (extra.fieldErrors && typeof extra.fieldErrors === 'object') this.fieldErrors = extra.fieldErrors as Record<string, string>;
      if (typeof extra.responseId === 'string') this.responseId = extra.responseId;
      if (typeof extra.retryAfter === 'number') this.retryAfter = extra.retryAfter;
    }
  }
}

async function parseJson(res: Response): Promise<any> {
  const text = await res.text();
  if (!text) return {};
  try { return JSON.parse(text); } catch { return { error: text }; }
}

async function request<T>(path: string, init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (init.body && !(init.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  Object.assign(headers, init.headers || {});
  const res = await authedFetch(`${API_BASE}${path}`, { ...init, headers });
  const json = await parseJson(res);
  if (!res.ok || json.error) {
    throw new ApiError(json.error || `HTTP ${res.status}`, res.status, json);
  }
  return json as T;
}

// ============================================================
// 一覧・本体
// ============================================================

export const surveyListUrl = (organizationId: string) => `${API_BASE}/surveys/${organizationId}`;

export interface ListResult { success: true; surveys: Survey[]; unansweredCount: number }
export const listSurveys = (organizationId: string) => request<ListResult>(`/surveys/${organizationId}`);

export interface SummaryResult { success: true; unansweredCount: number; items: { id: string; title: string; deadline: string | null }[] }
export const getSurveySummary = (organizationId: string) => request<SummaryResult>(`/surveys/${organizationId}/summary`);

export const getSurvey = (organizationId: string, surveyId: string) =>
  request<{ success: true; survey: Survey }>(`/surveys/${organizationId}/${surveyId}`);

export interface CreateSurveyBody { title?: string; description?: string; schema?: SurveySchema; settings?: Partial<SurveySettings> }
export const createSurvey = (organizationId: string, body: CreateSurveyBody) =>
  request<{ success: true; survey: Survey }>(`/surveys/${organizationId}`, { method: 'POST', body: JSON.stringify(body) });

export interface UpdateSurveyBody { title?: string; description?: string; schema?: SurveySchema; settings?: Partial<SurveySettings> }
export const updateSurvey = (organizationId: string, surveyId: string, body: UpdateSurveyBody, keepalive = false) =>
  request<{ success: true; survey: Survey; updated_at: string }>(`/surveys/${organizationId}/${surveyId}`, { method: 'PUT', body: JSON.stringify(body), keepalive });

export const publishSurvey = (organizationId: string, surveyId: string) =>
  request<{ success: true; survey: Survey; notified: number }>(`/surveys/${organizationId}/${surveyId}/publish`, { method: 'POST' });
export const closeSurvey = (organizationId: string, surveyId: string) =>
  request<{ success: true; survey: Survey }>(`/surveys/${organizationId}/${surveyId}/close`, { method: 'POST' });
export const reopenSurvey = (organizationId: string, surveyId: string) =>
  request<{ success: true; survey: Survey }>(`/surveys/${organizationId}/${surveyId}/reopen`, { method: 'POST' });
export const duplicateSurvey = (organizationId: string, surveyId: string) =>
  request<{ success: true; survey: Survey }>(`/surveys/${organizationId}/${surveyId}/duplicate`, { method: 'POST' });
export const deleteSurvey = (organizationId: string, surveyId: string) =>
  request<{ success: true }>(`/surveys/${organizationId}/${surveyId}`, { method: 'DELETE' });
export const updateViewers = (organizationId: string, surveyId: string, viewerIds: string[]) =>
  request<{ success: true; result_viewers: string[] }>(`/surveys/${organizationId}/${surveyId}/viewers`, { method: 'PUT', body: JSON.stringify({ viewerIds }) });
export const getShareLink = (organizationId: string, surveyId: string) =>
  request<{ success: true; token: string }>(`/surveys/${organizationId}/${surveyId}/share-link`, { method: 'POST' });

/** 未回答者へリマインド通知（作成者/管理者。24 時間に 1 回） */
export const remindNonRespondents = (organizationId: string, surveyId: string) =>
  request<{ success: true; notified: number; nextAllowedAt: string }>(`/surveys/${organizationId}/${surveyId}/remind`, { method: 'POST' });

/** 未回答者一覧（送信先メンバー − 回答者。Google フォームはメール突合） */
export const listNonRespondents = (organizationId: string, surveyId: string) =>
  request<{ success: true; targets: number; nonRespondents: { id: string; name: string }[]; lastRemindedAt: string | null }>(`/surveys/${organizationId}/${surveyId}/non-respondents`);

export const uploadSurveyMedia = (organizationId: string, surveyId: string, file: File) => {
  const fd = new FormData();
  fd.append('file', file);
  return request<{ success: true; path: string; url: string }>(`/surveys/${organizationId}/${surveyId}/media`, { method: 'POST', body: fd });
};

/** 公開回答リンク（配布済みリンクと互換の ?survey=<token> 形式） */
export const buildPublicUrl = (token: string) => `${window.location.origin}${window.location.pathname}?survey=${token}`;

// ============================================================
// 回答（アプリ内）
// ============================================================

export const submitResponse = (organizationId: string, surveyId: string, answers: Answers, respondentOrganizationId?: string) =>
  request<{ success: true; responseId: string }>(`/surveys/${organizationId}/${surveyId}/respond`, { method: 'POST', body: JSON.stringify({ answers, respondentOrganizationId }) });
export const updateMyResponse = (organizationId: string, surveyId: string, responseId: string, answers: Answers) =>
  request<{ success: true }>(`/surveys/${organizationId}/${surveyId}/responses/${responseId}`, { method: 'PUT', body: JSON.stringify({ answers }) });
export const getMyResponse = (organizationId: string, surveyId: string) =>
  request<{ success: true; response: SurveyResponse | null }>(`/surveys/${organizationId}/${surveyId}/my-response`);

export interface ResponsesResult { success: true; survey: Survey; responses: SurveyResponse[]; total: number }
export const listResponses = (organizationId: string, surveyId: string, opts: { limit?: number; offset?: number; sync?: boolean } = {}) => {
  const q = new URLSearchParams();
  q.set('limit', String(opts.limit ?? 500));
  q.set('offset', String(opts.offset ?? 0));
  if (opts.sync) q.set('sync', '1');
  return request<ResponsesResult>(`/surveys/${organizationId}/${surveyId}/responses?${q.toString()}`);
};

/** 全件を取得（1000 件ずつページング） */
export async function listAllResponses(organizationId: string, surveyId: string, sync = false): Promise<ResponsesResult> {
  const first = await listResponses(organizationId, surveyId, { limit: 1000, offset: 0, sync });
  const all = [...first.responses];
  let offset = all.length;
  while (offset < first.total && all.length < 20000) {
    const page = await listResponses(organizationId, surveyId, { limit: 1000, offset });
    if (!page.responses.length) break;
    all.push(...page.responses);
    offset += page.responses.length;
  }
  return { ...first, responses: all };
}

export const deleteResponse = (organizationId: string, surveyId: string, responseId: string) =>
  request<{ success: true }>(`/surveys/${organizationId}/${surveyId}/responses/${responseId}`, { method: 'DELETE' });

export const uploadAnswerFile = (organizationId: string, surveyId: string, itemId: string, file: File) => {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('itemId', itemId);
  return request<{ success: true; file: FileAnswer }>(`/surveys/${organizationId}/${surveyId}/upload`, { method: 'POST', body: fd });
};

// ============================================================
// Google フォーム連携
// ============================================================

export const getGoogleConfig = (organizationId: string) =>
  request<{ success: true; configured: boolean; serviceAccountEmail: string | null }>(`/surveys/${organizationId}/google-config`);

export interface GooglePreview {
  title: string;
  description: string;
  link: GoogleFormLink;
  schema: SurveySchema;
  mode: 'forms_api' | 'sheets';
  warnings: string[];
  responseCount: number | null;
}
export const previewGoogleForm = (organizationId: string, body: { formUrl: string; spreadsheetUrl?: string; columnOverrides?: Record<string, ColumnOverride> }) =>
  request<{ success: true; preview: GooglePreview }>(`/surveys/${organizationId}/google-form/preview`, { method: 'POST', body: JSON.stringify(body) });

export interface SyncResult { imported: number; total: number; syncedAt?: string; warnings: string[] }
export const registerGoogleForm = (organizationId: string, body: { title?: string; description?: string; formUrl: string; spreadsheetUrl?: string; columnOverrides?: Record<string, ColumnOverride>; settings?: Partial<SurveySettings> }) =>
  request<{ success: true; survey: Survey; sync: SyncResult; notified: number }>(`/surveys/${organizationId}/google-form`, { method: 'POST', body: JSON.stringify(body) });
export const updateGoogleForm = (organizationId: string, surveyId: string, body: { formUrl?: string; spreadsheetUrl?: string; columnOverrides?: Record<string, ColumnOverride> }) =>
  request<{ success: true; survey: Survey }>(`/surveys/${organizationId}/${surveyId}/google-form`, { method: 'PUT', body: JSON.stringify(body) });
export const syncGoogleForm = (organizationId: string, surveyId: string) =>
  request<{ success: true } & SyncResult>(`/surveys/${organizationId}/${surveyId}/google-form/sync`, { method: 'POST' });

// ============================================================
// 公開回答（認証不要。ログイン中なら access_token を付けてアプリ回答として記録される）
// ============================================================

async function publicHeaders(): Promise<Record<string, string>> {
  try {
    const { data } = await createClient().auth.getSession();
    const token = data.session?.access_token;
    return { Authorization: `Bearer ${token || publicAnonKey}` };
  } catch {
    return { Authorization: `Bearer ${publicAnonKey}` };
  }
}

async function publicRequest<T>(path: string, init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> } = {}): Promise<T> {
  const headers: Record<string, string> = await publicHeaders();
  if (init.body && !(init.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  Object.assign(headers, init.headers || {});
  const res = await fetch(`${API_BASE}${path}`, { ...init, headers });
  const json = await parseJson(res);
  if (!res.ok || json.error || json.valid === false) {
    throw new ApiError(json.error || `HTTP ${res.status}`, res.status, json);
  }
  return json as T;
}

export interface PublicSurveyPayload {
  id: string;
  title: string;
  description: string;
  schema: SurveySchema;
  settings: Pick<SurveySettings, 'show_progress' | 'shuffle_questions' | 'confirmation_message' | 'collect_email' | 'limit_one_response' | 'allow_edit_after_submit' | 'show_summary_to_respondents' | 'allow_public_response' | 'deadline'>;
  status: Survey['status'];
  is_effectively_closed: boolean;
  organizationName: string;
  createdByName: string;
}
export interface PublicSurveyResult {
  valid: true;
  survey: PublicSurveyPayload;
  viewer: { loggedIn: boolean; name?: string; isMember?: boolean };
  publicDisabled?: boolean;
}
export const getPublicSurvey = (token: string) => publicRequest<PublicSurveyResult>(`/public-survey/${token}`);

export const submitPublicResponse = (token: string, body: { respondentName: string; respondentEmail?: string; answers: Answers; deviceKey?: string }) =>
  publicRequest<{ success: true; responseId: string; editToken: string | null }>(`/public-survey/${token}/respond`, { method: 'POST', body: JSON.stringify(body) });
export const getPublicResponse = (token: string, responseId: string, editToken: string) =>
  publicRequest<{ success: true; response: SurveyResponse }>(`/public-survey/${token}/responses/${responseId}?editToken=${encodeURIComponent(editToken)}`);
export const updatePublicResponse = (token: string, responseId: string, body: { editToken: string; respondentName?: string; respondentEmail?: string; answers: Answers }) =>
  publicRequest<{ success: true }>(`/public-survey/${token}/responses/${responseId}`, { method: 'PUT', body: JSON.stringify(body) });
export const uploadPublicAnswerFile = (token: string, itemId: string, file: File) => {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('itemId', itemId);
  return publicRequest<{ success: true; file: FileAnswer }>(`/public-survey/${token}/upload`, { method: 'POST', body: fd });
};
export const getPublicSummary = (token: string) =>
  publicRequest<{ success: true; total: number; summaries: QuestionSummary[] }>(`/public-survey/${token}/summary`);

// ============================================================
// 端末キー / 公開回答の編集トークン保持
// ============================================================

const DEVICE_KEY = 'kw-survey-device-key';
export function getDeviceKey(): string {
  try {
    let k = localStorage.getItem(DEVICE_KEY);
    if (!k) {
      k = (typeof crypto !== 'undefined' && 'randomUUID' in crypto) ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
      localStorage.setItem(DEVICE_KEY, k);
    }
    return k;
  } catch {
    return 'nodevice';
  }
}

export interface StoredPublicResponse { responseId: string; editToken: string; submittedAt: string }
const publicRespKey = (token: string) => `survey_public_resp:${token}`;
export function loadStoredPublicResponse(token: string): StoredPublicResponse | null {
  try {
    const raw = localStorage.getItem(publicRespKey(token));
    return raw ? (JSON.parse(raw) as StoredPublicResponse) : null;
  } catch { return null; }
}
export function saveStoredPublicResponse(token: string, v: StoredPublicResponse | null) {
  try {
    if (v) localStorage.setItem(publicRespKey(token), JSON.stringify(v));
    else localStorage.removeItem(publicRespKey(token));
  } catch { /* ignore */ }
}
