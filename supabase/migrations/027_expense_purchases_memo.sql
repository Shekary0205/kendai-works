-- 買い出し記録（途中決算）に任意の備考（メモ）欄を追加。
-- note カラムは「購入場所」（必須）として使用しているため、備考は別カラム memo に保存する。

ALTER TABLE expense_purchases ADD COLUMN IF NOT EXISTS memo text;
