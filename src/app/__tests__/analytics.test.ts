// GA4 전송 규칙. 가상 측정 ID와 가짜 브라우저만 쓰고 외부로 요청하지 않는다.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ID = 'G-TEST000000'
const HOST = 'moneyfit.example'
const ORIGIN = `https://${HOST}`
const KEY = 'mf-analytics-consent'

/** frozen은 읽을 수만 있고 쓰기와 삭제가 모두 실패한다. */
type Storage = 'ok' | 'blocked' | 'read-only' | 'frozen'
type Options = { host?: string; stored?: string | null; storage?: Storage; cookie?: string; cookies?: 'ok' | 'blocked' }

/** 쿠키, 저장소와 태그 삽입을 기록하는 브라우저 */
function browser({ host = HOST, stored = null, storage: initial = 'ok', cookie = '', cookies: cookieMode = 'ok' }: Options = {}) {
  let storage = initial
  const store = new Map<string, string>(stored === null ? [] : [[KEY, stored]])
  const scripts: Record<string, unknown>[] = []
  const cookies = new Map(cookie.split('; ').filter(Boolean).map((part) => part.split('=') as [string, string]))
  const win = Object.assign(new EventTarget(), {
    location: { hostname: host, href: `https://${host}/entries?code=secret-code&login=x#secret-hash` },
  }) as unknown as EventTarget & Record<string, unknown>
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (storage !== 'ok') throw new Error('저장할 수 없다')
      store.set(key, value)
    },
    removeItem: (key: string) => {
      if (storage === 'frozen') throw new Error('지울 수 없다')
      store.delete(key)
    },
  }
  Object.defineProperty(win, 'localStorage', {
    get: () => {
      if (storage === 'blocked') throw new Error('저장소를 쓸 수 없다')
      return localStorage
    },
  })
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', {
    title: '동적 제목 secret-title',
    referrer: 'https://accounts.google.com/secret-referrer',
    get cookie() {
      return [...cookies].map((pair) => pair.join('=')).join('; ')
    },
    set cookie(value: string) {
      if (cookieMode === 'blocked') return
      const [pair, ...attributes] = value.split(';')
      const [name, body] = pair.split('=')
      if (attributes.some((part) => /^\s*max-age=0$/i.test(part))) cookies.delete(name)
      else cookies.set(name, body)
    },
    createElement: () => ({}),
    head: { append: (script: Record<string, unknown>) => void scripts.push(script) },
  })
  const calls = () => ((win.dataLayer ?? []) as ArrayLike<unknown>[]).map((entry) => Array.from(entry))
  return {
    win,
    store,
    scripts,
    cookies,
    calls,
    events: () => calls().filter(([command]) => command === 'event').map(([, name, params]) => ({ name, ...(params as { page_location: string; page_title: string }) })),
    /** 다른 탭에서 동의를 바꿨다. */
    otherTab: (value: string | null) => {
      if (value === null) store.delete(KEY)
      else store.set(KEY, value)
      win.dispatchEvent(Object.assign(new Event('storage'), { key: KEY }))
    },
    setStorage: (next: Storage) => void (storage = next),
    restore: () => win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })),
  }
}

/** 모듈 상태가 남지 않게 새로 불러온다. 새로고침과 같다. */
async function open() {
  vi.resetModules()
  const analytics = await import('../analytics')
  const changed = vi.fn()
  const stop = analytics.watchConsent(changed)
  return { ...analytics, changed, stop }
}

/**
 * 같은 저장소와 쿠키를 쓰는 두 탭. 탭 사이의 알림은 deliver를 부를 때 도착해 늦게 온 알림을 만들 수 있다.
 * 화면 창은 탭마다 따로 두고, 부르는 동안에만 전역으로 바꾼다.
 */
async function twoTabs(options: Options) {
  const shared = browser(options)
  const pending: (() => void)[] = []
  const tabs: { win: EventTarget & Record<string, unknown>; channels: Set<EventTarget>; focus: () => void }[] = []
  async function tab() {
    const win = Object.assign(new EventTarget(), { location: shared.win.location }) as unknown as EventTarget & Record<string, unknown>
    const focus = () => {
      vi.stubGlobal('window', win)
      vi.stubGlobal('BroadcastChannel', Channel)
    }
    const self = { win, channels: new Set<EventTarget>(), focus }
    const others = () => tabs.filter((other) => other !== self)
    const changed = (act: () => void) => {
      const before = shared.store.get(KEY)
      act()
      if (shared.store.get(KEY) === before) return
      for (const other of others()) pending.push(() => (other.focus(), other.win.dispatchEvent(Object.assign(new Event('storage'), { key: KEY }))))
    }
    Object.defineProperty(win, 'localStorage', {
      get: () => {
        const real = shared.win.localStorage as globalThis.Storage
        return {
          getItem: (key: string) => real.getItem(key),
          setItem: (key: string, value: string) => changed(() => real.setItem(key, value)),
          removeItem: (key: string) => changed(() => real.removeItem(key)),
        }
      },
    })
    class Channel extends EventTarget {
      constructor() {
        super()
        self.channels.add(this)
      }
      postMessage(data: unknown) {
        for (const other of others()) for (const channel of other.channels) pending.push(() => (other.focus(), channel.dispatchEvent(Object.assign(new Event('message'), { data }))))
      }
      close() {
        self.channels.delete(this)
      }
    }
    focus()
    tabs.push(self)
    const a = await open()
    return {
      choose: (next: 'granted' | 'denied') => (focus(), a.setConsent(next)),
      visit: (path: string) => (focus(), a.trackPage(ID, path)),
      status: () => (focus(), a.consentStatus()),
      restore: () => (focus(), win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))),
      views: () => ((win.dataLayer ?? []) as ArrayLike<unknown>[]).filter((entry) => entry[0] === 'event').length,
      disabled: () => win[`ga-disable-${ID}`],
    }
  }
  const [first, second] = [await tab(), await tab()]
  /** 지금까지 쌓인 알림이 모두 도착한다. 받은 탭이 다시 알리면 끝없이 주고받으므로 실패한다. */
  const deliver = () => {
    const batch = pending.splice(0)
    for (const arrive of batch) arrive()
    expect(pending).toEqual([])
  }
  return { ...shared, first, second, reopen: tab, deliver }
}

const page = (path: string, title: string) => ({ page_location: ORIGIN + path, page_title: title, page_referrer: `${ORIGIN}/` })

beforeEach(() => vi.unstubAllEnvs())
afterEach(() => vi.unstubAllGlobals())

describe('measurementId', () => {
  const read = async (env: Record<string, string>) => {
    vi.stubEnv('VERCEL_ENV', undefined)
    vi.stubEnv('NEXT_PUBLIC_GA_MEASUREMENT_ID', undefined)
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    vi.resetModules()
    return (await import('../analytics')).measurementId()
  }

  it('Vercel Production에서만 측정 ID를 준다', async () => {
    expect(await read({ VERCEL_ENV: 'production', NEXT_PUBLIC_GA_MEASUREMENT_ID: ID })).toBe(ID)
    for (const env of ['preview', 'development']) expect(await read({ VERCEL_ENV: env, NEXT_PUBLIC_GA_MEASUREMENT_ID: ID })).toBeNull()
    expect(await read({ NEXT_PUBLIC_GA_MEASUREMENT_ID: ID })).toBeNull()
  })

  it.each(['', ' ', 'G-', 'UA-12345-1', 'GTM-ABC123', 'g-test000000', 'G-TEST000000&x=1', '"G-TEST000000"', 'G-TEST 00000'])(
    '측정 ID %j은(는) 쓰지 않는다',
    async (value) => {
      expect(await read({ VERCEL_ENV: 'production', NEXT_PUBLIC_GA_MEASUREMENT_ID: value })).toBeNull()
    },
  )

  it('환경 변수가 없으면 비활성화하고 앞뒤 공백은 무시한다', async () => {
    expect(await read({ VERCEL_ENV: 'production' })).toBeNull()
    expect(await read({ VERCEL_ENV: 'production', NEXT_PUBLIC_GA_MEASUREMENT_ID: `${ID}\n` })).toBe(ID)
  })
})

describe('동의', () => {
  it('동의하기 전과 거부한 뒤에는 태그를 넣지 않고 이벤트도 쌓지 않는다', async () => {
    const b = browser()
    const a = await open()
    expect(a.consentStatus()).toBe('undecided')
    const all = () => {
      a.trackPage(ID, '/')
      a.trackLoginStart()
      a.trackImportSaved('job-1')
    }
    all()
    a.setConsent('denied')
    all()
    expect(a.consentStatus()).toBe('denied')
    expect(b.scripts).toEqual([])
    expect(b.win.dataLayer).toBeUndefined()
    expect(b.store.get(KEY)).toBe('denied')
  })

  it('동의하면 태그를 한 번 넣고, 새로고침해도 선택을 유지한다', async () => {
    const b = browser()
    const a = await open()
    a.setConsent('granted')
    expect(a.changed).toHaveBeenCalled()
    a.trackPage(ID, '/')
    a.trackPage(ID, '/home')
    expect(b.scripts).toHaveLength(1)
    expect(b.scripts[0]).toMatchObject({ async: true, src: `https://www.googletagmanager.com/gtag/js?id=${ID}` })

    const reloaded = await open()
    expect(reloaded.consentStatus()).toBe('granted')
  })

  it('저장된 값이 정해진 값이 아니면 다시 묻는다', async () => {
    browser({ stored: 'yes' })
    expect((await open()).consentStatus()).toBe('undecided')
  })

  it('철회하면 전송을 끄고 GA 쿠키만 지운다. 다시 동의하면 태그를 또 넣지 않고 재개한다', async () => {
    const b = browser({ stored: 'granted', cookie: '_ga=GA1.1.1; _ga_TEST000000=GS2; mf-sid=marker; _gather=1' })
    const a = await open()
    a.trackPage(ID, '/home')
    a.setConsent('denied')
    expect(b.win[`ga-disable-${ID}`]).toBe(true)
    expect([...b.cookies.keys()]).toEqual(['mf-sid', '_gather'])
    const before = b.calls().length
    a.trackPage(ID, '/entries')
    a.trackImportSaved('job-1')
    expect(b.calls()).toHaveLength(before)

    a.setConsent('granted')
    expect(b.win[`ga-disable-${ID}`]).toBe(false)
    a.trackPage(ID, '/entries')
    expect(b.scripts).toHaveLength(1)
    expect(b.events().map((event) => event.page_location)).toEqual([`${ORIGIN}/home`, `${ORIGIN}/entries`])
  })

  it.each(['denied', null])('다른 탭에서 동의가 %s로 바뀌면 이 탭도 바로 멈춘다', async (value) => {
    const b = browser({ stored: 'granted' })
    const a = await open()
    a.trackPage(ID, '/home')
    b.otherTab(value)
    expect(b.win[`ga-disable-${ID}`]).toBe(true)
    a.trackPage(ID, '/entries')
    expect(b.events()).toHaveLength(1)
    expect(a.changed).toHaveBeenCalled()
    a.stop()
  })
})

describe('저장소 장애 중 철회', () => {
  it('쓰기와 삭제가 모두 실패해도 철회를 유지하고, 저장소가 복구된 뒤 새로고침해도 다시 수집하지 않는다', async () => {
    const b = browser({ stored: 'granted', storage: 'frozen' })
    const a = await open()
    a.trackPage(ID, '/')
    a.setConsent('denied')
    expect(a.consentStatus()).toBe('denied')
    expect(b.store.get(KEY)).toBe('granted')

    b.setStorage('ok')
    const reloaded = await open()
    expect(reloaded.consentStatus()).toBe('denied')
    reloaded.trackPage(ID, '/home')
    expect(b.scripts).toHaveLength(1)
    // 대체 저장이 만료돼도 이전 동의가 되살아나지 않게 원래 자리를 고친다.
    expect(b.store.get(KEY)).toBe('denied')
  })

  it('저장소를 아예 열 수 없을 때 철회해도 복구 뒤 이전 동의를 쓰지 않는다', async () => {
    const b = browser({ stored: 'granted' })
    const a = await open()
    b.setStorage('blocked')
    a.setConsent('denied')
    b.setStorage('ok')
    expect((await open()).consentStatus()).toBe('denied')
  })

  it('알림을 받지 못한 탭도 다음 이벤트를 보내기 전에 철회를 확인한다', async () => {
    const b = browser({ stored: 'granted', storage: 'frozen' })
    const a = await open()
    a.trackPage(ID, '/')
    b.cookies.set('mf-analytics-denied', '1')
    a.trackLoginStart()
    a.trackPage(ID, '/home')
    expect(b.events()).toHaveLength(1)
    expect(b.win[`ga-disable-${ID}`]).toBe(true)
  })

  it('어디에도 남기지 못하면 철회를 저장하지 못한 상태로 알리고, 되살아난 화면에서도 수집하지 않는다', async () => {
    const b = browser({ stored: 'granted', storage: 'frozen', cookies: 'blocked' })
    const a = await open()
    a.trackPage(ID, '/')
    a.setConsent('denied')
    expect(a.consentStatus()).toBe('unsaved')
    b.restore()
    expect(a.consentStatus()).toBe('unsaved')
    expect(b.events()).toHaveLength(1)

    // 화면이 다시 구독해도 저장소에 남은 이전 동의로 되살아나지 않는다.
    a.stop()
    a.watchConsent(() => {})
    expect(a.consentStatus()).toBe('unsaved')

    // 저장소가 돌아온 뒤 다시 누르면 저장한다.
    b.setStorage('ok')
    a.setConsent('denied')
    expect(a.consentStatus()).toBe('denied')
    expect(b.store.get(KEY)).toBe('denied')
  })

  it('다시 동의하면 대신 남긴 철회를 지워 다음 방문에도 동의로 남는다', async () => {
    const b = browser({ stored: 'granted', storage: 'frozen' })
    const a = await open()
    a.setConsent('denied')
    b.setStorage('ok')
    a.setConsent('granted')
    expect([...b.cookies.keys()]).toEqual([])
    expect((await open()).consentStatus()).toBe('granted')
  })
})

describe('두 탭', () => {
  const FAILURES: [string, Options][] = [
    ['저장이 정상일 때', {}],
    ['저장은 안 되고 삭제만 될 때', { storage: 'read-only' }],
    ['저장과 삭제가 안 될 때', { storage: 'frozen' }],
    ['저장소와 쿠키가 모두 막혔을 때', { storage: 'frozen', cookies: 'blocked' }],
  ]

  it.each(FAILURES)('%s 한 탭에서 철회하면 다른 탭도 알림을 받는 즉시 멈추고 더 보내지 않는다', async (_, options) => {
    const t = await twoTabs({ stored: 'granted', ...options })
    t.second.visit('/home')
    t.first.choose('denied')
    t.deliver()
    expect(t.second.disabled()).toBe(true)
    t.second.visit('/entries')
    t.second.restore()
    t.second.visit('/import')
    expect(t.second.views()).toBe(1)
  })

  it.each(['ok', 'blocked'] as const)('저장 공간이 부족해 두 탭의 동의가 저장되지 않았어도 한 탭에서 철회하면 다른 탭이 바로 멈춘다(쿠키 %s)', async (cookies) => {
    const t = await twoTabs({ stored: null, storage: 'read-only', cookies })
    t.first.choose('granted')
    t.second.choose('granted')
    t.second.visit('/home')
    expect(t.second.views()).toBe(1)
    t.first.choose('denied')
    t.deliver()
    expect(t.second.disabled()).toBe(true)
    t.second.visit('/entries')
    t.second.restore()
    t.second.visit('/import')
    expect(t.second.views()).toBe(1)
    expect(t.store.has(KEY)).toBe(false)
  })

  it('다른 탭에서 동의하거나 재동의해도 이 탭은 스스로 시작하지 않고, 새로 열거나 직접 동의하면 수집한다', async () => {
    for (const stored of [null, 'denied', 'granted']) {
      const t = await twoTabs({ stored })
      if (stored === 'granted') t.first.choose('denied')
      t.deliver()
      t.first.choose('granted')
      t.deliver()
      t.second.visit('/home')
      t.second.restore()
      t.second.visit('/entries')
      expect(t.second.views()).toBe(0)

      const reopened = await t.reopen()
      reopened.visit('/home')
      expect(reopened.views()).toBe(1)
      t.second.choose('granted')
      t.second.visit('/import')
      expect(t.second.views()).toBe(1)
    }
  })

  it('늦게 도착한 철회 알림이 그 뒤의 동의를 바꾸지 않는다', async () => {
    const t = await twoTabs({ stored: 'granted' })
    t.first.choose('denied')
    t.second.choose('granted')
    t.deliver()
    expect(t.second.status()).toBe('granted')
    expect(t.store.get(KEY)).toBe('granted')
  })

  it('저장소 장애 중의 철회 알림이 늦게 오면 그 탭은 안전하게 멈추지만, 저장된 최신 동의는 바꾸지 않는다', async () => {
    const t = await twoTabs({ stored: 'granted', storage: 'frozen' })
    t.first.choose('denied')
    t.setStorage('ok')
    t.second.choose('granted')
    t.deliver()
    t.second.visit('/home')
    expect(t.second.views()).toBe(0)
    expect(t.store.get(KEY)).toBe('granted')
    expect([...t.cookies.keys()]).toEqual([])
    expect((await t.reopen()).status()).toBe('granted')
  })

  it('늦게 도착한 동의 알림이 그 뒤의 철회를 바꾸지 않는다', async () => {
    const t = await twoTabs({ stored: null })
    t.first.choose('granted')
    t.second.choose('denied')
    t.deliver()
    expect(t.second.status()).toBe('denied')
    expect((await t.reopen()).status()).toBe('denied')
    t.first.visit('/home')
    expect(t.first.views()).toBe(0)
  })
})

describe('운영 도메인', () => {
  it.each(['localhost', 'preview.moneyfit.example', `${HOST}.example.com`])('%s에서는 동의했어도 작동하지 않는다', async (host) => {
    const b = browser({ host, stored: 'granted' })
    const a = await open()
    expect(a.consentStatus()).toBe('off')
    a.trackPage(ID, '/')
    a.trackLoginStart()
    expect(b.scripts).toEqual([])
    expect(b.win.dataLayer).toBeUndefined()
  })
})

describe('page_view', () => {
  it('허용한 여섯 화면만 고정 주소와 제목으로 보낸다', async () => {
    const b = browser({ stored: 'granted' })
    const a = await open()
    const paths = ['/', '/home', '/entries', '/import', '/history', '/settings']
    for (const path of ['/ledger-generation', '/auth/callback', '/entries/123', '/constructor', '/__proto__', '/home/']) a.trackPage(ID, path)
    // 허용하지 않은 화면에서는 태그도 넣지 않는다.
    expect(b.scripts).toEqual([])
    for (const path of paths) a.trackPage(ID, path)
    a.trackPage(ID, '/entries/123')
    expect(b.events().map(({ name, page_location }) => [name, page_location])).toEqual(paths.map((path) => ['page_view', ORIGIN + path]))
    expect(new Set(b.events().map((event) => event.page_title)).size).toBe(6)
  })

  it('같은 화면의 재렌더링은 세지 않고, 이동했다가 돌아오면 다시 센다', async () => {
    const b = browser({ stored: 'granted' })
    const a = await open()
    for (const path of ['/home', '/home', '/entries', '/entries', '/home', '/없는-화면', '/home']) a.trackPage(ID, path)
    expect(b.events().map((event) => event.page_location)).toEqual(['/home', '/entries', '/home', '/home'].map((path) => ORIGIN + path))
  })

  it('철회한 동안 다른 화면에 다녀왔으면 다시 동의할 때 지금 화면을 센다', async () => {
    const b = browser({ stored: 'granted' })
    const a = await open()
    a.trackPage(ID, '/import')
    a.setConsent('denied')
    for (const path of ['/import', '/history', '/import']) a.trackPage(ID, path)
    a.setConsent('granted')
    a.trackPage(ID, '/import')
    a.trackPage(ID, '/import')
    expect(b.events().map((event) => event.page_location)).toEqual([`${ORIGIN}/import`, `${ORIGIN}/import`])
  })

  it('같은 화면에서 철회했다가 다시 동의하면 이미 센 조회를 또 세지 않는다', async () => {
    const b = browser({ stored: 'granted' })
    const a = await open()
    a.trackPage(ID, '/import')
    a.setConsent('denied')
    a.trackPage(ID, '/import')
    a.setConsent('granted')
    a.trackPage(ID, '/import')
    expect(b.events()).toHaveLength(1)
  })

  it('뒤로 가기 캐시에서 되살아난 랜딩은 다시 센다. 보호 화면은 SessionGuard가 새로 불러와 세므로 여기서 세지 않는다', async () => {
    const b = browser({ stored: 'granted' })
    const a = await open()
    a.trackPage(ID, '/')
    b.restore()
    expect(b.events()).toHaveLength(2)
    a.trackPage(ID, '/')
    expect(b.events()).toHaveLength(2)
    a.trackPage(ID, '/home')
    b.restore()
    expect(b.events()).toHaveLength(3)
  })

  it('되살아나기 전에 다른 탭에서 철회했으면 보내지 않는다', async () => {
    const b = browser({ stored: 'granted' })
    const a = await open()
    a.trackPage(ID, '/')
    b.store.set(KEY, 'denied')
    b.restore()
    expect(b.events()).toHaveLength(1)
    expect(b.win[`ga-disable-${ID}`]).toBe(true)
  })
})

describe('전송 내용', () => {
  it('자동 page_view, 광고 신호와 Google Signals를 끄고 안전한 주소를 먼저 설정한다', async () => {
    const b = browser({ stored: 'granted' })
    const a = await open()
    a.trackPage(ID, '/home')
    const calls = b.calls()
    expect(calls.map(([command, name]) => (typeof name === 'string' ? `${command} ${name}` : command))).toEqual([
      'consent default',
      'set',
      'js',
      `config ${ID}`,
      'event page_view',
    ])
    expect(calls[0][2]).toEqual({ ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', analytics_storage: 'granted' })
    expect(calls[1][1]).toMatchObject({ ...page('/home', '머니피트 홈'), ignore_referrer: true, allow_google_signals: false, allow_ad_personalization_signals: false })
    expect(calls[3][2]).toMatchObject({ send_page_view: false, allow_google_signals: false, allow_ad_personalization_signals: false })
    // 화면을 옮기면 GA가 스스로 보내는 이벤트의 주소도 새 화면으로 바뀐다. config의 값이 우선하므로 거기에는 주소를 두지 않는다.
    expect(calls[3][2]).not.toHaveProperty('page_location')
    a.trackPage(ID, '/entries')
    expect(b.calls().at(-2)).toEqual(['set', page('/entries', '머니피트 전체 거래')])
  })

  it('gtag.js가 읽을 수 있게 배열이 아닌 arguments 객체를 넣는다', async () => {
    const b = browser({ stored: 'granted' })
    const a = await open()
    a.trackPage(ID, '/home')
    for (const entry of b.win.dataLayer as unknown[]) expect(Object.prototype.toString.call(entry)).toBe('[object Arguments]')
  })

  it('이벤트에는 고정한 주소와 제목만 있고 원본 주소, 제목, 이전 주소와 작업 ID가 없다', async () => {
    const b = browser({ stored: 'granted' })
    const a = await open()
    a.trackPage(ID, '/')
    a.trackLoginStart()
    a.trackPage(ID, '/import')
    a.trackImportSaved('secret-job')
    expect(b.events()).toEqual([
      { name: 'page_view', ...page('/', '머니피트') },
      { name: 'login_start', ...page('/', '머니피트') },
      { name: 'page_view', ...page('/import', '머니피트 파일 가져오기') },
      { name: 'import_saved', ...page('/import', '머니피트 파일 가져오기') },
    ])
    expect(JSON.stringify(b.calls())).not.toMatch(/secret/)
  })

  it('같은 작업의 저장은 한 번만 세고 다른 작업은 따로 센다', async () => {
    const b = browser({ stored: 'granted' })
    const a = await open()
    a.trackPage(ID, '/import')
    for (const job of ['job-1', 'job-1', 'job-2', 'job-1']) a.trackImportSaved(job)
    expect(b.events().filter(({ name }) => name === 'import_saved')).toHaveLength(2)
  })

  it('동의하기 전에 저장한 작업은 나중에 동의해도 보내지 않는다', async () => {
    const b = browser()
    const a = await open()
    a.trackImportSaved('job-1')
    a.setConsent('granted')
    a.trackPage(ID, '/import')
    a.trackImportSaved('job-1')
    expect(b.events().map(({ name }) => name)).toEqual(['page_view'])
  })
})

describe('장애', () => {
  it('저장소를 쓸 수 없으면 묻는다. 동의는 이 화면에서만 쓰고 거부는 쿠키로 유지한다', async () => {
    const b = browser({ storage: 'blocked' })
    const a = await open()
    expect(a.consentStatus()).toBe('undecided')
    a.setConsent('granted')
    a.trackPage(ID, '/')
    expect(b.events()).toHaveLength(1)
    expect((await open()).consentStatus()).toBe('undecided')
    a.setConsent('denied')
    expect(a.consentStatus()).toBe('denied')
    expect((await open()).consentStatus()).toBe('denied')
  })

  it('철회를 저장하지 못하면 이전 동의를 지워 다음 방문에 수집하지 않는다', async () => {
    const b = browser({ stored: 'granted', storage: 'read-only' })
    const a = await open()
    a.setConsent('denied')
    expect(b.store.has(KEY)).toBe(false)
  })

  it('태그 삽입이나 전송이 실패해도 예외를 밖으로 내지 않는다', async () => {
    const b = browser({ stored: 'granted' })
    vi.stubGlobal('document', { cookie: '', createElement: () => { throw new Error('차단') } })
    const a = await open()
    expect(() => a.trackPage(ID, '/')).not.toThrow()
    b.win.dataLayer = { push: () => { throw new Error('차단') } }
    expect(() => {
      a.trackLoginStart()
      a.trackImportSaved('job-1')
      a.setConsent('denied')
    }).not.toThrow()
  })
})
