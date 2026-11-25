/**
 * Google Drive のファイルをアプリ内で見る部品。
 * - 画像・動画・音声・文字のファイルはそのまま、PDF と Google ドキュメント類 (サーバーで PDF にしたもの) は
 *   pdf.js でページごとに描く (スマホのブラウザでも同じように見られるように)。
 * - 中身はサーバーから fetch で受け取り、表示してよい種類だけを Blob にして使う (HTML・SVG は表示しない)。
 */
import { useEffect, useState } from 'react';
import { Loader2, FileQuestion } from 'lucide-react';
import { DriveFile, driveViewMode, fetchDriveContent, safePreviewBlob } from '../utils/driveApi';
import { PdfView } from './PdfViewer';

// 文字のファイルは 1MB まで表示
const TEXT_MAX_BYTES = 1024 * 1024;

export function DriveViewer({ organizationId, file }: { organizationId: string; file: DriveFile }) {
  const mode = driveViewMode(file);
  const [state, setState] = useState<
    | { kind: 'loading' }
    | { kind: 'error'; message: string }
    | { kind: 'url'; url: string }
    | { kind: 'pdf'; data: ArrayBuffer }
    | { kind: 'text'; text: string }
  >({ kind: 'loading' });

  useEffect(() => {
    if (mode === 'none' || mode === 'google') return;
    if (mode === 'text' && Number(file.size || 0) > TEXT_MAX_BYTES) {
      setState({ kind: 'error', message: '大きい文字のファイルはアプリ内で表示できません。「保存」から端末で開いてください' });
      return;
    }
    const ctrl = new AbortController();
    let url: string | null = null;
    setState({ kind: 'loading' });
    (async () => {
      try {
        const { blob, type } = await fetchDriveContent(organizationId, file.id, 'view', ctrl.signal);
        if (mode === 'pdf') {
          if (type !== 'application/pdf') throw new Error('このファイルはアプリ内で表示できません');
          setState({ kind: 'pdf', data: await blob.arrayBuffer() });
          return;
        }
        if (mode === 'text') {
          setState({ kind: 'text', text: await blob.text() });
          return;
        }
        const safe = safePreviewBlob(blob, mode, type);
        if (!safe) throw new Error('このファイルはアプリ内で表示できません。「保存」から端末で開いてください');
        url = URL.createObjectURL(safe);
        setState({ kind: 'url', url });
      } catch (e: any) {
        if (ctrl.signal.aborted) return;
        setState({ kind: 'error', message: e?.message || 'ファイルを表示できませんでした' });
      }
    })();
    return () => { ctrl.abort(); if (url) URL.revokeObjectURL(url); };
  }, [organizationId, file.id, mode, file.size]);

  if (mode === 'none' || mode === 'google') {
    return (
      <div className="kw-drive-empty">
        <span className="kw-ic"><FileQuestion /></span>
        <b>{mode === 'google' ? 'この種類はアプリ内では開けません' : 'この種類はアプリ内では表示できません'}</b>
        <span className="kw-sub">{mode === 'google' ? '「Google で開く」から開いてください' : '「保存」から端末で開いてください'}</span>
      </div>
    );
  }
  if (state.kind === 'loading') {
    return (
      <div className="kw-drive-empty">
        <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
        <span className="kw-sub">{mode === 'pdf' && file.mimeType.startsWith('application/vnd.google-apps.') ? 'PDF にして読み込んでいます' : '読み込んでいます'}</span>
      </div>
    );
  }
  if (state.kind === 'error') {
    return (
      <div className="kw-drive-empty">
        <span className="kw-ic is-ng"><FileQuestion /></span>
        <span className="kw-sub" style={{ textAlign: 'center' }}>{state.message}</span>
      </div>
    );
  }
  if (state.kind === 'pdf') return <PdfView data={state.data} />;
  if (state.kind === 'text') return <pre className="kw-drive-text">{state.text}</pre>;
  if (mode === 'image') return <img className="kw-drive-img" src={state.url} alt={file.name} />;
  if (mode === 'video') return <video className="kw-drive-img" src={state.url} controls playsInline />;
  return <audio src={state.url} controls style={{ width: '100%' }} />;
}
