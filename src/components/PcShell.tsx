import React, { useEffect, useRef, useState } from 'react';
import {
  Home, Newspaper, Calendar, Wallet, Folder, FileText, BookOpen, Package, ClipboardList, Clock, Users, LayoutGrid,
  Link2, KeyRound, MessageCircle, Settings, Shield, ChevronsUpDown, ChevronDown, RefreshCw, Bell, LogOut, Check, Plus,
} from 'lucide-react';
import { OrgIcon } from './OrgIcon';
import { isNativeApp } from '../utils/nativePushNotification';

/** 左メニューの行き先。Dashboard がこのキーを今の画面の状態に読み替える。 */
export type PcNavKey =
  | 'home' | 'board' | 'calendar' | 'accounting' | 'projects'
  | 'minutes' | 'manual' | 'equipment' | 'survey' | 'schedule' | 'members' | 'deptMembers'
  | 'drive' | 'googleAuth' | 'line' | 'settings' | 'adminSettings';

type Item = { key: PcNavKey; label: string; icon: typeof Home; badge?: number };

interface PcSidebarProps {
  organizationName: string;
  organizationId: string;
  /** 所属している団体。左上のメニューに並べる */
  organizations: { id: string; name: string }[];
  active: PcNavKey | null;
  onNavigate: (key: PcNavKey) => void;
  /** メニューで別の団体を選んだとき。その場で切り替える */
  onSwitchOrganization: (organizationId: string) => void;
  /** 団体選択の画面へ進む(参加・作成はそこで行う) */
  onOpenOrganizationSelector: () => void;
  badges: { board: number; accounting: number; projects: number };
  isAdmin: boolean;
  hasDepartments: boolean;
  /** Google認証を左メニューに出すか (管理者以外は設定済みのときだけ) */
  showGoogleAuth?: boolean;
}

/** PC 版の左メニュー。よく使う5つを大きく、残りを「そのほかの機能」にまとめる。 */
export function PcSidebar({ organizationName, organizationId, organizations, active, onNavigate, onSwitchOrganization, onOpenOrganizationSelector, badges, isAdmin, hasDepartments, showGoogleAuth = true }: PcSidebarProps) {
  const [orgOpen, setOrgOpen] = useState(false);
  const orgWrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!orgOpen) return;
    const onDown = (e: MouseEvent) => { if (orgWrapRef.current && !orgWrapRef.current.contains(e.target as Node)) setOrgOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setOrgOpen(false); } };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [orgOpen]);
  // 一覧にいまの団体が無い(読み込み前など)ときも、いまの団体は必ず出す
  const orgList = organizations.some(o => o.id === organizationId)
    ? organizations
    : [{ id: organizationId, name: organizationName }, ...organizations];
  const main: Item[] = [
    { key: 'home', label: 'ホーム', icon: Home },
    { key: 'board', label: 'ボード', icon: Newspaper, badge: badges.board },
    { key: 'calendar', label: 'スケジュール', icon: Calendar },
    { key: 'accounting', label: '会計', icon: Wallet, badge: badges.accounting },
    { key: 'projects', label: '案件', icon: Folder, badge: badges.projects },
  ];
  const rest: Item[] = [
    { key: 'minutes', label: '議事録', icon: FileText },
    { key: 'manual', label: 'マニュアル', icon: BookOpen },
    { key: 'equipment', label: '備品', icon: Package },
    { key: 'survey', label: 'アンケート', icon: ClipboardList },
    { key: 'schedule', label: '日程調整', icon: Clock },
    { key: 'members', label: 'メンバー管理', icon: Users },
    ...(hasDepartments ? [{ key: 'deptMembers' as const, label: '部門別メンバー', icon: LayoutGrid }] : []),
  ];
  const line: Item[] = [{ key: 'line', label: 'LINE連携', icon: MessageCircle }];
  const google: Item[] = [
    // Drive はアプリ版では出さない (PC 幅のアプリはまず無いが、念のためそろえる)
    ...(isNativeApp() ? [] : [{ key: 'drive' as const, label: 'Google Drive', icon: Link2 }]),
    ...(showGoogleAuth ? [{ key: 'googleAuth' as const, label: 'Google認証', icon: KeyRound }] : []),
  ];
  const foot: Item[] = [
    { key: 'settings', label: '設定', icon: Settings },
    ...(isAdmin ? [{ key: 'adminSettings' as const, label: '管理者設定', icon: Shield }] : []),
  ];
  const row = (it: Item, small: boolean) => (
    <button
      key={it.key}
      className={`pc-nav-item${small ? ' is-small' : ''}${active === it.key ? ' is-on' : ''}`}
      aria-current={active === it.key ? 'page' : undefined}
      onClick={() => onNavigate(it.key)}
    >
      <it.icon aria-hidden="true" />
      <span>{it.label}</span>
      {!!it.badge && it.badge > 0 && <b className="pc-count">{it.badge > 99 ? '99+' : it.badge}</b>}
    </button>
  );
  return (
    <nav className="pc pc-side" aria-label="メインメニュー">
      <div className="pc-org-wrap" ref={orgWrapRef}>
        <button className="pc-org" onClick={() => setOrgOpen(o => !o)} aria-haspopup="menu" aria-expanded={orgOpen} aria-label={`団体を切り替える（いまは${organizationName}）`}>
          <OrgIcon className="pc-logo" organizationId={organizationId} organizationName={organizationName} />
          <span className="pc-org-text">
            <span className="pc-org-name">{organizationName}</span>
            <span className="pc-org-sub">団体を切り替える</span>
          </span>
          <ChevronsUpDown aria-hidden="true" className="pc-org-chev" />
        </button>
        {orgOpen && (
          <div className="pc-menu pc-org-menu" role="menu">
            {orgList.map(o => {
              const on = o.id === organizationId;
              return (
                <button
                  key={o.id}
                  role="menuitemradio"
                  aria-checked={on}
                  className={on ? 'is-on' : undefined}
                  onClick={() => { setOrgOpen(false); if (!on) onSwitchOrganization(o.id); }}
                >
                  <OrgIcon className="pc-logo is-small" organizationId={o.id} organizationName={o.name} />
                  <span className="pc-org-menu-name">{o.name}</span>
                  {on && <Check aria-hidden="true" className="pc-org-check" />}
                </button>
              );
            })}
            <div className="pc-menu-sep" role="separator" />
            <button role="menuitem" onClick={() => { setOrgOpen(false); onOpenOrganizationSelector(); }}>
              <span className="pc-org-menu-ic" aria-hidden="true"><Plus /></span>
              <span className="pc-org-menu-name">団体に参加・作成</span>
            </button>
          </div>
        )}
      </div>
      <div className="pc-nav">{main.map(it => row(it, false))}</div>
      <div className="pc-nav is-rest">
        <div className="pc-nav-label">そのほかの機能</div>
        {rest.map(it => row(it, true))}
      </div>
      <div className="pc-nav is-rest">
        <div className="pc-nav-label">LINE</div>
        {line.map(it => row(it, true))}
      </div>
      <div className="pc-nav is-rest">
        <div className="pc-nav-label">Google連携</div>
        {google.map(it => row(it, true))}
      </div>
      <div className="pc-nav is-foot">{foot.map(it => row(it, true))}</div>
    </nav>
  );
}

interface PcTopbarProps {
  userName: string;
  /** 年度のボタン。サーバーが年度に対応していないときは null */
  fiscalYear: { year: number; isPast: boolean } | null;
  onOpenFiscalYear: () => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  unreadCount: number;
  onOpenNotifications: () => void;
  onOpenSettings: () => void;
  onLogout: () => void;
}

/** PC 版の上のバー。どの画面でも同じ場所に 年度・更新・通知・自分 を置く。 */
export function PcTopbar({ userName, fiscalYear, onOpenFiscalYear, onRefresh, isRefreshing, unreadCount, onOpenNotifications, onOpenSettings, onLogout }: PcTopbarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setMenuOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setMenuOpen(false); } };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [menuOpen]);
  return (
    <div className="pc pc-util">
      {fiscalYear && (
        <button className={`pc-year${fiscalYear.isPast ? ' is-past' : ''}`} onClick={onOpenFiscalYear} aria-label={`年度を切り替える（いまは${fiscalYear.year}年度）`}>
          {fiscalYear.year}年度<ChevronDown aria-hidden="true" />
        </button>
      )}
      <button className="pc-icon-btn" onClick={onRefresh} disabled={isRefreshing} aria-label="最新の状態に更新">
        <RefreshCw aria-hidden="true" className={isRefreshing ? 'animate-spin' : ''} />
      </button>
      <button className="pc-icon-btn" onClick={onOpenNotifications} aria-label={unreadCount > 0 ? `通知 ${unreadCount}件` : '通知'}>
        <Bell aria-hidden="true" />
        {unreadCount > 0 && <span className="pc-dot" />}
      </button>
      <div className="pc-me-wrap" ref={wrapRef}>
        <button className="pc-me" onClick={() => setMenuOpen(o => !o)} aria-haspopup="menu" aria-expanded={menuOpen}>
          <span className="pc-me-initial" aria-hidden="true">{Array.from(userName.trim())[0] ?? ''}</span>
          <span className="pc-me-name">{userName}</span>
        </button>
        {menuOpen && (
          <div className="pc-menu" role="menu">
            <button role="menuitem" onClick={() => { setMenuOpen(false); onOpenSettings(); }}><Settings aria-hidden="true" />設定</button>
            <button role="menuitem" className="is-danger" onClick={() => { setMenuOpen(false); onLogout(); }}><LogOut aria-hidden="true" />ログアウト</button>
          </div>
        )}
      </div>
    </div>
  );
}
