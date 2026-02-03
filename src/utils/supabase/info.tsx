/* Supabase設定 */

// 環境変数から取得、なければデフォルト値を使用
export const projectId = import.meta.env.VITE_SUPABASE_PROJECT_ID || "kbqsdmladecqxgejlriq"
export const publicAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImticXNkbWxhZGVjcXhnZWpscmlxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjY5NDUxNDQsImV4cCI6MjA4MjUyMTE0NH0.XLTZ5GCERt_KhRA2i5zKcLSLoUvTwBcUCDvHkyTDukE"