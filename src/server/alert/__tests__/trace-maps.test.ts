import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { addSourceMapsToTraces } from '../trace-maps'

let dist: string
beforeAll(() => {
  dist = mkdtempSync(join(tmpdir(), 'mf-trace-'))
  mkdirSync(join(dist, 'server/app/home'), { recursive: true })
  mkdirSync(join(dist, 'server/chunks'), { recursive: true })
  for (const name of ['a.js', 'a.js.map', 'b.js']) writeFileSync(join(dist, 'server/chunks', name), '{}')
  writeFileSync(
    join(dist, 'server/app/home/page.js.nft.json'),
    JSON.stringify({ version: 1, files: ['../../chunks/a.js', '../../chunks/b.js', '../../../../node_modules/x/index.js'] }),
  )
})
afterAll(() => rmSync(dist, { recursive: true, force: true }))

it('배포할 서버 파일의 소스맵만 배포 목록에 한 번 더한다', () => {
  addSourceMapsToTraces(dist)
  addSourceMapsToTraces(dist)
  expect(JSON.parse(readFileSync(join(dist, 'server/app/home/page.js.nft.json'), 'utf8'))).toEqual({
    version: 1,
    files: ['../../chunks/a.js', '../../chunks/b.js', '../../../../node_modules/x/index.js', '../../chunks/a.js.map'],
  })
})
