import type Database from 'better-sqlite3'

const FALLBACK_SQL = "SELECT id FROM categories WHERE id <> ? ORDER BY (name = 'Other') DESC, sortOrder DESC, id LIMIT 1"

/**
 * The category things fall back to: "Other" if it exists, otherwise the last category, so the result always
 * points at a real row. Pass `excludeId` to get a fallback that isn't that category (null if there is none).
 */
export function getOtherCategoryId(db: Database.Database): number
export function getOtherCategoryId(db: Database.Database, excludeId: number): number | null
export function getOtherCategoryId(db: Database.Database, excludeId?: number): number | null {
  const row = db.prepare(FALLBACK_SQL).get(excludeId ?? -1) as { id: number } | undefined
  if (excludeId !== undefined) return row?.id ?? null
  return row?.id ?? 1
}

export function normalize(name: string): string {
  const s = typeof name === 'string' ? name : String(name ?? '')
  return s.trim().toLowerCase() || s.trim()
}
