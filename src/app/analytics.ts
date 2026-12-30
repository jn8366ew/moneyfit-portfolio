// 방문 통계(GA4). 동의한 브라우저의 운영 도메인에서만 Google 태그를 넣고, 정해진 세 이벤트만 보낸다.
// 이벤트에는 아래 고정 주소와 제목만 싣는다. 실제 주소, 문서 제목, 이전 주소, 작업 ID와 거래 자료는 넘기지 않는다.
// 태그 차단이나 저장소 오류는 삼킨다. 통계 때문에 화면이나 저장이 멈추지 않게 한다.

const HOST = 'moneyfit.example'
const ORIGIN = `https://${HOST}`
const CONSENT_KEY = 'mf-analytics-consent'
/** localStorage에 철회를 쓰지 못할 때 대신 남기는 쿠키. 남아 있으면 저장된 동의보다 우선한다. */
const DENIED_COOKIE = 'mf-analytics-denied'
const DENIED_MAX_AGE = 365 * 24 * 60 * 60
/** 거부를 저장소에 남기지 못하면 storage 이벤트가 없으므로 다른 탭에 멈추라고 직접 알린다. */
const CONSENT_CHANNEL = 'mf-analytics'

const PAGES = {
  '/': '머니피트',
  '/home': '머니피트 홈',
  '/entries': '머니피트 전체 거래',
  '/import': '머니피트 파일 가져오기',
  '/history': '머니피트 가져오기 이력',
  '/settings': '머니피트 설정',
}
type PagePath = keyof typeof PAGES

/** off는 운영 도메인이 아니어서 묻지도 보내지도 않는 상태다. unsaved는 거부했지만 다음 방문까지 남기지 못한 상태다. */
export type ConsentStatus = 'off' | 'undecided' | 'granted' | 'denied' | 'unsaved'

declare global {
  interface Window {
    dataLayer?: unknown[]
    [disableFlag: `ga-disable-${string}`]: boolean
  }
}

/** 서버에서 부른다. Vercel Production이 아니거나 측정 ID가 없거나 형식이 다르면 null이다. */
export function measurementId(): string | null {
  const id = process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID?.trim() ?? ''
  return process.env.VERCEL_ENV === 'production' && /^G-[A-Z0-9]{4,20}$/.test(id) ? id : null
}

/** 이 탭의 선택. 화면을 열 때 저장된 값에서 시작하고, 그 뒤에는 이 탭에서 직접 동의해야만 granted가 된다. */
let consent: 'granted' | 'denied' | 'unsaved' | null = null
let channel: BroadcastChannel | null = null
/** 태그를 넣은 측정 ID. 한 번 넣은 태그는 철회해도 문서에 남으므로 다시 넣지 않는다. */
let loadedId: string | null = null
/** 마지막으로 처리한 화면. 재렌더링을 다시 세지 않는다. 동의가 없는 동안 화면을 옮기면 비운다. */
let lastPath: string | null = null
const countedJobs = new Set<string>()
const listeners = new Set<() => void>()

/** gtag.js는 배열이 아닌 arguments 객체만 명령으로 읽는다. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function gtag(..._command: unknown[]) {
  // eslint-disable-next-line prefer-rest-params
  ;(window.dataLayer ??= []).push(arguments)
}

// 이전 주소를 비우면 GA가 document.referrer를 대신 쓸 수 있어 우리 도메인으로 고정한다.
const pageFields = (path: PagePath) => ({ page_location: ORIGIN + path, page_title: PAGES[path], page_referrer: `${ORIGIN}/` })

/** 보내기 직전에 확인한다. 다른 탭의 철회 알림을 받지 못했어도 저장된 거부를 따른다. */
function permitted(): boolean {
  if (consent === 'granted' && readConsent() === 'denied') applyConsent('denied')
  return consentStatus() === 'granted'
}

function send(name: string, path: PagePath) {
  if (!permitted() || !loadedId) return
  try {
    gtag('event', name, pageFields(path))
  } catch {}
}

function load(id: string, path: PagePath) {
  loadedId = id
  window[`ga-disable-${id}`] = false
  const noAds = { allow_google_signals: false, allow_ad_personalization_signals: false }
  gtag('consent', 'default', { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', analytics_storage: 'granted' })
  // GA가 스스로 보내는 이벤트에도 고정 주소를 쓰게 한다. config의 값은 나중에 set으로 바꿀 수 없어 주소는 여기에만 둔다.
  gtag('set', { ...pageFields(path), ...noAds, ignore_referrer: true })
  gtag('js', new Date())
  // 쿠키를 이 도메인에만 두어 철회할 때 같은 범위로 지운다.
  gtag('config', id, { ...noAds, send_page_view: false, cookie_domain: 'none', cookie_flags: 'SameSite=Lax;Secure' })
  const script = document.createElement('script')
  script.async = true
  script.src = `https://www.googletagmanager.com/gtag/js?id=${id}`
  document.head.append(script)
}

/**
 * 화면을 처음 열거나 다른 화면으로 옮겼을 때 한 번 센다. 허용한 화면이 아니면 태그도 넣지 않는다.
 * 동의가 없을 때도 부른다. 그동안 다른 화면에 다녀왔는지 알아야 다시 동의했을 때 지금 화면을 셀지 정할 수 있다.
 */
export function trackPage(id: string, path: string) {
  if (path === lastPath) return
  lastPath = permitted() ? path : null
  if (lastPath === null) return
  if (!Object.hasOwn(PAGES, path)) return
  const page = path as PagePath
  try {
    if (loadedId) gtag('set', pageFields(page))
    else load(id, page)
  } catch {}
  send('page_view', page)
}

/** 랜딩의 로그인 폼을 제출했다. */
export const trackLoginStart = () => send('login_start', '/')

/** 저장이 확정된 작업을 한 번만 센다. 작업 ID는 이 탭의 중복 확인에만 쓰고 보내지 않는다. */
export function trackImportSaved(jobId: string) {
  if (countedJobs.has(jobId)) return
  countedJobs.add(jobId)
  send('import_saved', '/import')
}

function hasDeniedCookie(): boolean {
  try {
    return document.cookie.split('; ').includes(`${DENIED_COOKIE}=1`)
  } catch {
    return false
  }
}

function writeDeniedCookie(maxAge: number) {
  try {
    document.cookie = `${DENIED_COOKIE}=1; Path=/; Max-Age=${maxAge}; SameSite=Lax; Secure`
  } catch {}
}

function readConsent(): 'granted' | 'denied' | null {
  if (hasDeniedCookie()) return 'denied'
  try {
    const value = window.localStorage.getItem(CONSENT_KEY)
    return value === 'granted' || value === 'denied' ? value : null
  } catch {
    return null
  }
}

/** 동의가 없으면 이미 넣은 태그의 전송을 끄고 GA 쿠키를 지운다. */
function applyConsent(next: typeof consent) {
  consent = next
  try {
    if (loadedId) window[`ga-disable-${loadedId}`] = next !== 'granted'
    if (next !== 'granted') {
      for (const name of document.cookie.split('; ').map((part) => part.split('=')[0])) {
        if (/^_ga(_|$)/.test(name)) document.cookie = `${name}=; Path=/; Max-Age=0`
      }
    }
  } catch {}
  for (const listener of listeners) listener()
}

/** 다음 방문에 이전 동의로 수집하지 않게 됐으면 true다. 거부를 저장소에 쓰지 못했으면 다른 탭에도 알린다. */
function saveDenied(): boolean {
  try {
    window.localStorage.setItem(CONSENT_KEY, 'denied')
    return true
  } catch {}
  writeDeniedCookie(DENIED_MAX_AGE)
  // 저장된 동의가 없었으면 삭제에 성공해도 storage 이벤트가 없다.
  channel?.postMessage('denied')
  try {
    window.localStorage.removeItem(CONSENT_KEY)
    return true
  } catch {
    return hasDeniedCookie()
  }
}

export function setConsent(next: 'granted' | 'denied') {
  if (next === 'denied') return applyConsent(saveDenied() ? 'denied' : 'unsaved')
  writeDeniedCookie(0)
  try {
    window.localStorage.setItem(CONSENT_KEY, 'granted')
  } catch {
    // 저장하지 못한 동의는 이 화면에서만 쓴다. 이전 거부를 지워 다음 방문에 다시 묻는다.
    try {
      window.localStorage.removeItem(CONSENT_KEY)
    } catch {}
  }
  applyConsent('granted')
}

export const consentStatus = (): ConsentStatus =>
  window.location.hostname !== HOST ? 'off' : (consent ?? 'undecided')

/**
 * 저장한 선택을 읽고 다른 탭의 철회를 따른다. 다른 탭의 선택은 멈추는 데만 쓰고 저장소에 되쓰지 않는다.
 * 그래서 늦게 온 알림이 최신 선택을 덮어쓰지 않는다. 다른 탭의 동의는 이 탭을 새로 열 때 따른다.
 */
export function watchConsent(listener: () => void): () => void {
  /** 알림의 내용이 아니라 지금 저장된 값을 본다. 동의가 더는 남아 있지 않으면 멈춘다. */
  const recheck = () => {
    const stored = readConsent()
    if (consent === 'granted' && stored !== 'granted') applyConsent(stored)
  }
  const onStorage = (event: StorageEvent) => {
    // 저장소를 통째로 비우면 key가 null이다.
    if (event.key === CONSENT_KEY || event.key === null) recheck()
  }
  // 알린 탭이 철회를 남기지 못했을 수 있어 저장된 값과 관계없이 멈춘다.
  const onMessage = () => {
    if (consent === 'granted') applyConsent('denied')
  }
  const onShow = (event: PageTransitionEvent) => {
    if (!event.persisted) return
    // 멈춰 있던 동안의 변경은 storage 이벤트로 오지 않는다.
    recheck()
    // 보호 화면은 SessionGuard가 새로 불러와 다시 센다. 랜딩만 여기서 센다.
    if (loadedId && lastPath === '/') {
      lastPath = null
      trackPage(loadedId, '/')
    }
  }
  listeners.add(listener)
  window.addEventListener('storage', onStorage)
  window.addEventListener('pageshow', onShow)
  // 다시 구독해도 이 탭에서 멈춘 것을 저장된 동의로 되살리지 않는다.
  consent ??= readConsent()
  // 쿠키로만 남긴 거부를 원래 자리에 옮긴다. 쿠키가 만료돼도 이전 동의가 되살아나지 않는다.
  if (hasDeniedCookie()) saveDenied()
  try {
    channel = new BroadcastChannel(CONSENT_CHANNEL)
    channel.addEventListener('message', onMessage)
  } catch {
    // 지원하지 않으면 다른 탭은 storage 이벤트나 다음 이벤트를 보내기 전 확인으로 멈춘다.
  }
  return () => {
    channel?.close()
    channel = null
    listeners.delete(listener)
    window.removeEventListener('storage', onStorage)
    window.removeEventListener('pageshow', onShow)
  }
}
