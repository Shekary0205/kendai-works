// pdf.js を必要になったときだけ読み込む (Drive の PDF 表示と時間割の読み取りで共用)
let _pdfjs: Promise<any> | null = null;
export function loadPdfjs() {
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
