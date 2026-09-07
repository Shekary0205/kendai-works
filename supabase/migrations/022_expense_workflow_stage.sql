-- 支出伺いの業務フロー段階（大学への提出〜入金）を管理するカラムを追加。
-- 承認/決算の status とは独立して、押印待ち(awaiting_seal)→提出済み(submitted)→
-- お金降りた(disbursed) の進捗を記録する。NULL は未設定。

ALTER TABLE expense_requests ADD COLUMN IF NOT EXISTS workflow_stage TEXT;
ALTER TABLE expense_requests ADD COLUMN IF NOT EXISTS workflow_updated_at TIMESTAMPTZ;
ALTER TABLE expense_requests ADD COLUMN IF NOT EXISTS workflow_updated_by_name TEXT;
