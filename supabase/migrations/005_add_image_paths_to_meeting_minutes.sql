-- Allow attaching multiple images to a meeting minute.
-- Stored as a text[] array of Storage paths under the meeting-minutes bucket.
-- Defaults to empty array so existing rows do not need a backfill.

ALTER TABLE public.meeting_minutes
ADD COLUMN IF NOT EXISTS image_paths text[] NOT NULL DEFAULT '{}';
