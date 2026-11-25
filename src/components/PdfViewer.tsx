/**
 * PDF をアプリ内でページごとに描く部品 (pdf.js)。
 * Google Drive のファイル表示 (DriveViewer) とマニュアルの PDF 表示で共通に使う。
 * スマホのブラウザやアプリ (WebView) でも同じ見た目になるよう、ブラウザの PDF 表示には頼らない。
 */
import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';

// 1 回に描くページ数 (多いときは「続きを表示」)
const PDF_PAGE_STEP = 20;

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

export function PdfView({ data, errorText = 'PDF を表示できませんでした。「保存」から端末で開いてください' }: { data: ArrayBuffer; errorText?: string }) {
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
        console.error('[PdfView] pdf load error:', e);
        if (!cancelled) setError(errorText);
      }
    })();
    return () => { cancelled = true; loaded?.destroy().catch(() => {}); };
  }, [data, errorText]);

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
