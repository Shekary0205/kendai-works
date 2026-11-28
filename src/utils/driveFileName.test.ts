import { describe, it, expect } from 'vitest';
import { driveFileName } from './driveApi';

describe('driveFileName', () => {
  it('サーバーの名前が読めればそれを使う', () => {
    expect(driveFileName('しおり.docx', 'しおり', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe('しおり.docx');
  });
  it('読めないときは一覧の名前に拡張子を補う (Google ドキュメントの書き出し)', () => {
    expect(driveFileName(null, '冬合宿のしおり', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe('冬合宿のしおり.docx');
    expect(driveFileName('file', '冬合宿のしおり', 'application/pdf')).toBe('冬合宿のしおり.pdf');
  });
  it('拡張子がもう付いていれば足さない', () => {
    expect(driveFileName('', '集合写真.JPG', 'image/jpeg')).toBe('集合写真.JPG');
    expect(driveFileName('', '展示.pdf', 'application/pdf')).toBe('展示.pdf');
  });
  it('種類が分からなければ一覧の名前のまま', () => {
    expect(driveFileName('', 'data.bin', 'application/octet-stream')).toBe('data.bin');
    expect(driveFileName('', '', 'application/octet-stream')).toBe('ファイル');
  });
});

describe('driveFileName (拡張子の違い)', () => {
  it('よく知られた別の拡張子なら足さない', () => {
    expect(driveFileName('', '集合写真.jpg', 'image/png')).toBe('集合写真.jpg');
  });
});
