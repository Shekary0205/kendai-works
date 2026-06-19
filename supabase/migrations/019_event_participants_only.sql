-- イベントの限定公開（参加者にのみ表示）フラグ
-- ON の場合、該当イベントは参加者(event_participants)と作成者のカレンダーにのみ表示される。
ALTER TABLE events ADD COLUMN IF NOT EXISTS participants_only BOOLEAN NOT NULL DEFAULT false;
