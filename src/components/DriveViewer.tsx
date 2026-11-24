/**
 * Google Drive のファイルをアプリ内で見る部品。
 * - 画像・動画・音声・文字のファイルはそのまま、PDF と Google ドキュメント類 (サーバーで PDF にしたもの) は
 *   pdf.js でページごとに描く (スマホのブラウザでも同じように見られるように)。
 * - 中身はサーバーから fetch で受け取り、表示してよい種類だけを Blob にして使う (HTML・SVG は表示しない)。
 */
import { useEffect, useRef, useState } from 'react';
import { Loader2, FileQuestion } from 'lucide-react';
import { DriveFile, driveViewMode, fetchDriveContent, safePreviewBlob } from '../utils/driveApi';

// 1 回に描くページ数 (多いときは「続きを表示」)
const PDF_PAGE_STEP = 20;
// 文字のファイルは 1MB まで表示
const TEXT_MAX_BYTES = 1024 * 1024;

type PdfDoc = { numPages: number; getPage: (n: number) => Promise<any>; destroy: () => Promise<void> };

let _pdfjs: Promise<any> | null = null;
function loadPdfjs() {
  if (!_pdfjs) {
    _pdfjs = (async () => {
      const [lib, worker] = await Promise.all([
        import('pdfjs-dist/legacy/build/pdf.mjs'),
        import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
      ]);
      lib.GlobalWorkerOptions.workerSrc = worker.default;
      return lib;
    })().catch((e) => { _pdfjs = null; throw e; });
  }
  return _pdfjs;
}

function PdfPage({ doc, pageNumber, width }: { doc: PdfDoc; pageNumber: number; width: number }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    let cancelled = false;
    let task: any = null;
    (async () => {
      const page = await doc.getPage(pageNumber);
      if (cancelled || !canvasRef.current) return;
      const base = page.getViewport({ scale: 1 });
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const scale = (width / base.width) * ratio;
      const viewport = page.getViewport({ scale });
      const canvas = canvasRef.current;
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = `${Math.floor(viewport.width / ratio)}px`;
      canvas.style.height = `${Math.floor(viewport.height / ratio)}px`;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      task = page.render({ canvasContext: ctx, viewport });
      await task.promise.catch(() => { /* 取り消し */ });
    })().catch(() => { /* 1 ページだけの失敗は無視 */ });
    return () => { cancelled = true; try { task?.cancel(); } catch { /* ignore */ } };
  }, [doc, pageNumber, width]);
  return <canvas ref={canvasRef} className="kw-drive-page" aria-label={`${pageNumber}ページ`} />;
}

function PdfView({ data }: { data: ArrayBuffer }) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [doc, setDoc] = useState<PdfDoc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState(PDF_PAGE_STEP);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => setWidth(Math.max(200, Math.min(el.clientWidth, 900)));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    let loaded: PdfDoc | null = null;
    (async () => {
      try {
        const pdfjs = await loadPdfjs();
        // eval を使わせない (PDF の中のスクリプトを動かさないため)
        loaded = await pdfjs.getDocument({ data: data.slice(0), isEvalSupported: false }).promise;
        if (cancelled) { loaded?.destroy(); return; }
        setDoc(loaded);
      } catch (e) {
        console.error('[Drive] pdf load error:', e);
        if (!cancelled) setError('PDF を表示できませんでした。「保存」から端末で開いてください');
      }
    })();
    return () => { cancelled = true; loaded?.destroy().catch(() => {}); };
  }, [data]);

  return (
    <div ref={wrapRef} className="kw-drive-pdf">
      {error ? (
        <p className="kw-sub" style={{ textAlign: 'center', padding: 24 }}>{error}</p>
      ) : !doc || width === 0 ? (
        <div style={{ display: 'grid', placeItems: 'center', padding: 40 }}><Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} /></div>
      ) : (
        <>
          {Array.from({ length: Math.min(doc.numPages, shown) }, (_, i) => (
            <PdfPage key={i + 1} doc={doc} pageNumber={i + 1} width={width} />
          ))}
          {doc.numPages > shown && (
            <button type="button" className="kw-btn is-secondary is-sm" style={{ alignSelf: 'center' }} onClick={() => setShown(s => s + PDF_PAGE_STEP)}>
              続きを表示({shown} / {doc.numPages}ページ)
            </button>
          )}
        </>
      )}
    </div>
  );
}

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
