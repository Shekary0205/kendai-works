/**
 * 共有シート（UX 仕様 §6）
 *
 * - ネイティブ: `buildPublicUrl(public_token)`。未発行なら `getShareLink` を叩いてから表示。
 * - Google フォーム: 回答用 URL（`/edit` は `/viewform` に変換）＋「フォームを開く」。
 * - QR は出さない。`navigator.share` がある環境だけ「共有…」を出す。
 *
 * 絶対規則: 収録済み Tailwind クラスのみ／history 直接操作なし／通信は api.ts 経由。
 */
import React, { useEffect, useState } from 'react';
import { Copy, ExternalLink, Share2 } from 'lucide-react';
import { Banner, BottomSheet, Button, IconButton, Spinner, TextInput, copyToClipboard, openExternal, toast } from '../ui';
import { ApiError, buildPublicUrl, getShareLink } from '../api';
import type { Survey } from '../schema';

export interface ShareSheetProps {
  open: boolean;
  onClose: () => void;
  survey: Survey;
  organizationId: string;
  /** 任意（契約への追加）: 公開リンクが OFF のときに有効化する導線（can_edit のときだけ渡す） */
  onEnablePublicLink?: () => void;
  /** 任意（契約への追加）: 下書きのときの「公開する」導線 */
  onPublish?: () => void;
}

/** Google フォームの編集 URL を回答 URL に寄せる */
function toViewForm(url: string): string {
  return url.replace(/\/edit(\?[^#]*)?(#.*)?$/, '/viewform');
}

function canWebShare(): boolean {
  return typeof navigator !== 'undefined' && typeof (navigator as Navigator & { share?: unknown }).share === 'function';
}

export function ShareSheet({ open, onClose, survey, organizationId, onEnablePublicLink, onPublish }: ShareSheetProps) {
  const isGoogle = survey.source_type === 'google_form';
  const [token, setToken] = useState<string>(survey.public_token || '');
  const [loading, setLoading] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  useEffect(() => {
    if (!open) { setCopyFailed(false); return; }
    if (isGoogle || token) return;
    let alive = true;
    setLoading(true);
    getShareLink(organizationId, survey.id)
      .then((res) => { if (alive) setToken(res.token); })
      .catch((e) => { if (alive) toast(e instanceof ApiError ? e.message : '通信できませんでした。しばらくしてからお試しください', { tone: 'error' }); })
      .then(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [open, isGoogle, token, organizationId, survey.id]);

  const googleUrl = isGoogle ? toViewForm(survey.google_form?.form_url || '') : '';
  const url = isGoogle ? googleUrl : (token ? buildPublicUrl(token) : '');

  const doCopy = async () => {
    if (!url) return;
    const ok = await copyToClipboard(url);
    if (ok) {
      setCopyFailed(false);
      toast('リンクをコピーしました', { tone: 'success' });
    } else {
      setCopyFailed(true);
    }
  };

  const doShare = () => {
    if (!url) return;
    const nav = navigator as Navigator & { share?: (data: { title?: string; url?: string }) => Promise<void> };
    if (!nav.share) return;
    nav.share({ title: survey.title || 'アンケート', url }).catch(() => { /* キャンセルは無視 */ });
  };

  const publicOff = !isGoogle && survey.settings.allow_public_response === false;
  const isDraft = survey.status === 'draft';

  return (
    <BottomSheet open={open} onClose={onClose} title="共有">
      <div className="space-y-3">
        {isDraft && (
          <Banner
            tone="warning"
            action={onPublish ? <Button size="sm" variant="primary" onClick={onPublish}>公開する</Button> : undefined}
          >
            まだ公開していません。公開するとリンクから回答できるようになります。
          </Banner>
        )}

        {publicOff ? (
          <Banner
            tone="info"
            action={onEnablePublicLink ? <Button size="sm" variant="subtle" onClick={onEnablePublicLink}>公開リンクを有効にする</Button> : undefined}
          >
            公開リンクでの回答は OFF です。アプリ内のメンバーだけが回答できます。
          </Banner>
        ) : (
          <div className="space-y-2">
            <p className="text-xs text-gray-500">{isGoogle ? 'Google フォームの回答リンク' : '回答リンク（ログイン不要）'}</p>
            {loading ? (
              <div className="flex items-center justify-center py-4"><Spinner /></div>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  <TextInput
                    className="flex-1 min-w-0"
                    value={url}
                    readOnly
                    onFocus={(e) => e.currentTarget.select()}
                    style={{ fontSize: 16 }}
                  />
                  <IconButton label="リンクをコピー" onClick={() => { void doCopy(); }}><Copy className="w-5 h-5" /></IconButton>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <Button variant="primary" onClick={() => { void doCopy(); }} disabled={!url}>リンクをコピー</Button>
                  {canWebShare() && <Button variant="secondary" icon={<Share2 className="w-4 h-4" />} onClick={doShare} disabled={!url}>共有…</Button>}
                  {isGoogle && (
                    <Button variant="secondary" icon={<ExternalLink className="w-4 h-4" />} onClick={() => openExternal(url)} disabled={!url}>
                      フォームを開く
                    </Button>
                  )}
                </div>
                {copyFailed && <p className="text-xs text-gray-500">長押ししてコピーしてください</p>}
                {!isGoogle && (
                  <>
                    <p className="text-xs text-gray-500">このリンクを知っている人なら誰でも回答できます</p>
                    <p className="text-xs text-gray-500">回答時にお名前の入力をお願いします</p>
                  </>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </BottomSheet>
  );
}

export default ShareSheet;
