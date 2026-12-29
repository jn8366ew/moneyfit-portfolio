// 핵심 경로 하나: 로그인 → 가상 CSV 가져오기 → 홈 합계 → 근거 확인 → 가져오기 취소 → 이력과 합계 재확인.
// 제품에는 시험용 로그인 경로가 없다. 로컬 Auth가 발급한 실제 토큰을 로그인 콜백이 만드는 것과 같은 쿠키로 넣는다.
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { type Page, expect, test } from '@playwright/test'
import { adminQuery, createTestUser, issueLedger } from '../support/local-stack'

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/financial-files/${name}`, import.meta.url))
const panel = (page: Page, name: string) => page.locator('section', { has: page.getByRole('heading', { name }) }).first()

test('로그인한 사용자가 가상 CSV를 가져와 합계와 근거를 확인하고 취소한다', async ({ page, context, baseURL }) => {
  const sent: string[] = []
  const outside: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).origin !== baseURL && !request.url().startsWith('data:')) outside.push(new URL(request.url()).host)
    if (request.method() === 'POST') sent.push(request.postData() ?? '')
  })

  // 1. 로그인. 쿠키가 없으면 보호 화면이 열리지 않는다.
  await page.goto('/home')
  await expect(page).toHaveURL(/\/(\?login=required)?$/)
  const user = await createTestUser()
  await issueLedger(user.userId)
  const cookie = (name: string, value: string, httpOnly: boolean) => ({ name, value, httpOnly, domain: 'localhost', path: '/', sameSite: 'Lax' as const })
  await context.addCookies([
    cookie('mf-access', user.accessToken, true),
    cookie('mf-refresh', user.refreshToken, true),
    cookie('mf-sid', randomBytes(16).toString('base64url'), false),
  ])
  await page.goto('/home')
  await expect(page.getByRole('heading', { name: '파일을 가져와 시작해요' })).toBeVisible()

  // 2. 카드와 은행 파일을 한 작업으로 가져온다.
  await page.getByRole('main').getByRole('link', { name: '파일 가져오기' }).click()
  await page.locator('input[type=file]').setInputFiles([fixture('hyundai-card-a.csv'), fixture('hana-bank-a.csv')])
  await page.getByLabel('조회 시작일').fill('2026-02-21')
  await page.getByLabel('조회 종료일').fill('2026-03-31')
  await page.getByLabel('선택한 카드·계좌의 조회 기간 전체 내역을 준비했어요').check()
  for (let left = 2; left > 0; left -= 1) {
    const register = page.getByRole('button', { name: /등록$/ })
    await expect(register).toHaveCount(left)
    await register.first().click()
  }
  await expect(page.getByRole('button', { name: /등록$/ })).toHaveCount(0)
  await page.getByRole('button', { name: '원장과 비교하기' }).click()
  await page.getByRole('button', { name: '정상 파일 2개 저장' }).click()
  await page.getByRole('link', { name: '홈으로' }).click()

  // 3. 홈 합계. 카드 3월 8건 1,409,900원, 은행 3월 출금 10건 1,194,500원이다(가상 파일 README).
  await page.getByRole('button', { name: '2026년 3월 보기' }).click()
  await expect(panel(page, '확인된 소비')).toContainText('1,425,900원')
  await expect(panel(page, '계좌 출금')).toContainText('1,194,500원')

  // 4. 근거가 합계와 맞는다.
  await page.getByRole('button', { name: '확인된 소비 근거 보기' }).click()
  const evidence = page.getByRole('dialog')
  await expect(evidence).toContainText('1,425,900원')
  await expect(evidence).toContainText('10건')
  await expect(evidence).toContainText('가상서점')
  await evidence.getByRole('button', { name: '닫기' }).click()

  // 5. 카드 파일만 취소한다. 은행 자료와 이력은 남는다.
  await page.getByRole('link', { name: '가져오기 이력' }).click()
  await page.getByText('파일별 내역').click()
  await page.getByRole('listitem').filter({ hasText: /^현대카드/ }).getByRole('button', { name: '이 파일만 취소' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('사라지는 거래 10건')
  await dialog.getByRole('button', { name: '이 파일만 취소' }).click()
  await expect(page.getByText('가져오기를 취소했어요')).toBeVisible()
  await expect(page.getByRole('list', { name: '가져오기 작업' })).toContainText('일부 취소')

  // 6. 홈 합계도 바뀐다.
  await page.getByRole('link', { name: '홈', exact: true }).click()
  await page.getByRole('button', { name: '2026년 3월 보기' }).click()
  // 취소한 카드 소비는 0원이 아니라 자료 없음이고, 계좌 총출금은 그대로다.
  await expect(panel(page, '확인된 소비').getByRole('listitem').filter({ hasText: '카드 소비' }).locator('.lf-compose__amt')).toHaveText('자료 없음')
  await expect(page.locator('.mf-outflow__total')).toHaveText('1,194,500원')

  // 이전 버전에서 저장한 카테고리만 있는 가상 출금 2건으로 상호 분류를 확인한다.
  await adminQuery("update public.entries set auto_kind = null, rule_kind = false where owner_id = $1 and auto_kind = 'purchase'", [user.userId])
  await page.goto('/entries?filter=review')
  const match = page.getByRole('button', { name: '상호로 자동 분류' })
  await match.click()
  await expect(dialog).toContainText('16,000원')
  await dialog.getByRole('button', { name: '닫기' }).click()
  await match.click()
  await dialog.getByRole('button', { name: '2건 적용' }).click()
  await expect(dialog).not.toBeVisible()
  await match.click()
  await expect(dialog).toContainText('새로 분류할 거래가 없어요')
  await dialog.getByRole('button', { name: '닫기' }).click()

  // 브라우저는 앱 서버에만 요청하고, 원본 파일과 쓰지 않는 열(계좌번호, 잔액, 거래점, 카드구분, 승인구분)을 보내지 않는다.
  expect(outside).toEqual([])
  expect(sent.join('\n')).toContain('가상서점')
  for (const excluded of ['000-000000-00000', '6530500', '가상지점', '본인,', '전표접수', '거래일시', '승인구분']) expect(sent.join('\n')).not.toContain(excluded)
  // 토큰은 화면 스크립트가 읽을 수 없고 브라우저 저장소에도 없다.
  const readable = await page.evaluate(() => document.cookie + JSON.stringify({ ...localStorage, ...sessionStorage }))
  expect(readable).not.toContain(user.accessToken)
  expect(readable).not.toContain(user.refreshToken)
})
