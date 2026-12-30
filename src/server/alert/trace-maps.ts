import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * 빌드가 끝나면 서버 파일마다 만들어진 소스맵을 배포 목록(.nft.json)에 더한다(next.config.ts).
 * 운영 서버가 오류의 원본 줄 번호를 스스로 찾는 데 쓴다. Turbopack은 outputFileTracingIncludes로 .next 안의 파일을 받지 않는다.
 */
export function addSourceMapsToTraces(distDir: string): void {
  for (const name of globSync('server/**/*.nft.json', { cwd: distDir })) {
    const path = join(distDir, name)
    const trace = JSON.parse(readFileSync(path, 'utf8')) as { files: string[] }
    const maps = trace.files
      .filter((file) => file.endsWith('.js') && !file.includes('node_modules/') && existsSync(join(dirname(path), `${file}.map`)))
      .map((file) => `${file}.map`)
    writeFileSync(path, JSON.stringify({ ...trace, files: [...new Set([...trace.files, ...maps])] }))
  }
}
