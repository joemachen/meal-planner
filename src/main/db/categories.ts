import { getDb } from './index'
import { getOtherCategoryId } from './helpers'

export interface Category {
  id: number
  name: string
  emoji: string
  sortOrder: number
}

export function listCategories(): Category[] {
  const db = getDb()
  const rows = db.prepare('SELECT id, name, emoji, sortOrder FROM categories ORDER BY sortOrder, id').all() as Category[]
  return rows
}

export function createCategory(name: string, emoji: string, sortOrder: number): Category {
  const db = getDb()
  const result = db.prepare('INSERT INTO categories (name, emoji, sortOrder) VALUES (?, ?, ?)').run(name, emoji, sortOrder)
  const row = db.prepare('SELECT id, name, emoji, sortOrder FROM categories WHERE id = ?').get(result.lastInsertRowid) as Category
  return row
}

export function updateCategory(id: number, name: string, emoji: string, sortOrder: number): Category | null {
  const db = getDb()
  db.prepare('UPDATE categories SET name = ?, emoji = ?, sortOrder = ? WHERE id = ?').run(name, emoji, sortOrder, id)
  const row = db.prepare('SELECT id, name, emoji, sortOrder FROM categories WHERE id = ?').get(id) as Category | undefined
  return row ?? null
}

export function deleteCategory(id: number): boolean {
  const db = getDb()
  const target = db.prepare('SELECT name FROM categories WHERE id = ?').get(id) as { name: string } | undefined
  if (!target) return false
  if (target.name === 'Other') {
    throw new Error('“Other” can’t be deleted — it’s where items go when their category is removed.')
  }
  const fallbackId = getOtherCategoryId(db, id)
  if (fallbackId === null) throw new Error('The last remaining category can’t be deleted.')
  // Both ingredients and single items reference categories; move both before deleting.
  const run = db.transaction(() => {
    db.prepare('UPDATE ingredient_category SET categoryId = ? WHERE categoryId = ?').run(fallbackId, id)
    db.prepare('UPDATE essentials SET categoryId = ? WHERE categoryId = ?').run(fallbackId, id)
    return db.prepare('DELETE FROM categories WHERE id = ?').run(id).changes > 0
  })
  return run()
}
