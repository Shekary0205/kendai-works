import React from 'react';
import {
  ArrowLeft,
  ExternalLink,
  Megaphone,
  Calendar,
  FileText,
  ClipboardList,
  ShieldCheck,
  Info,
  GraduationCap,
} from 'lucide-react';

// 高崎健康福祉大学 UNIVERSAL PASSPORT RX のログイン入口。
// JSF（ViewState 依存）のため掲示/時間割などへの安定したディープリンクは存在しない。
// UA に応じて UNIPA 側が SP 画面へ振り分けるため、PC ログイン URL を共通入口にする。
const UNIPA_URL = 'https://uws.takasaki-u.ac.jp/uprx/up/pk/pky001/Pky00101.xhtml';

// ネイティブは既定ブラウザ（@capacitor/browser）、Web は新規タブで開く。
// ＝ ユーザー自身がログイン済みの UNIPA セッションに乗る（パスワードは保存しない）。
function openUnipa(url: string = UNIPA_URL) {
  const w = window as any;
  const isNative = !!(
    w.Capacitor &&
    ((typeof w.Capacitor.isNativePlatform === 'function' && w.Capacitor.isNativePlatform()) ||
      w.Capacitor.platform === 'android' ||
      w.Capacitor.platform === 'ios')
  );
  if (isNative) {
    import('@capacitor/browser')
      .then((m: any) => {
        if (m?.Browser?.open) m.Browser.open({ url });
        else window.open(url, '_blank');
      })
      .catch(() => window.open(url, '_blank'));
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

interface UnipaFeatureProps {
  onBack: () => void;
}

const FEATURES = [
  {
    icon: Megaphone,
    color: 'text-red-600',
    bg: 'bg-red-100',
    title: '掲示',
    desc: '休講・補講・お知らせ。UNIPA の掲示一覧を開きます。',
  },
  {
    icon: Calendar,
    color: 'text-green-600',
    bg: 'bg-green-100',
    title: '時間割',
    desc: '今日／今週のコマ。授業をタップして詳細へ。',
  },
  {
    icon: FileText,
    color: 'text-blue-600',
    bg: 'bg-blue-100',
    title: '授業資料',
    desc: '各授業の配布資料（PDF など）を閲覧。',
  },
  {
    icon: ClipboardList,
    color: 'text-orange-600',
    bg: 'bg-orange-100',
    title: '課題提出',
    desc: '提出・締切判定はそのまま本物の UNIPA で行います。',
  },
];

export function UnipaFeature({ onBack }: UnipaFeatureProps) {
  return (
    <div className="bg-gray-50" style={{ minHeight: '100%' }}>
      {/* ヘッダー */}
      <div className="bg-white border-b border-gray-200 sticky top-0 z-10">
        <div className="max-w-3xl mx-auto px-4 py-3 flex items-center gap-3">
          <button
            onClick={onBack}
            className="p-2 -ml-2 hover:bg-gray-100 rounded-lg text-gray-600"
            aria-label="戻る"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="flex items-center gap-2">
            <GraduationCap className="w-5 h-5 text-indigo-600" />
            <h1 className="text-gray-900 font-bold">UNIPA 連携</h1>
          </div>
          <span
            className="ml-auto text-xs font-medium px-2 py-1 rounded-full"
            style={{ backgroundColor: '#eef2ff', color: '#4f46e5' }}
          >
            管理者限定・試験運用
          </span>
        </div>
      </div>

      <div className="max-w-3xl mx-auto px-4 py-5 space-y-5">
        {/* ヒーロー：UNIPAを開く */}
        <div
          className="rounded-2xl p-4 shadow-md"
          style={{ background: 'linear-gradient(135deg, #3b82f6 0%, #4f46e5 100%)', color: '#ffffff' }}
        >
          <p className="text-sm mb-1" style={{ color: 'rgba(255,255,255,0.85)' }}>UNIVERSAL PASSPORT RX</p>
          <h2 className="font-bold text-lg mb-3" style={{ color: '#ffffff' }}>
            あなたの UNIPA を、ワンタップで
          </h2>
          <p className="text-sm leading-relaxed mb-4" style={{ color: 'rgba(255,255,255,0.9)' }}>
            あなた自身がログイン済みのセッションで UNIPA を開きます。
            パスワードはこのアプリに保存しません。
          </p>
          <button
            onClick={() => openUnipa()}
            className="w-full bg-white rounded-xl py-3 font-bold flex items-center justify-center gap-2"
            style={{ color: '#4338ca' }}
          >
            <ExternalLink className="w-5 h-5" />
            UNIPA を開く
          </button>
        </div>

        {/* 機能（現状は UNIPA を開く導線。アプリ内取り込みはネイティブ版で対応予定） */}
        <div>
          <div className="flex items-center justify-between mb-2 px-1">
            <h3 className="text-gray-900 font-bold text-sm">機能</h3>
            <span className="text-xs text-gray-400">タップで UNIPA を開く</span>
          </div>
          <div className="grid grid-cols-2 gap-3">
            {FEATURES.map((f) => {
              const Icon = f.icon;
              return (
                <button
                  key={f.title}
                  onClick={() => openUnipa()}
                  className="bg-white rounded-xl p-4 shadow-sm text-left active:bg-gray-50 transition-colors flex flex-col gap-2"
                >
                  <div className={`w-10 h-10 ${f.bg} rounded-lg flex items-center justify-center`}>
                    <Icon className={`w-5 h-5 ${f.color}`} />
                  </div>
                  <div>
                    <p className="text-gray-900 font-bold text-sm flex items-center gap-1">
                      {f.title}
                      <ExternalLink className="w-3 h-3 text-gray-400" />
                    </p>
                    <p className="text-gray-500 text-xs leading-relaxed" style={{ marginTop: '2px' }}>{f.desc}</p>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* 設計思想 */}
        <div className="bg-white rounded-xl p-4 shadow-sm">
          <div className="flex items-center gap-2 mb-3">
            <ShieldCheck className="w-4 h-4 text-emerald-600" />
            <h3 className="text-gray-900 font-bold text-sm">設計の考え方</h3>
          </div>
          <ul className="space-y-2 text-sm text-gray-600">
            <li className="flex gap-2">
              <span className="text-emerald-600 font-bold">・</span>
              <span>
                <span className="text-gray-900 font-medium">パスワードを保存しない</span>
                ：自分のログイン済みセッションで開くだけ。
              </span>
            </li>
            <li className="flex gap-2">
              <span className="text-emerald-600 font-bold">・</span>
              <span>
                <span className="text-gray-900 font-medium">アカウントロックを回避</span>
                ：自動ログインの連打をしないので一時停止のリスクがない。
              </span>
            </li>
            <li className="flex gap-2">
              <span className="text-emerald-600 font-bold">・</span>
              <span>
                <span className="text-gray-900 font-medium">読むのは綺麗に、書くのは本物で</span>
                ：課題提出は UNIPA 本体にそのまま任せる。
              </span>
            </li>
          </ul>
        </div>

        {/* 制約と次のステップ */}
        <div
          className="rounded-xl p-4"
          style={{ backgroundColor: '#fffbeb', border: '1px solid #fde68a' }}
        >
          <div className="flex items-center gap-2 mb-2">
            <Info className="w-4 h-4" style={{ color: '#d97706' }} />
            <h3 className="font-bold text-sm" style={{ color: '#92400e' }}>
              アプリ内表示（自動取り込み）について
            </h3>
          </div>
          <p className="text-sm leading-relaxed" style={{ color: '#92400e' }}>
            掲示や時間割を「このアプリの中に取り込んで表示」するには利用者の UNIPA セッションが必要ですが、
            Web 版（ブラウザの PWA）は別ドメインの Cookie を扱えないため取り込みができません。
            実現するには ①ネイティブアプリ版（WebView 内で自分のセッションを使って読み取る）か、
            ②UNIPA 側の <span className="font-medium">iCal / RSS などの正規エクスポート</span> が必要です。
          </p>
          <p className="text-sm leading-relaxed mt-2" style={{ color: '#92400e' }}>
            UNIPA にログイン後、<span className="font-medium">時間割の iCal 出力</span>・
            <span className="font-medium">掲示の RSS / メール通知</span>・
            <span className="font-medium">外部連携 / API 設定</span> のメニューがあるか確認できると、
            規約クリーンなまま自動取り込み（Google カレンダー同期や掲示プッシュ通知）まで一気に作れます。
          </p>
        </div>
      </div>
    </div>
  );
}

export default UnipaFeature;
