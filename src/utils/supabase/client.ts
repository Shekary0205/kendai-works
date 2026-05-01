import { createBrowserClient } from '@supabase/ssr'
import { projectId, publicAnonKey } from './info'

let supabaseClient: ReturnType<typeof createBrowserClient> | null = null;

// 後方互換のためのプレースホルダ（main.tsxから呼ばれる）
export function initSupabaseStorage(): Promise<void> {
  return Promise.resolve();
}

export function createClient() {
  if (!supabaseClient) {
    supabaseClient = createBrowserClient(
      `https://${projectId}.supabase.co`,
      publicAnonKey
    );
  }
  return supabaseClient;
}
