import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { addSelectedFiles, loadFiles } from '../load-files'

const fixture = (name: string) => readFileSync(new URL(`../../../../tests/fixtures/financial-files/${name}`, import.meta.url))

function readable(name: string) {
  const bytes = fixture(name)
  return { name, size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) }
}

/** 선택 뒤 원본이 지워지거나 잠긴 파일처럼 arrayBuffer()가 NotReadableError로 실패한다. */
function unreadable(name: string) {
  return {
    name,
    size: 10,
    arrayBuffer: () => Promise.reject(new DOMException('가상 읽기 실패', 'NotReadableError')),
  }
}

describe('loadFiles (M5)', () => {
  it('읽기에 실패한 파일만 실패로 남기고 정상 파일은 미리보기 결과를 만든다', async () => {
    const loaded = await loadFiles([readable('hana-bank-a.csv'), unreadable('잠긴.csv'), readable('hyundai-card-a.csv')])
    expect(loaded.map((f) => [f.name, f.result.ok])).toEqual([
      ['hana-bank-a.csv', true],
      ['잠긴.csv', false],
      ['hyundai-card-a.csv', true],
    ])
    expect(loaded[1].result).toMatchObject({ ok: false, reason: 'unreadable' })
    expect(new Set(loaded.map((f) => f.id)).size).toBe(3)
    expect(loaded.every((f) => f.period.start === '' && f.period.end === '')).toBe(true)
  })

  it('arrayBuffer가 동기적으로 예외를 던져도 그 파일만 실패한다', async () => {
    const broken = { name: '가상.csv', size: 1, arrayBuffer: () => { throw new Error('가상') } }
    const loaded = await loadFiles([broken, readable('hana-bank-b.csv')])
    expect(loaded.map((f) => f.result.ok)).toEqual([false, true])
  })

  it('크기 상한을 넘는 파일은 내용을 읽지 않는다', async () => {
    const arrayBuffer = vi.fn()
    const [file] = await loadFiles([{ name: '큰.csv', size: 6 * 1024 * 1024, arrayBuffer }])
    expect(file.result).toMatchObject({ ok: false, reason: 'too_large' })
    expect(arrayBuffer).not.toHaveBeenCalled()
  })
})

describe('addSelectedFiles (M5)', () => {
  const handlers = () => ({ setReading: vi.fn(), append: vi.fn(), resetInput: vi.fn() })

  it('정상 파일과 읽기 실패 파일을 함께 추가하고 읽는 중 상태와 선택 칸을 복구한다', async () => {
    const h = handlers()
    await addSelectedFiles([readable('hana-bank-a.csv'), unreadable('잠긴.csv')], h)
    expect(h.setReading.mock.calls).toEqual([[true], [false]])
    expect(h.append).toHaveBeenCalledTimes(1)
    expect(h.append.mock.calls[0][0].map((f: { result: { ok: boolean } }) => f.result.ok)).toEqual([true, false])
    expect(h.resetInput).toHaveBeenCalledTimes(1)
  })

  it('목록 반영 중 예외가 나도 읽는 중 상태와 선택 칸을 복구한다', async () => {
    const h = handlers()
    h.append.mockImplementation(() => {
      throw new Error('가상')
    })
    await expect(addSelectedFiles([readable('hana-bank-a.csv')], h)).rejects.toThrow('가상')
    expect(h.setReading.mock.calls).toEqual([[true], [false]])
    expect(h.resetInput).toHaveBeenCalledTimes(1)
  })

  it('선택한 파일이 없으면 상태를 바꾸지 않고 선택 칸만 비운다', async () => {
    const h = handlers()
    await addSelectedFiles([], h)
    await addSelectedFiles(null, h)
    expect(h.setReading).not.toHaveBeenCalled()
    expect(h.append).not.toHaveBeenCalled()
    expect(h.resetInput).toHaveBeenCalledTimes(2)
  })
})
