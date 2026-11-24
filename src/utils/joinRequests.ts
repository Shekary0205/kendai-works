import { createClient } from './supabase/client';
import { projectId } from './supabase/info';

/**
 * 参加の承認 (団体ごとに承認制を選べる) の API 呼び出し。
 * 承認制をオンにした団体では、招待で参加しようとした人が「承認待ち」になり、管理者が承認するとメンバーになる。
 */
const BASE = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

export interface JoinRequest {
  userId: string;
  name: string;
  email: string;
  via: 'code' | 'link' | 'signup';
  requestedAt: string;
  grade: string;
  faculty: string;
  department: string;
}

async function call(path: string, init?: RequestInit) {
  const { data: { session } } = await createClient().auth.getSession();
  if (!session) throw new Error('ログインし直してください');
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      'Authorization': `Bearer ${session.access_token}`,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || '通信に失敗しました');
  return json;
}

const org = (id: string) => `/organizations/${encodeURIComponent(id)}`;

export async function fetchJoinSettings(organizationId: string): Promise<{ approvalRequired: boolean; pendingCount: number }> {
  const j = await call(`${org(organizationId)}/join-settings`);
  return { approvalRequired: !!j.approvalRequired, pendingCount: j.pendingCount || 0 };
}

export async function saveJoinSettings(organizationId: string, approvalRequired: boolean): Promise<void> {
  await call(`${org(organizationId)}/join-settings`, { method: 'PUT', body: JSON.stringify({ approvalRequired }) });
}

export async function fetchJoinRequests(organizationId: string): Promise<JoinRequest[]> {
  const j = await call(`${org(organizationId)}/join-requests`);
  return Array.isArray(j.requests) ? j.requests : [];
}

export async function decideJoinRequest(organizationId: string, userId: string, decision: 'approve' | 'reject'): Promise<void> {
  await call(`${org(organizationId)}/join-requests/${encodeURIComponent(userId)}/${decision}`, { method: 'POST' });
}

/** 「参加しようとした日」の短い表示 (例: 11月24日 16:40) */
export function formatRequestedAt(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return `${d.getMonth() + 1}月${d.getDate()}日 ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}
