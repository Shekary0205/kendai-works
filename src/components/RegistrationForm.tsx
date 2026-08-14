import React, { useState, useEffect } from 'react';
import { Mail, Lock, User, Users, Check, Key, Bell, Link, GraduationCap, Building2, IdCard, ShieldCheck } from 'lucide-react';
import { createClient } from '../utils/supabase/client';

// 高崎健康福祉大学の学校配布メールアドレスドメイン
const SCHOOL_EMAIL_DOMAIN = '@takasaki-u.ac.jp';

// テスト用バックドア: この学籍番号だけ @gmail.com を許可する (本番テスト用)
const TEST_BACKDOOR_STUDENT_ID = 'shekary02035';
const TEST_BACKDOOR_DOMAIN = '@gmail.com';

const resolveEmailDomain = (studentId: string): string => {
  return studentId === TEST_BACKDOOR_STUDENT_ID
    ? TEST_BACKDOOR_DOMAIN
    : SCHOOL_EMAIL_DOMAIN;
};
import { projectId, publicAnonKey } from '../utils/supabase/info';
import { isPushNotificationSupported, registerServiceWorker, requestNotificationPermission } from '../utils/pushNotification';
import { LegalDocumentModal, LegalDocType } from './LegalDocumentModal';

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

    if (!inviteLinkData && (!formData.inviteCode || formData.inviteCode.trim() === '')) {
      newErrors.inviteCode = '招待コードを入力してください';
    }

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
      // (テスト用バックドアの学籍番号の場合のみ @gmail.com を付ける)
      const fullEmail = `${studentId}${resolveEmailDomain(studentId)}`;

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
            inviteCode: formData.inviteCode.trim().toUpperCase(),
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
        setVerifyError('再送信に失敗しました: ' + error.message);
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
      <div>
        <div className="text-center mb-6">
          <h2 className="text-gray-900 mb-2">メール認証</h2>
          <p className="text-gray-600">確認コードを入力してください</p>
        </div>

        <div className="bg-white rounded-2xl shadow-xl p-8">
          <div className="flex flex-col items-center text-center mb-6">
            <div className="w-14 h-14 bg-blue-100 rounded-full flex items-center justify-center mb-4">
              <ShieldCheck className="w-7 h-7 text-blue-600" />
            </div>
            <p className="text-gray-700">
              <span className="font-medium text-gray-900 break-all">{pendingEmail}</span>
              <br />
              宛に確認コードを送信しました。メールに記載のコードを入力してください。
            </p>
          </div>

          <form onSubmit={handleVerify} className="space-y-4">
            <div>
              <label htmlFor="otp" className="block text-gray-700 mb-2">
                確認コード
              </label>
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
                className={`kw-code-input block w-full text-center py-3 border rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all ${
                  verifyError ? 'border-red-500' : 'border-gray-300'
                }`}
                style={{ fontSize: '28px', letterSpacing: '0.4em', fontWeight: 600 }}
                placeholder="--------"
                required
                autoFocus
              />
            </div>

            {verifyError && (
              <div className="bg-red-50 border border-red-200 rounded-lg p-4">
                <p className="text-red-800">{verifyError}</p>
              </div>
            )}
            {verifyInfo && (
              <div className="bg-green-50 border border-green-200 rounded-lg p-4">
                <p className="text-green-800">{verifyInfo}</p>
              </div>
            )}

            <button
              type="submit"
              disabled={verifying || code.length < 6}
              className="w-full bg-gradient-to-r from-blue-500 to-indigo-600 text-white py-3 rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {verifying ? '認証中...' : '認証してはじめる'}
            </button>
          </form>

          <div className="mt-6 text-center space-y-3">
            <button
              type="button"
              onClick={handleResend}
              disabled={resending || resendCooldown > 0}
              className="text-indigo-600 hover:text-indigo-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {resending
                ? '送信中...'
                : resendCooldown > 0
                ? `コードを再送信 (${resendCooldown}秒)`
                : 'コードを再送信'}
            </button>
            <p className="text-sm text-gray-500">
              メールが届かない場合は、迷惑メールフォルダもご確認ください。
            </p>
            <div>
              <button
                type="button"
                onClick={onSwitchToLogin}
                className="text-gray-500 hover:text-gray-700 transition-colors text-sm"
              >
                ログイン画面へ戻る
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div>
      {/* タイトル */}
      <div className="text-center mb-6">
        <h2 className="text-gray-900 mb-2">新規登録</h2>
        <p className="text-gray-600">
          アカウントを作成してチームと繋がりましょう
        </p>
      </div>

      {/* 登録カード */}
      <div className="bg-white rounded-2xl shadow-xl p-8">
        <form onSubmit={handleSubmit} className="space-y-4">
          {/* 名前入力 */}
          <div>
            <label htmlFor="name" className="block text-gray-700 mb-2">
              名前
            </label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <User className="h-5 w-5 text-gray-400" />
              </div>
              <input
                id="name"
                type="text"
                value={formData.name}
                onChange={(e) => handleChange('name', e.target.value)}
                className="block w-full pl-10 pr-3 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all"
                placeholder="山田太郎"
                required
              />
            </div>
          </div>

          {/* 学籍番号入力 (大学配布の @takasaki-u.ac.jp は自動付与) */}
          <div>
            <label htmlFor="studentId" className="block text-gray-700 mb-2">
              学籍番号
            </label>
            <div className="relative flex items-stretch">
              <div className="relative flex-1">
                <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                  <IdCard className="h-5 w-5 text-gray-400" />
                </div>
                <input
                  id="studentId"
                  type="text"
                  inputMode="text"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={formData.studentId}
                  onChange={(e) => handleChange('studentId', e.target.value.trim())}
                  className={`block w-full pl-10 pr-3 py-3 border rounded-l-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all ${
                    errors.studentId ? 'border-red-500' : 'border-gray-300'
                  }`}
                  placeholder="例: 2411035"
                  required
                />
              </div>
              <span className={`inline-flex items-center px-3 py-3 border border-l-0 text-sm rounded-r-lg select-none whitespace-nowrap ${
                resolveEmailDomain(formData.studentId.trim()) === TEST_BACKDOOR_DOMAIN
                  ? 'border-amber-300 bg-amber-50 text-amber-700'
                  : 'border-gray-300 bg-gray-50 text-gray-600'
              }`}>
                {resolveEmailDomain(formData.studentId.trim())}
              </span>
            </div>
            {errors.studentId && (
              <p className="mt-1 text-red-500">{errors.studentId}</p>
            )}
            {resolveEmailDomain(formData.studentId.trim()) === TEST_BACKDOOR_DOMAIN ? (
              <p className="mt-1 text-sm text-amber-700">
                テストモード: {TEST_BACKDOOR_DOMAIN} で登録されます
              </p>
            ) : (
              <p className="mt-1 text-sm text-gray-500">
                大学配布のメールアドレス (学籍番号{SCHOOL_EMAIL_DOMAIN}) として登録されます
              </p>
            )}
          </div>

          {/* 招待リンクモード: 団体名バナー / 通常モード: 招待コード入力 */}
          {inviteLinkData ? (
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-blue-100 rounded-full flex items-center justify-center flex-shrink-0">
                  <Link className="w-5 h-5 text-blue-600" />
                </div>
                <div>
                  <p className="text-sm text-blue-600 font-medium">招待リンクで参加</p>
                  <p className="text-blue-900 font-bold">{inviteLinkData.organizationName}</p>
                </div>
              </div>
            </div>
          ) : (
            <div>
              <label htmlFor="inviteCode" className="block text-gray-700 mb-2">
                招待コード
              </label>
              <div className="relative">
                <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                  <Key className="h-5 w-5 text-gray-400" />
                </div>
                <input
                  id="inviteCode"
                  type="text"
                  value={formData.inviteCode}
                  onChange={(e) => handleChange('inviteCode', e.target.value.toUpperCase())}
                  className={`block w-full pl-10 pr-3 py-3 border rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all ${
                    errors.inviteCode ? 'border-red-500' : 'border-gray-300'
                  }`}
                  placeholder="例: ABC12345"
                  maxLength={12}
                  required
                />
              </div>
              {errors.inviteCode && (
                <p className="mt-1 text-red-500">{errors.inviteCode}</p>
              )}
              <p className="mt-1 text-sm text-gray-500">
                管理者から提供された招待コードを入力してください
              </p>
            </div>
          )}

          {/* パスワード入力 */}
          <div>
            <label htmlFor="password" className="block text-gray-700 mb-2">
              パスワード
            </label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <Lock className="h-5 w-5 text-gray-400" />
              </div>
              <input
                id="password"
                type="password"
                value={formData.password}
                onChange={(e) => handleChange('password', e.target.value)}
                className={`block w-full pl-10 pr-3 py-3 border rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all ${
                  errors.password ? 'border-red-500' : 'border-gray-300'
                }`}
                placeholder="8文字以上"
                required
              />
            </div>
            {errors.password && (
              <p className="mt-1 text-red-500">{errors.password}</p>
            )}
          </div>

          {/* 学部 */}
          <div>
            <label htmlFor="faculty" className="block text-gray-700 mb-2">
              学部
            </label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <Building2 className="h-5 w-5 text-gray-400" />
              </div>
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
                className={`block w-full pl-10 pr-3 py-3 border rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all bg-white ${
                  errors.faculty ? 'border-red-500' : 'border-gray-300'
                }`}
                required
              >
                <option value="">選択してください</option>
                {FACULTIES.map((f) => (
                  <option key={f} value={f}>{f}</option>
                ))}
              </select>
            </div>
            {errors.faculty && (
              <p className="mt-1 text-red-500">{errors.faculty}</p>
            )}
          </div>

          {/* 学科 */}
          <div>
            <label htmlFor="department" className="block text-gray-700 mb-2">
              学科
            </label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <Building2 className="h-5 w-5 text-gray-400" />
              </div>
              <select
                id="department"
                value={formData.department}
                onChange={(e) => handleChange('department', e.target.value)}
                disabled={!formData.faculty}
                className={`block w-full pl-10 pr-3 py-3 border rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all bg-white disabled:bg-gray-100 disabled:text-gray-500 ${
                  errors.department ? 'border-red-500' : 'border-gray-300'
                }`}
                required
              >
                <option value="">選択してください</option>
                {formData.faculty && FACULTY_DEPARTMENTS[formData.faculty]?.map((d) => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </div>
            {errors.department && (
              <p className="mt-1 text-red-500">{errors.department}</p>
            )}
          </div>

          {/* 学年 */}
          <div>
            <label htmlFor="grade" className="block text-gray-700 mb-2">
              学年
            </label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <GraduationCap className="h-5 w-5 text-gray-400" />
              </div>
              <select
                id="grade"
                value={formData.grade}
                onChange={(e) => handleChange('grade', e.target.value)}
                className={`block w-full pl-10 pr-3 py-3 border rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all bg-white ${
                  errors.grade ? 'border-red-500' : 'border-gray-300'
                }`}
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
            </div>
            {errors.grade && (
              <p className="mt-1 text-red-500">{errors.grade}</p>
            )}
          </div>

          {/* パスワード確認入力 */}
          <div>
            <label htmlFor="confirmPassword" className="block text-gray-700 mb-2">
              パスワード（確認）
            </label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <Lock className="h-5 w-5 text-gray-400" />
              </div>
              <input
                id="confirmPassword"
                type="password"
                value={formData.confirmPassword}
                onChange={(e) => handleChange('confirmPassword', e.target.value)}
                className={`block w-full pl-10 pr-3 py-3 border rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all ${
                  errors.confirmPassword ? 'border-red-500' : 'border-gray-300'
                }`}
                placeholder="パスワードを再入力"
                required
              />
            </div>
            {errors.confirmPassword && (
              <p className="mt-1 text-red-500">{errors.confirmPassword}</p>
            )}
          </div>

          {/* エラーメッセージ */}
          {errors.submit && (
            <div className="bg-red-50 border border-red-200 rounded-lg p-4">
              <p className="text-red-800">{errors.submit}</p>
            </div>
          )}

          {/* プッシュ通知の設定 */}
          {pushSupported && (
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
              <div className="flex items-start">
                <div className="flex items-center h-6 mt-0.5">
                  <button
                    type="button"
                    onClick={() => setEnablePushNotification(!enablePushNotification)}
                    className={`w-5 h-5 rounded border-2 flex items-center justify-center transition-all ${
                      enablePushNotification
                        ? 'bg-blue-600 border-blue-600'
                        : 'border-gray-300 bg-white'
                    }`}
                  >
                    {enablePushNotification && <Check className="w-3 h-3 text-white" />}
                  </button>
                </div>
                <div className="ml-3 flex-1">
                  <div className="flex items-center gap-2">
                    <Bell className="w-4 h-4 text-blue-600" />
                    <label className="text-gray-900 font-medium">
                      プッシュ通知をオンにする
                    </label>
                  </div>
                  <p className="text-sm text-gray-600 mt-1">
                    メッセージやイベントの通知をリアルタイムで受け取れます。後から設定画面で変更できます。
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* 利用規約への同意 */}
          <div className="flex items-start">
            <div className="flex items-center h-6 mt-1">
              <button
                type="button"
                onClick={() => {
                  setAgreedToTerms(!agreedToTerms);
                  if (errors.terms) {
                    setErrors({ ...errors, terms: '' });
                  }
                }}
                className={`w-5 h-5 rounded border-2 flex items-center justify-center transition-all ${
                  agreedToTerms
                    ? 'bg-indigo-600 border-indigo-600'
                    : 'border-gray-300 bg-white'
                }`}
              >
                {agreedToTerms && <Check className="w-3 h-3 text-white" />}
              </button>
            </div>
            <div className="ml-3">
              <label className="text-gray-700">
                <button
                  type="button"
                  onClick={() => setOpenDoc('terms')}
                  className="text-indigo-600 hover:text-indigo-700 underline"
                >
                  利用規約
                </button>
                と
                <button
                  type="button"
                  onClick={() => setOpenDoc('privacy')}
                  className="text-indigo-600 hover:text-indigo-700 underline"
                >
                  プライバシーポリシー
                </button>
                に同意します
              </label>
              {errors.terms && (
                <p className="mt-1 text-red-500">{errors.terms}</p>
              )}
            </div>
          </div>

          {/* 登録ボタン */}
          <button
            type="submit"
            disabled={isLoading}
            className="w-full bg-gradient-to-r from-blue-500 to-indigo-600 text-white py-3 rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg disabled:opacity-50 disabled:cursor-not-allowed mt-6"
          >
            {isLoading ? '登録中...' : 'アカウントを作成'}
          </button>
        </form>

        {/* ログインリンク */}
        <div className="mt-6 text-center">
          <p className="text-gray-600">
            すでにアカウントをお持ちの方は{' '}
            <button
              onClick={onSwitchToLogin}
              className="text-indigo-600 hover:text-indigo-700 transition-colors"
            >
              ログイン
            </button>
          </p>
        </div>
      </div>

      {/* 利用規約・プライバシーポリシー モーダル */}
      {openDoc && (
        <LegalDocumentModal type={openDoc} onClose={() => setOpenDoc(null)} />
      )}
    </div>
  );
}