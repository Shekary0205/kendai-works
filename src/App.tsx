import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createClient } from './utils/supabase/client';
import { LoginForm } from './components/LoginForm';
import { RegistrationForm } from './components/RegistrationForm';
import { InviteLanding } from './components/InviteLanding';
import { PasswordResetForm } from './components/PasswordResetForm';
import { UpdatePasswordForm } from './components/UpdatePasswordForm';
import { OrganizationSelector } from './components/OrganizationSelector';
import { Dashboard } from './components/Dashboard';
import { ScheduleResponse } from './components/ScheduleResponse';
import { SurveyResponse } from './components/SurveyResponse';
import { Calendar, Newspaper, Users, X, Smartphone, Bell, Check } from 'lucide-react';
import logoImage from 'figma:asset/338bfdeb86299bc349401f922f97a4d9c57b8c84.png';
import { projectId, publicAnonKey } from './utils/supabase/info';
import { useIOSPWA } from './hooks/useIOSPWA';
import { prefetchDashboardData, clearUserLocalData } from './utils/dataCache';
import { syncOrgIconVersions, resetOrgIconMemory } from './utils/orgIcon';
import { setNativePushUserId } from './utils/nativePushNotification';
import { resyncWebPushSubscription, cleanupWebPushOnLogout, resetWebPushResyncState, finalizeWebPushLogout, discardWebPushPendingLogout } from './utils/pushNotification';
import { applyTheme, bindThemeScope, fetchUserTheme, getCachedUserTheme, getThemeChoiceSeq, DEFAULT_THEME } from './utils/theme';
import { kwToast } from './utils/kwToast';
import { completeLineLogin, isLineLoginCallback } from './utils/lineLogin';
import { LiffEventForm, isLiffEventPath } from './components/LiffEventForm';

type ScreenType = 'login' | 'register' | 'inviteLanding' | 'passwordReset' | 'updatePassword' | 'organizationSelector' | 'dashboard' | 'scheduleResponse' | 'surveyResponse' | 'liffEvent';

interface Organization {
  id: string;
  name: string;
  role?: 'admin' | 'member';
  /** 団体アイコンの版 (サーバーの団体一覧にだけ載る。null = アイコンなし) */
  iconVersion?: string | null;
}

interface UserData {
  name: string;
  email: string;
  organizations: Organization[];
  id: string;
}

// キャッシュキー
const CACHED_USER_DATA_KEY = 'cachedUserData';
const CACHED_ORG_KEY = 'selectedOrganization';

// 起動時にキャッシュから復元（スピナー表示を回避するため即座にUIを描画）
function loadCachedUserData(): UserData | null {
  try {
    const raw = localStorage.getItem(CACHED_USER_DATA_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (data && data.id && Array.isArray(data.organizations)) {
      return data;
    }
  } catch {}
  return null;
}

function loadCachedOrganization(): Organization | null {
  try {
    const saved = localStorage.getItem(CACHED_ORG_KEY);
    if (saved) return JSON.parse(saved);
  } catch {}
  return null;
}

export default function App() {
  const cachedUser = loadCachedUserData();
  const cachedOrg = loadCachedOrganization();
  // キャッシュがあれば即座にダッシュボードへ。背景でセッション検証を行う
  // LINE の予定の登録フォーム (/liff/event) はアプリのログインと関係なく、最初からその画面を出す
  const isLiffStart = typeof window !== 'undefined' && isLiffEventPath(window.location.pathname);
  const initialScreen: ScreenType = isLiffStart ? 'liffEvent' : cachedUser && cachedOrg ? 'dashboard' : 'login';

  const [currentScreen, setCurrentScreenState] = useState<ScreenType>(initialScreen);
  // 日程調整（調整さん風）公開回答リンク用トークン
  const [scheduleToken, setScheduleToken] = useState<string | null>(null);
  // アンケート（調整さん風）公開回答リンク用トークン
  const [surveyToken, setSurveyToken] = useState<string | null>(null);
  const [userData, setUserData] = useState<UserData | null>(cachedUser);
  const [selectedOrganization, setSelectedOrganization] = useState<Organization | null>(cachedOrg);
  // キャッシュがある場合はスピナーを出さない（楽観的UI）
  const [loading, setLoading] = useState(!cachedUser);
  const [isRecoveryMode, setIsRecoveryMode] = useState(false);
  const isRecoveryModeRef = useRef(false);
  const [showFirstLoginGuide, setShowFirstLoginGuide] = useState(false);
  const [pendingNotificationLink, setPendingNotificationLink] = useState<string | null>(null);
  const supabase = createClient();

  // メール未確認アカウントのログイン時に、認証画面へ渡すメールアドレス
  const [pendingVerifyEmail, setPendingVerifyEmail] = useState<string | null>(null);

  // isRecoveryModeの更新をrefにも同期
  const setRecoveryMode = (value: boolean) => {
    setIsRecoveryMode(value);
    isRecoveryModeRef.current = value;
  };

  // userData をキャッシュ付き setter でラップ
  const setUserDataCached = useCallback((data: UserData | null) => {
    setUserData(data);
    // 団体アイコン: 版が変わった団体だけ裏で取り直す (端末に覚えている画像はすぐ出る)
    if (data) syncOrgIconVersions(data.organizations);
    if (data) {
      try { localStorage.setItem(CACHED_USER_DATA_KEY, JSON.stringify(data)); } catch {}
    } else {
      try { localStorage.removeItem(CACHED_USER_DATA_KEY); } catch {}
    }
  }, []);

  // 着せ替えテーマ: 「ログインユーザー × 開いている団体」ごとの設定を適用する。
  // (例: 同じユーザーでも藤龍祭とKPALで別のテーマにできる)
  // テーマは本人の画面だけに適用される設定で、団体の他のメンバーには影響しない。
  //  - ログアウト (userData が null) → 標準テーマに戻す
  //  - 団体選択画面 (selectedOrganization が null) → どの団体のテーマでもないので、
  //    直前に適用していたテーマをそのまま維持する (団体を選ぶ度に標準色を挟むとちらつくため)
  //  - 団体を開いた / 切り替えた → その団体のテーマへ切り替える
  // 切り替えはクロスフェードのエフェクト付きで行い (animate)、色が突然変わる違和感をなくす。
  // 同じ端末で以前開いたことのある団体なら、サーバー応答 (約1秒) を待たずに
  // 団体別キャッシュのテーマを先に適用し、サーバー値が異なる場合だけ後から補正する。
  useEffect(() => {
    let cancelled = false;
    const themeUserId = userData?.id;
    const themeOrgId = selectedOrganization?.id;
    if (!themeUserId) {
      bindThemeScope(null, null);
      applyTheme(DEFAULT_THEME, { animate: true });
      return;
    }
    if (!themeOrgId) {
      // 団体未選択の間は保存先が定まらないので、適用中のテーマを維持したまま待つ
      bindThemeScope(themeUserId, null);
      return;
    }
    bindThemeScope(themeUserId, themeOrgId);
    // キャッシュが無い団体 (この端末で初めて開く団体) は、前の団体のテーマが残らないように
    // いったん標準へ戻す。サーバーに設定があれば直後の応答で上書きされる
    const cachedTheme = getCachedUserTheme(themeUserId, themeOrgId);
    applyTheme(cachedTheme ?? DEFAULT_THEME, { animate: true });
    const choiceSeqAtStart = getThemeChoiceSeq();
    (async () => {
      const serverTheme = await fetchUserTheme(themeOrgId);
      // サーバー未対応/通信失敗 (null) の場合は端末キャッシュの表示を維持する
      // (団体を素早く切り替えた場合は cancelled で、取得中にユーザーが設定画面で
      //  選び直した場合は選択シーケンスの変化で、古い応答を捨てる)
      if (cancelled || !serverTheme) return;
      if (getThemeChoiceSeq() !== choiceSeqAtStart) return;
      applyTheme(serverTheme, { animate: true });
    })();
    return () => { cancelled = true; };
  }, [userData?.id, selectedOrganization?.id]);

  // 画面変更時にブラウザ履歴を更新（ログイン前の画面のみ）
  const setCurrentScreen = (screen: ScreenType, addToHistory = true) => {
    setCurrentScreenState(screen);
    if (addToHistory && ['login', 'register', 'inviteLanding', 'passwordReset'].includes(screen)) {
      const url = new URL(window.location.href);
      url.searchParams.delete('view'); // ダッシュボード用のパラメータをクリア
      if (screen !== 'login') {
        url.searchParams.set('screen', screen);
      } else {
        url.searchParams.delete('screen');
      }
      window.history.pushState({ screen }, '', url.toString());
    }
  };

  // ブラウザの戻る・進むボタンに対応
  useEffect(() => {
    const handlePopState = (event: PopStateEvent) => {
      if (event.state?.screen) {
        const target = event.state.screen as ScreenType;
        // ログイン後に「戻る」(Android の戻るキー含む) でログイン前の画面の履歴に着地した場合は無視する。
        // ここで画面を切り替えると、ログイン済みなので認証フォームも団体選択も表示されず真っ白になっていた。
        if (userDataRef.current && !isRecoveryModeRef.current
          && ['login', 'register', 'inviteLanding', 'passwordReset'].includes(target)) {
          return;
        }
        // 団体を閉じた後に「進む」でダッシュボードの履歴へ戻った場合は、開く団体が無いので団体選択を出す
        if (target === 'dashboard' && !selectedOrganizationRef.current) {
          setCurrentScreenState(userDataRef.current ? 'organizationSelector' : 'login');
          return;
        }
        setCurrentScreenState(target);
      } else {
        // URLからスクリーンを取得
        const params = new URLSearchParams(window.location.search);
        const screen = params.get('screen') as ScreenType;
        if (screen && ['login', 'register', 'inviteLanding', 'passwordReset'].includes(screen)) {
          setCurrentScreenState(screen);
        } else if (!userDataRef.current) {
          // 履歴の最初（history.state を持たない）エントリに戻った場合の対応。
          // 初期表示のログイン画面には pushState されないため state が無く、
          // 新規登録 / パスワードリセット画面からの「戻る」が無反応になっていた。
          // 未ログイン時のみログイン画面へ戻す（ログイン後はダッシュボード等を
          // 誤って消さないよう、ここでは何もしない）。
          setCurrentScreenState('login');
        }
      }
    };

    window.addEventListener('popstate', handlePopState);

    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, []);
  const { isIOSPWA, viewportHeight } = useIOSPWA();

  // userDataの現在の値を参照するためのref（onAuthStateChange内で使用）
  const userDataRef = useRef<UserData | null>(null);
  userDataRef.current = userData;
  const selectedOrganizationRef = useRef<Organization | null>(null);
  selectedOrganizationRef.current = selectedOrganization;
  // 公開回答ページ（アンケート / 日程調整）を開いている間は SIGNED_IN で画面遷移しない
  const currentScreenRef = useRef<ScreenType>(currentScreen);
  currentScreenRef.current = currentScreen;

  useEffect(() => {
    // URLからエラーパラメータを検出（期限切れリンクなど）
    const checkForErrors = () => {
      const params = new URLSearchParams(window.location.search);
      const hashParams = new URLSearchParams(window.location.hash.replace('#', ''));

      const error = params.get('error') || hashParams.get('error');
      const errorCode = params.get('error_code') || hashParams.get('error_code');

      if (error === 'access_denied' && errorCode === 'otp_expired') {
        alert('リセットリンクの有効期限が切れています。再度パスワードリセットを行ってください。');
        window.history.replaceState(null, '', window.location.pathname);
        return true;
      }
      return false;
    };

    // URLからリカバリートークンを検出（ハッシュフラグメントのみ）
    // クエリパラメータの場合はcheckSession内のhasTokenで先に処理される
    const checkForRecoveryToken = () => {
      const hash = window.location.hash;

      // ハッシュフラグメントにリカバリータイプがあるかチェック（Implicit Flow用）
      return hash && hash.includes('type=recovery');
    };

    // トークンベースのリカバリーフロー（メールリンクからのリダイレクト）を処理
    // token（レガシー）または token_hash（新方式）パラメータに対応
    const handleTokenRecovery = async () => {
      const params = new URLSearchParams(window.location.search);
      const tokenHash = params.get('token_hash') || params.get('token');
      const type = params.get('type');

      if (!tokenHash || type !== 'recovery') return null;

      try {
        // verifyOtpでトークンを検証してセッションを取得
        const { data, error } = await supabase.auth.verifyOtp({
          token_hash: tokenHash,
          type: 'recovery',
        });

        if (error) {
          console.error('Token verification error:', error);
          if (error.message.includes('expired') || error.message.includes('invalid')) {
            alert('リセットリンクの有効期限が切れています。再度パスワードリセットを行ってください。');
          } else {
            alert('リンクの検証に失敗しました: ' + error.message);
          }
          window.history.replaceState(null, '', window.location.pathname);
          return null;
        }

        // URLをクリーンアップ
        window.history.replaceState(null, '', window.location.pathname);
        return data;
      } catch (error) {
        console.error('Token recovery failed:', error);
        window.history.replaceState(null, '', window.location.pathname);
        return null;
      }
    };

    // PKCEフローのcodeパラメータを処理
    const handlePKCECode = async () => {
      const params = new URLSearchParams(window.location.search);
      const code = params.get('code');

      if (!code) return null;

      try {
        // コードをセッションに交換
        const { data, error } = await supabase.auth.exchangeCodeForSession(code);

        if (error) {
          console.error('Code exchange error:', error);
          // code_verifier不足エラー（別ブラウザで開いた場合）はサイレントに処理
          // その他のエラー（期限切れ等）はユーザーに通知
          if (!error.message.includes('code verifier')) {
            if (error.message.includes('expired') || error.message.includes('invalid')) {
              alert('リンクの有効期限が切れています。再度お試しください。');
            }
          }
          return null;
        }

        // URLをクリーンアップ
        window.history.replaceState(null, '', window.location.pathname);
        return data;
      } catch (error) {
        console.error('PKCE code exchange failed:', error);
        return null;
      }
    };

    // セッションの確認
    const checkSession = async () => {
      // まずエラーをチェック
      if (checkForErrors()) {
        setLoading(false);
        return;
      }

      const params = new URLSearchParams(window.location.search);

      // 招待リンクの検出と保存
      const inviteToken = params.get('invite');
      if (inviteToken) {
        localStorage.setItem('pendingInviteToken', inviteToken);
        // URLからinviteパラメータを削除
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete('invite');
        window.history.replaceState(null, '', cleanUrl.toString());

        // 招待リンクの有効性を確認
        try {
          const validateResponse = await fetch(
            `https://${projectId}.supabase.co/functions/v1/make-server-04680042/invite-links/validate/${inviteToken}`,
            { headers: { 'Authorization': `Bearer ${publicAnonKey}` } }
          );
          const validateResult = await validateResponse.json();

          if (!validateResult.valid) {
            localStorage.removeItem('pendingInviteToken');
            localStorage.removeItem('pendingInviteData');
            alert(validateResult.error || '無効な招待リンクです');
            setLoading(false);
            return;
          }

          localStorage.setItem('pendingInviteData', JSON.stringify({
            token: inviteToken,
            organizationId: validateResult.organizationId,
            organizationName: validateResult.organizationName,
          }));
        } catch (error) {
          console.error('Invite link validation error:', error);
          localStorage.removeItem('pendingInviteToken');
          localStorage.removeItem('pendingInviteData');
        }
      }

      // 日程調整（調整さん風）公開回答リンクの検出。ログイン不要で回答ページを表示する。
      // 共有リンクは /s/<token>（OGP付き。Vercel の api/schedule-link が /?schedule= へ転送）だが、
      // Service Worker のタイムアウト時にキャッシュ済み index.html がそのパスで返る場合に備えて
      // パスからも検出する。
      const schedPathMatch = window.location.pathname.match(/^\/s\/([0-9a-fA-F-]{36})\/?$/);
      const schedToken = params.get('schedule') || (schedPathMatch ? schedPathMatch[1] : null);
      if (schedToken) {
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete('schedule');
        if (schedPathMatch) cleanUrl.pathname = '/';
        window.history.replaceState(null, '', cleanUrl.toString());
        setScheduleToken(schedToken);
        setCurrentScreenState('scheduleResponse');
        setLoading(false);
        return;
      }

      // アンケート（調整さん風）公開回答リンクの検出。ログイン不要で回答ページを表示する。
      // 共有リンクは /a/<token>（OGP付き。Vercel の api/survey-link が /?survey= へ転送）。
      // 以前配った /?survey=<token> もそのまま開ける。日程調整と同じくパスからも検出する。
      const svPathMatch = window.location.pathname.match(/^\/a\/([0-9a-fA-F-]{36})\/?$/);
      const svToken = params.get('survey') || (svPathMatch ? svPathMatch[1] : null);
      if (svToken) {
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete('survey');
        if (svPathMatch) cleanUrl.pathname = '/';
        window.history.replaceState(null, '', cleanUrl.toString());
        setSurveyToken(svToken);
        setCurrentScreenState('surveyResponse');
        setLoading(false);
        return;
      }

      // トークンベースのリカバリー（メールテンプレートからのリダイレクト）を処理
      // token_hash（推奨）または token（レガシー）パラメータに対応
      const hasToken = (params.has('token_hash') || params.has('token')) && params.get('type') === 'recovery';
      if (hasToken) {
        // リカバリーモードをrefに先に設定（onAuthStateChangeより先に）
        setRecoveryMode(true);
        const result = await handleTokenRecovery();
        if (result?.session) {
          setCurrentScreenState('updatePassword');
          setLoading(false);
          return;
        }
        // トークン検証失敗時はリカバリーモード解除してログイン画面へ
        setRecoveryMode(false);
        setLoading(false);
        return;
      }

      // LINE でログイン: LINE の画面から /line-login?code=... に戻ってきたとき。
      // LINE の code は Supabase の PKCE の code ではないので、下の PKCE の処理より先に扱う
      if (isLineLoginCallback(window.location.pathname)) {
        const result = await completeLineLogin(window.location.search);
        window.history.replaceState(null, '', '/');
        if (result.ok) {
          const { error } = await supabase.auth.verifyOtp({ token_hash: result.tokenHash, type: 'magiclink' });
          if (!error) {
            // 以降は通常のログインと同じく onAuthStateChange に任せる
            setLoading(false);
            return;
          }
          console.error('LINE login verifyOtp error:', error);
          kwToast('LINEでのログインに失敗しました。もう一度お試しください。', 'error', 5000);
        } else if ('message' in result && result.message) {
          kwToast(result.message, 'error', 6000);
        }
        setLoading(false);
        return;
      }

      // 予定の登録フォーム (LINE のトーク画面の上に開く LIFF)。アプリのログインは使わない
      if (isLiffEventPath(window.location.pathname)) {
        setCurrentScreenState('liffEvent');
        setLoading(false);
        return;
      }

      // PKCEコードがある場合は処理（パスワードリセットではtoken_hashを使うため、ここは通常ログイン用）
      const hasCode = params.has('code');
      if (hasCode) {
        const result = await handlePKCECode();
        if (result?.session) {
          // 通常のログインフローの場合はonAuthStateChangeに任せる
          setLoading(false);
          return;
        }
        // コード交換失敗時（code_verifier不足等）はURLをクリーンアップして
        // 通常のセッションチェックにフォールスルー
        window.history.replaceState(null, '', window.location.pathname);
        // ここで return しない → 通常のセッションチェックに進む
      }

      // リカバリートークンが検出された場合（従来のハッシュベースのフロー）
      const hasRecoveryToken = checkForRecoveryToken();

      if (hasRecoveryToken) {
        // リカバリーモードをセット
        setRecoveryMode(true);
        setCurrentScreenState('updatePassword');
        setLoading(false);
        // URLのハッシュをクリア（見た目を綺麗に）
        window.history.replaceState(null, '', window.location.pathname);
        return;
      }

      // セッション取得: getSession() は一時的に null を返すことがある (起動直後の
      // localStorage 復元前 / ネットワーク不調時の自動更新失敗 など)。
      // null の場合は明示的に refreshSession() で再取得を試みてから判定する。
      // ★全 Supabase 呼び出しにタイムアウトを付ける: ネットワーク不調等で
      //   無限に待ってしまうと初回起動が止まるため。
      const withTimeout = <T,>(p: Promise<T>, ms: number, label: string): Promise<T | null> =>
        Promise.race<T | null>([
          p as Promise<T | null>,
          new Promise<null>(resolve => setTimeout(() => {
            console.warn(`[Auth] ${label} timed out (${ms}ms)`);
            resolve(null);
          }, ms)),
        ]);

      const sessionResult = await withTimeout(supabase.auth.getSession(), 5000, 'getSession');
      let session = sessionResult?.data?.session ?? null;

      // refreshSession は「以前ログインしていた可能性がある (=キャッシュあり)」場合のみ。
      // キャッシュなしのフレッシュインストールでは refresh_token が無いので呼ぶ価値がなく、
      // 逆にネットワークが悪いと数十秒待たされるのでスキップ。
      if (!session && loadCachedUserData()) {
        const refreshed = await withTimeout(
          supabase.auth.refreshSession(),
          5000,
          'refreshSession',
        );
        if (refreshed?.data?.session) {
          session = refreshed.data.session;
        }
      }

      if (session?.user) {
        // ユーザー情報を取得
        const userMetadata = session.user.user_metadata;

        // APIから所属団体を取得
        // - 取得成功 → fresh データで上書き
        // - 取得失敗 (ネットワーク不調 / 401 など) → キャッシュを維持
        //   (空配列で上書きしてしまうと、団体選択画面で「所属団体なし」表示や
        //    selectedOrganization の不当クリアが起きるため)
        let organizations: Organization[] = [];
        let orgsFetchSucceeded = false;
        try {
          // 10秒タイムアウト付き fetch: Edge Function ハング時に無限に待たないように
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 10000);
          const response = await fetch(
            `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/organizations`,
            {
              headers: { 'Authorization': `Bearer ${session.access_token}` },
              signal: ctrl.signal,
            }
          );
          clearTimeout(timer);
          const result = await response.json();
          if (response.ok && Array.isArray(result.organizations)) {
            organizations = result.organizations;
            orgsFetchSucceeded = true;
          }
        } catch (error) {
          console.error('Failed to fetch organizations:', error);
        }

        if (!orgsFetchSucceeded) {
          // 取得失敗 → キャッシュ優先 → user_metadata フォールバック
          const cached = loadCachedUserData();
          if (cached && Array.isArray(cached.organizations) && cached.organizations.length > 0) {
            organizations = cached.organizations;
          } else {
            const metaOrgs = userMetadata.organizations || [];
            organizations = metaOrgs.map((org: string) => ({ id: org, name: org }));
          }
        }

        // 招待リンクからの自動参加処理
        const pendingInvite = localStorage.getItem('pendingInviteToken');
        if (pendingInvite) {
          try {
            const joinResponse = await fetch(
              `https://${projectId}.supabase.co/functions/v1/make-server-04680042/invite-links/join`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Authorization': `Bearer ${session.access_token}`,
                },
                body: JSON.stringify({ token: pendingInvite }),
              }
            );
            const joinResult = await joinResponse.json();

            localStorage.removeItem('pendingInviteToken');
            localStorage.removeItem('pendingInviteData');

            if (joinResponse.ok && joinResult.success) {
              alert(`${joinResult.organization.name}に参加しました！`);
              // 団体一覧を再取得
              try {
                const orgResponse = await fetch(
                  `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/organizations`,
                  { headers: { 'Authorization': `Bearer ${session.access_token}` } }
                );
                const orgResult = await orgResponse.json();
                if (orgResponse.ok && orgResult.organizations) {
                  organizations = orgResult.organizations;
                }
              } catch (e) {
                console.error('Failed to re-fetch organizations:', e);
              }
            } else if (joinResult.pending) {
              // 承認制の団体: 団体選択画面に「承認待ち」として出る
              kwToast(joinResult.message || '参加を申請しました。管理者の承認をお待ちください', 'info', 4000);
            } else if (!joinResult.alreadyMember) {
              // 既に所属の場合はサイレント、それ以外はエラー表示
              if (joinResult.error) {
                alert(joinResult.error);
              }
            }
          } catch (error) {
            console.error('Auto-join error:', error);
            localStorage.removeItem('pendingInviteToken');
            localStorage.removeItem('pendingInviteData');
          }
        }

        const currentUserData: UserData = {
          id: session.user.id,
          name: userMetadata.name || session.user.email?.split('@')[0] || 'ユーザー',
          email: session.user.email || '',
          organizations,
        };
        setUserDataCached(currentUserData);

        // ネイティブアプリのプッシュ通知用にuserIdをセット（FCMトークン保存）
        setNativePushUserId(session.user.id).catch(err => console.warn('[App] setNativePushUserId failed:', err));
        // ブラウザ / PWA の Web Push 購読を現在の VAPID 鍵に合わせて再同期（ネイティブアプリでは何もしない）
        resyncWebPushSubscription(session.user.id).catch(err => console.warn('[App] resyncWebPushSubscription failed:', err));

        // 初回ログインかどうかをチェック（ユーザーIDごとに管理）
        const firstLoginKey = `firstLoginGuideShown_${session.user.id}`;
        const hasSeenGuide = localStorage.getItem(firstLoginKey);
        if (!hasSeenGuide) {
          setShowFirstLoginGuide(true);
          localStorage.setItem(firstLoginKey, 'true');
        }

        // 保存された団体情報があり、現在も所属していればダッシュボードへ
        // 注意: organizations の取得が失敗した場合 (orgsFetchSucceeded=false)、
        // 「所属していない」と誤判定して selectedOrganization を消してしまう
        // バグがあったため、検証は「取得成功時のみ」実施する。
        // 取得失敗時はキャッシュされた選択団体をそのまま使ってダッシュボードへ。
        const savedOrg = localStorage.getItem('selectedOrganization');
        if (savedOrg) {
          try {
            const parsedOrg = JSON.parse(savedOrg);
            if (orgsFetchSucceeded) {
              const stillMember = organizations.some((org: Organization) => org.id === parsedOrg.id);
              if (stillMember) {
                setSelectedOrganization(parsedOrg);
                setCurrentScreenState('dashboard');
              } else {
                // 所属していない団体なのでクリア
                localStorage.removeItem('selectedOrganization');
                setCurrentScreenState('organizationSelector');
              }
            } else {
              // 取得失敗時はキャッシュ優先でダッシュボードを開く
              setSelectedOrganization(parsedOrg);
              setCurrentScreenState('dashboard');
            }
          } catch {
            localStorage.removeItem('selectedOrganization');
            setCurrentScreenState('organizationSelector');
          }
        } else if (organizations.length === 0 && !orgsFetchSucceeded) {
          // 完全に何も無い + 取得失敗 → やむなくログイン画面ではなく
          // 一旦 organizationSelector を出すが、エラー文字を出さないように
          // ログイン状態は維持する。再起動で取れることが多い。
          setCurrentScreenState('organizationSelector');
        } else {
          setCurrentScreenState('organizationSelector');
        }
      } else {
        // セッション取得に失敗
        // パターン A: 本当に未ログイン (refresh_token も無い / 切れている)
        // パターン B: 一時的な障害 (ネットワーク断 / localStorage 同期遅延)
        //
        // キャッシュ済みのユーザーデータがあれば、パターン B の可能性が高いため
        // 強制ログアウトせずダッシュボードのまま維持する。SIGNED_OUT イベントが
        // 来た時 (= サーバーで明示的に無効化された時) のみ完全ログアウトする。
        const cached = loadCachedUserData();
        const cachedOrg = loadCachedOrganization();
        if (cached && cachedOrg) {
          console.log('[Auth] No session but cached user found — staying logged in (offline / refresh in flight)');
          setSelectedOrganization(cachedOrg);
          setCurrentScreenState('dashboard');
        } else {
          // キャッシュも無い → 通常の未ログイン扱い
          setUserDataCached(null);
          setSelectedOrganization(null);
          localStorage.removeItem('selectedOrganization');

          // 招待リンクデータがあれば「招待ランディング」へ。
          // (以前は 'register' 固定だったため、登録済みユーザーが新規登録画面に
          //  誘導されて加入できず詰まっていた。ランディングでログイン/新規登録を
          //  選ばせ、どちらでも認証後に自動参加させる)
          const pendingInviteData = localStorage.getItem('pendingInviteData');
          if (pendingInviteData) {
            setCurrentScreenState('inviteLanding');
          } else {
            setCurrentScreenState('login');
          }
        }
      }
      setLoading(false);
    };

    checkSession();

    // 安全網: 何らかの理由で setLoading(false) が呼ばれずに 20 秒経過したら
    // 強制的にログイン画面に遷移する (起動が無限ロードに陥るのを防ぐ)
    const startupSafetyTimer = setTimeout(() => {
      setLoading(prev => {
        if (prev) {
          console.warn('[Auth] Startup safety net engaged: forcing loading=false');
          // currentScreen が初期値のままなら login へフォールバック
          setCurrentScreenState(s => (s === 'dashboard' && !loadCachedOrganization()) ? 'login' : s);
        }
        return false;
      });
    }, 20000);

    // 認証状態の変更を監視
    const { data: { subscription } } = supabase.auth.onAuthStateChange(async (event, session) => {
      // パスワードリカバリーイベントを検出
      if (event === 'PASSWORD_RECOVERY') {
        setRecoveryMode(true);
        setCurrentScreenState('updatePassword');
        return;
      }

      // リカバリーモード中はSIGNED_INを無視（refで最新値を参照）
      if (isRecoveryModeRef.current && event === 'SIGNED_IN') {
        return;
      }

      if (event === 'SIGNED_IN' && session?.user) {
        // 公開回答ページ（?survey= / ?schedule= のリンク）を開いている最中は、
        // ログイン済みでも回答画面から離脱させない
        if (currentScreenRef.current === 'surveyResponse' || currentScreenRef.current === 'scheduleResponse' || currentScreenRef.current === 'liffEvent') {
          return;
        }

        // 既にユーザーデータがある場合（バックグラウンドから復帰時など）はスキップ
        // これにより、ダッシュボード表示中に団体選択画面に戻されることを防ぐ
        if (userDataRef.current) {
          return;
        }

        const userMetadata = session.user.user_metadata;

        // APIから所属団体を取得
        let organizations: Organization[] = [];
        try {
          const response = await fetch(
            `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/organizations`,
            {
              headers: {
                'Authorization': `Bearer ${session.access_token}`,
              },
            }
          );
          const result = await response.json();
          if (response.ok && result.organizations) {
            organizations = result.organizations;
          }
        } catch (error) {
          console.error('Failed to fetch organizations:', error);
          const metaOrgs = userMetadata.organizations || [];
          organizations = metaOrgs.map((org: string) => ({ id: org, name: org }));
        }

        // 招待リンクからの自動参加処理（ログイン完了後）
        const pendingInvite = localStorage.getItem('pendingInviteToken');
        if (pendingInvite && session.access_token) {
          try {
            const joinResponse = await fetch(
              `https://${projectId}.supabase.co/functions/v1/make-server-04680042/invite-links/join`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Authorization': `Bearer ${session.access_token}`,
                },
                body: JSON.stringify({ token: pendingInvite }),
              }
            );
            const joinResult = await joinResponse.json();

            localStorage.removeItem('pendingInviteToken');
            localStorage.removeItem('pendingInviteData');

            if (joinResponse.ok && joinResult.success) {
              alert(`${joinResult.organization.name}に参加しました！`);
              // 団体一覧を再取得
              try {
                const orgResponse = await fetch(
                  `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/organizations`,
                  { headers: { 'Authorization': `Bearer ${session.access_token}` } }
                );
                const orgResult = await orgResponse.json();
                if (orgResponse.ok && orgResult.organizations) {
                  organizations = orgResult.organizations;
                }
              } catch (e) {
                console.error('Failed to re-fetch organizations:', e);
              }
            } else if (joinResult.pending) {
              kwToast(joinResult.message || '参加を申請しました。管理者の承認をお待ちください', 'info', 4000);
            }
          } catch (error) {
            console.error('Auto-join error:', error);
            localStorage.removeItem('pendingInviteToken');
            localStorage.removeItem('pendingInviteData');
          }
        }

        const currentUserData: UserData = {
          id: session.user.id,
          name: userMetadata.name || session.user.email?.split('@')[0] || 'ユーザー',
          email: session.user.email || '',
          organizations,
        };
        setUserDataCached(currentUserData);

        // ネイティブアプリのプッシュ通知用にuserIdをセット（FCMトークン保存）
        setNativePushUserId(session.user.id).catch(err => console.warn('[App] setNativePushUserId failed:', err));
        // ブラウザ / PWA の Web Push 購読を現在の VAPID 鍵に合わせて再同期（ネイティブアプリでは何もしない）
        resyncWebPushSubscription(session.user.id).catch(err => console.warn('[App] resyncWebPushSubscription failed:', err));

        // 初回ログインかどうかをチェック（ユーザーIDごとに管理）
        const firstLoginKey = `firstLoginGuideShown_${session.user.id}`;
        const hasSeenGuide = localStorage.getItem(firstLoginKey);
        if (!hasSeenGuide) {
          setShowFirstLoginGuide(true);
          localStorage.setItem(firstLoginKey, 'true');
        }

        // 保存された団体情報があればダッシュボードへ、なければ団体選択画面へ
        const savedOrg = localStorage.getItem('selectedOrganization');
        if (savedOrg) {
          try {
            const parsedOrg = JSON.parse(savedOrg);
            const stillMember = organizations.some((org: Organization) => org.id === parsedOrg.id);
            if (stillMember) {
              setSelectedOrganization(parsedOrg);
              setCurrentScreenState('dashboard');
              return;
            }
          } catch {
            // パースエラーの場合は団体選択画面へ
          }
        }
        setCurrentScreenState('organizationSelector');
      } else if (event === 'SIGNED_OUT') {
        // 別のタブでログアウトした場合も、このタブで再ログインしたときに Web Push の再同期ができるようにする
        resetWebPushResyncState();
        // ログアウトの後始末でサーバーから外せなかった場合だけ、サインアウト成功後にこの端末の購読を解除する
        void finalizeWebPushLogout();
        setUserDataCached(null);
        setSelectedOrganization(null);
        // API キャッシュ・他の人のプロフィール・受信メールの件名など、この端末に残した前の人のデータを消す
        clearUserLocalData();
        resetOrgIconMemory();
        setCurrentScreenState('login');
        setRecoveryMode(false);
      }
    });

    return () => {
      subscription.unsubscribe();
      clearTimeout(startupSafetyTimer);
    };
  }, []);

  const handleLogin = async (email: string, password: string) => {
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      const msg = (error.message || '').toLowerCase();
      // メール未確認アカウント（登録後に認証を完了していない）の場合は
      // 確認コードを再送信してメール認証画面へ誘導する
      if (msg.includes('not confirmed') || msg.includes('email not confirmed')) {
        try {
          await supabase.auth.resend({ type: 'signup', email });
        } catch (resendErr) {
          console.error('Resend on unconfirmed login failed:', resendErr);
        }
        setPendingVerifyEmail(email);
        setCurrentScreen('register');
        alert('メールアドレスがまだ確認されていません。確認コードを送信しましたので、メールに記載のコードを入力してください。');
        return;
      }
      console.error('Login error:', error.message);
      alert('ログインに失敗しました: ' + error.message);
      return;
    }

    // 認証状態の変更はonAuthStateChangeで処理される
  };

  const handleSelectOrganization = async (organization: Organization) => {
    setSelectedOrganization(organization);
    localStorage.setItem('selectedOrganization', JSON.stringify(organization));

    // ダッシュボードに即時遷移
    // 旧実装では prefetchDashboardData を最大 15 秒 await していたため、
    // 団体選択ボタンを押してから画面切替まで体感的に長い待ち時間が発生していた。
    // ダッシュボード側はキャッシュベースで即時描画 + Realtime + バックグラウンド
    // フェッチに改修済みなので、ここでブロックする必要はない。
    setCurrentScreenState('dashboard');
    window.history.pushState({ screen: 'dashboard' }, '', window.location.pathname);

    // プリフェッチはバックグラウンドで継続 (ダッシュボードの体感ロードを短縮)
    (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (session?.access_token) {
          prefetchDashboardData(organization.id, session.access_token).catch(() => {});
        }
      } catch (e) {
        console.warn('[handleSelectOrganization] prefetch failed:', e);
      }
    })();
  };

  // ダッシュボードを開いたまま別の団体へ切り替える (PC 版の左上のメニュー)。
  // 団体選択の画面を経ないので履歴は積まない。画面は団体ごとに作り直すので、前の団体のデータは残らない。
  const handleSwitchOrganization = (organizationId: string) => {
    const organization = userData?.organizations.find(o => o.id === organizationId);
    if (!organization || organization.id === selectedOrganization?.id) return;
    setSelectedOrganization(organization);
    localStorage.setItem('selectedOrganization', JSON.stringify(organization));
    (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (session?.access_token) {
          prefetchDashboardData(organization.id, session.access_token).catch(() => {});
        }
      } catch (e) {
        console.warn('[handleSwitchOrganization] prefetch failed:', e);
      }
    })();
  };

  const handleOrganizationJoined = (org: Organization) => {
    if (userData) {
      setUserDataCached({
        ...userData,
        organizations: [...userData.organizations, org],
      });
    }
  };

  const handleOrganizationCreated = (org: Organization) => {
    if (userData) {
      // 組織リストに追加
      setUserDataCached({
        ...userData,
        organizations: [...userData.organizations, org],
      });
      // 作成した団体を選択してダッシュボードに移動
      handleSelectOrganization(org);
    }
  };

  const handleLogout = async () => {
    // 日程調整の回答編集トークン（端末ローカル）はログアウト時に破棄する。
    // 共用端末で次にログインした人が前の人の回答を編集できないようにするため。
    try {
      const keys: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && (k.startsWith('schedule_resp_tokens:') || k.startsWith('schedule_resp:'))) keys.push(k);
      }
      keys.forEach(k => localStorage.removeItem(k));
    } catch {}
    // この端末の Web Push 購読から自分の分をサーバーで外す。
    // 共用端末で次にログインした人に前の人宛ての通知が届かないようにするため。
    // サーバーから外せなかった（失敗・時間切れ）ときは、サインアウト成功後にブラウザの購読を解除する。
    // 最大数秒で打ち切り、失敗してもログアウトは続ける（ネイティブアプリでは何もしない）
    await cleanupWebPushOnLogout(3000, userData?.id ?? null);
    const { error: signOutError } = await supabase.auth.signOut();
    // サインアウトできずにログインしたままなら、購読の解除待ちを取り消す
    if (signOutError) discardWebPushPendingLogout();
    // サインアウト後の処理はonAuthStateChangeで処理される
  };

  const handleBackToOrganizationSelector = () => {
    setSelectedOrganization(null);
    localStorage.removeItem('selectedOrganization');
    setCurrentScreenState('organizationSelector');
    // URLをクリア
    window.history.pushState({ screen: 'organizationSelector' }, '', window.location.pathname);
  };

  // 団体を退出した / 削除した: 団体一覧 (端末に保存した分も含む) から外して団体選択へ戻る
  const handleOrganizationRemoved = (organizationId: string) => {
    if (userData) {
      setUserDataCached({
        ...userData,
        organizations: userData.organizations.filter(org => org.id !== organizationId),
      });
    }
    handleBackToOrganizationSelector();
  };

  const handlePasswordReset = () => {
    setCurrentScreen('passwordReset');
  };

  // 管理者設定で団体名を変えた: 開いている団体と、端末に覚えている団体一覧の名前を直す
  const handleOrganizationRenamed = (organizationId: string, name: string) => {
    if (userData) {
      setUserDataCached({
        ...userData,
        organizations: userData.organizations.map(org => (org.id === organizationId ? { ...org, name } : org)),
      });
    }
    if (selectedOrganization?.id === organizationId) {
      const next = { ...selectedOrganization, name };
      setSelectedOrganization(next);
      try { localStorage.setItem('selectedOrganization', JSON.stringify(next)); } catch { /* ignore */ }
    }
  };

  // プッシュ通知からのナビゲーション処理（団体切り替え対応）
  const handleNotificationFromOutside = useCallback((link: string, orgId?: string) => {
    if (orgId && selectedOrganization?.id !== orgId) {
      // 別団体の通知 → 団体切り替え + pendingLink保持
      const org = userData?.organizations.find(o => o.id === orgId);
      if (org) {
        setSelectedOrganization(org);
        localStorage.setItem('selectedOrganization', JSON.stringify(org));
        setCurrentScreenState('dashboard');
      }
    }
    setPendingNotificationLink(link);
  }, [selectedOrganization, userData]);

  // Service Workerからのプッシュ通知クリックメッセージを受信（Web Push）
  // および ネイティブFCM通知タップ時のディープリンクイベントを受信
  useEffect(() => {
    const handleServiceWorkerMessage = (event: MessageEvent) => {
      if (event.data?.type === 'NOTIFICATION_CLICK') {
        const { link, organizationId: orgId } = event.data.notificationData || {};
        if (link) {
          handleNotificationFromOutside(link, orgId);
        }
      }
    };

    // ネイティブFCMタップ時のカスタムイベント
    const handleNativePushNavigate = (event: Event) => {
      const detail = (event as CustomEvent).detail || {};
      const link = detail.link;
      const orgId = detail.organizationId;
      if (link) {
        handleNotificationFromOutside(link, orgId);
      }
    };

    navigator.serviceWorker?.addEventListener('message', handleServiceWorkerMessage);
    window.addEventListener('native-push-navigate', handleNativePushNavigate);

    // ★ネイティブ通知タップで起動時: sessionStorage に保存された通知情報を確実に読む
    const tryProcessPendingNotification = () => {
      try {
        const pending = sessionStorage.getItem('pendingNotification');
        if (pending) {
          sessionStorage.removeItem('pendingNotification');
          const data = JSON.parse(pending);
          if (data?.link) {
            handleNotificationFromOutside(data.link, data.organizationId || undefined);
          }
        }
      } catch (e) {
        console.warn('[App] Failed to read pendingNotification:', e);
      }
    };
    tryProcessPendingNotification();
    // Capacitor が action を遅れて配信するケースに備えて、複数回チェック
    const t1 = setTimeout(tryProcessPendingNotification, 500);
    const t2 = setTimeout(tryProcessPendingNotification, 1500);
    const t3 = setTimeout(tryProcessPendingNotification, 3000);

    // URLパラメータからの遷移（Web新規タブ／ネイティブ通知タップ起動時の互換）
    const params = new URLSearchParams(window.location.search);
    const notificationLink = params.get('notificationLink');
    const notificationOrgId = params.get('notificationOrgId');
    if (notificationLink) {
      handleNotificationFromOutside(notificationLink, notificationOrgId || undefined);
      const url = new URL(window.location.href);
      url.searchParams.delete('notificationLink');
      url.searchParams.delete('notificationOrgId');
      window.history.replaceState(null, '', url.toString());
    }

    return () => {
      navigator.serviceWorker?.removeEventListener('message', handleServiceWorkerMessage);
      window.removeEventListener('native-push-navigate', handleNativePushNavigate);
      clearTimeout(t1);
      clearTimeout(t2);
      clearTimeout(t3);
    };
  }, [handleNotificationFromOutside]);

  // LINE のトーク画面の上に開く予定の登録フォーム
  if (currentScreen === 'liffEvent') {
    return <LiffEventForm />;
  }

  if (loading) {
    return (
      <div
        data-app-shell="auth" className="flex items-center justify-center"
        style={{ backgroundColor: 'var(--t-bg, #F3F4F6)', minHeight: isIOSPWA ? `${viewportHeight}px` : '100vh' }}
      >
        <div className="text-center">
          <div className="inline-block animate-spin rounded-full h-12 w-12 border-b-2 border-indigo-600"></div>
          <p className="mt-4 text-gray-600">読み込み中...</p>
        </div>
      </div>
    );
  }

  // 日程調整（調整さん風）公開回答ページ。ログイン状態に関わらずリンクから表示する。
  if (currentScreen === 'scheduleResponse' && scheduleToken) {
    return (
      <ScheduleResponse
        token={scheduleToken}
        onExit={() => { window.location.href = window.location.pathname; }}
      />
    );
  }

  // アンケート（調整さん風）公開回答ページ。ログイン状態に関わらずリンクから表示する。
  if (currentScreen === 'surveyResponse' && surveyToken) {
    return (
      <SurveyResponse
        token={surveyToken}
        onExit={() => { window.location.href = window.location.pathname; }}
      />
    );
  }

  // ログイン前の画面（パスワード更新画面は一時セッション中でも表示）
  if (!userData || currentScreen === 'updatePassword') {
    return (
      <div
        data-app-shell="auth" className="flex items-center justify-center p-4"
        style={{ backgroundColor: 'var(--t-bg, #F3F4F6)', minHeight: isIOSPWA ? `${viewportHeight}px` : '100vh' }}
      >
        <div className="w-full max-w-md">
          {/* ロゴとタイトル */}
          <div className="text-center mb-8">
            <div className="inline-flex items-center justify-center mb-2">
              <img src={logoImage} alt="KENDAI WORKS Logo" className="h-20" />
            </div>
            <h1 className="text-gray-900 mb-2">KENDAI WORKS</h1>
            <p className="text-gray-600" style={{ fontSize: 14 }}>
              学生団体のためのスケジュール管理・メッセンジャー
            </p>
          </div>

          {/* 招待ランディング: 加入リンクを未ログインで開いたとき */}
          {currentScreen === 'inviteLanding' && (
            <InviteLanding
              organizationName={(() => {
                try {
                  const d = localStorage.getItem('pendingInviteData');
                  return d ? (JSON.parse(d).organizationName || 'この団体') : 'この団体';
                } catch { return 'この団体'; }
              })()}
              onLogin={() => setCurrentScreen('login')}
              onRegister={() => setCurrentScreen('register')}
            />
          )}

          {/* フォームの切り替え */}
          {currentScreen === 'login' && (
            <LoginForm
              onSwitchToRegister={() => { setPendingVerifyEmail(null); setCurrentScreen('register'); }}
              onSwitchToPasswordReset={() => setCurrentScreen('passwordReset')}
              onLogin={handleLogin}
              inviteLinkData={(() => {
                try {
                  const d = localStorage.getItem('pendingInviteData');
                  return d ? JSON.parse(d) : undefined;
                } catch { return undefined; }
              })()}
            />
          )}
          {currentScreen === 'register' && (
            <RegistrationForm
              onSwitchToLogin={() => { setPendingVerifyEmail(null); setCurrentScreen('login'); }}
              pendingVerifyEmail={pendingVerifyEmail}
              inviteLinkData={
                (() => {
                  const data = localStorage.getItem('pendingInviteData');
                  if (data) {
                    try { return JSON.parse(data); } catch { return undefined; }
                  }
                  return undefined;
                })()
              }
            />
          )}
          {currentScreen === 'passwordReset' && (
            <PasswordResetForm onSwitchToLogin={() => setCurrentScreen('login')} />
          )}
          {currentScreen === 'updatePassword' && (
            <UpdatePasswordForm onSwitchToLogin={() => {
              setRecoveryMode(false);
              setCurrentScreen('login');
            }} />
          )}

          {/* 機能紹介 */}
          {currentScreen === 'login' && (
            <div className="mt-8 grid grid-cols-3 gap-4">
              <div className="text-center">
                <div className="inline-flex items-center justify-center w-12 h-12 bg-white rounded-xl shadow-md mb-2">
                  <Calendar className="w-6 h-6 text-blue-500" />
                </div>
                <p className="text-gray-700">スケジュール管理</p>
              </div>
              <div className="text-center">
                <div className="inline-flex items-center justify-center w-12 h-12 bg-white rounded-xl shadow-md mb-2">
                  <Newspaper className="w-6 h-6 text-indigo-500" />
                </div>
                <p className="text-gray-700">ボード</p>
              </div>
              <div className="text-center">
                <div className="inline-flex items-center justify-center w-12 h-12 bg-white rounded-xl shadow-md mb-2">
                  <Users className="w-6 h-6 text-purple-500" />
                </div>
                <p className="text-gray-700">団体管理</p>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // 団体選択画面
  // (ログイン済みなのに表示する画面が決まらない状態 = 開く団体が無いダッシュボード等 でも
  //  真っ白にせず団体選択を出す。ダッシュボードは下で先に判定する)
  if (currentScreen === 'organizationSelector' || !(currentScreen === 'dashboard' && selectedOrganization)) {
    return (
      <>
        <OrganizationSelector
          userOrganizations={userData.organizations}
          onSelectOrganization={handleSelectOrganization}
          onOrganizationCreated={handleOrganizationCreated}
          onLogout={handleLogout}
          userName={userData.name}
        />
        {/* 初回ログインガイドモーダル */}
        {showFirstLoginGuide && (
          <FirstLoginGuideModal onClose={() => setShowFirstLoginGuide(false)} />
        )}
      </>
    );
  }

  // ダッシュボード画面
  if (currentScreen === 'dashboard' && selectedOrganization) {
    return (
      <>
        <Dashboard
          key={selectedOrganization.id}
          organizationName={selectedOrganization.name}
          organizationId={selectedOrganization.id}
          userName={userData.name}
          userId={userData.id}
          onBackToOrganizationSelector={handleBackToOrganizationSelector}
          organizations={userData.organizations}
          onSwitchOrganization={handleSwitchOrganization}
          onLogout={handleLogout}
          onPasswordReset={handlePasswordReset}
          onOrganizationJoined={handleOrganizationJoined}
          onLeftOrganization={handleOrganizationRemoved}
          onOrganizationRenamed={handleOrganizationRenamed}
          pendingNotificationLink={pendingNotificationLink}
          onClearPendingNotificationLink={() => setPendingNotificationLink(null)}
        />
        {/* 初回ログインガイドモーダル */}
        {showFirstLoginGuide && (
          <FirstLoginGuideModal onClose={() => setShowFirstLoginGuide(false)} />
        )}
      </>
    );
  }

  return null;
}

// 初回ログインガイドモーダル
// ネイティブアプリ判定
function isNativeApp(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as any;
  if (w.Capacitor) {
    const platform =
      (typeof w.Capacitor.getPlatform === 'function' && w.Capacitor.getPlatform()) ||
      w.Capacitor.platform;
    if (platform === 'android' || platform === 'ios') return true;
  }
  return /CapacitorWebView|KendaiWorksApp/i.test(navigator.userAgent || '');
}

function FirstLoginGuideModal({ onClose }: { onClose: () => void }) {
  const isNative = isNativeApp();
  const [notificationStatus, setNotificationStatus] = useState<'default' | 'granted' | 'denied' | 'unsupported'>('default');
  const [requestingPermission, setRequestingPermission] = useState(false);

  useEffect(() => {
    if (isNative) {
      // ネイティブアプリ: Capacitor PushNotifications プラグインで権限状態を取得
      (async () => {
        try {
          const { PushNotifications } = await import('@capacitor/push-notifications');
          const status = await PushNotifications.checkPermissions();
          if (status.receive === 'granted') setNotificationStatus('granted');
          else if (status.receive === 'denied') setNotificationStatus('denied');
          else setNotificationStatus('default');
        } catch {
          setNotificationStatus('unsupported');
        }
      })();
    } else {
      // ブラウザ: Web Notification API
      if (!('Notification' in window)) {
        setNotificationStatus('unsupported');
      } else {
        setNotificationStatus(Notification.permission as 'default' | 'granted' | 'denied');
      }
    }
  }, [isNative]);

  const requestNotificationPermission = async () => {
    setRequestingPermission(true);
    try {
      if (isNative) {
        // ネイティブアプリ: Capacitor PushNotifications で許可をリクエスト
        const { PushNotifications } = await import('@capacitor/push-notifications');
        const result = await PushNotifications.requestPermissions();
        if (result.receive === 'granted') {
          setNotificationStatus('granted');
          // 登録を開始（FCMトークン取得 → サーバー保存）
          await PushNotifications.register();
        } else {
          setNotificationStatus('denied');
        }
      } else {
        // ブラウザ
        if (!('Notification' in window)) {
          alert('このブラウザはプッシュ通知に対応していません');
          return;
        }
        const permission = await Notification.requestPermission();
        setNotificationStatus(permission as 'default' | 'granted' | 'denied');
        if (permission === 'granted') {
          new Notification('KENDAI WORKS', {
            body: '通知が有効になりました！',
            icon: '/icon-192.png',
          });
        }
      }
    } catch (error) {
      console.error('Notification permission error:', error);
    } finally {
      setRequestingPermission(false);
    }
  };

  // 「はじめる」を押せる条件:
  //  - ネイティブアプリ: 通知許可済 (granted) または非対応 (unsupported) のみ
  //    → スマホアプリではプッシュ通知が体験の核なので必須化
  //  - サイト版 (Web ブラウザ): 通知の状態に関わらず常に押せる
  //    → 通知未対応端末でもサイトを使い始められるようにする
  const canStart = isNative
    ? (notificationStatus === 'granted' || notificationStatus === 'unsupported')
    : true;
  const tile: React.CSSProperties = { width: 40, height: 40, borderRadius: '50%', background: 'var(--kw-p-soft)', color: 'var(--kw-p)', display: 'grid', placeItems: 'center', flex: 'none' };

  return (
    <div className="kw" style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent', display: 'grid', placeItems: 'center', padding: 20 }}>
      <div className="kw-scrim" />
      <div className="kw-dialog" role="dialog" aria-label="ようこそ" style={{ position: 'relative', width: '100%', maxWidth: 400, maxHeight: '90%', overflowY: 'auto', background: 'var(--kw-surface)', borderRadius: 28, padding: 24, display: 'flex', flexDirection: 'column', gap: 18 }}>
        <div>
          <h2 style={{ fontSize: 22, fontWeight: 700 }}>ようこそ！</h2>
          <p className="kw-sub" style={{ marginTop: 4 }}>KENDAI WORKSをご利用いただきありがとうございます</p>
        </div>

        {/* ホーム画面への追加（ブラウザのみ） */}
        {!isNative && (
          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
            <span style={tile}><Smartphone style={{ width: 20, height: 20 }} /></span>
            <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
              <b style={{ fontSize: 15 }}>ホーム画面に追加</b>
              <span className="kw-sub" style={{ lineHeight: 1.6 }}>
                Safari: 共有ボタン → 「ホーム画面に追加」<br />
                Chrome: メニュー → 「ホーム画面に追加」
              </span>
            </div>
          </div>
        )}

        {/* プッシュ通知 */}
        <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
          <span style={tile}><Bell style={{ width: 20, height: 20 }} /></span>
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start' }}>
            <b style={{ fontSize: 15 }}>プッシュ通知を有効にする</b>
            {notificationStatus === 'unsupported' ? (
              <span className="kw-sub" style={{ color: 'var(--kw-wait)' }}>
                {isNative
                  ? '通知機能の初期化に失敗しました。設定からアプリを再起動してください。'
                  : 'このブラウザはプッシュ通知に対応していません'}
              </span>
            ) : notificationStatus === 'granted' ? (
              <span className="kw-pill is-ok" style={{ gap: 4 }}><Check style={{ width: 14, height: 14 }} />通知が有効になっています</span>
            ) : (
              <>
                {notificationStatus === 'denied' && (
                  <span className="kw-sub" style={{ color: 'var(--kw-ng)', lineHeight: 1.6 }}>
                    {isNative
                      ? '通知がブロックされています。再度「通知を有効にする」を押すか、端末の「設定 → アプリ → KENDAI WORKS → 通知」から許可してください。'
                      : '通知がブロックされています。ブラウザの設定から許可するか、再度ボタンを押してください。'}
                  </span>
                )}
                <button className="kw-btn is-tonal is-sm" onClick={requestNotificationPermission} disabled={requestingPermission}>
                  {requestingPermission ? '確認中...' : '通知を有効にする'}
                </button>
              </>
            )}
          </div>
        </div>

        <button className={`kw-btn is-block ${canStart ? 'is-primary' : 'is-off'}`} onClick={onClose} disabled={!canStart}>はじめる</button>
        {!canStart && <span className="kw-sub" style={{ textAlign: 'center' }}>通知を有効にしてからはじめられます</span>}
      </div>
    </div>
  );
}
