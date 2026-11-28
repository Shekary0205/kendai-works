import React, { useState, useEffect } from 'react';
import { User, ChevronLeft, Mail, Loader2 } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { fetchSWR, getCached } from '../utils/dataCache';

interface UserProfileProps {
  userId: string;
  userName: string;
  departments?: string[]; // この団体での所属部門
  /** 一覧で表示していたアイコンの URL。端末に読み込み済みなので、これを使うとすぐ出る */
  imageUrl?: string | null;
  onBack: () => void;
  /** PC の右側に埋め込むとき。自前のヘッダーと外枠を出さない */
  embedded?: boolean;
  /** ヘッダー右に置くボタン (メンバー管理の操作メニューなど) */
  headerRight?: React.ReactNode;
  /** アイコンと名前のすぐ下に差し込む中身 (この団体での権限・役職・部門など) */
  orgSection?: React.ReactNode;
  /** 戻るときの動き */
  animClass?: string;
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
  /** ふりがな (本人が設定で入力したときだけ) */
  nameKana?: string;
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

export function UserProfile({ userId, userName, departments = [], imageUrl, onBack, embedded, headerRight, orgSection, animClass = 'kw-enter' }: UserProfileProps) {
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

  const getBusynessPill = (level: number) => {
    const classes = ['is-ok', 'is-ok', 'is-info', 'is-wait', 'is-ng'];
    return classes[level - 1] || classes[2];
  };


  const root: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };

  const header = embedded ? null : (
    <header className="kw-top is-sub">
      <button className="kw-icon-btn" aria-label="戻る" onClick={onBack}><ChevronLeft /></button>
      <h1>プロフィール</h1>
      {headerRight ?? <span className="kw-top-space" />}
    </header>
  );
  const rootClass = embedded ? 'kw-swap' : `kw ${animClass}`;
  const rootStyle: React.CSSProperties = embedded ? { display: 'flex', flexDirection: 'column', maxWidth: 820, width: '100%', margin: '0 auto' } : root;

  // エラーかつキャッシュも無い場合だけエラー画面を出す
  // → 既にキャッシュからプロフィールが見えている状態で背景フェッチが失敗しても、
  //   表示中の情報を保持する
  if (error && !profile) {
    return (
      <div className={rootClass} style={rootStyle}>
        {header}
        <main className="kw-body" style={{ gap: 16 }}>
          <div className="kw-note is-ng" style={{ background: 'var(--kw-ng-soft)', color: 'var(--kw-ng)' }}>{error}</div>
        </main>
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

  const infoRows: { label: string; value: string }[] = profile ? [
    profile.faculty ? { label: '学部', value: profile.faculty } : null,
    profile.department ? { label: '学科', value: profile.department } : null,
    profile.course ? { label: 'コース', value: profile.course } : null,
    profile.grade ? { label: '学年', value: `${profile.grade}年` } : null,
    profile.livingSituation ? { label: '生活状況', value: profile.livingSituation } : null,
    profile.birthday ? { label: '誕生日', value: formatBirthday(profile.birthday) } : null,
  ].filter((r): r is { label: string; value: string } => r !== null) : [];

  return (
    <div className={rootClass} style={rootStyle}>
      {header}

      <main className="kw-body" style={{ gap: 16 }}>
        {/* プロフィール情報 (まだロード中ならスピナーだけ出す) */}
        {!profile && loading && (
          <div className="kw-card" style={{ alignItems: 'center', padding: 48 }}>
            <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} aria-label="読み込み中" />
          </div>
        )}

        {profile && <>
          {/* アイコンと基本情報 */}
          <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', gap: 10 }}>
            <div className="kw-avatar" style={{ width: 72, height: 72, overflow: 'hidden' }}>
              {/* 一覧のアイコンと同じ URL を優先する (サーバーは開くたびに別の URL を付けるため、
                  そちらを使うと毎回読み込み直しになり、表示まで少し待つ) */}
              {(imageUrl || profile.profileImageUrl) ? (
                <img src={(imageUrl || profile.profileImageUrl)!} alt={profile.name} decoding="async" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
              ) : (
                <User style={{ width: 34, height: 34 }} />
              )}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, maxWidth: '100%' }}>
              {profile.nameKana && <span className="kw-sub" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{profile.nameKana}</span>}
              <h2 style={{ fontSize: 20, fontWeight: 700 }}>{displayName}</h2>
            </div>
            <div className="kw-sub" style={{ display: 'flex', alignItems: 'center', gap: 6, maxWidth: '100%' }}>
              <Mail style={{ width: 16, height: 16 }} />
              <span className="kw-ellip">{profile.email}</span>
            </div>
          </div>

          {orgSection}

          {/* 忙しさ */}
          <section className="kw-sec">
            <div className="kw-sec-h"><h2>忙しさ</h2></div>
            <div className="kw-group">
              <div className="kw-row">
                <span className="kw-row-main"><b>現在の忙しさ</b></span>
                <span className={`kw-pill ${getBusynessPill(profile.busynessLevel)}`}>{getBusynessLabel(profile.busynessLevel)}</span>
              </div>
            </div>
          </section>

          {/* 学部・学科・コース・学年 */}
          {infoRows.length > 0 && (
            <section className="kw-sec">
              <div className="kw-sec-h"><h2>学籍情報</h2></div>
              <div className="kw-group">
                {infoRows.map((r) => (
                  <div key={r.label} className="kw-row" style={{ minHeight: 56 }}>
                    <span className="kw-sub" style={{ width: 72, flex: 'none' }}>{r.label}</span>
                    <b style={{ flex: 1, minWidth: 0, fontSize: 15, fontWeight: 600, textAlign: 'right', wordBreak: 'break-all' }}>{r.value}</b>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* 所属部門（この団体） */}
          {departments.length > 0 && !orgSection && (
            <section className="kw-sec">
              <div className="kw-sec-h"><h2>所属部門</h2></div>
              <div className="kw-card" style={{ padding: 16 }}>
                <div className="kw-chips">
                  {departments.map((d) => (
                    <span key={d} className="kw-chip is-on" style={{ boxShadow: 'none' }}>{d}</span>
                  ))}
                </div>
              </div>
            </section>
          )}

          {/* 目標・やりたいこと */}
          {profile.goals && (
            <section className="kw-sec">
              <div className="kw-sec-h"><h2>目標・やりたいこと</h2></div>
              <div className="kw-card">
                <p style={{ lineHeight: 1.7, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{profile.goals}</p>
              </div>
            </section>
          )}

          {/* 所属団体 */}
          <section className="kw-sec">
            <div className="kw-sec-h"><h2>所属団体</h2></div>
            {allOrganizations.length > 0 ? (
              <div className="kw-group">
                {allOrganizations.map((org, index) => (
                  <div key={index} className="kw-row">
                    <span className="kw-row-main"><b>{org.name}</b></span>
                    {org.position && <span className="kw-pill is-info">{org.position}</span>}
                  </div>
                ))}
              </div>
            ) : (
              <div className="kw-card"><p className="kw-sub">所属団体は設定されていません</p></div>
            )}
          </section>

          {/* 時間割 */}
          {profile.timetable && Object.keys(profile.timetable).length > 0 && (
            <section className="kw-sec">
              <div className="kw-sec-h"><h2>時間割</h2></div>
              <div className="kw-card" style={{ padding: 10, overflowX: 'auto' }}>
                <div style={{ display: 'grid', gridTemplateColumns: `28px repeat(${days.length}, minmax(52px, 1fr))`, gap: 4, minWidth: 300 }}>
                  <span />
                  {days.map(day => (
                    <span key={day} className="kw-sub" style={{ textAlign: 'center', fontWeight: 700, padding: '4px 0' }}>{day}</span>
                  ))}
                  {periods.map(period => (
                    <React.Fragment key={period}>
                      <span className="kw-sub kw-num" style={{ display: 'grid', placeItems: 'center', fontWeight: 700 }}>{period}</span>
                      {days.map(day => {
                        const cellKey = `${day}-${period}`;
                        const value = profile.timetable?.[cellKey] || '';
                        return (
                          <div
                            key={cellKey}
                            aria-label={`${day}曜 ${period}限 ${value || '未設定'}`}
                            style={{ minHeight: 52, borderRadius: 12, background: value ? 'var(--kw-p-soft)' : 'var(--kw-soft)', color: value ? 'var(--kw-text)' : '#B4BAC4', fontSize: 12, fontWeight: 600, lineHeight: 1.3, padding: '4px 3px', wordBreak: 'break-all', minWidth: 0, display: 'grid', placeItems: 'center', textAlign: 'center' }}
                          >
                            {value || '-'}
                          </div>
                        );
                      })}
                    </React.Fragment>
                  ))}
                </div>
              </div>
            </section>
          )}
        </>}
      </main>
    </div>
  );
}
