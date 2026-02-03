import '../styles/globals.css';
import { Toaster } from '../components/ui/sonner';

export const metadata = {
  title: 'KENDAI WORKS',
  description: '学生団体のためのスケジュール管理・メッセンジャー',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="ja">
      <body>
        {children}
        <Toaster />
      </body>
    </html>
  );
}
