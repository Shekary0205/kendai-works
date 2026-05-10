/**
 * Drive ファイルのアプリ内プレビューモーダル
 * - 画像: Edge Function プロキシ経由でバイト取得 (Google ログイン不要)
 * - PDF / 動画 / Google Docs / Sheets / Slides: Drive embed iframe
 *   (この場合はブラウザに Google アカウントでログインしている必要あり)
 * - その他のタイプ: メタ情報 + 「Drive で開く」リンクのみ
 */
import { useEffect, useMemo, useState } from 'react';
import {
  X,
  ExternalLink,
  Loader2,
  AlertTriangle,
  FileText,
  FileSpreadsheet,
  Image as ImageIcon,
  Film,
  Music,
  FileArchive,
  File as FileIcon,
  Folder,
} from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';

const FOLDER_MIME = 'application/vnd.google-apps.folder';

export interface DrivePreviewItem {
  id: string;
  name: string;
  mimeType: string;
  webViewLink?: string | null;
}

function FileTypeIcon({ mimeType, className = 'w-5 h-5' }: { mimeType: string; className?: string }) {
  if (mimeType === FOLDER_MIME) return <Folder className={`${className} text-blue-500`} />;
  if (mimeType.includes('spreadsheet')) return <FileSpreadsheet className={`${className} text-emerald-600`} />;
  if (mimeType.includes('document') || mimeType === 'application/pdf') return <FileText className={`${className} text-red-500`} />;
  if (mimeType.startsWith('image/')) return <ImageIcon className={`${className} text-purple-500`} />;
  if (mimeType.startsWith('video/')) return <Film className={`${className} text-pink-500`} />;
  if (mimeType.startsWith('audio/')) return <Music className={`${className} text-orange-500`} />;
  if (mimeType.includes('zip') || mimeType.includes('rar') || mimeType.includes('7z') || mimeType.includes('tar')) {
    return <FileArchive className={`${className} text-amber-600`} />;
  }
  return <FileIcon className={`${className} text-gray-500`} />;
}

export function DrivePreviewModal({
  item,
  organizationId,
  onClose,
}: {
  item: DrivePreviewItem;
  organizationId: string;
  onClose: () => void;
}) {
  const supabase = createClient();
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

  const [imageObjectUrl, setImageObjectUrl] = useState<string | null>(null);
  const [imageLoading, setImageLoading] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);

  const isImage = item.mimeType.startsWith('image/');
  const isPdf = item.mimeType === 'application/pdf';
  const isVideo = item.mimeType.startsWith('video/');
  const isGoogleDoc = item.mimeType === 'application/vnd.google-apps.document';
  const isGoogleSheet = item.mimeType === 'application/vnd.google-apps.spreadsheet';
  const isGoogleSlide = item.mimeType === 'application/vnd.google-apps.presentation';
  const useEmbed = isPdf || isVideo || isGoogleDoc || isGoogleSheet || isGoogleSlide;

  // 画像はプロキシ経由で取得 → Object URL 化して <img> に渡す
  useEffect(() => {
    if (!isImage) return;
    let active = true;
    let createdUrl: string | null = null;
    (async () => {
      setImageLoading(true);
      setImageError(null);
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) throw new Error('未ログイン');
        const res = await fetch(
          `${apiBase}/organizations/${organizationId}/drive-file-bytes/${encodeURIComponent(item.id)}`,
          { headers: { Authorization: `Bearer ${session.access_token}` } },
        );
        if (!res.ok) {
          const t = await res.text().catch(() => '');
          throw new Error(`画像の取得に失敗しました (${res.status}) ${t}`);
        }
        const blob = await res.blob();
        if (!active) return;
        createdUrl = URL.createObjectURL(blob);
        setImageObjectUrl(createdUrl);
      } catch (e: any) {
        if (active) setImageError(e?.message || 'エラーが発生しました');
      } finally {
        if (active) setImageLoading(false);
      }
    })();
    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [isImage, item.id, organizationId, apiBase, supabase]);

  // Drive embed プレビュー URL
  const embedSrc = useMemo(() => {
    if (isGoogleDoc) return `https://docs.google.com/document/d/${item.id}/preview`;
    if (isGoogleSheet) return `https://docs.google.com/spreadsheets/d/${item.id}/preview`;
    if (isGoogleSlide) return `https://docs.google.com/presentation/d/${item.id}/preview`;
    return `https://drive.google.com/file/d/${item.id}/preview`;
  }, [item.id, isGoogleDoc, isGoogleSheet, isGoogleSlide]);

  return (
    <div
      className="fixed inset-0 z-[70] flex flex-col bg-black/85"
      onClick={onClose}
    >
      {/* ヘッダー */}
      <div
        className="flex items-center gap-3 px-3 sm:px-4 py-2 bg-black/40 text-white"
        onClick={(e) => e.stopPropagation()}
        style={{ paddingTop: 'calc(0.5rem + env(safe-area-inset-top, 0px))' }}
      >
        <FileTypeIcon mimeType={item.mimeType} className="w-5 h-5 flex-shrink-0" />
        <p className="flex-1 min-w-0 text-sm truncate">{item.name}</p>
        {item.webViewLink && (
          <a
            href={item.webViewLink}
            target="_blank"
            rel="noopener noreferrer"
            className="flex-shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 bg-white/15 hover:bg-white/25 rounded-lg text-xs"
            title="Drive で開く"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Drive で開く</span>
          </a>
        )}
        <button
          type="button"
          onClick={onClose}
          className="flex-shrink-0 p-1.5 hover:bg-white/15 rounded-lg"
          aria-label="閉じる"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      {/* 本体 */}
      <div
        className="flex-1 min-h-0 flex items-center justify-center p-2 sm:p-4 overflow-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {isImage ? (
          imageLoading ? (
            <Loader2 className="w-8 h-8 animate-spin text-white" />
          ) : imageError ? (
            <div className="text-center text-white">
              <AlertTriangle className="w-8 h-8 mx-auto mb-2 text-amber-400" />
              <p className="text-sm">{imageError}</p>
              {item.webViewLink && (
                <a
                  href={item.webViewLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 mt-3 px-3 py-1.5 bg-white/20 hover:bg-white/30 rounded-lg text-xs"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Drive で開く
                </a>
              )}
            </div>
          ) : imageObjectUrl ? (
            <img
              src={imageObjectUrl}
              alt={item.name}
              className="max-w-full max-h-full object-contain rounded-lg shadow-2xl bg-white"
            />
          ) : null
        ) : useEmbed ? (
          <iframe
            src={embedSrc}
            title={item.name}
            allow="autoplay"
            className="w-full h-full bg-white rounded-lg shadow-2xl"
            style={{ minHeight: '60vh', border: 0 }}
          />
        ) : (
          <div className="text-center text-white max-w-sm">
            <FileTypeIcon mimeType={item.mimeType} className="w-12 h-12 mx-auto mb-3 text-white/70" />
            <p className="text-sm break-all mb-1">{item.name}</p>
            <p className="text-xs text-white/60 mb-4">このファイル形式はアプリ内プレビューに対応していません</p>
            {item.webViewLink && (
              <a
                href={item.webViewLink}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-white/15 hover:bg-white/25 rounded-lg text-sm"
              >
                <ExternalLink className="w-4 h-4" />
                Drive で開く
              </a>
            )}
          </div>
        )}
      </div>

      {/* PDF / Embed プレビューについての注釈 */}
      {useEmbed && (
        <div
          className="px-3 sm:px-4 py-2 bg-black/40 text-white/70 text-[11px] text-center"
          onClick={(e) => e.stopPropagation()}
          style={{ paddingBottom: 'calc(0.5rem + env(safe-area-inset-bottom, 0px))' }}
        >
          表示されない場合は同じブラウザで Google にログインしてください
        </div>
      )}
    </div>
  );
}
