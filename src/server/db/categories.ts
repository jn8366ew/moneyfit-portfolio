import 'server-only'
import { z } from 'zod'
import { toLedgerError } from './errors'
import { parseResult, type LedgerDb } from './ledger'

const id = z.guid()

const categorySchema = z.object({
  id,
  /** null이면 대분류, 아니면 상위 대분류의 ID다. */
  parent_id: id.nullable(),
  code: z.string(),
  name: z.string(),
})
export type Category = z.infer<typeof categorySchema>

/** 본인 원장의 기본 카테고리(대분류 12개, 세부 39개). code 순서이며 화면에 보일 순서는 화면이 정한다. */
export async function listDefaultCategories(db: LedgerDb): Promise<Category[]> {
  const { data, error } = await db.client
    .from('categories')
    .select('id, parent_id, code, name')
    .eq('owner_id', db.userId)
    .eq('is_default', true)
    .order('code')
  if (error) throw toLedgerError(error)
  return parseResult(z.array(categorySchema), data)
}
