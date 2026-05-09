/**
 * Google Drive 連携 (その他機能)
 * - 管理者: 共有ドライブの「ルートフォルダ ID」を入力して連携設定
 * - 全メンバー: 連携状態とプロジェクトごとの Drive フォルダ一覧を確認
 *
 * 仕組み:
 * - Edge Function (GOOGLE_SERVICE_ACCOUNT_JSON 環境変数) で Drive API を呼ぶ
 * - サービスアカウントの client_email を共有ドライブに「コンテンツ管理者」で
 *   共有しておく必要がある (ガイダンスを画面内に表示)
 */
import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  HardDrive,
  ExternalLink,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Folder,
  Trash2,
  Settings as SettingsIcon,
  Info,
  Copy,
  Check,
} from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';

interface GoogleDriveSettingsProps {
  organizationId: string;
  organizationName: string;
  currentUserRole: 'admin' | 'member' | 'accountant';
  onBack: () => void;
}

interface DriveSettings {
  organization_id: string;
  root_folder_id: string;
  root_folder_name?: string;
  root_folder_url?: string;
}

interface ProjectFolder {
  id: string;
  title: string;
  status?: string;
  drive_folder_id: string;
  drive_folder_url: string | null;
  drive_folder_name: string | null;
}

export function GoogleDriveSettings({
  organizationId,
  organizationName,
  currentUserRole,
  onBack,
}: GoogleDriveSettingsProps) {
  const supabase = createClient();
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

  const [loading, setLoading] = useState(true);
  const [settings, setSettings] = useState<DriveSettings | null>(null);
  const [serviceAccountEmail, setServiceAccountEmail] = useState<string | null>(null);
  const [serviceAccountConfigured, setServiceAccountConfigured] = useState(false);
  const [folders, setFolders] = useState<ProjectFolder[]>([]);
  const [folderInput, setFolderInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const isAdmin = currentUserRole === 'admin';

  const loadAll = async () => {
    setLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const headers = { Authorization: `Bearer ${session.access_token}` };
      const [settingsRes, foldersRes] = await Promise.all([
        fetch(`${apiBase}/organizations/${organizationId}/drive-settings`, { headers }),
        fetch(`${apiBase}/organizations/${organizationId}/drive-folders`, { headers }),
      ]);
      const settingsJson = await settingsRes.json();
      const foldersJson = await foldersRes.json();
      if (settingsRes.ok) {
        setSettings(settingsJson.settings || null);
        setServiceAccountEmail(settingsJson.serviceAccountEmail || null);
        setServiceAccountConfigured(!!settingsJson.serviceAccountConfigured);
        if (settingsJson.settings?.root_folder_id) {
          setFolderInput(settingsJson.settings.root_folder_id);
        }
      }
      if (foldersRes.ok) {
        setFolders(foldersJson.folders || []);
      }
    } catch (e) {
      console.error('[Drive] load error:', e);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
    const onRefresh = () => loadAll();
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [organizationId]);

  // Drive URL からフォルダ ID を抽出する。
  // 受け付ける形:
  //   https://drive.google.com/drive/folders/1AbCdEf...
  //   https://drive.google.com/drive/u/0/folders/1AbCdEf...
  //   https://drive.google.com/drive/folders/1AbCdEf...?usp=sharing
  //   1AbCdEf... (ID をそのまま)
  const extractFolderId = (input: string): string => {
    const trimmed = input.trim();
    // URL の場合
    const m = trimmed.match(/\/folders\/([a-zA-Z0-9_-]+)/);
    if (m) return m[1];
    // open?id=... の場合
    const m2 = trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    if (m2) return m2[1];
    // ID 単体
    return trimmed.replace(/[^a-zA-Z0-9_-]/g, '');
  };

  const handleSave = async () => {
    setError(null);
    setSuccessMsg(null);
    const id = extractFolderId(folderInput);
    if (!id) {
      setError('フォルダ ID または Drive の URL を入力してください');
      return;
    }
    if (id !== folderInput.trim()) {
      // URL が貼られた場合は抽出した ID で入力欄も更新
      setFolderInput(id);
    }
    setSaving(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(`${apiBase}/organizations/${organizationId}/drive-settings`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ rootFolderId: id }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error || '設定の保存に失敗しました');
      } else {
        setSettings(json.settings);
        setSuccessMsg('Drive 連携を保存しました');
        setTimeout(() => setSuccessMsg(null), 3000);
      }
    } catch (e: any) {
      setError(e?.message || 'エラーが発生しました');
    } finally {
      setSaving(false);
    }
  };

  const handleDisconnect = async () => {
    if (!confirm('Drive 連携を解除します。Drive 上のフォルダ自体は削除されません。よろしいですか？')) return;
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      await fetch(`${apiBase}/organizations/${organizationId}/drive-settings`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      setSettings(null);
      setFolderInput('');
      setSuccessMsg('Drive 連携を解除しました');
      setTimeout(() => setSuccessMsg(null), 3000);
    } catch (e: any) {
      setError(e?.message || 'エラーが発生しました');
    }
  };

  const copyServiceAccountEmail = async () => {
    if (!serviceAccountEmail) return;
    try {
      await navigator.clipboard.writeText(serviceAccountEmail);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* ignore */ }
  };

  return (
    <div className="max-w-3xl mx-auto space-y-4 animate-view-enter">
      {/* ヘッダー */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <button
          onClick={onBack}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors text-sm"
        >
          <ArrowLeft className="w-4 h-4" />
          ホームに戻る
        </button>
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-blue-50 rounded-lg flex items-center justify-center border border-blue-200">
            <HardDrive className="w-5 h-5 text-blue-500" />
          </div>
          <div>
            <h2 className="text-gray-900 font-bold text-lg">Google Drive 連携</h2>
            <p className="text-gray-500 text-xs">{organizationName}</p>
          </div>
        </div>
      </div>

      {loading ? (
        <div className="bg-white rounded-2xl shadow-lg p-12 flex items-center justify-center">
          <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
        </div>
      ) : (
        <>
          {/* サービスアカウント未設定の警告 */}
          {!serviceAccountConfigured && (
            <div className="bg-amber-50 border-2 border-amber-200 rounded-2xl p-4 sm:p-5">
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
                <div className="flex-1 text-sm">
                  <p className="font-bold text-amber-900 mb-1">サービスアカウント未設定</p>
                  <p className="text-amber-800 mb-2">
                    Google Drive 連携を有効にするには、Edge Function に
                    <code className="px-1 py-0.5 mx-1 bg-amber-100 rounded text-xs">GOOGLE_SERVICE_ACCOUNT_JSON</code>
                    環境変数を設定する必要があります。
                  </p>
                  <ol className="text-amber-800 list-decimal pl-4 space-y-1 text-xs">
                    <li>Google Cloud Console でプロジェクトを作成し、Drive API を有効化</li>
                    <li>サービスアカウントを作成して JSON キーをダウンロード</li>
                    <li>Supabase ダッシュボード → Edge Functions → Secrets に <code>GOOGLE_SERVICE_ACCOUNT_JSON</code> として JSON 全体を貼り付け</li>
                    <li>共有ドライブのルートフォルダに、このサービスアカウントを「コンテンツ管理者」で共有</li>
                  </ol>
                </div>
              </div>
            </div>
          )}

          {/* 連携設定セクション */}
          <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
            <div className="flex items-center gap-2 mb-3">
              <SettingsIcon className="w-4 h-4 text-blue-500" />
              <h3 className="font-bold text-gray-900">連携設定</h3>
            </div>

            {settings ? (
              <div className="space-y-3">
                <div className="bg-blue-50 border border-blue-200 rounded-lg p-3">
                  <div className="flex items-center gap-2 mb-1">
                    <CheckCircle2 className="w-4 h-4 text-blue-600" />
                    <span className="text-sm font-bold text-blue-900">連携中</span>
                  </div>
                  <div className="text-sm text-blue-800 mb-2">
                    プロジェクトを作成すると、ここで指定したフォルダ内に自動でサブフォルダが作られます。
                  </div>
                  <div className="bg-white rounded-md p-2 border border-blue-100">
                    <p className="text-xs text-gray-500">ルートフォルダ</p>
                    <p className="text-sm font-medium text-gray-900 break-all">
                      {settings.root_folder_name || '(名称取得失敗)'}
                    </p>
                    <p className="text-[10px] text-gray-500 break-all mt-0.5">ID: {settings.root_folder_id}</p>
                    {settings.root_folder_url && (
                      <a
                        href={settings.root_folder_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs text-blue-600 hover:text-blue-800 mt-1"
                      >
                        <ExternalLink className="w-3 h-3" />
                        Drive で開く
                      </a>
                    )}
                  </div>
                </div>
                {isAdmin && (
                  <button
                    onClick={handleDisconnect}
                    className="text-sm text-red-600 hover:text-red-800 inline-flex items-center gap-1"
                  >
                    <Trash2 className="w-4 h-4" />
                    連携を解除
                  </button>
                )}
              </div>
            ) : (
              <div className="text-sm text-gray-600 mb-3">まだ連携されていません</div>
            )}

            {/* 管理者のみ編集可能 */}
            {isAdmin && (
              <div className={settings ? 'mt-4 pt-4 border-t border-gray-100' : ''}>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  ルートフォルダ ID または URL
                  <span className="ml-2 text-xs text-gray-400 font-normal">
                    (Drive のフォルダ画面の URL をそのまま貼り付け可)
                  </span>
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={folderInput}
                    onChange={(e) => setFolderInput(e.target.value)}
                    placeholder="https://drive.google.com/drive/folders/1AbCd... または ID 単体"
                    style={{ fontSize: '16px' }}
                    className="flex-1 px-3 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none text-sm"
                  />
                  <button
                    onClick={handleSave}
                    disabled={saving || !folderInput.trim()}
                    className="px-4 py-2 bg-blue-50 hover:bg-blue-100 text-blue-700 border-2 border-blue-300 rounded-lg font-bold text-sm disabled:opacity-50 flex items-center justify-center gap-1.5"
                  >
                    {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                    {settings ? '更新' : '連携する'}
                  </button>
                </div>
                {error && (
                  <p className="mt-2 text-sm text-red-600">{error}</p>
                )}
                {successMsg && (
                  <p className="mt-2 text-sm text-green-600">{successMsg}</p>
                )}

                {/* サービスアカウント情報 (共有先案内) */}
                {serviceAccountEmail && (
                  <div className="mt-4 p-3 bg-gray-50 border border-gray-200 rounded-lg">
                    <div className="flex items-start gap-2">
                      <Info className="w-4 h-4 text-gray-500 flex-shrink-0 mt-0.5" />
                      <div className="text-xs text-gray-700 flex-1 min-w-0">
                        <p className="font-bold mb-1">サービスアカウントを共有してください</p>
                        <p className="mb-2">
                          連携前に、共有ドライブで対象フォルダを下記のメールアドレスに「コンテンツ管理者」として共有してください:
                        </p>
                        <div className="flex items-center gap-2">
                          <code className="flex-1 min-w-0 px-2 py-1 bg-white border border-gray-200 rounded text-xs break-all">
                            {serviceAccountEmail}
                          </code>
                          <button
                            type="button"
                            onClick={copyServiceAccountEmail}
                            className="flex-shrink-0 p-1.5 text-gray-600 hover:bg-gray-100 rounded"
                            title="コピー"
                          >
                            {copied ? <Check className="w-4 h-4 text-green-600" /> : <Copy className="w-4 h-4" />}
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {!isAdmin && !settings && (
              <p className="text-xs text-gray-500 mt-2">
                連携の設定は団体の管理者のみが行えます。
              </p>
            )}
          </div>

          {/* プロジェクトフォルダ一覧 */}
          <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Folder className="w-4 h-4 text-blue-500" />
                <h3 className="font-bold text-gray-900">プロジェクトフォルダ</h3>
                <span className="text-xs text-gray-500">{folders.length}件</span>
              </div>
            </div>
            {folders.length === 0 ? (
              <p className="text-sm text-gray-500 py-4 text-center">
                まだ Drive フォルダが作成されたプロジェクトはありません
              </p>
            ) : (
              <ul className="divide-y divide-gray-100">
                {folders.map((f) => (
                  <li key={f.id} className="py-3 flex items-center gap-3">
                    <div className="w-9 h-9 bg-blue-50 rounded-lg flex items-center justify-center flex-shrink-0">
                      <Folder className="w-4 h-4 text-blue-500" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-bold text-gray-900 truncate">
                        {f.drive_folder_name || f.title}
                      </p>
                      <p className="text-xs text-gray-500 truncate">{f.title}</p>
                    </div>
                    {f.drive_folder_url ? (
                      <a
                        href={f.drive_folder_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex-shrink-0 inline-flex items-center gap-1 px-3 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 rounded-lg text-xs font-bold"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        開く
                      </a>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
}
