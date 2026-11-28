/**
 * Google Drive (団体の共有フォルダ)
 * - 管理者が登録した団体のフォルダの中を、メンバーがアプリ内で見る・探す・保存する・追加する
 * - スマホは 1 列 (ファイルを押すと全画面で中身)、PC は左に一覧・右に中身
 * - ピンは自分だけのもの。アクセス履歴は取らない
 *
 * 仕組み: Edge Function が全団体共通のサービスアカウントで Drive を読み書きする。
 * メンバー本人の Google アカウントに共有がなくても、アプリ内では見たり保存したりできる。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronLeft, ChevronRight, Search, X, Folder, FileText, FileSpreadsheet, Presentation, Image as ImageIcon,
  Film, Music, FileArchive, File as FileIcon, ClipboardList, Pin, PinOff, Upload, Download, ExternalLink,
  Settings as SettingsIcon, Loader2, Copy, Check, RefreshCw, Clock, HardDrive, ArrowDownUp, Share2,
} from 'lucide-react';
import { usePcLayout } from '../hooks/usePcLayout';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { PcPageHead, pcWide } from './PcPageHead';
import { ConfirmDialog } from './ConfirmDialog';
import { DriveViewer } from './DriveViewer';
import { PcMenuButton } from './PcMenuButton';
import { kwToast } from '../utils/kwToast';
import { canShareThisFile, needsFreshTap, saveFile, savedMessage, shareFile } from '../utils/saveFile';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import {
  DriveFile, DrivePin, DRIVE_FOLDER_MIME, driveApi, driveKind, driveViewMode, extractDriveFolderId,
  fetchDriveContent, formatDriveDate, formatDriveSize, openInGoogle, pinToFile, requestDriveNewFilesCheck,
  DRIVE_LIST_FRESH_MS, clearDriveCache, dropDriveListCache, getDriveListCache, prefetchDriveFolders, readDrivePath,
  readDriveSettingsCache, setDriveListCache, writeDrivePath, writeDriveSettingsCache,
} from '../utils/driveApi';

interface GoogleDriveSettingsProps {
  organizationId: string;
  organizationName: string;
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  onBack: () => void;
  /** ホームのピンや通知から開くときのファイル・フォルダの ID */
  initialItemId?: string | null;
  onInitialItemHandled?: () => void;
}

interface DriveSettingsState {
  root_folder_id: string;
  root_folder_name?: string;
  root_folder_url?: string;
}

/** 端末に覚えておく設定 (開いたときにすぐ一覧を出すため) */
interface CachedDriveSettings {
  settings: DriveSettingsState | null;
  serviceAccountConfigured: boolean;
  canUpload: boolean;
  inSharedDrive: boolean | null;
}

type Crumb = { id: string; name: string };
type Tab = 'files' | 'recent' | 'pins';
type Sort = 'name' | 'modified';

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const UPLOAD_CONCURRENCY = 3;
const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

// ===== 小さな部品 =====

function FileKindIcon({ file }: { file: DriveFile }) {
  const k = driveKind(file.mimeType, file.name);
  const map: Record<string, [React.ReactNode, string]> = {
    folder: [<Folder key="i" />, ' is-p'],
    doc: [<FileText key="i" />, ' is-p'],
    pdf: [<FileText key="i" />, ' is-ng'],
    sheet: [<FileSpreadsheet key="i" />, ' is-ok'],
    slide: [<Presentation key="i" />, ' is-wait'],
    image: [<ImageIcon key="i" />, ' is-plain'],
    video: [<Film key="i" />, ' is-plain'],
    audio: [<Music key="i" />, ' is-plain'],
    form: [<ClipboardList key="i" />, ' is-p'],
    archive: [<FileArchive key="i" />, ' is-plain'],
    text: [<FileText key="i" />, ' is-plain'],
    other: [<FileIcon key="i" />, ' is-plain'],
  };
  const [icon, cls] = map[k] || map.other;
  return <span className={`kw-ic${cls}`}>{icon}</span>;
}

const kindLabel = (f: DriveFile) => ({
  folder: 'フォルダ', doc: 'ドキュメント', pdf: 'PDF', sheet: 'スプレッドシート', slide: 'スライド', image: '画像',
  video: '動画', audio: '音声', form: 'Google フォーム', archive: '圧縮ファイル', text: 'テキスト', other: 'ファイル',
} as Record<string, string>)[driveKind(f.mimeType, f.name)] || 'ファイル';

/** 一覧の 1 行の下の文 (更新日・大きさ・誰が) */
function rowMeta(f: DriveFile, withFolder: boolean) {
  const parts: string[] = [];
  if (withFolder && f.folderName) parts.push(f.folderName);
  const d = formatDriveDate(f.modifiedTime);
  if (d) parts.push(d);
  if (f.mimeType !== DRIVE_FOLDER_MIME) {
    const s = formatDriveSize(f.size);
    if (s) parts.push(s);
  }
  const who = f.uploadedBy ? `${f.uploadedBy}さんが追加` : f.modifiedBy && !/gserviceaccount|サービス/i.test(f.modifiedBy) ? f.modifiedBy : '';
  if (who) parts.push(who);
  return parts.join(' ・ ');
}

function DriveRow({ file, selected, pinned, withFolder, onOpen, trailing }: {
  file: DriveFile;
  selected?: boolean;
  pinned?: boolean;
  withFolder?: boolean;
  onOpen: () => void;
  trailing?: React.ReactNode;
}) {
  const isFolder = file.mimeType === DRIVE_FOLDER_MIME;
  return (
    <div
      role="button"
      tabIndex={0}
      className="kw-row"
      aria-current={selected ? 'true' : undefined}
      style={{ cursor: 'pointer', background: selected ? 'var(--kw-p-soft)' : undefined }}
      onClick={onOpen}
      onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); onOpen(); } }}
    >
      <FileKindIcon file={file} />
      <div className="kw-row-main">
        <b className="kw-ellip" title={file.name}>{file.name}</b>
        <span className="kw-ellip">{rowMeta(file, !!withFolder) || kindLabel(file)}</span>
      </div>
      {pinned && <Pin className="kw-drive-pinmark" aria-label="ピン留め中" />}
      {trailing}
      {isFolder && !trailing && <ChevronRight className="kw-chev" />}
    </div>
  );
}

function EmptyCard({ icon, title, sub, children }: { icon: React.ReactNode; title: string; sub?: string; children?: React.ReactNode }) {
  return (
    <div className="kw-card kw-swap" style={{ alignItems: 'center', textAlign: 'center', padding: '36px 20px', gap: 10 }}>
      <span className="kw-ic">{icon}</span>
      <b>{title}</b>
      {sub && <span className="kw-sub" style={{ whiteSpace: 'pre-wrap' }}>{sub}</span>}
      {children}
    </div>
  );
}

function LoadingCard() {
  return (
    <div className="kw-card" style={{ alignItems: 'center', padding: 32 }}>
      <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
    </div>
  );
}

// ===== ファイルの中身 (スマホは全画面、PC は右側) =====

function FileDetail({ organizationId, file, pinned, onTogglePin, isPc, onClose, closing }: {
  organizationId: string;
  file: DriveFile;
  pinned: boolean;
  onTogglePin: () => void;
  isPc: boolean;
  onClose: () => void;
  closing?: boolean;
}) {
  const [saving, setSaving] = useState(false);
  const [sharing, setSharing] = useState(false);
  const mode = driveViewMode(file);
  const canSave = mode !== 'google';
  // 共有シートが無い環境でも出し、押したときに「保存してから送って」と案内する
  const canShare = canSave;
  const canOpenGoogle = !!file.webViewLink;

  const save = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const { blob, name } = await fetchDriveContent(organizationId, file.id, 'download', undefined, file.name);
      // 読み込みに時間がかかると、Android の Chrome やホーム画面のアプリ(PWA)は「押した直後」と
      // みなさずダウンロードを黙って止めることがある。そのときはもう一度押してもらう (2回目は手元の中身ですぐ保存)
      if (needsFreshTap()) {
        kwToast('準備ができました。もう一度「保存」を押してください', 'info', 4000);
        return;
      }
      const r = await saveFile(blob, name);
      const msg = savedMessage(r) || (r.kind === 'saved' ? `「${name}」をダウンロードしました` : '');
      if (msg) kwToast(msg, 'info', 3200);
    } catch (e: any) {
      kwToast(e?.message || '保存に失敗しました', 'error');
    } finally {
      setSaving(false);
    }
  };

  // ファイルそのものを共有シートで送る (LINE など、アプリに登録していない人にも渡せる)
  const share = async () => {
    if (sharing) return;
    setSharing(true);
    try {
      let { blob, name, type } = await fetchDriveContent(organizationId, file.id, 'download', undefined, file.name);
      // Android の Chrome などは Word・Excel 形式を受け付けない。Google ドキュメント類は PDF なら送れる
      if (!canShareThisFile(blob, name, type) && mode === 'pdf' && type !== 'application/pdf') {
        const v = await fetchDriveContent(organizationId, file.id, 'view', undefined, file.name);
        if (v.type === 'application/pdf') {
          blob = v.blob; type = v.type;
          name = /\.pdf$/i.test(v.name) ? v.name : `${name.replace(/\.[^.]+$/, '')}.pdf`;
        }
      }
      const r = await shareFile(blob, name, type);
      if (r === 'unsupported') kwToast('この端末では共有できません。「保存」してから送ってください', 'error', 4000);
      else if (r === 'retry') kwToast('準備ができました。もう一度「共有」を押してください', 'info', 4000);
    } catch (e: any) {
      kwToast(e?.message || '共有に失敗しました', 'error');
    } finally {
      setSharing(false);
    }
  };

  const info: [string, string][] = [
    ['種類', kindLabel(file)],
    ...(formatDriveSize(file.size) ? [['大きさ', formatDriveSize(file.size)] as [string, string]] : []),
    ...(file.folderName ? [['場所', file.folderName] as [string, string]] : []),
    ...(file.modifiedTime ? [['更新', `${formatDriveDate(file.modifiedTime)}${file.modifiedBy && !/gserviceaccount/i.test(file.modifiedBy) ? `(${file.modifiedBy})` : ''}`] as [string, string]] : []),
    ...(file.uploadedBy ? [['追加した人', `${file.uploadedBy}(アプリから追加)`] as [string, string]] : []),
  ];

  const saveBtn = canSave && (
    <button type="button" className="kw-btn is-primary is-sm" disabled={saving} onClick={save}>
      {saving ? <Loader2 className="animate-spin" /> : <Download />}保存
    </button>
  );
  const shareBtn = canShare && (
    <button type="button" className="kw-btn is-secondary is-sm" style={{ background: 'var(--kw-surface)' }} disabled={sharing} onClick={share}>
      {sharing ? <Loader2 className="animate-spin" /> : <Share2 />}共有
    </button>
  );
  const actions = (
    <>
      {saveBtn}
      {shareBtn}
      {canOpenGoogle && (
        <button type="button" className="kw-btn is-secondary is-sm" style={{ background: 'var(--kw-surface)' }} onClick={() => openInGoogle(file)}>
          <ExternalLink />Google で開く
        </button>
      )}
      <button type="button" className="kw-btn is-text is-sm" onClick={onTogglePin}>
        {pinned ? <PinOff /> : <Pin />}{pinned ? 'ピンを外す' : 'ピン留め'}
      </button>
    </>
  );
  // PC の右側の上は幅が限られるので、保存・共有のほかは「メニュー」にまとめる
  const pcActions = (
    <>
      {saveBtn}
      {shareBtn}
      <PcMenuButton
        label="メニュー"
        className="kw-btn is-secondary is-sm"
        style={{ background: 'var(--kw-surface)' }}
        items={[
          ...(canOpenGoogle ? [{ label: 'Google で開く', icon: <ExternalLink />, onSelect: () => openInGoogle(file) }] : []),
          { label: pinned ? 'ピンを外す' : 'ピン留め', icon: pinned ? <PinOff /> : <Pin />, onSelect: onTogglePin },
        ]}
      />
    </>
  );

  const body = (
    <main className="kw-body" style={{ gap: 16, ...(isPc ? { overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0 } : {}) }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <h2 style={{ fontSize: isPc ? 22 : 19, fontWeight: 700, lineHeight: 1.4, overflowWrap: 'anywhere' }}>{file.name}</h2>
        <span className="kw-sub">{info.map(([k, v]) => `${k}: ${v}`).join(' ・ ')}</span>
      </div>
      {!isPc && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>{actions}</div>}
      <div className="kw-card kw-drive-view">
        <DriveViewer organizationId={organizationId} file={file} />
      </div>
    </main>
  );

  if (isPc) {
    return (
      <div className={`kw pc-pane${closing ? ' is-closing' : ''}`} key={file.id}>
        <div className="pc-pane-head">
          <button type="button" className="pc-acc-back" style={{ margin: 0 }} onClick={onClose}><X />閉じる</button>
          <span style={{ flex: 1 }} />
          {pcActions}
        </div>
        {body}
      </div>
    );
  }
  return (
    <div
      className={`kw kw-full kw-enter${closing ? ' is-closing' : ''}`}
      style={{ position: 'fixed', inset: 0, zIndex: 50, overflowX: 'hidden', overflowY: 'auto', overscrollBehavior: 'contain', paddingTop: 'env(safe-area-inset-top, 0px)' }}
    >
      <div style={{ width: '100%', maxWidth: 720, margin: '0 auto', minHeight: '100%', display: 'flex', flexDirection: 'column' }}>
        <header className="kw-top is-sub">
          <button className="kw-icon-btn" aria-label="戻る" onClick={onClose}><ChevronLeft /></button>
          <h1 className="kw-ellip">{kindLabel(file)}</h1>
          <span className="kw-top-space" />
        </header>
        {body}
      </div>
    </div>
  );
}

// ===== 連携の設定 (管理者) =====

function DriveSettingsWindow({ organizationId, settings, serviceAccountEmail, serviceAccountConfigured, inSharedDrive, onSaved, onDisconnected, onClose }: {
  organizationId: string;
  settings: DriveSettingsState | null;
  serviceAccountEmail: string | null;
  serviceAccountConfigured: boolean;
  inSharedDrive: boolean | null;
  onSaved: (s: DriveSettingsState, inSharedDrive: boolean) => void;
  onDisconnected: () => void;
  onClose: () => void;
}) {
  const isPc = usePcLayout();
  const [input, setInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [confirmChange, setConfirmChange] = useState(false);
  const modal = useAnimatedModal(true, onClose);

  const doSave = async () => {
    const id = extractDriveFolderId(input);
    if (!id) { setError('フォルダの URL か ID を入力してください'); return; }
    setSaving(true);
    setError(null);
    try {
      const json = await driveApi(organizationId, '/drive-settings', { method: 'POST', body: JSON.stringify({ rootFolderId: id }) });
      onSaved(json.settings, !!json.inSharedDrive);
      kwToast(settings ? '連携先を変更しました' : 'Drive と連携しました');
      modal.requestClose();
    } catch (e: any) {
      setError(e?.message || '保存に失敗しました');
    } finally {
      setSaving(false);
    }
  };
  const save = () => {
    if (settings && extractDriveFolderId(input) !== settings.root_folder_id) { setConfirmChange(true); return; }
    doSave();
  };
  const disconnect = async () => {
    setConfirmDisconnect(false);
    try {
      await driveApi(organizationId, '/drive-settings', { method: 'DELETE' });
      kwToast('Drive との連携を解除しました');
      onDisconnected();
      modal.requestClose();
    } catch (e: any) {
      kwToast(e?.message || '解除に失敗しました', 'error');
    }
  };
  const copy = async () => {
    if (!serviceAccountEmail) return;
    try { await navigator.clipboard.writeText(serviceAccountEmail); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* ignore */ }
  };

  if (!modal.render) return null;
  return createPortal(
    <div
      className={`kw kw-full kw-enter${modal.closing ? ' is-closing' : ''}`}
      style={{ position: 'fixed', inset: 0, zIndex: 60, overflowX: 'hidden', overflowY: 'auto', overscrollBehavior: 'contain', paddingTop: 'env(safe-area-inset-top, 0px)' }}
    >
      <div style={{ width: '100%', maxWidth: 672, margin: '0 auto', minHeight: '100%', display: 'flex', flexDirection: 'column' }}>
        {isPc ? (
          <div style={{ padding: '18px 16px 0' }}>
            <PcPageHead title="Drive 連携の設定" backLabel="閉じる" onBack={modal.requestClose} />
          </div>
        ) : (
          <header className="kw-top is-sub">
            <button className="kw-icon-btn" aria-label="閉じる" onClick={modal.requestClose}><X /></button>
            <h1>連携の設定</h1>
            <span className="kw-top-space" />
          </header>
        )}
        <main className="kw-body" style={{ gap: 20 }}>
          {settings && (
            <section className="kw-sec">
              <div className="kw-label">いま連携しているフォルダ</div>
              <div className="kw-group">
                <div className="kw-row">
                  <span className="kw-ic is-p"><Folder /></span>
                  <div className="kw-row-main">
                    <b className="kw-ellip">{settings.root_folder_name || 'フォルダ'}</b>
                    <span>{inSharedDrive === false ? 'マイドライブのフォルダです(アプリからは追加できません)' : '共有ドライブのフォルダです'}</span>
                  </div>
                </div>
              </div>
            </section>
          )}

          {!serviceAccountConfigured ? (
            <div className="kw-card"><b>連携の準備ができていません</b><span className="kw-sub">サーバーに Google のサービスアカウントが設定されていません。開発の担当者に連絡してください。</span></div>
          ) : (
            <section className="kw-sec">
              <div className="kw-label">{settings ? '連携先を変える' : '連携のしかた'}</div>
              <div className="kw-card" style={{ gap: 14 }}>
                <ol className="kw-drive-steps">
                  <li>Google Drive の<b>共有ドライブ</b>の中に、団体で使うフォルダを用意します(マイドライブのフォルダだと、アプリからファイルを追加できません)。</li>
                  <li>
                    そのフォルダを、次のメールアドレスに<b>「投稿者」</b>で共有します。
                    {serviceAccountEmail && (
                      <span className="kw-drive-email">
                        <code>{serviceAccountEmail}</code>
                        <button type="button" className="kw-btn is-secondary is-sm" onClick={copy}>{copied ? <Check /> : <Copy />}{copied ? 'コピーしました' : 'コピー'}</button>
                      </span>
                    )}
                  </li>
                  <li>フォルダを開いたときのアドレス(URL)を下に貼り付けて、{settings ? '「変更する」' : '「連携する」'}を押します。</li>
                </ol>
                <label className="kw-field">
                  <span className="kw-label" style={{ padding: 0 }}>フォルダの URL</span>
                  <input
                    className="kw-input"
                    style={{ background: 'var(--kw-fill)' }}
                    type="text"
                    inputMode="url"
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    placeholder="https://drive.google.com/drive/folders/…"
                  />
                </label>
                {error && <p className="kw-drive-error">{error}</p>}
                <button type="button" className="kw-btn is-primary is-block" disabled={saving || !input.trim()} onClick={save}>
                  {saving && <Loader2 className="animate-spin" />}{settings ? '変更する' : '連携する'}
                </button>
              </div>
            </section>
          )}

          {settings && (
            <section className="kw-sec">
              <div className="kw-label">連携をやめる</div>
              <div className="kw-card" style={{ gap: 12 }}>
                <span className="kw-sub">Drive のフォルダとファイルは消えません。メンバーのピンは消えます。やめたあとは、Drive 側でも上のメールアドレスの共有を外してください。</span>
                <button type="button" className="kw-btn is-danger is-block" onClick={() => setConfirmDisconnect(true)}>連携を解除</button>
              </div>
            </section>
          )}
        </main>
      </div>
      <ConfirmDialog
        isOpen={confirmDisconnect}
        title="Drive との連携を解除しますか"
        message="Drive のフォルダとファイルは消えません。メンバーがアプリで付けたピンは消えます。"
        confirmText="解除する"
        danger
        onConfirm={disconnect}
        onCancel={() => setConfirmDisconnect(false)}
      />
      <ConfirmDialog
        isOpen={confirmChange}
        title="連携するフォルダを変えますか"
        message="メンバーがアプリで付けたピンは消えます。前のフォルダのファイルはアプリから見られなくなります。"
        confirmText="変更する"
        onConfirm={() => { setConfirmChange(false); doSave(); }}
        onCancel={() => setConfirmChange(false)}
      />
    </div>,
    document.body,
  );
}

// ===== 画面本体 =====

export function GoogleDriveSettings({
  organizationId,
  organizationName,
  currentUserRole,
  onBack,
  initialItemId,
  onInitialItemHandled,
}: GoogleDriveSettingsProps) {
  const isPc = usePcLayout();
  const isAdmin = currentUserRole === 'admin';
  // 前に開いたときの設定があれば、それで一覧まですぐ出す (設定は裏で確かめ直す)
  const [cachedSettings] = useState(() => readDriveSettingsCache<CachedDriveSettings>(organizationId));
  // ホームのピン・通知から開くときの、行き先までの道すじ (覚えていればルートを経由せずにすぐ出す)
  const [initialPath] = useState(() => (initialItemId ? readDrivePath(organizationId, initialItemId) : null));

  // 設定
  const [loading, setLoading] = useState(!cachedSettings);
  const [settings, setSettings] = useState<DriveSettingsState | null>(cachedSettings?.settings || null);
  const [saConfigured, setSaConfigured] = useState(cachedSettings ? cachedSettings.serviceAccountConfigured : true);
  const [saEmail, setSaEmail] = useState<string | null>(null);
  const [canUpload, setCanUpload] = useState(cachedSettings ? cachedSettings.canUpload : true);
  const [inSharedDrive, setInSharedDrive] = useState<boolean | null>(cachedSettings ? cachedSettings.inSharedDrive : null);
  const [showSettings, setShowSettings] = useState(false);

  // 表示
  // 戻る・進むで Drive の画面に着いて作り直されたときは、その履歴の画面から始める
  const [restoredView] = useState(() => {
    if (initialItemId) return null;
    try {
      const v = (window.history.state || {}).kwDriveView;
      const root = cachedSettings?.settings?.root_folder_id;
      return v && root && Array.isArray(v.crumbs) && v.crumbs[0]?.id === root ? v as { crumbs: Crumb[]; tab: Tab; search: string } : null;
    } catch { return null; }
  });
  const [crumbs, setCrumbs] = useState<Crumb[]>(() => {
    if (initialPath) return initialPath;
    if (restoredView) return restoredView.crumbs;
    const root = cachedSettings?.settings;
    return root?.root_folder_id ? [{ id: root.root_folder_id, name: root.root_folder_name || 'ルート' }] : [];
  });
  const [tab, setTab] = useState<Tab>(() => (restoredView?.tab === 'recent' || restoredView?.tab === 'pins' ? restoredView.tab : 'files'));
  // ピン・通知の行き先が分からないうちは、ルートの一覧を出さずに待つ (出してから切り替わると落ち着かないため)
  const [opening, setOpening] = useState(!!initialItemId && !initialPath);
  const [sort, setSort] = useState<Sort>('name');
  const [items, setItems] = useState<DriveFile[]>([]);
  const [nextToken, setNextToken] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [moreLoading, setMoreLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const navToken = useRef(0);

  // 検索
  const [searchInput, setSearchInput] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [searchResults, setSearchResults] = useState<DriveFile[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  // 最近
  const [recent, setRecent] = useState<DriveFile[] | null>(null);
  const [recentLoading, setRecentLoading] = useState(false);
  const [recentError, setRecentError] = useState<string | null>(null);

  // ピン (自分の)
  const [pins, setPins] = useState<DrivePin[]>([]);
  const pinnedIds = useMemo(() => new Set(pins.map(p => p.drive_file_id)), [pins]);

  // 開いているファイル
  const [selected, setSelected] = useState<DriveFile | null>(null);
  const [closingDetail, setClosingDetail] = useState(false);

  // 追加
  const [uploading, setUploading] = useState<{ done: number; total: number; percent: number } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const currentFolder = crumbs.length > 0 ? crumbs[crumbs.length - 1] : null;
  const depth = crumbs.length;

  // ---- 読み込み ----
  // 中のフォルダを先読みしておく (押したときに通信を待たずに出すため)
  const prefetchChildren = useCallback((files: DriveFile[], s: Sort) => {
    const ids = files.filter(f => f.mimeType === DRIVE_FOLDER_MIME).map(f => f.id);
    if (ids.length > 0) prefetchDriveFolders(organizationId, ids, s);
  }, [organizationId]);

  const loadFolder = useCallback(async (folderId: string, s: Sort, opts: { force?: boolean } = {}) => {
    const my = ++navToken.current;
    const cached = opts.force ? null : getDriveListCache(organizationId, folderId, s);
    if (cached) { setItems(cached.files); setNextToken(cached.next); setListLoading(false); }
    else { setItems([]); setNextToken(null); setListLoading(true); }
    setListError(null);
    // 読んだばかり (先読みを含む) なら取り直さない
    if (cached && Date.now() - cached.at < DRIVE_LIST_FRESH_MS) {
      prefetchChildren(cached.files, s);
      return;
    }
    try {
      const json = await driveApi(organizationId, `/drive-list?${new URLSearchParams({ folderId, sort: s })}`);
      const files = (json.files || []) as DriveFile[];
      setDriveListCache(organizationId, folderId, s, files, json.nextPageToken || null);
      if (my !== navToken.current) return;
      setItems(files);
      setNextToken(json.nextPageToken || null);
      prefetchChildren(files, s);
    } catch (e: any) {
      if (my !== navToken.current) return;
      if (!cached) { setListError(e?.message || 'ファイル一覧の取得に失敗しました'); setItems([]); }
    } finally {
      if (my === navToken.current) setListLoading(false);
    }
  }, [organizationId, prefetchChildren]);

  const loadMore = async () => {
    if (!currentFolder || !nextToken || moreLoading) return;
    const my = navToken.current;
    setMoreLoading(true);
    try {
      const json = await driveApi(organizationId, `/drive-list?${new URLSearchParams({ folderId: currentFolder.id, sort, pageToken: nextToken })}`);
      if (my !== navToken.current) return;
      const merged = [...items, ...((json.files || []) as DriveFile[])];
      setDriveListCache(organizationId, currentFolder.id, sort, merged, json.nextPageToken || null);
      setItems(merged);
      setNextToken(json.nextPageToken || null);
    } catch (e: any) {
      kwToast(e?.message || '続きを読み込めませんでした', 'error');
    } finally {
      setMoreLoading(false);
    }
  };

  const loadPins = useCallback(async () => {
    try {
      const json = await driveApi(organizationId, '/drive-pins');
      setPins(json.pins || []);
    } catch { /* ピンが出ないだけ */ }
  }, [organizationId]);

  const loadRecent = useCallback(async () => {
    setRecentLoading(true);
    setRecentError(null);
    try {
      const json = await driveApi(organizationId, '/drive-recent?days=7');
      setRecent(json.files || []);
    } catch (e: any) {
      setRecentError(e?.message || '取得に失敗しました');
    } finally {
      setRecentLoading(false);
    }
  }, [organizationId]);

  const loadSettings = useCallback(async () => {
    setLoading(prev => prev || !readDriveSettingsCache(organizationId));
    try {
      const json = await driveApi(organizationId, '/drive-settings');
      const next: CachedDriveSettings = {
        settings: json.settings || null,
        serviceAccountConfigured: !!json.serviceAccountConfigured,
        canUpload: json.canUpload !== false,
        inSharedDrive: typeof json.inSharedDrive === 'boolean' ? json.inSharedDrive : null,
      };
      const prevRoot = readDriveSettingsCache<CachedDriveSettings>(organizationId)?.settings?.root_folder_id;
      // 別の端末で連携先が変わっていたら、前のフォルダの覚えは使わない
      if (prevRoot && prevRoot !== next.settings?.root_folder_id) clearDriveCache(organizationId);
      writeDriveSettingsCache(organizationId, next);
      setSaConfigured(next.serviceAccountConfigured);
      setSaEmail(json.serviceAccountEmail || null);
      setCanUpload(next.canUpload);
      setInSharedDrive(next.inSharedDrive);
      // 中身が同じなら作り直さない (作り直すと、一覧の読み込みがもう一度走るため)
      setSettings(prev => (prev && next.settings && prev.root_folder_id === next.settings.root_folder_id
        && prev.root_folder_name === next.settings.root_folder_name && prev.root_folder_url === next.settings.root_folder_url ? prev : next.settings));
      if (next.settings?.root_folder_id) {
        const rootId = next.settings.root_folder_id;
        setCrumbs(prev => (prev.length > 0 && prev[0].id === rootId ? prev : [{ id: rootId, name: next.settings!.root_folder_name || 'ルート' }]));
        requestDriveNewFilesCheck(organizationId);
      } else {
        setCrumbs([]);
      }
    } catch (e: any) {
      if (!readDriveSettingsCache(organizationId)) setListError(e?.message || '設定の取得に失敗しました');
    } finally {
      setLoading(false);
    }
  }, [organizationId]);

  useEffect(() => { loadSettings(); loadPins(); }, [loadSettings, loadPins]);

  useEffect(() => {
    if (currentFolder && !opening) loadFolder(currentFolder.id, sort);
  }, [currentFolder?.id, sort, loadFolder, opening]); // eslint-disable-line react-hooks/exhaustive-deps

  // 開いたフォルダまでの道すじを覚える (次にピンから開くとき、すぐ出すため)
  useEffect(() => {
    if (!opening && crumbs.length > 1) writeDrivePath(organizationId, crumbs);
  }, [crumbs, opening, organizationId]);

  useEffect(() => {
    if (tab === 'recent' && settings && recent === null) loadRecent();
  }, [tab, settings, recent, loadRecent]);

  // 上の「更新」ボタン (アプリ全体の再読み込み)
  useEffect(() => {
    const onRefresh = () => {
      clearDriveCache(organizationId);
      loadSettings();
      loadPins();
      setRecent(null);
      if (currentFolder) loadFolder(currentFolder.id, sort, { force: true });
    };
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- 検索 ----
  useEffect(() => {
    if (!searchTerm || !settings) return;
    let cancelled = false;
    setSearchLoading(true);
    setSearchError(null);
    driveApi(organizationId, `/drive-search?q=${encodeURIComponent(searchTerm)}`)
      .then(json => { if (!cancelled) setSearchResults(json.files || []); })
      .catch(e => { if (!cancelled) { setSearchError(e?.message || '検索に失敗しました'); setSearchResults([]); } })
      .finally(() => { if (!cancelled) setSearchLoading(false); });
    return () => { cancelled = true; };
  }, [searchTerm, settings, organizationId]);

  // ---- 移動と戻る ----
  // 画面の切り替え (フォルダに入る・パンくず・タブ・検索・PC のファイル表示) は、押したときに履歴を 1 つ積み、
  // その履歴に「そのときの画面」を持たせる。戻る (端末・ブラウザ・画面の戻るボタン) で着いた履歴の画面に戻す。
  // 押した瞬間に積むのは、ブラウザが「押さずに積まれた履歴」を戻るで飛ばす仕組み (Chrome など) があるため。
  // スマホのファイル表示は窓の仕組み (useBackButtonClose) が履歴を受け持つ。
  type DriveView = { crumbs: Crumb[]; tab: Tab; search: string; file: DriveFile | null };
  const VIEW_KEY = 'kwDriveView';
  const sameView = (a: DriveView, b: DriveView) => JSON.stringify([a.crumbs, a.tab, a.search, a.file?.id || null])
    === JSON.stringify([b.crumbs, b.tab, b.search, b.file?.id || null]);
  const historyView = (): DriveView | null => ((window.history.state || {}) as any)[VIEW_KEY] || null;
  const currentView = (): DriveView => ({ crumbs, tab, search: searchTerm, file: isPc ? selected : null });
  // 履歴に画面を持たない所 (Drive を開いた最初の画面) の画面
  const baseViewRef = useRef<DriveView | null>(null);
  useEffect(() => {
    if (!historyView()) baseViewRef.current = { crumbs, tab, search: searchTerm, file: isPc ? selected : null };
  }); // eslint-disable-line react-hooks/exhaustive-deps

  const closeDetail = useCallback(() => {
    setClosingDetail(true);
    window.setTimeout(() => { setSelected(null); setClosingDetail(false); }, isPc ? 160 : 220);
  }, [isPc]);
  useBackButtonClose(!!selected && !isPc, closeDetail);

  const applyViewRef = useRef<(v: DriveView) => void>(() => {});
  applyViewRef.current = (v: DriveView) => {
    const rootId = settings?.root_folder_id;
    // 連携先が変わったあとの古い履歴はルートに戻す
    const ok = !rootId || (v.crumbs.length > 0 && v.crumbs[0].id === rootId);
    const target: DriveView = ok ? v : { crumbs: rootId ? [{ id: rootId, name: settings?.root_folder_name || 'ルート' }] : [], tab: 'files', search: '', file: null };
    setCrumbs(prev => (JSON.stringify(prev) === JSON.stringify(target.crumbs) ? prev : target.crumbs));
    setTab(target.tab);
    setSearchTerm(target.search);
    setSearchInput(target.search);
    if (isPc) {
      if (target.file) { setClosingDetail(false); setSelected(target.file); }
      else if (selected) closeDetail();
    }
    if (!isPc) requestAnimationFrame(() => window.scrollTo(0, 0));
  };
  const writeHistory = (v: DriveView, mode: 'push' | 'replace') => {
    try {
      const { __modalLayer, ...rest } = (window.history.state || {}) as any;
      void __modalLayer;
      const st = { ...rest, [VIEW_KEY]: v };
      if (mode === 'push') window.history.pushState(st, '', window.location.href);
      else window.history.replaceState(st, '', window.location.href);
    } catch { /* ignore */ }
  };
  /** 押したときの画面の切り替え (履歴を 1 つ積む) */
  const go = (patch: Partial<DriveView>, mode: 'push' | 'replace' = 'push') => {
    const v = { ...currentView(), ...patch };
    if (sameView(v, currentView())) return;
    writeHistory(v, mode);
    applyViewRef.current(v);
  };

  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const st = (e.state || {}) as any;
      // 窓 (スマホのファイル表示など) の履歴は窓の仕組みに任せる
      if (st.__modalLayer) return;
      const v: DriveView | null = st[VIEW_KEY] || baseViewRef.current;
      if (v) applyViewRef.current(v);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // 画面の「戻る」ボタン (スマホ): Drive の中で戻れるあいだはブラウザの戻ると同じ
  const handleBack = () => {
    if (historyView()) { window.history.back(); return; }
    onBack();
  };

  const enterFolder = (f: { id: string; name: string }) => go({ crumbs: [...crumbs, { id: f.id, name: f.name }], tab: 'files', search: '' });
  const jumpTo = (index: number) => go({ crumbs: crumbs.slice(0, index + 1), tab: 'files', search: '' });
  const switchTab = (id: Tab) => go({ tab: id, search: '' });
  const startSearch = (t: string) => go({ search: t });
  const stopSearch = () => {
    setSearchInput('');
    if (!searchTerm) return;
    // 検索で積んだ履歴の上にいるなら、戻って消す (戻るを押したのと同じ)
    if (historyView()?.search === searchTerm) window.history.back();
    else go({ search: '' }, 'replace');
  };

  // ID だけ分かっているもの (ホームのピン・通知、検索・最近・ピンの一覧のフォルダ) を開く:
  // フォルダならそこまでのパンくずを作り、ファイルなら中身を開く。
  // mode: push = 押して開いた / base = Drive を開いた最初の画面 (履歴は積まない)
  const openById = useCallback(async (id: string, opts: { quiet?: boolean; mode?: 'push' | 'base' } = {}) => {
    try {
      const json = await driveApi(organizationId, `/drive-file/${encodeURIComponent(id)}`);
      const f = json.file as DriveFile;
      const path = (json.path || []) as Crumb[];
      const isFolder = f.mimeType === DRIVE_FOLDER_MIME;
      const nextCrumbs = isFolder ? (path.length > 0 ? [...path, { id: f.id, name: f.name }] : [{ id: f.id, name: f.name }]) : path;
      const v: DriveView = { crumbs: nextCrumbs.length > 0 ? nextCrumbs : crumbsRef.current, tab: 'files', search: '', file: !isFolder && isPcRef.current ? f : null };
      if (opts.mode === 'push') writeHistory(v, 'push');
      applyViewRef.current(v);
      // スマホのファイルは窓で開く
      if (!isFolder && !isPcRef.current) { setClosingDetail(false); setSelected(f); }
    } catch (e: any) {
      if (!opts.quiet) kwToast(e?.message || '開けませんでした', 'error');
    } finally {
      setOpening(false);
    }
  }, [organizationId]); // eslint-disable-line react-hooks/exhaustive-deps
  const crumbsRef = useRef(crumbs);
  crumbsRef.current = crumbs;
  const isPcRef = useRef(isPc);
  isPcRef.current = isPc;

  const handledInitialRef = useRef<string | null>(null);
  useEffect(() => {
    if (!initialItemId || !settings || handledInitialRef.current === initialItemId) return;
    handledInitialRef.current = initialItemId;
    // 道すじを覚えていたフォルダは、もう出ているので裏で確かめるだけ
    if (initialItemId !== settings.root_folder_id) openById(initialItemId, { quiet: !!initialPath, mode: 'base' });
    else setOpening(false);
    onInitialItemHandled?.();
  }, [initialItemId, settings, openById, onInitialItemHandled, initialPath]);

  const openItem = (f: DriveFile) => {
    if (f.mimeType === DRIVE_FOLDER_MIME) {
      // 検索・最近・ピンから入るフォルダは、そこまでの道すじを取り直す
      if (tab === 'files' && !searchTerm) enterFolder(f);
      else openById(f.id, { mode: 'push' });
      return;
    }
    if (isPc) {
      // PC: 右側に出す。別のファイルに替えるときは履歴を増やさない
      go({ file: f }, selected ? 'replace' : 'push');
      return;
    }
    setClosingDetail(false);
    setSelected(f);
  };

  // PC の「閉じる」: 開いたときに積んだ履歴があれば、戻ると同じにする
  const closeFile = () => {
    if (isPc && historyView()?.file) { window.history.back(); return; }
    closeDetail();
  };

  // ---- ピン ----
  const togglePin = async (f: DriveFile) => {
    const pinned = pinnedIds.has(f.id);
    try {
      if (pinned) {
        await driveApi(organizationId, `/drive-pins/${encodeURIComponent(f.id)}`, { method: 'DELETE' });
        setPins(p => p.filter(x => x.drive_file_id !== f.id));
        kwToast('ピンを外しました');
      } else {
        const json = await driveApi(organizationId, '/drive-pins', { method: 'POST', body: JSON.stringify({ fileId: f.id }) });
        setPins(p => [json.pin, ...p.filter(x => x.drive_file_id !== f.id)]);
        kwToast('ピン留めしました。ホームにも出ます');
      }
      window.dispatchEvent(new CustomEvent('kw-drive-pins-changed'));
    } catch (e: any) {
      kwToast(e?.message || 'ピンを変えられませんでした', 'error');
    }
  };

  // ---- 追加 (アップロード) ----
  const uploadOne = (file: File, folderId: string, token: string, onProgress: (loaded: number) => void) =>
    new Promise<DriveFile>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${apiBase}/organizations/${organizationId}/drive-upload`);
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded); };
      xhr.onload = () => {
        let json: any = {};
        try { json = JSON.parse(xhr.responseText || '{}'); } catch { /* ignore */ }
        if (xhr.status >= 200 && xhr.status < 300 && json.file) resolve(json.file);
        else reject(new Error(json.error || `追加に失敗しました (${xhr.status})`));
      };
      xhr.onerror = () => reject(new Error('通信に失敗しました'));
      const fd = new FormData();
      fd.append('file', file);
      fd.append('parentFolderId', folderId);
      xhr.send(fd);
    });

  const handleUpload = async (list: FileList | File[] | null) => {
    const files = Array.from(list || []);
    if (files.length === 0 || !currentFolder || uploading) return;
    const tooBig = files.filter(f => f.size > MAX_UPLOAD_BYTES);
    const ok = files.filter(f => f.size <= MAX_UPLOAD_BYTES);
    if (tooBig.length > 0) kwToast(`${tooBig.map(f => f.name).join('、')} は 25MB を超えているため追加できません`, 'error');
    if (ok.length === 0) return;
    const supabase = createClient();
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) { kwToast('ログインし直してください', 'error'); return; }
    const folder = currentFolder;
    const total = ok.reduce((s, f) => s + f.size, 0) || 1;
    const loaded = new Array(ok.length).fill(0);
    let done = 0;
    setUploading({ done: 0, total: ok.length, percent: 0 });
    const added: DriveFile[] = [];
    const failed: string[] = [];
    let next = 0;
    const worker = async () => {
      while (next < ok.length) {
        const i = next++;
        try {
          const f = await uploadOne(ok[i], folder.id, session.access_token, (l) => {
            loaded[i] = l;
            setUploading(u => u && { ...u, percent: Math.min(99, Math.round(loaded.reduce((a, b) => a + b, 0) / total * 100)) });
          });
          added.push(f);
        } catch (e: any) {
          failed.push(`${ok[i].name}: ${e?.message || '失敗'}`);
        }
        done++;
        loaded[i] = ok[i].size;
        setUploading(u => u && { ...u, done });
      }
    };
    await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, ok.length) }, worker));
    setUploading(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (added.length > 0) {
      kwToast(`${added.length}件を「${folder.name}」に追加しました`);
      // ほかのメンバーへの知らせはまとめて 1 回
      driveApi(organizationId, '/drive-upload/notify', { method: 'POST', body: JSON.stringify({ fileIds: added.map(f => f.id), folderId: folder.id }) }).catch(() => {});
      dropDriveListCache(organizationId, folder.id);
      setRecent(null);
      if (currentFolder?.id === folder.id) loadFolder(folder.id, sort, { force: true });
    }
    if (failed.length > 0) kwToast(`${failed.length}件を追加できませんでした。${failed[0]}`, 'error');
  };

  // ---- 表示の部品 ----
  const showFiles = tab === 'files' && !searchTerm;
  const uploadAllowed = !!settings && canUpload && showFiles && !!currentFolder;
  const uploadLabel = uploading ? `追加中 ${uploading.done}/${uploading.total}(${uploading.percent}%)` : 'ファイルを追加';

  const crumbBar = settings && showFiles && crumbs.length > 0 && (
    <nav className="kw-drive-crumbs" aria-label="フォルダの場所">
      {crumbs.map((c, i) => (
        <React.Fragment key={`${c.id}-${i}`}>
          {i > 0 && <ChevronRight aria-hidden />}
          {i < crumbs.length - 1 ? (
            <button type="button" onClick={() => jumpTo(i)}>{i === 0 ? <HardDrive aria-hidden /> : null}{c.name}</button>
          ) : (
            <b aria-current="page">{i === 0 ? <HardDrive aria-hidden /> : null}{c.name}</b>
          )}
        </React.Fragment>
      ))}
    </nav>
  );

  const folderTools = settings && showFiles && currentFolder && (
    <div className="kw-drive-tools">
      <button type="button" className="kw-btn is-text is-sm is-sub" onClick={() => setSort(s => (s === 'name' ? 'modified' : 'name'))}>
        <ArrowDownUp />{sort === 'name' ? '名前順' : '新しい順'}
      </button>
      <span style={{ flex: 1 }} />
      {isPc && uploadAllowed && (
        <button type="button" className="kw-btn is-tonal is-sm" disabled={!!uploading} onClick={() => fileInputRef.current?.click()}>
          {uploading ? <Loader2 className="animate-spin" /> : <Upload />}{uploadLabel}
        </button>
      )}
      {depth > 1 && (
        <button type="button" className="kw-btn is-text is-sm" onClick={() => togglePin({ id: currentFolder.id, name: currentFolder.name, mimeType: DRIVE_FOLDER_MIME })}>
          {pinnedIds.has(currentFolder.id) ? <PinOff /> : <Pin />}{pinnedIds.has(currentFolder.id) ? 'このフォルダのピンを外す' : 'このフォルダをピン留め'}
        </button>
      )}
    </div>
  );

  const renderList = (files: DriveFile[], opts: { withFolder?: boolean } = {}) => (
    <div className="kw-group kw-swap">
      {files.map(f => (
        <DriveRow
          key={f.id}
          file={f}
          withFolder={opts.withFolder}
          pinned={pinnedIds.has(f.id)}
          selected={isPc && selected?.id === f.id}
          onOpen={() => openItem(f)}
        />
      ))}
    </div>
  );

  const groupRecent = (files: DriveFile[]) => {
    const today = new Date().toDateString();
    const y = new Date(); y.setDate(y.getDate() - 1);
    const groups: [string, DriveFile[]][] = [['今日', []], ['昨日', []], ['この1週間', []]];
    for (const f of files) {
      const d = f.modifiedTime ? new Date(f.modifiedTime).toDateString() : '';
      if (d === today) groups[0][1].push(f);
      else if (d === y.toDateString()) groups[1][1].push(f);
      else groups[2][1].push(f);
    }
    return groups.filter(([, g]) => g.length > 0);
  };

  let content: React.ReactNode;
  if ((loading && !settings) || (opening && settings)) {
    content = <LoadingCard />;
  } else if (!settings) {
    content = (
      <EmptyCard
        icon={<HardDrive />}
        title="Google Drive と連携していません"
        sub={isAdmin ? '団体の共有ドライブのフォルダを登録すると、メンバーがアプリから見たり、ファイルを追加したりできます。' : '団体の管理者に、Drive との連携を頼んでください。'}
      >
        {isAdmin && <button type="button" className="kw-btn is-primary is-sm" onClick={() => setShowSettings(true)}><SettingsIcon />連携を設定</button>}
      </EmptyCard>
    );
  } else if (searchTerm) {
    content = (
      <section className="kw-sec">
        <div className="kw-sec-h">
          <h2>「{searchTerm}」の検索結果</h2>
          <button type="button" className="kw-btn is-text is-sm" onClick={stopSearch}>検索をやめる</button>
        </div>
        {searchLoading ? <LoadingCard />
          : searchError ? <EmptyCard icon={<Search />} title="検索できませんでした" sub={searchError} />
          : searchResults.length === 0 ? <EmptyCard icon={<Search />} title="見つかりませんでした" sub="ファイル名と、Drive が読める本文から探しています" />
          : <>{renderList(searchResults, { withFolder: true })}<span className="kw-sub" style={{ padding: '0 4px' }}>{searchResults.length >= 50 ? '上位50件を出しています。' : ''}ファイル名と本文から探しています</span></>}
      </section>
    );
  } else if (tab === 'recent') {
    content = recentLoading && !recent ? <LoadingCard />
      : recentError ? <EmptyCard icon={<Clock />} title="取得できませんでした" sub={recentError}><button type="button" className="kw-btn is-secondary is-sm" onClick={loadRecent}><RefreshCw />もう一度</button></EmptyCard>
      : !recent || recent.length === 0 ? <EmptyCard icon={<Clock />} title="この1週間に追加・更新されたファイルはありません" />
      : (
        <>
          {groupRecent(recent).map(([label, files]) => (
            <section className="kw-sec" key={label}>
              <div className="kw-label">{label}</div>
              {renderList(files, { withFolder: true })}
            </section>
          ))}
          <span className="kw-sub" style={{ padding: '0 4px' }}>新しいファイルが追加されたときの通知は、設定の「通知」で切り替えられます</span>
        </>
      );
  } else if (tab === 'pins') {
    content = pins.length === 0 ? (
      <EmptyCard icon={<Pin />} title="ピン留めしたファイルはありません" sub={'よく使うファイルやフォルダを開いて「ピン留め」を押すと、ここと自分のホームに出ます。\nピンは自分だけのもので、ほかのメンバーには見えません。'} />
    ) : (
      <div className="kw-group kw-swap">
        {pins.map(p => {
          const f = pinToFile(p);
          return (
            <DriveRow
              key={p.drive_file_id}
              file={f}
              selected={isPc && selected?.id === f.id}
              onOpen={() => openItem(f)}
              trailing={
                <button type="button" className="kw-btn is-text is-sm is-sub" style={{ flex: 'none' }} onClick={(e) => { e.stopPropagation(); togglePin(f); }}>外す</button>
              }
            />
          );
        })}
      </div>
    );
  } else {
    content = listLoading ? <LoadingCard />
      : listError ? <EmptyCard icon={<Folder />} title="開けませんでした" sub={listError}><button type="button" className="kw-btn is-secondary is-sm" onClick={() => currentFolder && loadFolder(currentFolder.id, sort, { force: true })}><RefreshCw />もう一度</button></EmptyCard>
      : items.length === 0 ? <EmptyCard icon={<Folder />} title="このフォルダは空です" sub={uploadAllowed ? '「ファイルを追加」から追加できます' : undefined} />
      : (
        <>
          {renderList(items)}
          {nextToken && (
            <button type="button" className="kw-btn is-secondary is-block" style={{ background: 'var(--kw-surface)' }} disabled={moreLoading} onClick={loadMore}>
              {moreLoading && <Loader2 className="animate-spin" />}さらに表示
            </button>
          )}
        </>
      );
  }

  const tabs = settings && (
    <div className="kw-seg" role="tablist" aria-label="表示の切り替え">
      {([['files', 'ファイル'], ['recent', '最近'], ['pins', 'ピン']] as [Tab, string][]).map(([id, label]) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={!searchTerm && tab === id}
          className={!searchTerm && tab === id ? 'is-on' : ''}
          onClick={() => switchTab(id)}
        >
          {label}{id === 'pins' && pins.length > 0 ? ` ${pins.length}` : ''}
        </button>
      ))}
    </div>
  );

  const searchBox = settings && (
    <form
      className="kw-search"
      role="search"
      onSubmit={(e) => { e.preventDefault(); const t = searchInput.trim(); if (t) startSearch(t); }}
    >
      <Search />
      <input
        type="text"
        enterKeyHint="search"
        value={searchInput}
        onChange={(e) => { setSearchInput(e.target.value); if (!e.target.value) stopSearch(); }}
        placeholder="Drive 全体から探す"
        aria-label="Drive 全体から探す"
      />
      {searchInput && (
        <button type="button" className="kw-icon-btn is-bare" style={{ width: 32, height: 32 }} aria-label="入力を消す" onClick={stopSearch}><X /></button>
      )}
    </form>
  );

  const noUploadNote = settings && showFiles && !canUpload && (
    <span className="kw-sub" style={{ padding: '0 4px' }}>連携しているフォルダが共有ドライブの中にないため、アプリからはファイルを追加できません{isAdmin ? '(連携の設定で変えられます)' : ''}。</span>
  );

  const hiddenInput = (
    <input ref={fileInputRef} type="file" multiple hidden onChange={(e) => handleUpload(e.target.files)} />
  );

  const settingsWindow = showSettings && isAdmin && (
    <DriveSettingsWindow
      organizationId={organizationId}
      settings={settings}
      serviceAccountEmail={saEmail}
      serviceAccountConfigured={saConfigured}
      inSharedDrive={inSharedDrive}
      onSaved={(s, shared) => {
        clearDriveCache(organizationId);
        writeDriveSettingsCache(organizationId, { settings: s, serviceAccountConfigured: true, canUpload: shared, inSharedDrive: shared });
        setSettings(s);
        setInSharedDrive(shared);
        setCanUpload(shared);
        setCrumbs([{ id: s.root_folder_id, name: s.root_folder_name || 'ルート' }]);
        setTab('files');
        setRecent(null);
        setSelected(null);
        loadPins();
      }}
      onDisconnected={() => {
        clearDriveCache(organizationId);
        writeDriveSettingsCache(organizationId, null);
        setSettings(null);
        setCrumbs([]);
        setPins([]);
        setSelected(null);
        window.dispatchEvent(new CustomEvent('kw-drive-pins-changed'));
      }}
      onClose={() => setShowSettings(false)}
    />
  );

  const detail = selected && settings && (
    <FileDetail
      organizationId={organizationId}
      file={selected}
      pinned={pinnedIds.has(selected.id)}
      onTogglePin={() => togglePin(selected)}
      isPc={isPc}
      onClose={closeFile}
      closing={closingDetail}
    />
  );

  // ===== PC: 左に一覧、右に中身 =====
  if (isPc) {
    const root: React.CSSProperties = { overflow: 'visible', minHeight: '100%', background: 'transparent' };
    return (
      <div
        className={`kw kw-enter pc-split${dragOver ? ' kw-drive-drop' : ''}`}
        style={{ ...pcWide(root), margin: 0 }}
        onDragOver={(e) => { if (uploadAllowed && e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragOver(true); } }}
        onDragLeave={(e) => { if (e.currentTarget === e.target) setDragOver(false); }}
        onDrop={(e) => { if (!uploadAllowed) return; e.preventDefault(); setDragOver(false); handleUpload(e.dataTransfer.files); }}
      >
        {settings && createPortal(
          detail || (
            <div className="kw pc-pane is-empty">
              {uploadAllowed ? 'ファイルを選ぶと、ここに中身が出ます。ファイルをここに落とすと追加できます' : 'ファイルを選ぶと、ここに中身が出ます'}
            </div>
          ),
          document.body,
        )}
        <PcPageHead title="Google Drive">
          {isAdmin && settings && (
            <button type="button" className="kw-btn is-secondary is-sm" style={{ background: 'var(--kw-surface)' }} onClick={() => setShowSettings(true)}><SettingsIcon />連携の設定</button>
          )}
        </PcPageHead>
        <main className="kw-body" style={{ gap: 14 }}>
          {settings && <p className="kw-sub kw-ellip" style={{ padding: '0 4px', marginTop: -8 }}>{organizationName} ・ {settings.root_folder_name}</p>}
          {searchBox}
          {tabs}
          {crumbBar}
          {folderTools}
          {noUploadNote}
          {content}
        </main>
        {hiddenInput}
        {settingsWindow}
      </div>
    );
  }

  // ===== スマホ =====
  return (
    <div className="kw kw-enter" style={{ overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' }}>
      <header className="kw-top is-sub">
        <button className="kw-icon-btn" aria-label="戻る" onClick={handleBack}><ChevronLeft /></button>
        <h1 className="kw-ellip">{showFiles && depth > 1 ? currentFolder?.name : 'Google Drive'}</h1>
        {isAdmin && settings ? (
          <button className="kw-icon-btn" aria-label="連携の設定" onClick={() => setShowSettings(true)}><SettingsIcon /></button>
        ) : (
          <span className="kw-top-space" />
        )}
      </header>
      <main className="kw-body" style={{ gap: 14 }}>
        <p className="kw-sub kw-ellip" style={{ padding: '0 4px' }}>{organizationName}{settings ? ` ・ ${settings.root_folder_name}` : ''}</p>
        {searchBox}
        {tabs}
        {crumbBar}
        {folderTools}
        {noUploadNote}
        {content}
      </main>
      {uploadAllowed && (
        <div className="kw-actionbar" style={{ position: 'sticky', bottom: 0, zIndex: 2, background: 'linear-gradient(to top, var(--kw-bg) 70%, transparent)', paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))' }}>
          <button type="button" className="kw-btn is-primary" disabled={!!uploading} onClick={() => fileInputRef.current?.click()}>
            {uploading ? <Loader2 className="animate-spin" /> : <Upload />}{uploadLabel}
          </button>
        </div>
      )}
      {hiddenInput}
      {detail && createPortal(detail, document.body)}
      {settingsWindow}
    </div>
  );
}
