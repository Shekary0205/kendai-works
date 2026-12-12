/**
 * iOS アプリでの「Appleでサインイン」と「LINEでログイン」。
 *
 * どちらも、アプリの部品 (ios/App/App/AppleSignInPlugin.swift・LineLoginPlugin.swift) が
 * Apple / LINE から「本人確認のしるし」を受け取り、サーバーが確かめて、連携済みの人にだけ
 * 使い捨てのトークンを返す。画面はそのトークンで Supabase にログインする (LINE のブラウザ版と同じ最後の段)。
 *
 * 部品が入っていない古いアプリ (1.0.1 まで) やブラウザ・Android では、ボタンを出さない。
 */
import { registerPlugin } from '@capacitor/core';
import { projectId, publicAnonKey } from './supabase/info';
import { authedFetch } from './authedFetch';

const API = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

interface AppleSignInPlugin {
  signIn(opts: { nonce: string }): Promise<{ identityToken: string; user: string; email: string }>;
}
interface LineLoginPlugin {
  login(opts: { channelId: string; nonce: string }): Promise<{ idToken: string }>;
}
const AppleSignIn = registerPlugin<AppleSignInPlugin>('AppleSignIn');
const LineLogin = registerPlugin<LineLoginPlugin>('LineLogin');

function cap(): any {
  return (window as any).Capacitor;
}

export function isIOSApp(): boolean {
  const c = cap();
  const platform = typeof c?.getPlatform === 'function' ? c.getPlatform() : c?.platform;
  return platform === 'ios';
}

function hasPlugin(name: string): boolean {
  const c = cap();
  return isIOSApp() && typeof c?.isPluginAvailable === 'function' && !!c.isPluginAvailable(name);
}

/** この iOS アプリに「Appleでサインイン」の部品が入っているか */
export function canUseAppleSignIn(): boolean {
  return hasPlugin('AppleSignIn');
}

/** この iOS アプリに「LINEでログイン」の部品が入っているか */
export function canUseNativeLineLogin(): boolean {
  return hasPlugin('LineLogin');
}

export function randomNonce(): string {
  const a = new Uint8Array(24);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 利用者がキャンセルした (エラーの知らせは出さない) */
export class LoginCanceled extends Error {
  constructor() { super('canceled'); }
}

function isCancel(e: any): boolean {
  return e?.code === 'canceled' || /cancel/i.test(String(e?.message || ''));
}

/** Apple のサインイン画面を出して、本人確認のしるしと、その nonce (元の文字列) を受け取る */
async function appleCredential(): Promise<{ identityToken: string; nonce: string }> {
  const nonce = randomNonce();
  try {
    const r = await AppleSignIn.signIn({ nonce: await sha256Hex(nonce) });
    return { identityToken: r.identityToken, nonce };
  } catch (e) {
    if (isCancel(e)) throw new LoginCanceled();
    throw new Error('Appleでのサインインに失敗しました。もう一度お試しください。');
  }
}

type TokenResult = { ok: true; tokenHash: string } | { ok: false; message: string };

async function postForToken(path: string, body: unknown): Promise<TokenResult> {
  try {
    const res = await fetch(`${API}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${publicAnonKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && typeof data?.tokenHash === 'string') return { ok: true, tokenHash: data.tokenHash };
    return { ok: false, message: data?.error || 'ログインに失敗しました。もう一度お試しください。' };
  } catch {
    return { ok: false, message: '通信できませんでした。電波の良いところで、もう一度お試しください。' };
  }
}

/** ログイン画面の「Appleでサインイン」。キャンセルなら LoginCanceled を投げる */
export async function loginWithApple(): Promise<TokenResult> {
  const cred = await appleCredential();
  return postForToken('/apple/login', cred);
}

/** iOS アプリの「LINEでログイン」。キャンセルなら LoginCanceled を投げる */
export async function loginWithLineNative(channelId: string): Promise<TokenResult> {
  const nonce = randomNonce();
  let idToken: string;
  try {
    idToken = (await LineLogin.login({ channelId, nonce })).idToken;
  } catch (e) {
    if (isCancel(e)) throw new LoginCanceled();
    return { ok: false, message: 'LINEでのログインに失敗しました。もう一度お試しください。' };
  }
  return postForToken('/line/login-idtoken', { idToken, nonce });
}

export type AppleLinkStatus = { linked: boolean; email: string | null; linkedAt: string | null };

async function appleLinkCall<T>(method: 'GET' | 'POST' | 'DELETE', body?: unknown): Promise<T> {
  const res = await authedFetch(`${API}/apple/link`, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
  return json as T;
}

export function fetchAppleLink(): Promise<AppleLinkStatus> {
  return appleLinkCall<AppleLinkStatus>('GET');
}

/** 設定の「Appleと連携」。キャンセルなら LoginCanceled を投げる */
export async function linkApple(): Promise<void> {
  const cred = await appleCredential();
  await appleLinkCall('POST', cred);
}

export async function unlinkApple(): Promise<void> {
  await appleLinkCall('DELETE');
}
