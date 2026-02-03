import { createServerClient, type CookieOptions } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { projectId, publicAnonKey } from './info'

export async function createClient() {
  const cookieStore = await cookies()

  return createServerClient(
    `https://${projectId}.supabase.co`,
    publicAnonKey,
    {
      cookies: {
        get(name: string) {
          return cookieStore.get(name)?.value
        },
        set(name: string, value: string, options: CookieOptions) {
          try {
            cookieStore.set({ name, value, ...options })
          } catch (error) {
            // Server component cookie setting may fail
          }
        },
        remove(name: string, options: CookieOptions) {
          try {
            cookieStore.set({ name, value: '', ...options })
          } catch (error) {
            // Server component cookie removal may fail
          }
        },
      },
    }
  )
}
