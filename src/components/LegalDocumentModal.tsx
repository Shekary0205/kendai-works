import React from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useAnimatedModal } from '../hooks/useAnimatedModal';

// ▼ 運営者情報（実際の運営者名・連絡先に更新してください）
const OPERATOR_NAME = 'KENDAI WORKS 運営チーム';
const CONTACT_EMAIL = 'kendai.works.app@gmail.com';
const UPDATED_AT = '2026年6月27日';

export type LegalDocType = 'terms' | 'privacy';

interface Section {
  heading: string;
  body?: string[];
  list?: string[];
  footer?: string[];
}

interface LegalDoc {
  title: string;
  intro: string;
  sections: Section[];
}

const TERMS: LegalDoc = {
  title: '利用規約',
  intro:
    'この利用規約（以下「本規約」といいます）は、KENDAI WORKS（以下「本サービス」といいます）の利用条件を定めるものです。本サービスを利用するすべての方（以下「利用者」といいます）は、本規約に同意した上で本サービスを利用するものとします。',
  sections: [
    {
      heading: '第1条（適用）',
      body: [
        '本規約は、利用者と運営者との間の本サービスの利用に関する一切の関係に適用されます。',
        '運営者が本サービス上で別途定める個別規定やガイドラインは、本規約の一部を構成します。',
      ],
    },
    {
      heading: '第2条（利用登録）',
      body: [
        '本サービスは、原則として高崎健康福祉大学の学生を対象とし、大学から配布されたメールアドレス（学籍番号）および所属団体から発行された招待コードを用いて利用登録を行います。',
        '利用者は、利用登録にあたり次の事項を遵守するものとします。',
      ],
      list: [
        '虚偽の情報を登録しないこと',
        '他人の学籍番号・メールアドレス・招待コードを不正に使用しないこと',
        '運営者が登録を適当でないと判断した場合、登録が承認されないことがあること',
      ],
    },
    {
      heading: '第3条（アカウントの管理）',
      body: [
        '利用者は、自己の責任においてパスワードおよびアカウントを適切に管理するものとします。',
        'パスワードの管理不十分や第三者の使用等によって利用者に生じた損害について、運営者は責任を負いません。',
        'アカウントが第三者に利用されているおそれがある場合は、速やかにパスワードを変更し、運営者に連絡してください。',
      ],
    },
    {
      heading: '第4条（禁止事項）',
      body: ['利用者は、本サービスの利用にあたり、次の行為をしてはなりません。'],
      list: [
        '法令または公序良俗に違反する行為',
        '犯罪行為に関連する行為',
        '運営者、他の利用者、その他の第三者の権利・利益を侵害する行為',
        '他の利用者を誹謗中傷し、または名誉・信用を毀損する行為',
        '他人になりすます行為、または虚偽の情報を登録・投稿する行為',
        '本サービスのサーバーやネットワークに過度な負荷をかける行為、不正アクセスを試みる行為',
        '本サービスを通じて知り得た情報を、所属団体の活動目的の範囲を超えて利用・開示する行為',
        '本サービスを運営者の許可なく商業目的で利用する行為',
        'その他、運営者が不適切と判断する行為',
      ],
    },
    {
      heading: '第5条（投稿・登録コンテンツ）',
      body: [
        'ボードへの投稿、議事録、スケジュール、ファイル等、利用者が本サービスに登録・投稿したコンテンツ（以下「投稿コンテンツ」といいます）の内容について、利用者が一切の責任を負うものとします。',
        '運営者は、投稿コンテンツが本規約に違反すると判断した場合、事前に通知することなく、当該コンテンツを削除し、または非表示にすることができます。',
      ],
    },
    {
      heading: '第6条（本サービスの提供の停止・中断）',
      body: [
        '運営者は、次の場合、利用者へ事前に通知することなく、本サービスの全部または一部の提供を停止・中断することができます。',
      ],
      list: [
        'システムの保守点検または更新を行う場合',
        '地震・停電・火災等の不可抗力により提供が困難となった場合',
        '利用しているクラウドサービス等に障害が発生した場合',
        'その他、運営者が提供が困難と判断した場合',
      ],
    },
    {
      heading: '第7条（利用制限・登録抹消）',
      body: [
        '運営者は、利用者が本規約に違反した場合、事前の通知なく、投稿コンテンツの削除、本サービスの利用制限、または利用者の登録を抹消することができます。',
        'これによって利用者に生じた損害について、運営者は責任を負いません。',
      ],
    },
    {
      heading: '第8条（免責事項）',
      body: [
        '運営者は、本サービスに事実上または法律上の瑕疵（安全性、信頼性、正確性、完全性、有効性、特定目的への適合性等）がないことを、明示的にも黙示的にも保証しません。',
        '運営者は、本サービスに起因して利用者に生じたあらゆる損害について、運営者の故意または重大な過失による場合を除き、責任を負いません。',
        '本サービスの不具合・障害、データの消失・改ざん等について、運営者は可能な範囲で対応に努めますが、その完全な復旧を保証するものではありません。',
        '利用者間または利用者と第三者との間で生じた紛争については、利用者の責任において解決するものとします。',
      ],
    },
    {
      heading: '第9条（サービス内容の変更・終了）',
      body: [
        '運営者は、利用者へ通知することなく、本サービスの内容を変更し、または提供を終了することができます。これによって利用者に生じた損害について、運営者は責任を負いません。',
      ],
    },
    {
      heading: '第10条（本規約の変更）',
      body: [
        '運営者は、必要と判断した場合、利用者に通知することなく本規約を変更することができます。変更後の本規約は、本サービス上に表示した時点から効力を生じるものとします。',
        '変更後に利用者が本サービスを利用した場合、変更後の本規約に同意したものとみなされます。',
      ],
    },
    {
      heading: '第11条（個人情報の取扱い）',
      body: [
        '本サービスにおける個人情報の取扱いについては、別途定める「プライバシーポリシー」によるものとします。',
      ],
    },
    {
      heading: '第12条（準拠法・裁判管轄）',
      body: [
        '本規約の解釈にあたっては、日本法を準拠法とします。',
        '本サービスに関して紛争が生じた場合には、運営者の所在地を管轄する裁判所を専属的合意管轄とします。',
      ],
    },
    {
      heading: 'お問い合わせ',
      body: [`本規約に関するお問い合わせは、${CONTACT_EMAIL} までご連絡ください。`],
    },
  ],
};

const PRIVACY: LegalDoc = {
  title: 'プライバシーポリシー',
  intro:
    'KENDAI WORKS（以下「本サービス」といいます）は、利用者の個人情報を適切に取り扱うことが重要な責務であると考え、以下のとおりプライバシーポリシー（以下「本ポリシー」といいます）を定めます。',
  sections: [
    {
      heading: '1. 取得する情報',
      body: ['本サービスは、サービスの提供にあたり、次の情報を取得します。'],
      list: [
        '登録情報：氏名、学籍番号、大学配布のメールアドレス、学部・学科・学年、所属団体',
        '認証情報：パスワード（暗号化して保管され、運営者がその内容を閲覧することはありません）',
        '利用情報：スケジュール・イベント・出席状況、ボードへの投稿、議事録、会計・備品情報、日程調整・アンケートの回答など、本サービス上で作成・登録されたデータ',
        '技術情報：プッシュ通知用のトークン、端末・ブラウザの種類、アクセス日時、操作ログ等',
      ],
    },
    {
      heading: '2. 利用目的',
      body: ['取得した情報は、次の目的で利用します。'],
      list: [
        '本サービスの提供・運営および本人確認のため',
        '所属団体内での連絡、スケジュール共有、出席管理等の機能を提供するため',
        'プッシュ通知等のお知らせを送信するため',
        '不正利用の防止およびセキュリティの確保のため',
        '本サービスの改善および新機能の開発のため',
        '利用者からのお問い合わせに対応するため',
      ],
    },
    {
      heading: '3. 第三者提供',
      body: [
        '運営者は、次の場合を除き、あらかじめ利用者の同意を得ることなく、個人情報を第三者に提供しません。',
      ],
      list: [
        '法令に基づく場合',
        '人の生命・身体・財産の保護のために必要であり、本人の同意を得ることが困難な場合',
        '本サービスの運営に必要な範囲で、次項の外部サービスに取扱いを委託する場合',
      ],
    },
    {
      heading: '4. 外部サービスの利用',
      body: [
        '本サービスは、運営にあたり次の外部サービスを利用しており、これらのサービスのサーバー（日本国外を含む場合があります）に情報が保管されることがあります。',
      ],
      list: [
        'Supabase（認証・データベース・サーバー機能の提供）',
        'Vercel（アプリケーションのホスティング）',
        'プッシュ通知配信サービス（Web Push / Firebase Cloud Messaging）',
      ],
      footer: [
        '各外部サービスにおける情報の取扱いについては、それぞれの提供事業者が定めるプライバシーポリシーをご確認ください。',
      ],
    },
    {
      heading: '5. 安全管理措置',
      body: [
        '運営者は、取得した個人情報の漏えい、滅失またはき損の防止その他の安全管理のために、通信の暗号化やアクセス制限等の必要かつ適切な措置を講じます。',
      ],
    },
    {
      heading: '6. 個人情報の保存期間',
      body: [
        '取得した情報は、利用目的の達成に必要な期間、保管します。利用者が退会した場合または所属団体が削除された場合、関連するデータは合理的な期間内に削除または匿名化されます。',
        'ただし、法令により保存が義務付けられている情報については、当該期間保管します。',
      ],
    },
    {
      heading: '7. 利用者の権利',
      body: [
        '利用者は、自己の個人情報について、開示・訂正・追加・削除・利用停止を求めることができます。',
        'プロフィール情報の一部は、本サービスの設定画面からご自身で変更できます。その他のご請求については、お問い合わせ窓口までご連絡ください。',
      ],
    },
    {
      heading: '8. Cookie・ローカルストレージ',
      body: [
        '本サービスは、ログイン状態の維持や表示の高速化のために、Cookieおよびブラウザのローカルストレージを使用します。',
        'ブラウザの設定によりこれらを無効にできますが、その場合、本サービスの一部機能が利用できなくなることがあります。',
      ],
    },
    {
      heading: '9. プッシュ通知',
      body: [
        '利用者が同意した場合、本サービスはお知らせのためにプッシュ通知を送信します。プッシュ通知は、端末またはブラウザの設定、および本サービスの設定画面からいつでも無効にできます。',
      ],
    },
    {
      heading: '10. 未成年者の利用',
      body: [
        '未成年者が本サービスを利用する場合は、保護者の同意を得た上でご利用ください。',
      ],
    },
    {
      heading: '11. 本ポリシーの変更',
      body: [
        '運営者は、必要に応じて本ポリシーを変更することがあります。変更後の本ポリシーは、本サービス上に表示した時点から効力を生じます。',
      ],
    },
    {
      heading: '12. お問い合わせ窓口',
      body: [
        '本ポリシーに関するお問い合わせ、および個人情報の取扱いに関するご請求は、下記までご連絡ください。',
        `運営者：${OPERATOR_NAME}`,
        `連絡先：${CONTACT_EMAIL}`,
      ],
    },
  ],
};

const DOCS: Record<LegalDocType, LegalDoc> = { terms: TERMS, privacy: PRIVACY };

interface LegalDocumentModalProps {
  type: LegalDocType;
  onClose: () => void;
}

export function LegalDocumentModal({ type, onClose }: LegalDocumentModalProps) {
  const { render, closing, requestClose } = useAnimatedModal(true, onClose);
  if (!render) return null;

  const doc = DOCS[type];

  return createPortal(
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 ${
        closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'
      }`}
      onClick={requestClose}
    >
      <div
        className={`bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col ${
          closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* ヘッダー */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200">
          <h2 className="text-gray-900 font-bold">{doc.title}</h2>
          <button
            onClick={requestClose}
            className="p-2 hover:bg-gray-100 rounded-full transition-colors"
            aria-label="閉じる"
          >
            <X className="w-5 h-5 text-gray-500" />
          </button>
        </div>

        {/* 本文（スクロール領域） */}
        <div className="overflow-y-auto px-6 py-4">
          <p className="text-sm text-gray-500 mb-4">最終更新日: {UPDATED_AT}</p>
          <p className="text-gray-700 mb-6" style={{ lineHeight: 1.8 }}>
            {doc.intro}
          </p>

          <div className="space-y-5">
            {doc.sections.map((section, i) => (
              <section key={i}>
                <h3 className="text-gray-900 font-semibold mb-2">{section.heading}</h3>
                {section.body?.map((p, j) => (
                  <p key={`b${j}`} className="text-gray-700 mb-2" style={{ lineHeight: 1.8 }}>
                    {p}
                  </p>
                ))}
                {section.list && (
                  <div className="space-y-2 mt-1">
                    {section.list.map((item, k) => (
                      <p
                        key={`l${k}`}
                        className="text-gray-700 flex gap-2"
                        style={{ lineHeight: 1.8 }}
                      >
                        <span className="text-gray-400">・</span>
                        <span>{item}</span>
                      </p>
                    ))}
                  </div>
                )}
                {section.footer?.map((p, j) => (
                  <p
                    key={`f${j}`}
                    className="text-gray-700 mt-2"
                    style={{ lineHeight: 1.8 }}
                  >
                    {p}
                  </p>
                ))}
              </section>
            ))}
          </div>

          <p className="text-sm text-gray-500 mt-8">{OPERATOR_NAME}</p>
        </div>
      </div>
    </div>,
    document.body
  );
}
