import React, { useState, useEffect } from 'react';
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
  Plus,
  Pencil,
  Trash2,
  X,
  ChevronRight,
} from 'lucide-react';
import { useBackButtonClose } from '../hooks/useBackButtonClose';

// 高崎健康福祉大学 UNIVERSAL PASSPORT RX のログイン入口。
// JSF（ViewState依存）のため掲示/時間割などへの安定したディープリンクは存在しない。
// UA に応じて UNIPA 側が SP 画面へ振り分けるため、PC ログイン URL を共通入口にする。
const UNIPA_URL = 'https://uws.takasaki-u.ac.jp/uprx/up/pk/pky001/Pky00101.xhtml';

const TT_KEY = 'unipa_timetable_v1';
const DAYS = ['月', '火', '水', '木', '金', '土'];
const PERIODS = [1, 2, 3, 4, 5, 6, 7];

interface TClass {
  id: string;
  day: number; // 0=月 .. 5=土
  period: number; // 1..7
  name: string;
  teacher?: string;
  code?: string;
}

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

function loadTT(): TClass[] {
  try {
    const raw = localStorage.getItem(TT_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function saveTT(list: TClass[]) {
  try {
    localStorage.setItem(TT_KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}

interface UnipaFeatureProps {
  onBack: () => void;
}

export function UnipaFeature({ onBack }: UnipaFeatureProps) {
  const [view, setView] = useState<'home' | 'timetable'>('home');
  // 時間割ビューでは戻る＝homeへ（homeの戻るは Dashboard 側がフィーチャーを閉じる）
  useBackButtonClose(view === 'timetable', () => setView('home'));

  if (view === 'timetable') {
    return <Timetable onBack={() => setView('home')} />;
  }
  return <UnipaHome onBack={onBack} onOpenTimetable={() => setView('timetable')} />;
}

// ---- ホーム（ランチャー） ----
function UnipaHome({ onBack, onOpenTimetable }: { onBack: () => void; onOpenTimetable: () => void }) {
  const features = [
    {
      icon: Calendar,
      color: 'text-green-600',
      bg: 'bg-green-100',
      title: '時間割',
      desc: '登録した授業を表示。タップでUNIPAの資料・課題へ。',
      onClick: onOpenTimetable,
      external: false,
    },
    {
      icon: Megaphone,
      color: 'text-red-600',
      bg: 'bg-red-100',
      title: '掲示',
      desc: '休講・補講・お知らせ。UNIPAの掲示を開きます。',
      onClick: () => openUnipa(),
      external: true,
    },
    {
      icon: FileText,
      color: 'text-blue-600',
      bg: 'bg-blue-100',
      title: '授業資料',
      desc: '各授業の配布資料（PDFなど）を閲覧。',
      onClick: () => openUnipa(),
      external: true,
    },
    {
      icon: ClipboardList,
      color: 'text-orange-600',
      bg: 'bg-orange-100',
      title: '課題提出',
      desc: '提出・締切判定はそのまま本物のUNIPAで。',
      onClick: () => openUnipa(),
      external: true,
    },
  ];

  return (
    <div className="bg-gray-50" style={{ minHeight: '100%' }}>
      <div className="bg-white border-b border-gray-200 sticky top-0 z-10">
        <div className="max-w-3xl mx-auto px-4 py-3 flex items-center gap-3">
          <button onClick={onBack} className="p-2 -ml-2 hover:bg-gray-100 rounded-lg text-gray-600" aria-label="戻る">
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
        <div
          className="rounded-2xl p-4 shadow-md"
          style={{ background: 'linear-gradient(135deg, #3b82f6 0%, #4f46e5 100%)', color: '#ffffff' }}
        >
          <p className="text-sm mb-1" style={{ color: 'rgba(255,255,255,0.85)' }}>
            UNIVERSAL PASSPORT RX
          </p>
          <h2 className="font-bold text-lg mb-3" style={{ color: '#ffffff' }}>
            あなたの UNIPA を、ワンタップで
          </h2>
          <p className="text-sm leading-relaxed mb-4" style={{ color: 'rgba(255,255,255,0.9)' }}>
            あなた自身がログイン済みのセッションで UNIPA を開きます。パスワードはこのアプリに保存しません。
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

        <div>
          <div className="flex items-center justify-between mb-2 px-1">
            <h3 className="text-gray-900 font-bold text-sm">機能</h3>
          </div>
          <div className="grid grid-cols-2 gap-3">
            {features.map((f) => {
              const Icon = f.icon;
              return (
                <button
                  key={f.title}
                  onClick={f.onClick}
                  className="bg-white rounded-xl p-4 shadow-sm text-left active:bg-gray-50 transition-colors flex flex-col gap-2"
                >
                  <div className={`w-10 h-10 ${f.bg} rounded-lg flex items-center justify-center`}>
                    <Icon className={`w-5 h-5 ${f.color}`} />
                  </div>
                  <div>
                    <p className="text-gray-900 font-bold text-sm flex items-center gap-1">
                      {f.title}
                      {f.external ? (
                        <ExternalLink className="w-3 h-3 text-gray-400" />
                      ) : (
                        <ChevronRight className="w-3 h-3 text-gray-400" />
                      )}
                    </p>
                    <p className="text-gray-500 text-xs leading-relaxed" style={{ marginTop: '2px' }}>
                      {f.desc}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="bg-white rounded-xl p-4 shadow-sm">
          <div className="flex items-center gap-2 mb-3">
            <ShieldCheck className="w-4 h-4 text-emerald-600" />
            <h3 className="text-gray-900 font-bold text-sm">設計の考え方</h3>
          </div>
          <ul className="space-y-2 text-sm text-gray-600">
            <li className="flex gap-2">
              <span className="text-emerald-600 font-bold">・</span>
              <span>
                <span className="text-gray-900 font-medium">パスワードを保存しない</span>：自分のログイン済みセッションで開くだけ。
              </span>
            </li>
            <li className="flex gap-2">
              <span className="text-emerald-600 font-bold">・</span>
              <span>
                <span className="text-gray-900 font-medium">アカウントロックを回避</span>：自動ログインの連打をしない。
              </span>
            </li>
            <li className="flex gap-2">
              <span className="text-emerald-600 font-bold">・</span>
              <span>
                <span className="text-gray-900 font-medium">読むのは綺麗に、書くのは本物で</span>：課題提出はUNIPA本体に任せる。
              </span>
            </li>
          </ul>
        </div>

        <div className="rounded-xl p-4" style={{ backgroundColor: '#fffbeb', border: '1px solid #fde68a' }}>
          <div className="flex items-center gap-2 mb-2">
            <Info className="w-4 h-4" style={{ color: '#d97706' }} />
            <h3 className="font-bold text-sm" style={{ color: '#92400e' }}>
              自動取り込みについて
            </h3>
          </div>
          <p className="text-sm leading-relaxed" style={{ color: '#92400e' }}>
            時間割は今のところ<span className="font-medium">手動登録</span>です（UNIPAにiCal/API出力が無いため）。
            掲示や時間割の<span className="font-medium">自動取り込み</span>はAndroidアプリ版でUNIPAの画面を読み取る方式が必要で、
            実機調整のうえ順次対応します。
          </p>
        </div>
      </div>
    </div>
  );
}

// ---- 時間割（手動登録＋タップでUNIPA） ----
function Timetable({ onBack }: { onBack: () => void }) {
  const [classes, setClasses] = useState<TClass[]>(() => loadTT());
  const [editing, setEditing] = useState<TClass | null>(null);
  const [selected, setSelected] = useState<TClass | null>(null);

  useEffect(() => {
    saveTT(classes);
  }, [classes]);

  const usedDays = DAYS.map((_, d) => d).filter((d) => classes.some((c) => c.day === d));
  const daysToShow = usedDays.length ? usedDays : [0, 1, 2, 3, 4];

  const upsert = (cls: TClass) => {
    setClasses((prev) => {
      const exists = prev.some((c) => c.id === cls.id);
      return exists ? prev.map((c) => (c.id === cls.id ? cls : c)) : [...prev, cls];
    });
    setEditing(null);
  };
  const remove = (id: string) => {
    setClasses((prev) => prev.filter((c) => c.id !== id));
    setSelected(null);
  };

  const newId = () => `c_${classes.length}_${classes.reduce((a, c) => a + c.period + c.day, 0)}_${classes.length + 1}`;

  return (
    <div className="bg-gray-50" style={{ minHeight: '100%' }}>
      <div className="bg-white border-b border-gray-200 sticky top-0 z-10">
        <div className="max-w-3xl mx-auto px-4 py-3 flex items-center gap-3">
          <button onClick={onBack} className="p-2 -ml-2 hover:bg-gray-100 rounded-lg text-gray-600" aria-label="戻る">
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="flex items-center gap-2">
            <Calendar className="w-5 h-5 text-green-600" />
            <h1 className="text-gray-900 font-bold">時間割</h1>
          </div>
          <button
            onClick={() => setEditing({ id: newId(), day: 0, period: 1, name: '', teacher: '', code: '' })}
            className="ml-auto flex items-center gap-1 text-white text-sm font-medium px-3 py-1.5 rounded-lg"
            style={{ backgroundColor: '#16a34a' }}
          >
            <Plus className="w-4 h-4" />
            授業を追加
          </button>
        </div>
      </div>

      <div className="max-w-3xl mx-auto px-4 py-5 space-y-5">
        {classes.length === 0 && (
          <div className="bg-white rounded-xl p-6 shadow-sm text-center">
            <Calendar className="w-10 h-10 text-gray-300 mx-auto mb-3" />
            <p className="text-gray-600 text-sm leading-relaxed">
              授業がまだ登録されていません。<br />
              右上の「授業を追加」から登録してください。
            </p>
          </div>
        )}

        {daysToShow.map((d) => {
          const dayClasses = classes
            .filter((c) => c.day === d)
            .sort((a, b) => a.period - b.period);
          if (classes.length > 0 && dayClasses.length === 0) return null;
          return (
            <div key={d}>
              <h3 className="text-gray-900 font-bold text-sm mb-2 px-1">{DAYS[d]}曜日</h3>
              <div className="space-y-2">
                {dayClasses.length === 0 && (
                  <p className="text-gray-400 text-xs px-1">授業なし</p>
                )}
                {dayClasses.map((c) => (
                  <button
                    key={c.id}
                    onClick={() => setSelected(c)}
                    className="w-full bg-white rounded-xl p-3 shadow-sm flex items-center gap-3 text-left active:bg-gray-50 transition-colors"
                  >
                    <div
                      className="w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 font-bold text-sm"
                      style={{ backgroundColor: '#dcfce7', color: '#15803d' }}
                    >
                      {c.period}限
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-gray-900 font-medium text-sm truncate">{c.name || '（無題）'}</p>
                      <p className="text-gray-500 text-xs truncate">
                        {[c.teacher, c.code].filter(Boolean).join(' ・ ') || '詳細未登録'}
                      </p>
                    </div>
                    <ChevronRight className="w-4 h-4 text-gray-400 flex-shrink-0" />
                  </button>
                ))}
              </div>
            </div>
          );
        })}

        <p className="text-gray-400 text-xs text-center leading-relaxed">
          登録内容はこの端末に保存されます。<br />
          自動取り込み（Androidアプリ版）は順次対応予定です。
        </p>
      </div>

      {/* 授業タップ → アクションシート */}
      {selected && (
        <ClassActionSheet
          cls={selected}
          onClose={() => setSelected(null)}
          onEdit={() => {
            setEditing(selected);
            setSelected(null);
          }}
          onDelete={() => remove(selected.id)}
        />
      )}

      {/* 追加 / 編集 モーダル */}
      {editing && (
        <ClassEditModal
          initial={editing}
          isNew={!classes.some((c) => c.id === editing.id)}
          onCancel={() => setEditing(null)}
          onSave={upsert}
        />
      )}
    </div>
  );
}

function ClassActionSheet({
  cls,
  onClose,
  onEdit,
  onDelete,
}: {
  cls: TClass;
  onClose: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/50"
      onClick={onClose}
      onTouchMove={(e) => e.preventDefault()}
    >
      <div
        className="bg-white w-full max-w-md sm:rounded-2xl rounded-t-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        onTouchMove={(e) => e.stopPropagation()}
      >
        <div className="p-4 border-b border-gray-100">
          <p className="text-gray-900 font-bold">{cls.name || '（無題）'}</p>
          <p className="text-gray-500 text-sm mt-1">
            {DAYS[cls.day]}曜 {cls.period}限{cls.teacher ? ` ・ ${cls.teacher}` : ''}
            {cls.code ? ` ・ ${cls.code}` : ''}
          </p>
        </div>
        <div className="p-3 space-y-2">
          <button
            onClick={() => {
              openUnipa();
              onClose();
            }}
            className="w-full flex items-center justify-center gap-2 text-white font-medium py-3 rounded-xl"
            style={{ background: 'linear-gradient(135deg, #3b82f6 0%, #4f46e5 100%)' }}
          >
            <ExternalLink className="w-4 h-4" />
            UNIPAで授業資料・課題を開く
          </button>
          <p className="text-gray-400 text-xs text-center px-2">
            ※ UNIPAのトップが開きます。科目コード「{cls.code || '—'}」の授業を選んでください
            （JSFの仕様で個別ページへの直リンクは不可）。
          </p>
          <div className="flex gap-2 pt-1">
            <button
              onClick={onEdit}
              className="flex-1 flex items-center justify-center gap-1 text-gray-700 bg-gray-100 font-medium py-2.5 rounded-xl active:bg-gray-200"
            >
              <Pencil className="w-4 h-4" />
              編集
            </button>
            <button
              onClick={onDelete}
              className="flex-1 flex items-center justify-center gap-1 font-medium py-2.5 rounded-xl active:opacity-80"
              style={{ backgroundColor: '#fee2e2', color: '#dc2626' }}
            >
              <Trash2 className="w-4 h-4" />
              削除
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function ClassEditModal({
  initial,
  isNew,
  onCancel,
  onSave,
}: {
  initial: TClass;
  isNew: boolean;
  onCancel: () => void;
  onSave: (c: TClass) => void;
}) {
  const [name, setName] = useState(initial.name);
  const [day, setDay] = useState(initial.day);
  const [period, setPeriod] = useState(initial.period);
  const [teacher, setTeacher] = useState(initial.teacher || '');
  const [code, setCode] = useState(initial.code || '');

  const inputStyle = { fontSize: '16px' } as const;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/50"
      onClick={onCancel}
      onTouchMove={(e) => e.preventDefault()}
    >
      <div
        className="bg-white w-full max-w-md sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden"
        style={{ maxHeight: '90vh' }}
        onClick={(e) => e.stopPropagation()}
        onTouchMove={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between p-4 border-b border-gray-200">
          <h3 className="text-gray-900 font-bold">{isNew ? '授業を追加' : '授業を編集'}</h3>
          <button onClick={onCancel} className="p-1.5 hover:bg-gray-100 rounded-lg">
            <X className="w-5 h-5 text-gray-600" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-4" style={{ overscrollBehavior: 'contain' }}>
          <div>
            <label className="block text-gray-700 text-sm mb-1">科目名 *</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例: マルチメディアII"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg outline-none focus:ring-2 focus:ring-blue-500"
              style={inputStyle}
              autoFocus
            />
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-gray-700 text-sm mb-1">曜日</label>
              <select
                value={day}
                onChange={(e) => setDay(Number(e.target.value))}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                style={inputStyle}
              >
                {DAYS.map((d, i) => (
                  <option key={i} value={i}>
                    {d}曜日
                  </option>
                ))}
              </select>
            </div>
            <div className="flex-1">
              <label className="block text-gray-700 text-sm mb-1">時限</label>
              <select
                value={period}
                onChange={(e) => setPeriod(Number(e.target.value))}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                style={inputStyle}
              >
                {PERIODS.map((p) => (
                  <option key={p} value={p}>
                    {p}限
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div>
            <label className="block text-gray-700 text-sm mb-1">教員（任意）</label>
            <input
              type="text"
              value={teacher}
              onChange={(e) => setTeacher(e.target.value)}
              placeholder="例: 田村 拓郎"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg outline-none focus:ring-2 focus:ring-blue-500"
              style={inputStyle}
            />
          </div>
          <div>
            <label className="block text-gray-700 text-sm mb-1">科目コード（任意）</label>
            <input
              type="text"
              inputMode="numeric"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="例: 1100007400"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg outline-none focus:ring-2 focus:ring-blue-500"
              style={inputStyle}
            />
          </div>
        </div>
        <div className="p-4 border-t border-gray-200 flex gap-2">
          <button
            onClick={onCancel}
            className="flex-1 text-gray-700 bg-gray-100 font-medium py-2.5 rounded-xl active:bg-gray-200"
          >
            キャンセル
          </button>
          <button
            onClick={() => onSave({ id: initial.id, day, period, name: name.trim(), teacher: teacher.trim(), code: code.trim() })}
            disabled={!name.trim()}
            className="flex-1 text-white font-medium py-2.5 rounded-xl disabled:opacity-50"
            style={{ backgroundColor: '#16a34a' }}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  );
}

export default UnipaFeature;
