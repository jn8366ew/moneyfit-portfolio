import { createHmac, randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { Client, type QueryResult, type QueryResultRow } from 'pg'
import { assertLocalUrl } from '../../scripts/lib/test-stack.mjs'

export { assertLocalUrl }

function readEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name}이(가) 없습니다. npm run test:db로 실행하세요.`)
  return value
}

/** 로그인하지 않은 클라이언트. 공개 키만 보낸다. */
export function createAnonClient(): SupabaseClient {
  const url = readEnv('MONEYFIT_TEST_API_URL')
  assertLocalUrl(url)
  return createClient(url, readEnv('MONEYFIT_TEST_PUBLISHABLE_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
  })
}

/** 새 사용자를 만들고 그 사용자의 토큰으로 요청하는 클라이언트를 돌려준다. 원장은 발급하지 않는다. */
export async function createTestUser(): Promise<{
  userId: string
  accessToken: string
  refreshToken: string
  client: SupabaseClient
  email: string
  /** 새 세션으로 다시 로그인해 접근 토큰을 돌려준다. */
  signInAgain: () => Promise<string>
}> {
  const client = createAnonClient()
  const account = { email: `${randomUUID()}@example.com`, password: randomUUID() }
  const { data, error } = await client.auth.signUp(account)
  if (error) throw error
  if (!data.user || !data.session) throw new Error('가입했지만 세션을 받지 못했습니다.')
  const signInAgain = async () => {
    const again = await createAnonClient().auth.signInWithPassword(account)
    if (!again.data.session) throw new Error('다시 로그인하지 못했습니다.')
    return again.data.session.access_token
  }
  return { userId: data.user.id, accessToken: data.session.access_token, refreshToken: data.session.refresh_token, client, email: account.email, signInAgain }
}

/** 관리자가 하듯 사용자의 원장을 발급한다. */
export async function issueLedger(userId: string): Promise<void> {
  await adminQuery('insert into public.ledgers (owner_id) values ($1)', [userId])
}

/**
 * 받은 토큰의 클레임을 바꿔 로컬 스택의 HS256 비밀값으로 다시 서명한다. 만료된 토큰을 만들 때 쓴다.
 * 비밀값은 로컬 DB 설정(app.settings.jwt_secret)에서 읽고 어디에도 남기지 않는다.
 */
export async function resignToken(accessToken: string, claims: Record<string, unknown>): Promise<string> {
  const { rows } = await adminQuery<{ secret: string }>("select current_setting('app.settings.jwt_secret') as secret")
  const payload = { ...JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8')), ...claims }
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const unsigned = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}`
  return `${unsigned}.${createHmac('sha256', rows[0].secret).update(unsigned).digest('base64url')}`
}

function createDbClient(): Client {
  const url = readEnv('MONEYFIT_TEST_DB_URL')
  assertLocalUrl(url)
  // 연결 문자열을 그대로 넘기면 `?host=` 값이 호스트를 덮어쓸 수 있어 확인한 값만 넘긴다.
  const { hostname, port, username, password, pathname } = new URL(url)
  return new Client({
    host: hostname,
    port: Number(port),
    user: decodeURIComponent(username),
    password: decodeURIComponent(password),
    database: pathname.slice(1),
  })
}

/** 테스트 준비용 DB 직접 연결. 앱 코드에서 쓰지 않는다. */
export async function adminQuery<Row extends QueryResultRow = QueryResultRow>(
  sql: string,
  params?: unknown[],
): Promise<QueryResult<Row>> {
  const client = createDbClient()
  await client.connect()
  try {
    return await client.query<Row>(sql, params)
  } finally {
    await client.end()
  }
}

/**
 * 로그인 사용자의 트랜잭션을 열어 둔 채 run을 실행하고 커밋한다. 테이블 API의 쓰기가 진행 중인 순간을 만든다.
 * waitForBlocked는 이 트랜잭션을 기다리는 다른 접속이 count개 생겼는지 알려 준다. 끝까지 생기지 않으면 false다.
 */
export async function withUserTransaction<T>(
  userId: string,
  run: (query: (sql: string, params?: unknown[]) => Promise<QueryResult>, waitForBlocked: (count?: number) => Promise<boolean>) => Promise<T>,
): Promise<T> {
  const client = createDbClient()
  await client.connect()
  const waitForBlocked = async (count = 1) => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      // 서로 줄을 선 접속까지 센다. 로그인 역할은 다른 접속을 볼 수 없어 관리자 접속으로 확인한다.
      const { rows } = await adminQuery<{ waiting: number }>(
        `with recursive blocked (pid) as (
           select $1::int union select a.pid from pg_stat_activity a join blocked b on b.pid = any (pg_blocking_pids(a.pid))
         ) select count(*)::int - 1 as waiting from blocked`,
        [pid],
      )
      if (rows[0].waiting >= count) return true
      await new Promise((done) => setTimeout(done, 20))
    }
    return false
  }
  let pid = 0
  try {
    pid = (await client.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0].pid
    await client.query('begin')
    await client.query('set local role authenticated')
    await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: userId, role: 'authenticated' })])
    const result = await run((sql, params) => client.query(sql, params), waitForBlocked)
    await client.query('commit')
    return result
  } finally {
    await client.end()
  }
}
