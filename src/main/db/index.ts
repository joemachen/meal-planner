import path from 'path'
import fs from 'fs'
import Database from 'better-sqlite3'
import { app } from 'electron'
import { logger } from '../logger'
import { normalize } from './helpers'

let db: Database.Database | null = null

function getDbPath(): string {
  if (!app.isPackaged) {
    // Development: store alongside project root for easy inspection
    const cwdDb = path.join(process.cwd(), 'data', 'vibemeal.db')
    try {
      fs.mkdirSync(path.dirname(cwdDb), { recursive: true })
      return cwdDb
    } catch {
      /* fall through to userData */
    }
  }
  // Production: %APPDATA%\Meal & Shopping Planner\vibemeal.db
  const dir = app.getPath('userData')
  fs.mkdirSync(dir, { recursive: true })
  return path.join(dir, 'vibemeal.db')
}

const DEFAULT_CATEGORIES = [
  { name: 'Meat & Protein', emoji: '🥩', sortOrder: 10 },
  { name: 'Produce', emoji: '🥦', sortOrder: 20 },
  { name: 'Baking & Breads', emoji: '🧁', sortOrder: 30 },
  { name: 'Dairy', emoji: '🧀', sortOrder: 40 },
  { name: 'Pantry & Seasonings', emoji: '🥛', sortOrder: 50 },
  { name: 'Snacks', emoji: '🍫', sortOrder: 60 },
  { name: 'Pets', emoji: '🐾', sortOrder: 70 },
  { name: 'Other', emoji: '📦', sortOrder: 999 },
]

function getSchemaPath(): string {
  const fromCwd = path.join(process.cwd(), 'src', 'main', 'db', 'schema.sql')
  if (fs.existsSync(fromCwd)) return fromCwd
  const fromDir = path.join(__dirname, 'schema.sql')
  if (fs.existsSync(fromDir)) return fromDir
  return fromCwd
}

function removeSidecars(dbFile: string): void {
  for (const ext of ['-wal', '-shm']) fs.rmSync(dbFile + ext, { force: true })
}

/**
 * Week keys must be the local Saturday. Up to v1.0.4 the key was formatted in UTC, so depending on the time of
 * day it could land on the Sunday after (timezones behind UTC) or the Friday before (timezones ahead), and a
 * week's plan ended up split across two keys. Snap those rows back onto their Saturday.
 * Where both keys hold the same slot, a filled slot beats an empty one, and otherwise the newer row wins.
 * Self-limiting: once no Sunday/Friday keys remain this does nothing.
 */
function migrateWeekStarts(db: Database.Database, dbPath: string): void {
  const bad = db.prepare(
    `SELECT DISTINCT weekStart, strftime('%w', weekStart) AS w
     FROM calendar_slots WHERE strftime('%w', weekStart) IN ('0', '5') ORDER BY weekStart`
  ).all() as { weekStart: string; w: string }[]
  if (bad.length === 0) return

  // Keep a copy of the data as it was, once, before rewriting anything.
  const safetyCopy = path.join(path.dirname(dbPath), 'vibemeal.before-week-fix.db')
  if (!fs.existsSync(safetyCopy)) db.prepare('VACUUM INTO ?').run(safetyCopy)

  const shifted = db.prepare('SELECT date(?, ?) AS d')
  const rowsFor = db.prepare('SELECT id, dayOfWeek, slot, value FROM calendar_slots WHERE weekStart = ?')
  const existingFor = db.prepare('SELECT id, value FROM calendar_slots WHERE weekStart = ? AND dayOfWeek = ? AND slot = ?')
  const move = db.prepare('UPDATE calendar_slots SET weekStart = ? WHERE id = ?')
  const del = db.prepare('DELETE FROM calendar_slots WHERE id = ?')
  const filled = (v: string | null) => v != null && v !== ''

  const run = db.transaction(() => {
    for (const { weekStart, w } of bad) {
      const target = (shifted.get(weekStart, w === '0' ? '-1 day' : '+1 day') as { d: string }).d
      const rows = rowsFor.all(weekStart) as { id: number; dayOfWeek: number; slot: string; value: string | null }[]
      for (const row of rows) {
        const existing = existingFor.get(target, row.dayOfWeek, row.slot) as { id: number; value: string | null } | undefined
        if (!existing) {
          move.run(target, row.id)
        } else if (filled(row.value) && (!filled(existing.value) || row.id > existing.id)) {
          del.run(existing.id)
          move.run(target, row.id)
        } else {
          del.run(row.id)
        }
      }
    }
  })
  run()
  logger.info('Migration: moved week keys onto their Saturday', { weeks: bad.map((b) => b.weekStart).join(', ') })
}

/** Returns a user-facing reason the file can't be restored, or null if it looks like one of our databases. */
function describeBackupProblem(file: string): string | null {
  let candidate: Database.Database | null = null
  try {
    candidate = new Database(file, { readonly: true, fileMustExist: true })
    if (candidate.pragma('integrity_check', { simple: true }) !== 'ok') return 'That backup file is damaged and can’t be restored.'
    const tables = new Set(
      (candidate.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name)
    )
    const required = ['categories', 'meals', 'meal_ingredients', 'calendar_slots', 'essentials']
    if (required.some((t) => !tables.has(t))) return 'That file isn’t a Meal & Shopping Planner backup.'
    return null
  } catch {
    return 'That file isn’t a valid database.'
  } finally {
    candidate?.close()
  }
}

/** Write a consistent copy of the open database (including changes still in the WAL) to `dest`. */
export async function backupDbTo(dest: string): Promise<void> {
  const current = getDb()
  if (path.resolve(dest) === path.resolve(getDbPath())) throw new Error('Choose a different location — that is the live database file.')
  fs.rmSync(dest, { force: true })
  await current.backup(dest)
}

/**
 * Replace the live database with `src`. The file is validated first and the current data is kept beside the
 * database as `vibemeal.db.before-restore`; if the restored file can't be opened, that copy is put back.
 */
export async function restoreDbFrom(src: string): Promise<{ success: boolean; error?: string }> {
  const dbPath = getDbPath()
  if (path.resolve(src) === path.resolve(dbPath)) return { success: false, error: 'That is the database already in use.' }

  // Validate a private copy so we never leave -wal/-shm files next to the user's backup.
  const candidate = dbPath + '.restore-candidate'
  const safety = dbPath + '.before-restore'
  try {
    fs.copyFileSync(src, candidate)
    const problem = describeBackupProblem(candidate)
    if (problem) return { success: false, error: problem }
    removeSidecars(candidate)

    await backupDbTo(safety)
    closeDb()
    try {
      removeSidecars(dbPath)
      fs.copyFileSync(candidate, dbPath)
      getDb()
    } catch (err) {
      closeDb()
      removeSidecars(dbPath)
      fs.copyFileSync(safety, dbPath)
      getDb()
      const message = err instanceof Error ? err.message : String(err)
      logger.error(`Restore failed; previous data put back: ${message}`)
      return { success: false, error: `Restore failed, so your data was left as it was. (${message})` }
    }
    return { success: true }
  } finally {
    fs.rmSync(candidate, { force: true })
    removeSidecars(candidate)
  }
}

function getCatId(db: Database.Database, name: string): number {
  const row = db.prepare('SELECT id FROM categories WHERE name = ? LIMIT 1').get(name) as { id: number } | undefined
  return row?.id ?? 1
}

function seedDefaultMeals(db: Database.Database): void {
  const meatId = getCatId(db, 'Meat & Protein')
  const produceId = getCatId(db, 'Produce')
  const bakingId = getCatId(db, 'Baking & Breads')
  const dairyId = getCatId(db, 'Dairy')
  const pantryId = getCatId(db, 'Pantry & Seasonings')

  const meals: { title: string; ingredients: { name: string; qty: number; catId: number }[] }[] = [
    {
      title: 'Spaghetti Bolognese',
      ingredients: [
        { name: 'pasta', qty: 2, catId: bakingId },
        { name: 'ground beef', qty: 1, catId: meatId },
        { name: 'tomato sauce', qty: 1, catId: pantryId },
        { name: 'onion', qty: 1, catId: produceId },
        { name: 'garlic', qty: 1, catId: pantryId },
      ],
    },
    {
      title: 'Chicken Stir Fry',
      ingredients: [
        { name: 'chicken breast', qty: 2, catId: meatId },
        { name: 'broccoli', qty: 1, catId: produceId },
        { name: 'soy sauce', qty: 1, catId: pantryId },
        { name: 'garlic', qty: 1, catId: pantryId },
        { name: 'rice', qty: 1, catId: pantryId },
      ],
    },
    {
      title: 'Fish Tacos',
      ingredients: [
        { name: 'white fish', qty: 2, catId: meatId },
        { name: 'taco shells', qty: 1, catId: bakingId },
        { name: 'cabbage', qty: 1, catId: produceId },
        { name: 'lime', qty: 1, catId: produceId },
        { name: 'sour cream', qty: 1, catId: dairyId },
        { name: 'salsa', qty: 1, catId: pantryId },
      ],
    },
    {
      title: 'Grilled Salmon & Veg',
      ingredients: [
        { name: 'salmon fillet', qty: 2, catId: meatId },
        { name: 'asparagus', qty: 1, catId: produceId },
        { name: 'lemon', qty: 1, catId: produceId },
        { name: 'butter', qty: 1, catId: dairyId },
        { name: 'garlic', qty: 1, catId: pantryId },
      ],
    },
  ]

  const insertMeal = db.prepare('INSERT INTO meals (title) VALUES (?)')
  const insertIng = db.prepare('INSERT INTO meal_ingredients (mealId, ingredientName, quantity) VALUES (?, ?, ?)')
  const insertCat = db.prepare(
    `INSERT INTO ingredient_category (ingredientName, categoryId) VALUES (?, ?)
     ON CONFLICT(ingredientName) DO UPDATE SET categoryId = excluded.categoryId`
  )

  const run = db.transaction(() => {
    for (const meal of meals) {
      const result = insertMeal.run(meal.title)
      const mealId = result.lastInsertRowid as number
      for (const ing of meal.ingredients) {
        const key = normalize(ing.name)
        insertIng.run(mealId, key, ing.qty)
        insertCat.run(key, ing.catId)
      }
    }
  })
  run()
  logger.info('Seeded default meals')
}

function seedDefaultEssentials(db: Database.Database): void {
  const otherId = getCatId(db, 'Other')
  const items = [
    'Paper towels',
    'Toilet paper',
    'Dish soap',
    'Trash bags',
    'Laundry detergent',
    'Shampoo',
  ]
  const insert = db.prepare('INSERT INTO essentials (name, isActive, sortOrder, categoryId) VALUES (?, 1, ?, ?)')
  const run = db.transaction(() => {
    items.forEach((name, i) => insert.run(name, (i + 1) * 10, otherId))
  })
  run()
  logger.info('Seeded default essentials')
}

export function getDb(): Database.Database {
  if (!db) {
    const dbPath = getDbPath()
    db = new Database(dbPath)
    db.pragma('journal_mode = WAL')
    db.pragma('foreign_keys = ON')
    const schemaPath = getSchemaPath()
    const schema = fs.readFileSync(schemaPath, 'utf-8')
    db.exec(schema)
    const count = db.prepare('SELECT COUNT(*) as c FROM categories').get() as { c: number }
    if (count.c === 0) {
      const ins = db.prepare('INSERT INTO categories (name, emoji, sortOrder) VALUES (?, ?, ?)')
      for (const row of DEFAULT_CATEGORIES) ins.run(row.name, row.emoji, row.sortOrder)
      logger.info('Seeded default categories')
    }
    // Migration: add categoryId to essentials if missing (must run before seed)
    try {
      const tableInfo = db.prepare('PRAGMA table_info(essentials)').all() as { name: string }[]
      if (!tableInfo.some((c) => c.name === 'categoryId')) {
        db.exec('ALTER TABLE essentials ADD COLUMN categoryId INTEGER REFERENCES categories(id)')
        const otherId = getCatId(db, 'Other')
        db.prepare('UPDATE essentials SET categoryId = ? WHERE categoryId IS NULL').run(otherId)
        logger.info('Migration: added essentials.categoryId')
      }
    } catch (e) { logger.error('Migration failed', { error: e }) }
    try {
      migrateWeekStarts(db, dbPath)
    } catch (e) {
      logger.error(`Week-key migration failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    const mealCount = db.prepare('SELECT COUNT(*) as c FROM meals').get() as { c: number }
    if (mealCount.c === 0) seedDefaultMeals(db)
    const essCount = db.prepare('SELECT COUNT(*) as c FROM essentials').get() as { c: number }
    if (essCount.c === 0) seedDefaultEssentials(db)
    logger.info('Database opened', { path: dbPath })
  }
  return db
}

export function closeDb(): void {
  if (db) {
    db.close()
    db = null
    logger.info('Database closed')
  }
}

export function getDbPathForSettings(): string {
  return getDbPath()
}
