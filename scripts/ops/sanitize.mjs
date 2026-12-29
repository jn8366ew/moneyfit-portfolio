// 로그와 코드 변경은 신뢰할 수 없는 입력이다. 출력 전에 한 줄씩 정제하고, 확신할 수 없으면 버린다.
const HIDDEN = '[가림]'
const SENSITIVE = 'password|passwd|pwd|secret|token|api[_-]?key|credential|authorization|cookie|private[_ -]?key|service_role|비밀번호|인증번호|주민등록번호'
const SENSITIVE_WORD = new RegExp(SENSITIVE, 'i')
const SENSITIVE_VALUE = new RegExp(`(?:${SENSITIVE})[\\w-]*["'\`]?\\s*[:=]\\s*`, 'i')

// 인증 정보가 아닌 token: 문법 오류 문구와 스타일 파일 이름. 이 글자만 빼고 나머지 줄은 그대로 검사한다.
const HARMLESS = /\bunexpected token\b(?!["'`]?\s*[:=])|(?<![\w-])[\w-]*tokens?[\w-]*\.css\b/gi

// \b는 밑줄을 낱말의 일부로 보아 backup_ 뒤의 값을 놓친다. 앞뒤 글자를 직접 확인한다.
const RULES = [
  // JSON 문법 오류는 읽던 자료의 원문을 따옴표로 인용한다.
  /(?<=\bunexpected token\b[^,]*,\s*)["'.].*/gi,
  /eyJ[\w-]{6,}\.[\w-]+\.[\w-]+/g,
  /(?<![a-z0-9])(?:gh[a-z]_|github_pat_|sk-|sb_(?:secret|publishable)_|xox[a-z]-|AKIA|phc_|phx_)[\w-]{8,}/g,
  /(?<![a-z0-9])(?:bearer|basic)\s+\S+/gi,
  /[a-z][a-z0-9+.-]*:\/\/\S+/gi,
  /[\p{L}\p{N}_.%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu,
  /(?<=[\\/](?:home|Users)[\\/])[^\\/\s:]+/gi,
  // 국내 전화번호. 앞에 밑줄이 붙거나 점·괄호·국가 번호를 쓴 형태도 찾는다.
  /(?<!\d)(?:\+?82[-_. )]*\(?0?|\(?0)\d{1,2}\)?[-_. ]?\d{3,4}[-_. ]?\d{4}(?!\d)/g,
  // 전화·카드·계좌·주민등록번호 형태와 긴 숫자
  /(?<!\d)\d{2,6}(?:[-_ ]\d{2,7}){2,}(?!\d)|(?<!\d)\d{6}[-_ ]\d{7}(?!\d)|\d{9,}/g,
  // 종류를 알 수 없는 긴 토큰
  /(?=[\w+=-]*\d)(?=[\w+=-]*[a-z])[\w+=-]{32,}/gi,
]

// 환경변수처럼 대문자로 쓴 이름과 값. 타입 오류 번호와 로그 수준 표시(ERROR: 등)는 환경변수가 아니다.
const ENV_VALUE = /(?<!\berror (?=TS\d{1,5}: ))(?<![A-Za-z0-9])(?!(?:ERROR|WARN|WARNING|INFO)\s*:)([A-Z][A-Z0-9_]+["'`]?\s*[:=]\s*)\S.*$/
// 코드에서 짧은 숫자나 참·거짓을 넣는 상수 선언은 그대로 보여 준다.
const PLAIN_CONSTANT = /^[ +-]?\s*(?:export\s+)?const\s+[A-Z][A-Z0-9_]+(?:\s*:\s*(?:string|number|boolean))?\s*=\s*(?:[\d_.]{1,8}|true|false);?$/

/** 터미널을 조작하거나 글자를 숨길 수 있는 문자를 제거한다. */
export function stripControl(text) {
  return String(text)
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b./g, '')
    .replace(/\t/g, '  ')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
}

/** 정제한 한 줄. 안전하게 정제할 수 없으면 null이다. */
export function sanitizeLine(raw) {
  let text = stripControl(raw).trimEnd()
  if (text.length > 2000 || /PRIVATE KEY-----/.test(text)) return null
  for (const rule of RULES) text = text.replace(rule, HIDDEN)
  // 환경변수와 민감한 이름의 값은 끝을 확정할 수 없으므로 줄 끝까지 가린다.
  if (!PLAIN_CONSTANT.test(text)) text = text.replace(ENV_VALUE, `$1${HIDDEN}`)
  // 길이를 유지해야 찾은 위치를 원래 줄에 쓸 수 있다.
  const checked = text.replace(HARMLESS, (m) => ' '.repeat(m.length))
  const value = SENSITIVE_VALUE.exec(checked)
  if (SENSITIVE_WORD.test(value ? checked.slice(0, value.index) : checked)) return null
  return value ? text.slice(0, value.index) + value[0] + HIDDEN : text
}

/** 출력용 짧은 외부 문자열(Job·Step 이름, 상태 값). 정제할 수 없으면 전체를 가린다. */
export const showText = (raw) => (sanitizeLine(raw) || HIDDEN).slice(0, 200)

/** 출력용 경로. 폴더 이름 단위로 정제한다. 비교에는 원래 경로를 쓴다. */
export function showPath(raw) {
  const parts = stripControl(raw).split('/')
  return parts.map((part, i) => {
    if (part === '') return part
    // src/app/home은 화면 폴더다. 그 밖의 home과 Users 다음에는 사용자 이름이 올 수 있다.
    const underHome = /^(?:home|users)$/i.test(parts[i - 1] ?? '') && parts.slice(0, i).join('/') !== 'src/app/home'
    return underHome ? HIDDEN : sanitizeLine(part) || HIDDEN
  }).join('/').slice(0, 300)
}

/** 줄 수와 UTF-8 바이트 수를 함께 제한한다. */
export function limitLines(lines, maxLines = 20, maxBytes = 4096) {
  const kept = []
  let bytes = 0
  for (const line of lines) {
    bytes += Buffer.byteLength(line) + 1
    if (kept.length === maxLines || bytes > maxBytes) break
    kept.push(line)
  }
  return { lines: kept, truncated: kept.length < lines.length }
}
