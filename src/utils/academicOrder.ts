// 学科の並び順（業務上の固定順）。
// 出席状況Excel・出席マトリクスの「学科順」並び替えやシート分けで共通利用する。
// 一覧にない学科はリストの後ろ、未設定(空)は最後にまとめる。
export const ACADEMIC_ORDER = [
  '医療情報学科',
  '社会福祉学科',
  '健康栄養学科',
  '薬学科',
  '子ども教育学科',
  '生物生産学科',
  '看護学科',
  '理学療法学科',
  '心理学科',
];

// 学科の並び順ランク（小さいほど先頭）。
// 未設定(空)=1000(最後)、一覧にない学科=900(未設定の手前)。
export function academicRank(name?: string): number {
  const v = (name || '').trim();
  if (!v) return 1000;
  const i = ACADEMIC_ORDER.indexOf(v);
  return i === -1 ? 900 : i;
}

// 学科比較（昇順）。同ランク（一覧外の学科同士）は名前で安定化する。
export function compareAcademic(a?: string, b?: string): number {
  const r = academicRank(a) - academicRank(b);
  if (r !== 0) return r;
  return (a || '').localeCompare(b || '', 'ja');
}
