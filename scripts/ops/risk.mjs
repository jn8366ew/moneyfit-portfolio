// CI 실패 사건의 위험도를 규칙으로 판정한다. 네트워크, 파일, AI를 쓰지 않는 순수 함수다.
// 로그와 코드는 외부 입력이다. 확인할 수 없으면 위험도를 올린다. 결과에 오류 원문과 코드를 싣지 않는다.
import { sanitizeLine } from './sanitize.mjs'

const RANK = { low: 0, medium: 1, high: 2 }
const ACTION = { low: 'auto_fix', medium: 'request_approval', high: 'human_handoff' }

const reason = (risk, rule, file, message) => ({ risk, rule, file, message })
const incomplete = (message, file = null) => reason('high', 'incomplete', file, message)

/** 가장 높은 위험도를 사건 전체에 적용한다. 같은 근거는 한 번만 싣는다. */
function verdict(reasons, allowedFiles = []) {
  const risk = reasons.reduce((top, r) => (RANK[r.risk] > RANK[top] ? r.risk : top), 'low')
  const unique = new Map(reasons.toSorted((a, b) => RANK[b.risk] - RANK[a.risk]).map((r) => [JSON.stringify(r), r]))
  return {
    risk,
    action: ACTION[risk],
    autoFixAllowed: risk === 'low',
    reasons: [...unique.values()].map(({ rule, file, message }) => ({ rule, file, message })),
    allowedFiles: risk === 'low' ? allowedFiles : [],
  }
}

// ── 경로 ──────────────────────────────────────────────

// 소문자로 바꾼 경로에 적용한다.
const PATH_RULES = [
  [/^supabase\/|\.sql$|(?:^|\/)migrations?\//, 'db', 'DB·SQL·마이그레이션·RLS 영역입니다'],
  [/^src\/domain\//, 'finance', '금액 계산·중복 판정·분류·기간·CSV 해석 규칙입니다'],
  [/^src\/server\//, 'server', '인증 또는 원장 데이터 접근 모듈입니다'],
  [/^\.github\/|^vercel\.json$|(?:^|\/)next\.config\.|(?:^|\/)\.env|^docs\/admin\//, 'deploy', '배포·CI·운영 설정입니다'],
  [/^scripts\//, 'automation', '운영 에이전트·훅·검증 스크립트입니다'],
  [/^(?:\.claude|\.agents|\.codex|phases)\/|(?:^|\/)(?:agents|claude)\.md$/, 'agent-rules', '에이전트 규칙과 하네스 설정입니다'],
  [/(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|\.npmrc)$/, 'dependencies', '패키지 또는 잠금 파일입니다'],
  [/^tests\/|(?:^|\/)(?:tsconfig[^/]*\.json|(?:eslint|vitest|playwright|postcss)[^/]*\.config\.[^/]+|\.eslintrc[^/]*)$/, 'verification', '검증 설정 또는 DB·금융 흐름 시험입니다'],
  [/^src\/app\/(?:auth|entries|history|home|import|ledger-generation|settings)\/|^src\/app\/page\.tsx$/, 'protected-screen', '인증·원장·금융 자료를 다루는 화면입니다'],
]
// src/ 안에서 위치와 관계없이 보호하는 이름
const PROTECTED_NAME = new RegExp([
  'auth(?!or)', 'log-?(?:in|out)', 'sign-?(?:in|out)', 'session', '(?<!navi)gate', 'proxy', 'middleware', 'instrumentation', 'permission', 'security',
  'secret', 'credential', 'password', 'ledger', 'import(?!ant)', '(?<!p)reset', 'cancel', 'history', 'entry', 'entries', 'route', '(?<!inter|re)action',
  'month', 'period', 'amount', 'money', 'price', 'payment', 'spend', 'outflow', 'balance', 'categor', 'classif', 'merchant', 'instrument', 'statement',
  'csv', 'dedup', 'duplicate',
].join('|'))
// 영문, 숫자와 Next.js 경로에 쓰는 기호만 허용한다. 비슷하게 생긴 문자, 이름일 수 있는 한글, 역슬래시, 콜론, %는 거절한다.
const PATH_CHARS = /^[\w@.()[\]+/ -]+$/
// 경로에서는 단어 경계가 _로 가려질 수 있어 로그 정제 규칙에 더해 검사한다. 이메일, 긴 번호, 키 접두어, 긴 토큰 순서다.
const SENSITIVE_PATH = /[^/]@|(?:\d[-_. ()]?){7,}|(?<![a-z\d])(?:gh[a-z]_|github_pat_|sk[-_]|sb_|xox[a-z]-|akia|phc_|phx_|eyj)[\w-]{8,}|(?=[a-z]*\d)[a-z\d]{20,}/i
// 로그 정제는 home 폴더 다음 이름을 사용자 이름으로 보므로 폴더 이름 단위로 적용한다.
const isSensitivePath = (path) => SENSITIVE_PATH.test(path) || path.split('/').some((part) => sanitizeLine(part) !== part)

const isNormalPath = (path) => typeof path === 'string' && path.length <= 300 && PATH_CHARS.test(path)
  && path.split('/').every((part) => part !== '' && part === part.trim() && !part.endsWith('.'))

/** 결과에 실어도 되는 경로만 돌려준다. */
const showPath = (path) => (isNormalPath(path) && !isSensitivePath(path) ? path : null)

/** 경로 하나의 위험 근거. 일반 화면 파일이면 null이다. */
function pathReason(path) {
  if (!isNormalPath(path)) return reason('high', 'invalid-path', null, '정상 형식이 아닌 경로가 있어 보호 대상인지 확인할 수 없습니다')
  const lower = path.toLowerCase()
  const shown = showPath(path)
  const found = PATH_RULES.find(([pattern]) => pattern.test(lower))
  if (found) return reason('high', found[1], shown, found[2])
  if (shown === null) return reason('high', 'sensitive-path', null, '민감 정보일 수 있는 값이 경로에 있어 원문을 싣지 않습니다')
  if (lower.startsWith('src/') && PROTECTED_NAME.test(lower)) return reason('high', 'protected-name', path, '인증·원장·금융 관련 이름의 파일입니다')
  if (!/^(?:src|docs|public)\//.test(path)) return reason('high', 'unknown-path', path, '보호 여부를 정하지 않은 위치의 파일입니다')
  return null
}

// vitest.config.mts의 수집 기준과 같다. 설정을 바꾸면 함께 고친다. tests/와 scripts/는 경로만으로 High다.
const isCollected = (path) => /^src\/.*\.test\.(?:ts|tsx|mjs)$/.test(path) && !/(?:^|\/)(?:node_modules|\.[^/]*)\//.test(path)
// 시험 도우미와 스냅샷까지 포함한다.
const isTest = (path) => /(?:^|\/)__tests__\/|(?:^|\/)__snapshots__\/|\.(?:test|spec)\.|\.snap$/i.test(path)

// ── 변경 내용 ──────────────────────────────────────────

/** 변경 구간을 읽는다. 머리글의 줄 수와 본문이 다르면 잘린 것으로 보고 null을 돌려준다. */
export function parsePatch(lines) {
  const changed = []
  const newLines = new Map()
  const texts = []
  const blocks = []
  let i = 0
  while (i < lines.length) {
    const head = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(lines[i++])
    if (!head) return null
    let [oldLine, oldLeft, newLine, newLeft] = [head[1], head[2] ?? 1, head[3], head[4] ?? 1].map(Number)
    texts.push(head[5])
    // 변경 전과 변경 후의 코드를 따로 이어야 여러 줄에 걸친 문장을 원래대로 읽을 수 있다.
    const [before, after] = [[], []]
    while (oldLeft > 0 || newLeft > 0) {
      if (i >= lines.length) return null
      const sign = lines[i][0] ?? ' '
      const text = lines[i++].slice(1)
      if (sign === '\\') continue
      if (!' +-'.includes(sign)) return null
      if (sign !== ' ') changed.push({ sign, text, line: sign === '+' ? newLine : oldLine })
      if (sign !== '-') {
        newLines.set(newLine++, text)
        after.push(text)
        newLeft--
      }
      if (sign !== '+') {
        before.push(text)
        oldLine++
        oldLeft--
      }
      texts.push(text)
    }
    if (oldLeft !== 0 || newLeft !== 0) return null
    for (const side of [before, after]) blocks.push({ head: head[5], code: side.join('\n') })
    if (lines[i]?.startsWith('\\')) i++
  }
  return { changed, newLines, texts, blocks }
}

// 식별자를 소문자 단어로 나눈 뒤 검사한다. 예: totalAmountKrw → total amount krw
const PROTECTED_WORDS = new RegExp([
  'amount', 'krw', 'spending', 'expense', 'outflow', 'inflow', 'payment', 'refund', 'withdraw', '(?<!text |wrap )balance', 'currency', 'merchant',
  'transaction', 'ledger', 'categor', 'classif', 'dedup', 'duplicate', 'supabase', 'postgres', 'password', 'credential', 'cookie', 'oauth', 'jwt',
  '\\b(?:auth(?!ors?\\b)\\w*|sessions?|tokens?|login|logout|sign (?:in|out)|permissions?|secrets?|money|prices?|won(?! t\\b)|csv|sql|rls|rpc|tax|fees?|costs?|budgets?|months?|periods?)\\b',
].join('|'))
const PROTECTED_CODE = [
  /금액|잔액|합계|총액|출금|입금|지출|소비|환불|결제|이체|거래|원장|가맹점|분류|로그인|인증|권한|초기화|중복|비밀번호/,
  /\bprocess\s*(?:\.\s*env\b|\[)|['"]use server['"]|\beval\s*\(|\bnew\s+Function\b|dangerouslySetInnerHTML|\b(?:inner|outer)HTML\b/,
  // 합계 이름과 함께 쓰인 계산
  /\b(?:sub)?(?:total|sum)\b.*(?:\breduce\s*\(|[+*-]=|\s[+*-]\s)/i,
]
// 이름이 select인 모듈을 불러오는 문장은 SQL이 아니다. 뒤쪽은 변경 구간이 import 중간에서 시작하는 경우다. 처리 시간을 제한하려고 길이도 제한한다.
const MODULE_CLAUSE = /^[ \t]*(?:import|export)\b[\w$\s,*]{0,200}(?:\{[\w$\s,]{0,1000}\}\s?)?\bfrom\s?(?:'[^'\n]*'|"[^"\n]*")/gm
const MODULE_TAIL = /^[\w$\s,]*\}\s*from\s*(?:'[^'\n]*'|"[^"\n]*")/
const SQL_WRITE = /\b(?:insert into|delete from|truncate table|(?:alter|create|drop) (?:table|policy|function|role))\b/i
// UPDATE [ONLY] 이름 [*] [[AS] 별칭] SET. 이름에는 스키마와 ${값}이 올 수 있다. AS는 이름이 될 수 없어 import·export의 'update as set'과 구분된다.
const SQL_NAME = String.raw`(?!as )(?:[\p{L}\p{N}_$-]|\$\{[^{}]{0,100}\})+`
const SQL_UPDATE = new RegExp(String.raw`\bupdate (?:only )?(?:\( ?)?${SQL_NAME}(?: ?\. ?${SQL_NAME}){0,2}(?: ?[*)])?(?: (?:as )?${SQL_NAME})? set\b`, 'iu')
// <select>, user-select, Array.from과 CSS의 from { }은 제외한다.
const SQL_SELECT = /(?<!<\/?|\w-)\bselect\b/i
const SQL_FROM = /(?<!\.)\bfrom\b(?!\s*\{)/i
// 나머지 절반이 변경 구간 밖에 있을 수 있어 대문자 키워드는 하나만 있어도 SQL로 본다.
const SQL_KEYWORD = /\b(?:SELECT|FROM)(?:\s|$)/

/** SQL이 있는지 확인한다. 한 줄과 여러 줄에 모두 쓴다. */
function hasSql(raw, head = '') {
  const text = `${head}\n${raw.replace(/[ \t]+/g, ' ').replace(MODULE_TAIL, '').replace(MODULE_CLAUSE, '')}`
  const select = text.search(SQL_SELECT)
  return SQL_KEYWORD.test(text) || (select >= 0 && SQL_FROM.test(text.slice(select)))
    // 나눠 쓴 문자열과 따옴표를 붙인 이름도 이어서 읽는다.
    || [SQL_WRITE, SQL_UPDATE].some((pattern) => pattern.test(text.replace(/[\s'"`+\\]+/g, ' ')))
}
const MODULE = /(?:\bfrom|\bimport|\bimport\s*\(|\brequire\s*\()\s*['"`]([^'"`]+)['"`]/g

/** 유니코드 이스케이프를 풀어 이름을 숨기지 못하게 한다. 디자인 토큰 파일명은 인증 토큰이 아니다. */
const normalize = (text) => text
  .replace(/\\u(?:\{([0-9a-f]{1,6})\}|([0-9a-f]{4}))/gi, (all, a, b) => {
    const code = parseInt(a ?? b, 16)
    return code <= 0x10ffff ? String.fromCodePoint(code) : all
  })
  .normalize('NFKC').replace(/\btokens?\.css\b/gi, '')

const toWords = (text) => text.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').toLowerCase().replace(/[^a-z\d가-힣]+/g, ' ')

function isProtectedCode(raw) {
  const text = normalize(raw)
  if (PROTECTED_WORDS.test(toWords(text)) || PROTECTED_CODE.some((pattern) => pattern.test(text)) || hasSql(text)) return true
  return [...text.matchAll(MODULE)].some(([, name]) => /(?:^|\/)(?:domain|server|supabase)(?:\/|$)/i.test(name) || PROTECTED_NAME.test(name.toLowerCase()))
}

const CHECK_DISABLED = new RegExp([
  'eslint-disable', '@ts-(?:ignore|nocheck|expect-error)', '(?:istanbul|v8|c8) ignore', 'ignoreBuildErrors', 'ignoreDuringBuilds', 'passWithNoTests',
  // any는 타입 표현식의 어느 위치에 있어도 검사를 끈다. Promise.any와 CSS의 any-hover는 제외하고 ...any는 포함한다.
  '(?<![\\w$-]|(?<!\\.\\.)\\.)any(?![\\w$-])', '\\bas\\s+never\\b', '\\bas\\s+unknown\\s+as\\b',
  '\\.(?:skip|only|todo|skipIf|runIf|fails)\\s*[(.]', '\\bx(?:it|test|describe)\\s*\\(',
].join('|'))

const STATUS = new Set(['added', 'modified', 'removed', 'renamed', 'copied', 'changed'])
const hasText = (value) => typeof value === 'string' && value !== ''

/** 변경 전체를 검사한다. 최초 사건과 수정 패치에 같은 규칙을 쓴다. */
function inspectChanges(input) {
  const reasons = []
  const patches = new Map()
  if (input?.complete !== true) reasons.push(incomplete('전체 변경 범위와 오류 자료를 확인했다는 표시가 없습니다'))
  const files = Array.isArray(input?.files) ? input.files : []
  const changes = Array.isArray(input?.changes) ? input.changes : []
  if (files.length === 0) reasons.push(incomplete('변경 파일 목록이 없습니다'))
  // GitHub 커밋 조회는 한 번에 300개까지만 돌려준다.
  if (files.length >= 300) reasons.push(incomplete('변경 파일이 조회 상한에 도달해 누락될 수 있습니다'))

  const names = new Set(files.map((f) => f?.filename))
  const changeNames = new Set(changes.map((c) => c?.file))
  if (names.size !== files.length || changeNames.size !== files.length || changes.length !== files.length || changes.some((c) => !names.has(c?.file))) {
    reasons.push(incomplete('변경 파일 목록과 변경 내용이 서로 맞지 않습니다'))
  }

  for (const file of files) {
    const name = file?.filename
    const previous = file?.previous_filename
    const paths = [pathReason(name), previous === undefined ? null : pathReason(previous)].filter(Boolean)
    reasons.push(...paths)
    const shown = showPath(name)

    if (!STATUS.has(file?.status) || (['renamed', 'copied'].includes(file.status) && !hasText(previous))) {
      reasons.push(incomplete('파일의 변경 상태나 이전 경로를 확인할 수 없습니다', shown))
    }
    const [from, to] = [String(previous ?? name), String(name)]
    const wasTest = isTest(from)
    if (wasTest && (file?.status === 'removed' || !isTest(to) || (isCollected(from) && !isCollected(to)))) {
      reasons.push(reason('high', 'test-weakened', shown, '시험 파일을 삭제하거나 시험 대상에서 제외했습니다'))
    }

    const change = changes.find((c) => c?.file === name)
    if (!change) continue // 누락은 위에서 보고했다.
    const lines = change.lines
    const readable = change.excluded === false && change.omitted === 0 && Array.isArray(lines)
      && lines.every((l) => typeof l === 'string' && l.length <= 2001) && (lines.length > 0 || file?.status === 'renamed')
    const patch = readable ? parsePatch(lines) : null
    // 정제 과정에서 값을 가린 줄은 실제 코드를 확인할 수 없다.
    if (!patch || patch.changed.some((c) => c.text.includes('[가림]'))) {
      reasons.push(incomplete('변경 내용이 빠졌거나 잘려서 전체를 확인할 수 없습니다', shown))
      if (!patch) continue
    }
    patches.set(name, patch)
    // 문서에는 실행 코드가 없다.
    if (/^docs\/.*\.(?:md|txt)$/.test(name)) continue
    if (patch.texts.some(isProtectedCode) || patch.blocks.some(({ head, code }) => hasSql(normalize(code), normalize(head)))) {
      reasons.push(reason('high', 'protected-logic', shown, '변경한 줄이나 그 주변에 금융·인증·DB 관련 코드가 있습니다'))
    }
    if (patch.changed.some((c) => c.sign === '+' && CHECK_DISABLED.test(normalize(c.text)))) {
      reasons.push(reason('high', 'check-disabled', shown, '타입·린트·시험 검사를 끄거나 피하는 코드를 추가했습니다'))
    }
    if (wasTest && patch.changed.some((c) => c.sign === '-' && !/^\s*(?:\/\/.*)?$/.test(c.text))) {
      reasons.push(reason('high', 'test-weakened', shown, '기존 시험 코드를 삭제하거나 바꿨습니다. 단언 완화인지 사람이 확인해야 합니다'))
    }
  }
  return { reasons, files, patches }
}

// ── 오류 ──────────────────────────────────────────────

const LOCATED = /([^\s'"]+\.(?:[cm]?[jt]sx?|css|json|sql|ya?ml))(?:\(\d+,\d+\)|:\d+:\d+)/g
const PATH_LIKE = /[\w@.()[\]-]*\/[\w@.()[\]/-]+/g
const PROTECTED_ERROR = /\bSQLSTATE\b|\bPGRST\w*|row[- ]level security|permission denied|violates .*(?:policy|constraint)|\bJWT\b|\bAuth\w*Error\b/i
const CI_STEP = /set ?up|checkout|install|dependenc|npm ci|deploy|initialize|^post |complete job/i

function inspectErrors({ failures, errors } = {}) {
  const reasons = []
  if (!Array.isArray(failures) || failures.length === 0 || !failures.every((f) => hasText(f?.job) && hasText(f.step))) {
    reasons.push(incomplete('실패한 Job과 Step을 확인할 수 없습니다'))
  } else if (failures.some((f) => CI_STEP.test(f.step))) {
    reasons.push(reason('high', 'ci-environment', null, '코드 검사 전의 준비·설치·배포 단계에서 실패했습니다'))
  }

  const lines = Array.isArray(errors?.lines) ? errors.lines : []
  const locations = Array.isArray(errors?.locations) ? errors.locations : []
  const isPosition = (n) => Number.isSafeInteger(n) && n > 0
  if (errors?.omitted !== 0 || lines.length === 0 || !lines.every((l) => typeof l === 'string' && l.length <= 2000)
    || !locations.every((l) => isPosition(l?.line) && isPosition(l.column))) {
    reasons.push(incomplete('오류 내용이나 위치가 빠져 있습니다'))
    return reasons
  }

  let located = locations.length > 0
  for (const { file } of locations) reasons.push(pathReason(file))
  for (const line of lines) {
    for (const [, raw] of line.matchAll(LOCATED)) {
      const path = raw.replace(/^\.\//, '').replace(/^\((?!.*\))/, '')
      if (!path.startsWith('node:')) reasons.push(pathReason(path))
    }
    // 위치 없이 언급한 경로와 모듈은 보호 대상일 때만 근거로 쓴다.
    for (const [raw] of line.matchAll(PATH_LIKE)) {
      const path = raw.replace(/^(?:\.{1,2}\/)+/, '')
      if (/^\s*FAIL\b/.test(line)) located = true
      const found = /^(?:domain|server)\//.test(path) ? pathReason(`src/${path}`) : pathReason(path)
      if (found && !['invalid-path', 'unknown-path'].includes(found.rule)) reasons.push(found)
    }
    const text = line.replace(PATH_LIKE, ' ').replace(/unexpected token/gi, ' ')
    if (PROTECTED_ERROR.test(text) || isProtectedCode(text)) {
      reasons.push(reason('high', 'protected-error', null, '오류 내용이 금융·인증·DB 처리와 관련됩니다'))
    }
  }
  if (!located) reasons.push(incomplete('오류가 난 파일을 찾지 못했습니다'))
  return reasons.filter(Boolean)
}

// ── Low 후보 ───────────────────────────────────────────

const ENTRY = /^(?:\.\/)?(\S+?)(?:\((\d+),(\d+)\): error TS\d+: |:(\d+):(\d+)\s+(?:error|warning)\s+)(.+)$/

/** 오류 줄을 오류 단위로 묶는다. 설명할 수 없는 줄이 하나라도 있으면 null이다. */
export function parseEntries({ lines, locations }) {
  const entries = []
  for (const line of lines) {
    const head = ENTRY.exec(line)
    if (head) entries.push({ file: head[1], line: Number(head[2] ?? head[4]), column: Number(head[3] ?? head[5]), message: head[6], details: [] })
    else if (/^\s+\S/.test(line) && entries.length > 0) entries.at(-1).details.push(line.trim())
    else return null
  }
  const key = (e) => `${e.file}:${e.line}:${e.column}`
  const known = new Set(entries.map(key))
  return known.size === new Set(locations.map(key)).size && locations.every((l) => known.has(key(l))) ? entries : null
}

// 타입 표기에는 괄호, 세미콜론, 바깥 쉼표를 허용하지 않는다. 함수 타입과 다른 선언이 섞이는 것을 막는다.
const DECLARATION = /^(\s*(?:const|let|var)\s+)([A-Za-z_$][\w$]*)\s*(?::\s*((?:[\w .[\]|&'"-]|<[\w .[\]|&'",]*>)+?))?\s*=(?![=>])\s*(\S.*)$/

function parseDeclaration(text) {
  // 긴 줄은 단순 선언이 아니다. 정규식 처리 시간도 제한한다.
  const match = text.length <= 300 && DECLARATION.exec(text)
  if (!match) return null
  const [, head, name, type, value] = match
  // 함수 값의 타입은 호출 계약이므로 단순 선언으로 보지 않는다. 다음 줄로 이어지는 값은 내용을 알 수 없다.
  const open = /[([{,=]\s*$/.test(value) || value.split('`').length % 2 === 0
  return open || /=>|\bfunction\b|\bclass\b/.test(value) ? null : { head, name, type: type?.trim(), value }
}
// 별칭은 any일 수 있다. 원래 타입으로 되돌리는 경우가 아니면 기본 타입만으로 고칠 수 있다.
const PLAIN_TYPE = /^(?:\b(?:string|number|boolean|bigint|null|undefined|readonly|Array|ReadonlyArray)\b|[\s|[\]<>])+$/
const sameDeclaration = (a, b) => a && b && a.head === b.head && a.name === b.name && a.value === b.value

const quoted = (text) => [...text.matchAll(/'([^']+)'/g)].map((m) => m[1])
const ASSIGN = /type '([^']+)' is not assignable to (?:parameter of )?type '([^']+)'/gi
const assigns = (text) => [...text.matchAll(ASSIGN)].map((m) => [m[1], m[2]])
const includesType = (union, type) => union.split('|').some((part) => part.trim() === type)

const words = (text) => text.split(/[^\w$]+/)

/** 모든 오류가 잘못 붙인 타입 하나에서 나왔는지 확인한다. 행이 같다는 것만으로는 근거가 되지 않는다. */
function derivesFrom(entries, declared, before, line, text, newLines) {
  const full = (entry) => [entry.message, ...entry.details].join('\n')
  const primary = entries.filter((e) => e.line === line)
  // 새 타입에 값을 넣지 못했거나, 새로 쓴 타입 이름이 잘못된 오류다. 위치는 변수명과 타입 표기 안이어야 한다.
  const start = declared.head.length + 1
  const end = text.length - declared.value.length
  const introduced = words(declared.type).filter((word) => word && !words(before.type ?? '').includes(word))
  const direct = (entry) => entry.column >= start && entry.column <= end
    && (assigns(full(entry)).some(([, to]) => to === declared.type) || introduced.includes(quoted(entry.message)[0]))
  if (primary.length === 0 || !primary.every(direct)) return false

  const actual = primary.flatMap((e) => assigns(full(e))).find(([, to]) => to === declared.type)?.[0]
  const mentions = (message) => {
    if (!actual) return false
    const pairs = assigns(message)
    if (pairs.length > 0) return pairs.some(([from, to]) => from === declared.type && includesType(to, actual))
    return quoted(message).includes(declared.type) && quoted(message).some((type) => includesType(type, actual))
  }
  const evident = (entry) => {
    const visible = newLines.get(entry.line)
    if (visible === undefined) return mentions(full(entry))
    const [left, right] = [visible.slice(0, entry.column - 1), visible.slice(entry.column - 1)]
    // 오류 열에 이 상수만 있어야 한다. 뒤에 연산이나 속성이 이어지면 다른 값에서 나온 오류일 수 있다.
    const target = /[\w$.]$/.test(left) ? undefined : /^([\w$]+)\s*[,)\]};]/.exec(right)?.[1]
    if (target === declared.name) return mentions(full(entry))
    // 속성 오류는 바로 앞이 이 상수일 때만 연결한다.
    const owner = /(?<![\w$.])([\w$]+)\??\.$/.exec(left)?.[1]
    return owner === declared.name && quoted(entry.message).at(-1) === declared.type
  }
  return entries.every((entry) => entry.line === line || evident(entry)
    // 2단계는 같은 설명 줄을 한 번만 남긴다. 설명이 빠진 오류는 같은 문구의 연결된 오류를 근거로 쓴다.
    || (!newLines.has(entry.line) && entry.details.length === 0
      && entries.some((other) => other !== entry && other.message === entry.message && other.details.length > 0 && evident(other))))
}

// 불러오기만 해서는 전역 상태를 바꾸지 않는 모듈. 나머지는 부작용이 없다고 단정하지 않는다.
const PURE_MODULES = new Set(['react', 'next/link', 'next/navigation'])
const UNUSED = /^'([^']+)' is (?:defined but never used|declared but its value is never read)/

function parseImport(text) {
  const match = text.length <= 300 && /^import\s+(type\s+)?([^'"]+?)\s+from\s+(['"])([^'"]+)\3;?\s*$/.exec(text)
  if (!match) return null
  const clause = /^(?:([\w$]+)\s*(?:,\s*)?)?(?:\*\s+as\s+([\w$]+)|\{([^{}]*)\})?$/.exec(match[2])
  if (!clause) return null
  const names = new Map()
  for (const name of [clause[1], clause[2] && `* ${clause[2]}`].filter(Boolean)) names.set(name.replace('* ', ''), name)
  for (const part of (clause[3] ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const local = /^(?:type\s+)?[\w$]+(?:\s+as\s+([\w$]+))?$/.exec(part)
    if (!local) return null
    names.set(local[1] ?? part.replace(/^type\s+/, ''), `{${part}}`)
  }
  return { typeOnly: Boolean(match[1]), module: match[4], names }
}

/** 추가된 이름이 모두 미사용이고 되돌려도 모듈 부작용이 그대로인지 확인한다. */
function isUnusedImport(entries, before, added, line) {
  if (before && (before.module !== added.module || before.typeOnly !== added.typeOnly || before.names.size === 0
    || [...before.names].some(([name, spec]) => added.names.get(name) !== spec))) return false
  if (!before && !added.typeOnly && !PURE_MODULES.has(added.module)) return false
  const extra = [...added.names.keys()].filter((name) => !before?.names.has(name))
  const unused = entries.map((e) => (e.line === line ? UNUSED.exec(e.message)?.[1] : undefined))
  return extra.length > 0 && unused.every((name) => extra.includes(name)) && extra.every((name) => unused.includes(name))
}

/** Low 조건을 모두 만족하면 되돌릴 대상을, 아니면 Medium 근거를 돌려준다. */
function findSimpleError({ errors }, files, patches) {
  const medium = (rule, message, file = null) => ({ reason: reason('medium', rule, file, message) })
  if (files.length !== 1) return medium('multiple-files', '여러 파일이 함께 바뀌어 단순 오류로 처리하지 않습니다')
  const [{ filename: file, status }] = files
  const general = medium('general-change', '단순 타입 선언이나 안전한 미사용 import로 확인되지 않은 일반 변경입니다', file)
  if (status !== 'modified' || !/^src\/app\/.+(?<!\.d)\.tsx?$/.test(file) || isTest(file)) return general

  const { changed, newLines } = patches.get(file)
  const added = changed.filter((c) => c.sign === '+')
  const removed = changed.filter((c) => c.sign === '-')
  if (added.length !== 1 || removed.length > 1) return general
  const [{ text, line }] = added
  const old = removed[0]?.text
  // 삭제한 줄과 추가한 줄이 같은 자리여야 한 선언의 변경이다.
  if (old !== undefined && removed[0].line !== line) return general

  const entries = parseEntries(errors)
  const unrelated = medium('unrelated-error', '바뀐 선언에서 나온 것으로 확인되지 않는 오류가 있습니다', file)
  const related = entries?.every((e) => e.file === file)

  const declared = parseDeclaration(text)
  const previous = old === undefined ? null : parseDeclaration(old)
  if (declared?.type && previous && sameDeclaration(previous, declared) && previous.type !== declared.type) {
    return related && derivesFrom(entries, declared, previous, line, text, newLines) ? { kind: 'type-declaration', file, line, text, old, type: previous.type } : unrelated
  }
  const next = parseImport(text)
  const before = old === undefined ? null : parseImport(old)
  if (next && (old === undefined || before)) {
    if (!related || !entries.every((e) => UNUSED.test(e.message))) return unrelated
    if (isUnusedImport(entries, before, next, line)) return { kind: 'unused-import', file, line, text, old }
    return medium('unsafe-import', '부작용이 없다고 확인할 수 없거나 사용 여부가 불분명한 import입니다', file)
  }
  return general
}

// 사람이 검토하고 AI가 통째로 바꿀 수 있는 크기로 제한한다.
export const MAX_SPAN = 40

/** 승인을 받아 고칠 수 있는 한 구간 { file, line, texts }. 모든 오류가 이 커밋이 추가한 구간 안에 있을 때만 돌려준다. */
function findSpan({ errors, changes }, files, patches) {
  if (files.length !== 1 || files[0].status !== 'modified' || isTest(files[0].filename)) return null
  const file = files[0].filename
  const { changed, newLines, blocks } = patches.get(file)
  const added = changed.filter((c) => c.sign === '+')
  // 변경 구간 하나는 변경 전과 후의 코드 두 벌로 읽는다.
  if (blocks.length !== 2 || added.length === 0) return null
  // 변경 사이에 그대로 둔 행이 있으면 두 변경이다. 앞뒤 문맥 행은 허용한다. 파일 끝 표시(\)는 행이 아니다.
  const signs = changes[0].lines.slice(1).map((l) => l[0] ?? ' ').filter((sign) => sign !== '\\').join('')
  if (/[+-] +[+-]/.test(signs)) return null
  const [line, last] = [added[0].line, added.at(-1).line]
  const entries = parseEntries(errors)
  if (last - line >= MAX_SPAN || !entries?.length || !entries.every((e) => e.file === file && e.line >= line && e.line <= last)) return null
  return { file, line, texts: Array.from({ length: last - line + 1 }, (_, i) => newLines.get(line + i)) }
}

const LOW_MESSAGE = {
  'type-declaration': '실행값은 그대로이고 타입 표기 하나만 잘못된 선언입니다',
  'unused-import': '부작용 없이 되돌릴 수 있는 미사용 import입니다',
}

function assess(context) {
  const { reasons, files, patches } = inspectChanges(context)
  reasons.push(...inspectErrors(context ?? {}))
  // High 근거가 있으면 변경 자료를 믿고 더 판정하지 않는다.
  if (reasons.length > 0) return { result: verdict(reasons) }
  const simple = findSimpleError(context, files, patches)
  if (simple.reason) return { result: verdict([simple.reason]), span: findSpan(context, files, patches) }
  return { result: verdict([reason('low', simple.kind, simple.file, LOW_MESSAGE[simple.kind])], [simple.file]), simple }
}

/** 사건의 위험도와 자동 수정 허용 여부를 판정한다. Low만 자동 수정을 허용한다. */
export function classifyRisk(context) {
  return assess(context).result
}

/** Low 사건에서 되돌릴 대상 하나 { kind, file, line, text, old }. Low가 아니면 null이다. 코드 원문이 있으므로 출력하거나 저장하지 않는다. */
export function fixTarget(context) {
  return assess(context).simple ?? null
}

/** Medium 사건에서 승인을 받아 고칠 수 있는 구간. 없으면 null이다. 코드 원문이 있으므로 출력하거나 저장하지 않는다. */
export function approvalSpan(context) {
  return assess(context).span ?? null
}

/** 승인한 구간만 바꿨는지 검사한다. 통과해도 위험도는 Medium이다. */
function checkApproved({ result, span }, fix) {
  if (!span) return result
  const { reasons, files, patches } = inspectChanges(fix)
  if (reasons.length > 0) return verdict(reasons)
  const end = span.line + span.texts.length
  let shift = 0
  // 추가한 줄은 실패 커밋의 몇 번째 줄 앞에 들어가는지로 비교한다.
  const isInside = ({ sign, line }) => {
    if (sign === '-') {
      shift--
      return line >= span.line && line < end
    }
    const at = line - shift++
    return at >= span.line && at <= end
  }
  if (files.length === 1 && files[0].filename === span.file && files[0].status === 'modified' && patches.get(span.file).changed.every(isInside)) {
    return verdict([reason('medium', 'fix-in-scope', span.file, '승인한 구간만 고쳤습니다')])
  }
  return verdict([reason('medium', 'fix-out-of-scope', span.file, '승인한 구간 밖을 고쳤습니다')])
}

/**
 * 수정 패치를 다시 검사한다. context는 최초 사건, fix는 실패한 커밋을 기준으로 한 { files, changes, complete }다.
 * 허용 파일과 되돌릴 대상은 받은 판정 결과를 믿지 않고 최초 사건에서 다시 구한다.
 * 근거가 fix-in-scope가 아니면 즉시 중단한다. context.approval은 오너의 승인을 확인한 뒤에만 붙인다.
 */
export function checkFix(context, fix) {
  const found = assess(context)
  if (context?.approval) return checkApproved(found, fix)
  const { result, simple } = found
  if (!simple) return result
  const { reasons, files, patches } = inspectChanges(fix)
  if (reasons.length > 0) return verdict(reasons)

  const stop = (message) => verdict([reason('medium', 'fix-out-of-scope', files[0].filename, message)])
  if (files.length !== 1 || files[0].filename !== simple.file || files[0].status !== 'modified') return stop('허용한 파일 밖을 수정했습니다')

  const { changed } = patches.get(simple.file)
  const removed = changed.filter((c) => c.sign === '-')
  const added = changed.filter((c) => c.sign === '+')
  const onlyTarget = removed.length === 1 && removed[0].text === simple.text && removed[0].line === simple.line
    && added.length <= 1 && added.every((c) => c.line === simple.line)
  const repaired = added[0]?.text
  if (onlyTarget && simple.kind === 'unused-import' && repaired === simple.old) return passed(simple)
  if (onlyTarget && simple.kind === 'type-declaration' && repaired !== undefined) {
    const [bad, good] = [parseDeclaration(simple.text), parseDeclaration(repaired)]
    if (sameDeclaration(bad, good) && good.type !== bad.type && (good.type === simple.type || PLAIN_TYPE.test(good.type ?? ''))) return passed(simple)
  }
  return stop('오류가 난 선언 밖을 고치거나 동작을 바꿨습니다')
}

const passed = ({ file }) => verdict([reason('low', 'fix-in-scope', file, '허용한 파일에서 오류가 난 선언만 고쳤습니다')], [file])
