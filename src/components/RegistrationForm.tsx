import React, { useState, useEffect } from 'react';
import { Lock, User, Check, Key, Bell, Link, GraduationCap, Building2, IdCard, ShieldCheck, ChevronDown } from 'lucide-react';
import { createClient } from '../utils/supabase/client';

// 高崎健康福祉大学の学校配布メールアドレスドメイン
const SCHOOL_EMAIL_DOMAIN = '@takasaki-u.ac.jp';
import { projectId, publicAnonKey } from '../utils/supabase/info';
import { isPushNotificationSupported, registerServiceWorker, requestNotificationPermission } from '../utils/pushNotification';
import { LegalDocumentModal, LegalDocType } from './LegalDocumentModal';
import { authEmailErrorMessage } from '../utils/authEmailError';
import { isAlreadyRegisteredError } from '../utils/inviteLink';

// 学部 → 学科のマッピング (Settings.tsx と同期)
const FACULTY_DEPARTMENTS: { [key: string]: string[] } = {
  '健康福祉学部': ['医療情報学科', '社会福祉学科', '健康栄養学科'],
  '人間発達学部': ['子ども教育学科', '心理学科'],
  '農学部': ['生物生産学科'],
  '薬学部': ['薬学科'],
  '保健医療学部': ['看護学科', '理学療法学科'],
};
const FACULTIES = Object.keys(FACULTY_DEPARTMENTS);

interface RegistrationFormProps {
  onSwitchToLogin: () => void;
  // ログイン時にメール未確認だった場合、このメール宛の認証画面で開始する
  pendingVerifyEmail?: string | null;
  inviteLinkData?: {
    token: string;
    organizationId: string;
    organizationName: string;
  };
}

const ORGANIZATIONS = [
  '学友会執行部',
  '藤龍祭実行委員会',
  '体育祭実行委員会',
  '部長会',
  'KPAL',
];

const kwShell: React.CSSProperties = { background: 'transparent', overflow: 'visible', width: '100%', maxWidth: 480, margin: '0 auto' };
const kwIconBox: React.CSSProperties = { position: 'absolute', left: 16, top: 0, bottom: 0, display: 'flex', alignItems: 'center', pointerEvents: 'none', color: '#A3A9B5' };
const kwErrRing = (on: boolean): React.CSSProperties => (on ? { boxShadow: 'inset 0 0 0 2px var(--kw-ng)' } : {});

// ラベル + アイコン付きの入力枠 (children に input / select を渡す)
function AuthField({ id, label, icon, error, hint, children }: { id: string; label: string; icon: React.ReactNode; error?: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="kw-field">
      <label htmlFor={id}>{label}</label>
      <div style={{ position: 'relative' }}>
        <div style={kwIconBox}>{icon}</div>
        {children}
      </div>
      {error && <div className="kw-hint" style={{ color: 'var(--kw-ng)' }}>{error}</div>}
      {hint && !error && <div className="kw-hint">{hint}</div>}
    </div>
  );
}

export function RegistrationForm({ onSwitchToLogin, pendingVerifyEmail, inviteLinkData }: RegistrationFormProps) {
  const [formData, setFormData] = useState({
    name: '',
    studentId: '',  // 学籍番号 (この値に @takasaki-u.ac.jp を付けたものが email)
    password: '',
    confirmPassword: '',
    inviteCode: '',
    organizations: [] as string[],
    faculty: '',
    department: '',
    grade: '',
  });
  const [agreedToTerms, setAgreedToTerms] = useState(false);
  const [enablePushNotification, setEnablePushNotification] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pushSupported] = useState(() => isPushNotificationSupported());
  // 利用規約・プライバシーポリシーの表示
  const [openDoc, setOpenDoc] = useState<LegalDocType | null>(null);

  // メール認証（確認コード）用の状態
  const supabase = createClient();
  const [step, setStep] = useState<'form' | 'verify'>('form');
  const [pendingEmail, setPendingEmail] = useState('');
  const [code, setCode] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState('');
  const [verifyInfo, setVerifyInfo] = useState('');
  const [resending, setResending] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);

  // 再送信のクールダウン（秒）をカウントダウン
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const t = setTimeout(() => setResendCooldown((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [resendCooldown]);

  // ログイン時にメール未確認だった場合は、最初から認証画面を表示する
  useEffect(() => {
    if (pendingVerifyEmail) {
      setPendingEmail(pendingVerifyEmail);
      setStep('verify');
      setResendCooldown(60);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingVerifyEmail]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrors({});

    // バリデーション
    const newErrors: Record<string, string> = {};

    // 学籍番号の検証 (英数字、半角、3〜15文字程度)
    const studentId = formData.studentId.trim();
    if (!studentId) {
      newErrors.studentId = '学籍番号を入力してください';
    } else if (!/^[A-Za-z0-9_-]+$/.test(studentId)) {
      newErrors.studentId = '学籍番号は半角英数字で入力してください';
    } else if (studentId.length < 3 || studentId.length > 20) {
      newErrors.studentId = '学籍番号の桁数が正しくありません';
    }

    if (formData.password !== formData.confirmPassword) {
      newErrors.confirmPassword = 'パスワードが一致しません';
    }

    if (formData.password.length < 8) {
      newErrors.password = 'パスワードは8文字以上で入力してください';
    }

    // 招待コードは任意。空のまま登録すると、どの団体にも属さない状態で始まり、
    // 団体を選ぶ画面で新しい団体を作るか、あとから招待コードで参加できる。

    if (!formData.faculty) {
      newErrors.faculty = '学部を選択してください';
    }
    if (!formData.department) {
      newErrors.department = '学科を選択してください';
    }
    if (!formData.grade) {
      newErrors.grade = '学年を選択してください';
    }

    if (!agreedToTerms) {
      newErrors.terms = '利用規約に同意してください';
    }

    if (Object.keys(newErrors).length > 0) {
      setErrors(newErrors);
      return;
    }

    setIsLoading(true);
    
    try {
      // 招待リンクモードか通常モードかでAPI先を分岐
      const apiEndpoint = inviteLinkData
        ? `https://${projectId}.supabase.co/functions/v1/make-server-04680042/auth/signup-with-link`
        : `https://${projectId}.supabase.co/functions/v1/make-server-04680042/auth/signup`;

      // 学籍番号からフルメールアドレスを構築
      const fullEmail = `${studentId}${SCHOOL_EMAIL_DOMAIN}`;

      const requestBody = inviteLinkData
        ? {
            name: formData.name,
            email: fullEmail,
            studentId,
            password: formData.password,
            token: inviteLinkData.token,
            faculty: formData.faculty,
            department: formData.department,
            grade: formData.grade,
          }
        : {
            name: formData.name,
            email: fullEmail,
            studentId,
            password: formData.password,
            ...(formData.inviteCode.trim() ? { inviteCode: formData.inviteCode.trim().toUpperCase() } : {}),
            faculty: formData.faculty,
            department: formData.department,
            grade: formData.grade,
          };

      const response = await fetch(apiEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${publicAnonKey}`,
        },
        body: JSON.stringify(requestBody),
      });

      const result = await response.json();

      if (!response.ok) {
        if (isAlreadyRegisteredError(result.error)) {
          // 登録済みの学籍番号: 新規登録ではなくログインへ案内する (招待はそのまま引き継がれる)
          setErrors({
            submit: inviteLinkData
              ? 'この学籍番号はすでに登録されています。ログインすると、そのまま団体に参加できます。'
              : 'この学籍番号はすでに登録されています。ログインしてください。',
            alreadyRegistered: '1',
          });
          setIsLoading(false);
          return;
        }
        setErrors({ submit: result.error || '登録に失敗しました' });
        setIsLoading(false);
        return;
      }

      // 招待リンク関連のlocalStorageをクリア
      if (inviteLinkData) {
        localStorage.removeItem('pendingInviteToken');
        localStorage.removeItem('pendingInviteData');
      }

      // 確認コードをメールで送信し、メール認証ステップへ進む
      setPendingEmail(fullEmail);
      try {
        await supabase.auth.resend({ type: 'signup', email: fullEmail });
      } catch (sendErr) {
        // 送信に失敗しても認証画面へ進み、「コードを再送信」で再試行できるようにする
        console.error('Failed to send verification code:', sendErr);
      }
      setResendCooldown(60);
      setStep('verify');
      setIsLoading(false);
      return;

    } catch (error) {
      console.error('Registration error:', error);
      setErrors({ submit: '登録処理中にエラーが発生しました' });
    } finally {
      setIsLoading(false);
    }
  };

  // 確認コードを検証してメール認証を完了する
  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    setVerifyError('');
    setVerifyInfo('');
    const token = code.replace(/\s/g, '');
    if (!/^\d{6,8}$/.test(token)) {
      setVerifyError('メールに記載の確認コードを正しく入力してください');
      return;
    }
    setVerifying(true);
    try {
      const { data, error } = await supabase.auth.verifyOtp({
        email: pendingEmail,
        token,
        type: 'signup',
      });

      if (error) {
        const msg = (error.message || '').toLowerCase();
        if (msg.includes('expired')) {
          setVerifyError('確認コードの有効期限が切れています。「コードを再送信」してください。');
        } else {
          setVerifyError('確認コードが正しくありません。もう一度ご確認ください。');
        }
        setVerifying(false);
        return;
      }

      if (!data?.session) {
        setVerifyError('認証に失敗しました。お手数ですがもう一度お試しください。');
        setVerifying(false);
        return;
      }

      // 認証成功。プッシュ通知を希望していれば登録（任意・失敗しても続行）
      if (enablePushNotification && pushSupported) {
        try {
          await registerServiceWorker();
          await requestNotificationPermission();
        } catch (pushErr) {
          console.error('Push notification setup error:', pushErr);
        }
      }

      // セッションが確立されたので App 側の onAuthStateChange が
      // 自動でダッシュボードへ遷移する。verifying は true のまま維持。
    } catch (err) {
      console.error('Verify error:', err);
      setVerifyError('確認処理中にエラーが発生しました。通信環境をご確認ください。');
      setVerifying(false);
    }
  };

  // 確認コードを再送信する
  const handleResend = async () => {
    if (resending || resendCooldown > 0 || !pendingEmail) return;
    setResending(true);
    setVerifyError('');
    setVerifyInfo('');
    try {
      const { error } = await supabase.auth.resend({ type: 'signup', email: pendingEmail });
      if (error) {
        setVerifyError(authEmailErrorMessage(error, '確認コードの再送信'));
      } else {
        setVerifyInfo('確認コードを再送信しました。メールをご確認ください。');
        setResendCooldown(60);
      }
    } catch (err) {
      console.error('Resend error:', err);
      setVerifyError('再送信に失敗しました。通信環境をご確認ください。');
    } finally {
      setResending(false);
    }
  };

  const handleChange = (field: string, value: string) => {
    setFormData({ ...formData, [field]: value });
    // エラーをクリア
    if (errors[field]) {
      setErrors({ ...errors, [field]: '' });
    }
  };

  const toggleOrganization = (org: string) => {
    const newOrganizations = formData.organizations.includes(org)
      ? formData.organizations.filter(o => o !== org)
      : [...formData.organizations, org];
    
    setFormData({ ...formData, organizations: newOrganizations });
    
    // エラーをクリア
    if (errors.organizations) {
      setErrors({ ...errors, organizations: '' });
    }
  };

  // メール認証（確認コード入力）画面
  if (step === 'verify') {
    return (
      <div className="kw" style={kwShell}>
        <div className="kw-card">
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', gap: 8 }}>
            <div className="kw-ic is-p" style={{ width: 56, height: 56 }}>
              <ShieldCheck style={{ width: 28, height: 28 }} />
            </div>
            <h2 style={{ fontSize: 22, fontWeight: 700 }}>メール認証</h2>
            <p className="kw-sub" style={{ wordBreak: 'break-all' }}>{pendingEmail}</p>
            <p className="kw-sub">確認コードを入力してください</p>
          </div>

          <form onSubmit={handleVerify} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div className="kw-field">
              <label htmlFor="otp">確認コード</label>
              <input
                id="otp"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={8}
                value={code}
                onChange={(e) => {
                  setCode(e.target.value.replace(/[^0-9]/g, ''));
                  if (verifyError) setVerifyError('');
                }}
                className="kw-code-input kw-input"
                style={{ fontSize: 28, letterSpacing: '0.4em', fontWeight: 600, textAlign: 'center', height: 64, ...kwErrRing(!!verifyError) }}
                placeholder="--------"
                required
                autoFocus
              />
            </div>

            {verifyError && (
              <div className="kw-note" style={{ background: 'var(--kw-ng-soft)', color: 'var(--kw-ng)' }}>{verifyError}</div>
            )}
            {verifyInfo && (
              <div className="kw-note" style={{ background: 'var(--kw-ok-soft)', color: 'var(--kw-ok)' }}>{verifyInfo}</div>
            )}

            <button type="submit" disabled={verifying || code.length < 6} className="kw-btn is-primary is-block">
              {verifying ? '認証中...' : '認証してはじめる'}
            </button>
          </form>

          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
            <button
              type="button"
              onClick={handleResend}
              disabled={resending || resendCooldown > 0}
              className="kw-btn is-text"
            >
              {resending
                ? '送信中...'
                : resendCooldown > 0
                ? `コードを再送信 (${resendCooldown}秒)`
                : 'コードを再送信'}
            </button>
            <button type="button" onClick={onSwitchToLogin} className="kw-btn is-text is-sub">
              ログイン画面へ戻る
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="kw" style={kwShell}>
      <div className="kw-card">
        <h2 style={{ fontSize: 22, fontWeight: 700 }}>新規登録</h2>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* 名前入力 */}
          <AuthField id="name" label="名前" icon={<User style={{ width: 20, height: 20 }} />}>
            <input
              id="name"
              type="text"
              value={formData.name}
              onChange={(e) => handleChange('name', e.target.value)}
              className="kw-input"
              style={{ paddingLeft: 48 }}
              placeholder="山田太郎"
              required
            />
          </AuthField>

          {/* 学籍番号入力 (大学配布の @takasaki-u.ac.jp は自動付与) */}
          <div className="kw-field">
            <label htmlFor="studentId">学籍番号</label>
            <div style={{ position: 'relative' }}>
              <div style={kwIconBox}><IdCard style={{ width: 20, height: 20 }} /></div>
              <input
                id="studentId"
                type="text"
                inputMode="text"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={formData.studentId}
                onChange={(e) => handleChange('studentId', e.target.value.trim())}
                className="kw-input"
                style={{ paddingLeft: 48, paddingRight: SCHOOL_EMAIL_DOMAIN.length * 8 + 28, ...kwErrRing(!!errors.studentId) }}
                placeholder="例: 2400000"
                required
              />
              <span className="kw-sub" style={{ position: 'absolute', right: 16, top: 0, bottom: 0, display: 'flex', alignItems: 'center', pointerEvents: 'none', userSelect: 'none', whiteSpace: 'nowrap' }}>
                {SCHOOL_EMAIL_DOMAIN}
              </span>
            </div>
            {errors.studentId && (
              <div className="kw-hint" style={{ color: 'var(--kw-ng)' }}>{errors.studentId}</div>
            )}
            <div className="kw-hint">大学配布のメールアドレスとして登録されます</div>
          </div>

          {/* 招待リンクモード: 団体名バナー / 通常モード: 招待コード入力 */}
          {inviteLinkData ? (
            <div className="kw-note is-info">
              <Link />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12, fontWeight: 600 }}>招待リンクで参加</div>
                <div style={{ fontWeight: 700, wordBreak: 'break-word' }}>{inviteLinkData.organizationName}</div>
              </div>
            </div>
          ) : (
            <AuthField
              id="inviteCode"
              label="招待コード（任意）"
              icon={<Key style={{ width: 20, height: 20 }} />}
              error={errors.inviteCode}
              hint="団体を新しく作る場合は空のままで大丈夫です"
            >
              <input
                id="inviteCode"
                type="text"
                value={formData.inviteCode}
                onChange={(e) => handleChange('inviteCode', e.target.value.toUpperCase())}
                className="kw-input"
                style={{ paddingLeft: 48, ...kwErrRing(!!errors.inviteCode) }}
                placeholder="例: ABC12345"
                maxLength={12}
              />
            </AuthField>
          )}

          {/* パスワード管理に保存されるユーザー名 (学籍番号 + 大学ドメイン)。画面には出さない */}
          <input
            type="email"
            name="username"
            autoComplete="username"
            value={formData.studentId ? `${formData.studentId}${SCHOOL_EMAIL_DOMAIN}` : ''}
            readOnly
            tabIndex={-1}
            aria-hidden="true"
            style={{ display: 'none' }}
          />

          {/* パスワード入力 */}
          <AuthField id="password" label="パスワード" icon={<Lock style={{ width: 20, height: 20 }} />} error={errors.password}>
            <input
              id="password"
              name="new-password"
              type="password"
              autoComplete="new-password"
              value={formData.password}
              onChange={(e) => handleChange('password', e.target.value)}
              className="kw-input"
              style={{ paddingLeft: 48, ...kwErrRing(!!errors.password) }}
              placeholder="8文字以上"
              required
            />
          </AuthField>

          {/* 学部 */}
          <AuthField id="faculty" label="学部" icon={<Building2 style={{ width: 20, height: 20 }} />} error={errors.faculty}>
            <select
              id="faculty"
              value={formData.faculty}
              onChange={(e) => {
                const newFaculty = e.target.value;
                setFormData(prev => {
                  const next = {
                    ...prev,
                    faculty: newFaculty,
                    department: '', // 学部変更時は学科リセット
                    // 薬学部以外で5/6年が選択されていた場合はリセット
                    grade: (newFaculty !== '薬学部' && (prev.grade === '5' || prev.grade === '6'))
                      ? '' : prev.grade,
                  };
                  return next;
                });
                setErrors(prev => ({ ...prev, faculty: '', department: '' }));
              }}
              className="kw-input"
              style={{ paddingLeft: 48, paddingRight: 44, appearance: 'none', WebkitAppearance: 'none', ...kwErrRing(!!errors.faculty) }}
              required
            >
              <option value="">選択してください</option>
              {FACULTIES.map((f) => (
                <option key={f} value={f}>{f}</option>
              ))}
            </select>
            <div style={{ position: 'absolute', right: 16, top: 0, bottom: 0, display: 'flex', alignItems: 'center', pointerEvents: 'none', color: '#A3A9B5' }}><ChevronDown style={{ width: 20, height: 20 }} /></div>
          </AuthField>

          {/* 学科 */}
          <AuthField id="department" label="学科" icon={<Building2 style={{ width: 20, height: 20 }} />} error={errors.department}>
            <select
              id="department"
              value={formData.department}
              onChange={(e) => handleChange('department', e.target.value)}
              disabled={!formData.faculty}
              className="kw-input"
              style={{ paddingLeft: 48, paddingRight: 44, appearance: 'none', WebkitAppearance: 'none', ...kwErrRing(!!errors.department), opacity: formData.faculty ? 1 : 0.5 }}
              required
            >
              <option value="">選択してください</option>
              {formData.faculty && FACULTY_DEPARTMENTS[formData.faculty]?.map((d) => (
                <option key={d} value={d}>{d}</option>
              ))}
            </select>
            <div style={{ position: 'absolute', right: 16, top: 0, bottom: 0, display: 'flex', alignItems: 'center', pointerEvents: 'none', color: '#A3A9B5' }}><ChevronDown style={{ width: 20, height: 20 }} /></div>
          </AuthField>

          {/* 学年 */}
          <AuthField id="grade" label="学年" icon={<GraduationCap style={{ width: 20, height: 20 }} />} error={errors.grade}>
            <select
              id="grade"
              value={formData.grade}
              onChange={(e) => handleChange('grade', e.target.value)}
              className="kw-input"
              style={{ paddingLeft: 48, paddingRight: 44, appearance: 'none', WebkitAppearance: 'none', ...kwErrRing(!!errors.grade) }}
              required
            >
              <option value="">選択してください</option>
              <option value="1">1年</option>
              <option value="2">2年</option>
              <option value="3">3年</option>
              <option value="4">4年</option>
              {formData.faculty === '薬学部' && (
                <>
                  <option value="5">5年</option>
                  <option value="6">6年</option>
                </>
              )}
            </select>
            <div style={{ position: 'absolute', right: 16, top: 0, bottom: 0, display: 'flex', alignItems: 'center', pointerEvents: 'none', color: '#A3A9B5' }}><ChevronDown style={{ width: 20, height: 20 }} /></div>
          </AuthField>

          {/* パスワード確認入力 */}
          <AuthField id="confirmPassword" label="パスワード（確認）" icon={<Lock style={{ width: 20, height: 20 }} />} error={errors.confirmPassword}>
            <input
              id="confirmPassword"
              name="confirm-password"
              type="password"
              autoComplete="new-password"
              value={formData.confirmPassword}
              onChange={(e) => handleChange('confirmPassword', e.target.value)}
              className="kw-input"
              style={{ paddingLeft: 48, ...kwErrRing(!!errors.confirmPassword) }}
              placeholder="パスワードを再入力"
              required
            />
          </AuthField>

          {/* エラーメッセージ */}
          {errors.submit && (
            <div className="kw-note" style={{ background: 'var(--kw-ng-soft)', color: 'var(--kw-ng)' }}>{errors.submit}</div>
          )}
          {errors.alreadyRegistered && (
            <button type="button" onClick={onSwitchToLogin} className="kw-btn is-primary is-block">
              {inviteLinkData ? 'ログインして参加' : 'ログインする'}
            </button>
          )}

          {/* プッシュ通知の設定 */}
          {pushSupported && (
            <button
              type="button"
              onClick={() => setEnablePushNotification(!enablePushNotification)}
              className="kw-press"
              style={{ display: 'flex', alignItems: 'center', gap: 12, textAlign: 'left', width: '100%', padding: '14px 16px', borderRadius: 16, background: 'var(--kw-soft)' }}
              aria-pressed={enablePushNotification}
            >
              <span className={`kw-check${enablePushNotification ? ' is-on' : ''}`}>
                {enablePushNotification && <Check />}
              </span>
              <Bell style={{ width: 20, height: 20, color: 'var(--kw-p)' }} />
              <span style={{ fontWeight: 600 }}>プッシュ通知をオンにする</span>
            </button>
          )}

          {/* 利用規約への同意 */}
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <button
                type="button"
                onClick={() => {
                  setAgreedToTerms(!agreedToTerms);
                  if (errors.terms) {
                    setErrors({ ...errors, terms: '' });
                  }
                }}
                className={`kw-check${agreedToTerms ? ' is-on' : ''}`}
                aria-label="利用規約とプライバシーポリシーに同意する"
                aria-pressed={agreedToTerms}
              >
                {agreedToTerms && <Check />}
              </button>
              <div style={{ fontSize: 14, lineHeight: 1.8 }}>
                <button
                  type="button"
                  onClick={() => setOpenDoc('terms')}
                  style={{ color: 'var(--kw-p)', textDecoration: 'underline' }}
                >
                  利用規約
                </button>
                と
                <button
                  type="button"
                  onClick={() => setOpenDoc('privacy')}
                  style={{ color: 'var(--kw-p)', textDecoration: 'underline' }}
                >
                  プライバシーポリシー
                </button>
                に同意します
              </div>
            </div>
            {errors.terms && (
              <div className="kw-hint" style={{ color: 'var(--kw-ng)', marginTop: 6 }}>{errors.terms}</div>
            )}
          </div>

          {/* 登録ボタン */}
          <button type="submit" disabled={isLoading} className="kw-btn is-primary is-block">
            {isLoading ? '登録中...' : 'アカウントを作成'}
          </button>
        </form>

        {/* ログインリンク */}
        <div style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
          <span className="kw-sub">すでにアカウントをお持ちの方は</span>
          <button type="button" onClick={onSwitchToLogin} className="kw-btn is-text">
            ログイン
          </button>
        </div>
      </div>

      {/* 利用規約・プライバシーポリシー モーダル */}
      {openDoc && (
        <LegalDocumentModal type={openDoc} onClose={() => setOpenDoc(null)} />
      )}
    </div>
  );
}
