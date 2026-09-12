import React, { useState, useEffect } from 'react';
import { User, ArrowLeft, Activity, Mail, GraduationCap, Building2, Target, Loader2, Calendar } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { fetchSWR, getCached } from '../utils/dataCache';

interface UserProfileProps {
  userId: string;
  userName: string;
  departments?: string[]; // この団体での所属部門
  onBack: () => void;
}

/** 誕生日 "YYYY-MM-DD" を "YYYY年M月D日" に整形 (形式が違えばそのまま表示) */
function formatBirthday(value: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return value;
  return `${Number(m[1])}年${Number(m[2])}月${Number(m[3])}日`;
}

interface UserProfileData {
  id: string;
  name: string;
  email: string;
  profileImageUrl?: string;
  busynessLevel: number;
  faculty?: string;
  department?: string;
  course?: string;
  grade?: string;
  livingSituation?: string;
  /** 誕生日 (YYYY-MM-DD) */
  birthday?: string;
  goals?: string;
  externalOrganizations?: string[];
  organizations?: { id: string; name: string; position?: string }[];
  timetable?: { [key: string]: string };
}

export function UserProfile({ userId, userName, departments = [], onBack }: UserProfileProps) {
  const supabase = createClient();

  // 同一ユーザーのプロフィール URL。dataCache のキーにもなる。
  const profileUrl = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/${userId}/profile`;

  // 初期 state はキャッシュから同期的に取り出す。
  // → 一度開いたユーザーは次回以降ロード時間ゼロで表示される。
  const initialCached = (() => {
    const c = getCached<any>(profileUrl);
    return c?.data?.success ? (c.data.profile as UserProfileData) : null;
  })();

  const [profile, setProfile] = useState<UserProfileData | null>(initialCached);
  const [loading, setLoading] = useState<boolean>(!initialCached);
  const [error, setError] = useState<string | null>(null);

  // 時間割表示用
  const days = ['月', '火', '水', '木', '金'];
  const periods = [1, 2, 3, 4, 5, 6];

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) {
          if (!cancelled) {
            setError('ログインセッションが切れています');
            setLoading(false);
          }
          return;
        }

        await fetchSWR<any>(
          profileUrl,
          { headers: { Authorization: `Bearer ${session.access_token}` } },
          {
            onCached: (data) => {
              if (cancelled) return;
              if (data?.success && data.profile) {
                setProfile(data.profile);
                setLoading(false);
              }
            },
            onFresh: (data) => {
              if (cancelled) return;
              if (data?.success && data.profile) {
                setProfile(data.profile);
                setError(null);
              } else if (data && !data.success) {
                // キャッシュが古いプロフィール (success:true) でも、最新が
                // success:false ならエラーに切り替える
                setError(data.error || 'プロフィールの取得に失敗しました');
              }
              setLoading(false);
            },
          }
        ).catch((err) => {
          // ネットワーク全失敗 & キャッシュも無い場合
          if (!cancelled && !initialCached) {
            console.error('Fetch user profile error:', err);
            setError('プロフィールの取得に失敗しました');
            setLoading(false);
          }
        });
      } catch (err) {
        if (!cancelled && !initialCached) {
          console.error('Fetch user profile error:', err);
          setError('プロフィールの取得に失敗しました');
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId, profileUrl]);

  const getBusynessLabel = (level: number) => {
    const labels = ['とても余裕', '余裕', '普通', '忙しい', 'とても忙しい'];
    return labels[level - 1] || '普通';
  };

  const getBusynessColor = (level: number) => {
    const colors = [
      'from-green-400 to-green-600',
      'from-blue-400 to-blue-600',
      'from-yellow-400 to-yellow-600',
      'from-orange-400 to-orange-600',
      'from-red-400 to-red-600',
    ];
    return colors[level - 1] || colors[2];
  };

  // エラーかつキャッシュも無い場合だけエラー画面を出す
  // → 既にキャッシュからプロフィールが見えている状態で背景フェッチが失敗しても、
  //   表示中の情報を保持する
  if (error && !profile) {
    return (
      <div className="space-y-6">
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <button
            onClick={onBack}
            className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors"
          >
            <ArrowLeft className="w-5 h-5" />
            戻る
          </button>
          <div className="text-center py-8">
            <p className="text-red-500">{error}</p>
          </div>
        </div>
      </div>
    );
  }

  // ヘッダーに表示する名前は profile が来る前でも props.userName を使う
  const displayName = profile?.name || userName;

  // 所属団体を統合（アプリ内 + 外部）
  const allOrganizations: { name: string; position?: string }[] = [
    ...((profile?.organizations || []).map(org => ({ name: org.name, position: org.position }))),
    ...((profile?.externalOrganizations || []).map(name => ({ name }))),
  ];

  return (
    <div className="space-y-6">
      {/* ヘッダー (キャッシュ無しでも即描画) */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <button
          onClick={onBack}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />
          メンバー一覧に戻る
        </button>
        <div>
          <h2 className="text-gray-900">プロフィール</h2>
          <p className="text-gray-600 mt-1 text-sm sm:text-base">
            {displayName}さんの詳細情報
          </p>
        </div>
      </div>

      {/* プロフィール情報 (まだロード中ならスピナーだけ出す) */}
      {!profile && loading && (
        <div className="bg-white rounded-2xl shadow-lg p-12 flex items-center justify-center">
          <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
        </div>
      )}

      {profile && <>
      {/* プロフィール情報 */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        {/* アイコンと基本情報 */}
        <div className="flex flex-col sm:flex-row items-center sm:items-start gap-4 mb-6">
          <div className="w-16 h-16 rounded-full bg-gradient-to-r from-blue-500 to-indigo-600 flex items-center justify-center overflow-hidden flex-shrink-0">
            {profile.profileImageUrl ? (
              <img src={profile.profileImageUrl} alt={profile.name} className="w-full h-full object-cover" />
            ) : (
              <User className="w-8 h-8 text-white" />
            )}
          </div>
          <div className="text-center sm:text-left">
            <h3 className="text-xl font-bold text-gray-900">{profile.name}</h3>
            <div className="flex items-center justify-center sm:justify-start gap-2 mt-1 text-gray-600">
              <Mail className="w-4 h-4" />
              <span className="text-sm">{profile.email}</span>
            </div>
          </div>
        </div>

        {/* 忙しさメーター */}
        <div className="border-t border-gray-200 pt-6 mb-6">
          <div className="flex items-center gap-2 mb-3">
            <Activity className="w-5 h-5 text-blue-500" />
            <h4 className="font-medium text-gray-900">忙しさ</h4>
          </div>
          <span className={`inline-flex items-center gap-2 px-4 py-2 bg-gradient-to-r ${getBusynessColor(profile.busynessLevel)} text-white rounded-lg shadow-md text-sm`}>
            {getBusynessLabel(profile.busynessLevel)}
          </span>
        </div>

        {/* 詳細情報 */}
        <div className="space-y-6">
          {/* 学部・学科・コース・学年 */}
          {(profile.faculty || profile.department || profile.course || profile.grade || profile.livingSituation || profile.birthday) && (
            <div className="border-t border-gray-200 pt-6">
              <div className="flex items-center gap-2 mb-4">
                <GraduationCap className="w-5 h-5 text-blue-500" />
                <h4 className="font-medium text-gray-900">学籍情報</h4>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {profile.faculty && (
                  <div className="bg-gray-50 rounded-lg p-4">
                    <p className="text-xs text-gray-500 mb-1">学部</p>
                    <p className="text-gray-900">{profile.faculty}</p>
                  </div>
                )}
                {profile.department && (
                  <div className="bg-gray-50 rounded-lg p-4">
                    <p className="text-xs text-gray-500 mb-1">学科</p>
                    <p className="text-gray-900">{profile.department}</p>
                  </div>
                )}
                {profile.course && (
                  <div className="bg-gray-50 rounded-lg p-4">
                    <p className="text-xs text-gray-500 mb-1">コース</p>
                    <p className="text-gray-900">{profile.course}</p>
                  </div>
                )}
                {profile.grade && (
                  <div className="bg-gray-50 rounded-lg p-4">
                    <p className="text-xs text-gray-500 mb-1">学年</p>
                    <p className="text-gray-900">{profile.grade}年</p>
                  </div>
                )}
                {profile.livingSituation && (
                  <div className="bg-gray-50 rounded-lg p-4">
                    <p className="text-xs text-gray-500 mb-1">生活状況</p>
                    <p className="text-gray-900">{profile.livingSituation}</p>
                  </div>
                )}
                {profile.birthday && (
                  <div className="bg-gray-50 rounded-lg p-4">
                    <p className="text-xs text-gray-500 mb-1">誕生日</p>
                    <p className="text-gray-900">{formatBirthday(profile.birthday)}</p>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 所属部門（この団体） */}
          {departments.length > 0 && (
            <div className="border-t border-gray-200 pt-6">
              <div className="flex items-center gap-2 mb-4">
                <Building2 className="w-5 h-5 text-blue-500" />
                <h4 className="font-medium text-gray-900">所属部門</h4>
              </div>
              <div className="flex flex-wrap gap-2">
                {departments.map((d) => (
                  <span key={d} className="inline-flex items-center gap-1 px-3 py-1.5 bg-blue-50 text-blue-700 rounded-lg text-sm">
                    <Building2 className="w-3.5 h-3.5" />{d}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* 目標・やりたいこと */}
          {profile.goals && (
            <div className="border-t border-gray-200 pt-6">
              <div className="flex items-center gap-2 mb-4">
                <Target className="w-5 h-5 text-blue-500" />
                <h4 className="font-medium text-gray-900">目標・やりたいこと</h4>
              </div>
              <div className="bg-gray-50 rounded-lg p-4">
                <p className="text-gray-700 whitespace-pre-wrap">{profile.goals}</p>
              </div>
            </div>
          )}

          {/* 所属団体 */}
          <div className="border-t border-gray-200 pt-6">
            <div className="flex items-center gap-2 mb-4">
              <Building2 className="w-5 h-5 text-blue-500" />
              <h4 className="font-medium text-gray-900">所属団体</h4>
            </div>
            {allOrganizations.length > 0 ? (
              <div className="space-y-2">
                {allOrganizations.map((org, index) => (
                  <div key={index} className="flex items-center gap-3 px-4 py-3 bg-gray-50 rounded-lg">
                    <Building2 className="w-5 h-5 text-blue-500" />
                    <span className="text-gray-900">{org.name}</span>
                    {org.position && (
                      <span className="px-2 py-1 bg-blue-100 text-blue-700 rounded text-xs">
                        {org.position}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-gray-500 text-sm px-4 py-3 bg-gray-50 rounded-lg">
                所属団体は設定されていません
              </p>
            )}
          </div>

          {/* 時間割 */}
          {profile.timetable && Object.keys(profile.timetable).length > 0 && (
            <div className="border-t border-gray-200 pt-6">
              <div className="flex items-center gap-2 mb-4">
                <Calendar className="w-5 h-5 text-blue-500" />
                <h4 className="font-medium text-gray-900">時間割</h4>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-sm">
                  <thead>
                    <tr>
                      <th className="w-12 p-2 bg-gray-100 border border-gray-300 text-gray-700 text-xs">時限</th>
                      {days.map(day => (
                        <th key={day} className="p-2 bg-gray-100 border border-gray-300 text-gray-700 text-xs min-w-[70px]">
                          {day}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {periods.map(period => (
                      <tr key={period}>
                        <td className="p-2 bg-gray-50 border border-gray-300 text-center text-gray-700 font-medium text-xs">
                          {period}限
                        </td>
                        {days.map(day => {
                          const cellKey = `${day}-${period}`;
                          const value = profile.timetable?.[cellKey] || '';

                          return (
                            <td
                              key={cellKey}
                              className="p-1 border border-gray-300"
                            >
                              <div className="min-h-[32px] px-1 py-1 flex items-center justify-center">
                                {value ? (
                                  <span className="text-gray-900 text-xs text-center">{value}</span>
                                ) : (
                                  <span className="text-gray-300 text-xs">-</span>
                                )}
                              </div>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
      </>}
    </div>
  );
}
