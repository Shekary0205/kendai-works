/**
 * Excel ファイルを保存する。アプリ (Capacitor) では共有シートを開き、ブラウザではダウンロードする。
 * 戻り値: 'saved' = 保存(共有)した / 'cancelled' = 共有シートを閉じた。失敗したときは例外を投げる。
 */
export async function saveXlsx(buffer: ArrayBuffer | Uint8Array, filename: string, shareText: string): Promise<'saved' | 'cancelled'> {
  const blob = new Blob([buffer as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const w = window as any;
  const isNative = !!(w.Capacitor && (
    (typeof w.Capacitor.isNativePlatform === 'function' && w.Capacitor.isNativePlatform()) ||
    w.Capacitor.platform === 'android' || w.Capacitor.platform === 'ios'
  ));
  if (isNative) {
    const [{ Filesystem, Directory }, { Share }] = await Promise.all([
      import('@capacitor/filesystem'), import('@capacitor/share'),
    ]);
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => { const r = reader.result as string; const i = r.indexOf(','); resolve(i >= 0 ? r.substring(i + 1) : r); };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    const written = await Filesystem.writeFile({ path: filename, data: base64, directory: Directory.Cache });
    try {
      await Share.share({ title: filename, text: shareText, url: written.uri, dialogTitle: 'Excelファイルを共有/保存' });
    } catch (e: any) {
      if (e?.message && String(e.message).toLowerCase().includes('cancel')) return 'cancelled';
      throw e;
    }
    return 'saved';
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.rel = 'noopener';
  document.body.appendChild(a); a.click();
  setTimeout(() => { try { document.body.removeChild(a); URL.revokeObjectURL(url); } catch {} }, 1000);
  return 'saved';
}

/** ファイル名に使う「団体名_YYYYMMDD」 */
export function fileStamp(organizationName: string): string {
  const now = new Date();
  const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  return `${(organizationName || '団体').replace(/[\\/:*?"<>|]/g, '_')}_${ymd}`;
}
