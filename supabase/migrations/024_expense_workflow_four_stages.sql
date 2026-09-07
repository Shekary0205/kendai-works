-- 支出伺いの業務フローを4段階に整理。
-- 押印待ち(awaiting_seal) → 押印済み(sealed) → 提出済み(submitted) → 受取済み(received)
-- 「受け取り待ち(awaiting_pickup)」段階は廃止したため、既存データを「提出済み(submitted)」へ寄せる。
-- （承認時にバックエンドで workflow_stage を 'awaiting_seal' に自動設定する運用に変更）

UPDATE expense_requests SET workflow_stage = 'submitted' WHERE workflow_stage = 'awaiting_pickup';
