-- 支出伺いの業務フロー段階を拡張。
-- 押印待ち(awaiting_seal) → 押印済み(sealed) → 提出済み(submitted)
--   → 受け取り待ち(awaiting_pickup) → お金受け取り済み(received)
-- 旧「お金降りた(disbursed)」は「受け取り待ち(awaiting_pickup)」に改名したため、既存データを移行する。

UPDATE expense_requests SET workflow_stage = 'awaiting_pickup' WHERE workflow_stage = 'disbursed';
