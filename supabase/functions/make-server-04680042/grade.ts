// 学年の自動繰り上げの計算 (純粋関数。src/utils/profileSetup.test.ts で試験)
// gradeYear が無い人 (この仕組みより前に入力した人) は 2026 年度の学年として扱う
export const GRADE_BASE_YEAR = 2026;

export function currentAcademicYearJst(nowMs: number = Date.now()): number {
  const d = new Date(nowMs + 9 * 60 * 60 * 1000);
  const y = d.getUTCFullYear();
  return d.getUTCMonth() + 1 >= 4 ? y : y - 1;
}

export function computeGradePromotion(meta: any, nowYear: number): { grade: string; gradeYear: number; from: number; to: number } | null {
  const g = parseInt(String(meta?.grade ?? ''), 10);
  if (!Number.isFinite(g) || g <= 0) return null;
  const gy = Number(meta?.gradeYear) || GRADE_BASE_YEAR;
  if (gy >= nowYear) return null;
  const max = meta?.faculty === '薬学部' ? 6 : 4;
  const to = g >= max ? g : Math.min(g + (nowYear - gy), max);
  return { grade: String(to), gradeYear: nowYear, from: g, to };
}

