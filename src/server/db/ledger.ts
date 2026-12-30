import 'server-only'
import { createClient, isAuthApiError, isAuthSessionMissingError, type SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { LedgerError, toLedgerError } from './errors'

/** 토큰을 확인한 사용자와 그 토큰으로만 요청하는 클라이언트. 원장 자료 함수에는 쓸 수 없다. */
export type UserDb = { readonly userId: string; readonly client: SupabaseClient }

declare const ledgerChecked: unique symbol

/**
 * 원장 발급을 확인한 접근. openLedger만 만든다. 원장 자료를 읽고 쓰는 함수는 이 타입만 받아
 * 승인 확인을 빠뜨린 호출이 컴파일되지 않는다. generation은 조회 당시 값이며 저장 직전에 바꾸지 않는다.
 */
export type LedgerDb = UserDb & { readonly generation: number; readonly [ledgerChecked]: true }

const userSchema = z.object({ id: z.guid() })
const ledgerSchema = z.object({ generation: z.number().int().positive() })

/** Zod 검증. 실패 내용에 자료가 들어 있을 수 있어 코드만 남긴다. */
export function parseResult<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data)
  if (!result.success) {
    const error = new LedgerError('UNAVAILABLE')
    // 오류 위치가 이 함수가 아니라 응답을 읽은 함수를 가리키게 한다.
    Error.captureStackTrace(error, parseResult)
    throw error
  }
  return result.data
}

/** 공개 URL과 공개 키. 없으면 UNAVAILABLE이다. */
export function readConfig(): { url: string; key: string } {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
  if (!url || !key) throw new LedgerError('UNAVAILABLE')
  return { url, key }
}

/** Auth 서버로 토큰을 확인하고 요청마다 새 클라이언트를 만든다. 세션을 저장하거나 갱신하지 않는다. */
export async function getUserDb(accessToken: string): Promise<UserDb> {
  // JWT 모양이 아니면 요청하지 않는다. 줄바꿈 같은 문자가 헤더에 들어가면 SDK가 토큰 원문이 담긴 오류를 던진다.
  if (typeof accessToken !== 'string' || !JWT_SHAPE.test(accessToken)) throw new LedgerError('UNAUTHENTICATED')
  const { url, key } = readConfig()
  // SDK가 던지는 오류에는 헤더 값이 들어 있을 수 있어 원인을 잇지 않고 코드만 남긴다.
  const { client, data, error } = await verify(url, key, accessToken).catch(() => {
    throw new LedgerError('UNAVAILABLE')
  })
  if (error) {
    // 종료된 세션(session_not_found)은 SDK가 AuthSessionMissingError로 바꾼다. 재로그인이 필요한 인증 실패다.
    // 요청 제한(429)은 토큰이 틀렸다는 뜻이 아니므로 재로그인을 요구하지 않는다.
    const rejected =
      isAuthSessionMissingError(error) || (isAuthApiError(error) && error.status < 500 && error.status !== 429)
    throw new LedgerError(rejected ? 'UNAUTHENTICATED' : 'UNAVAILABLE')
  }
  return { userId: parseResult(userSchema, data.user).id, client }
}

/** base64url 세 부분. Supabase 액세스 토큰은 언제나 이 모양이다. */
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

async function verify(url: string, key: string, accessToken: string) {
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
  })
  return { client, ...(await client.auth.getUser(accessToken)) }
}

/** getUserDb에 이어 본인 원장을 확인한다. 없으면 NO_LEDGER다. */
export async function openLedger(accessToken: string): Promise<LedgerDb> {
  return openUserLedger(await getUserDb(accessToken))
}

/** 이미 토큰을 확인한 사용자의 원장을 확인한다. 승인 대기 화면처럼 사용자 ID도 필요할 때 Auth 확인을 한 번만 한다. */
export async function openUserLedger({ userId, client }: UserDb): Promise<LedgerDb> {
  const { data, error } = await client.from('ledgers').select('generation').eq('owner_id', userId).maybeSingle()
  if (error) throw toLedgerError(error)
  if (!data) throw new LedgerError('NO_LEDGER')
  const { generation } = parseResult(ledgerSchema, data)
  return { userId, client, generation } as LedgerDb
}
