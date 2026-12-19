import path from 'path'
import fs from 'fs'
import { app, BrowserWindow, screen, ipcMain, dialog, shell } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import { logger, logErrorToErrorsFile } from './logger'
import { getDb, getDbPathForSettings, closeDb, backupDbTo, restoreDbFrom } from './db'
import * as categoriesDb from './db/categories'
import * as mealsDb from './db/meals'
import * as calendarDb from './db/calendar'
import * as essentialsDb from './db/essentials'
import * as favouritesDb from './db/favourites'
import * as shoppingDb from './db/shopping'

let mainWindow: BrowserWindow | null = null

function createWindow(): void {
  const { width: sw, height: sh } = screen.getPrimaryDisplay().workAreaSize
  const winWidth = Math.min(1200, Math.round(sw * 0.9))
  const winHeight = Math.round(sh * 0.8)

  mainWindow = new BrowserWindow({
    width: winWidth,
    height: winHeight,
    minWidth: 800,
    minHeight: 600,
    frame: false,
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    title: 'Meal & Shopping Planner',
  })

  // The window only ever shows the app itself. Links to the web open in the user's browser instead of
  // a new Electron window or navigating the app away.
  const devUrl = process.env.VITE_DEV_SERVER_URL
  const isAppUrl = (url: string) => (devUrl ? url.startsWith(devUrl) : url.startsWith('file://'))
  const openInBrowser = (url: string) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
  }
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openInBrowser(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return
    event.preventDefault()
    openInBrowser(url)
  })

  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL)
  } else {
    mainWindow.loadFile(path.join(__dirname, '../../dist/index.html'))
  }

  mainWindow.on('closed', () => {
    mainWindow = null
    closeDb()
  })
}

function registerHandlers(): void {
  // The renderer is our own code, so argument types are asserted here rather than validated.
  const wrap = <A extends unknown[]>(channel: string, fn: (event: IpcMainInvokeEvent, ...args: A) => unknown) => {
    ipcMain.handle(channel, async (event, ...args) => {
      try {
        return await fn(event, ...(args as A))
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const stack = err instanceof Error ? err.stack : undefined
        logger.error(message, { stack })
        logErrorToErrorsFile(message, stack)
        throw err
      }
    })
  }

  wrap('categories:list', () => categoriesDb.listCategories())
  wrap('categories:create', (_: unknown, name: string, emoji: string, sortOrder: number) =>
    categoriesDb.createCategory(name, emoji, sortOrder))
  wrap('categories:update', (_: unknown, id: number, name: string, emoji: string, sortOrder: number) =>
    categoriesDb.updateCategory(id, name, emoji, sortOrder))
  wrap('categories:delete', (_: unknown, id: number) => categoriesDb.deleteCategory(id))

  wrap('meals:list', () => mealsDb.listMeals())
  wrap('meals:get', (_: unknown, id: number) => mealsDb.getMeal(id))
  wrap('meals:getIngredients', (_: unknown, mealId: number) => mealsDb.getMealIngredients(mealId))
  wrap('meals:create', (_: unknown, title: string, ingredients: { ingredientName: string; quantity: number; categoryId?: number }[]) => {
    const forDb = ingredients.map(({ ingredientName, quantity }) => ({ ingredientName, quantity }))
    const meal = mealsDb.createMeal(title, forDb)
    for (const ing of ingredients) {
      if (ing.categoryId != null) shoppingDb.setIngredientCategory(ing.ingredientName, ing.categoryId)
    }
    return meal
  })
  wrap('meals:update', (_: unknown, id: number, title: string, ingredients: { ingredientName: string; quantity: number; categoryId?: number }[]) => {
    const forDb = ingredients.map(({ ingredientName, quantity }) => ({ ingredientName, quantity }))
    const meal = mealsDb.updateMeal(id, title, forDb)
    for (const ing of ingredients) {
      if (ing.categoryId != null) shoppingDb.setIngredientCategory(ing.ingredientName, ing.categoryId)
    }
    return meal
  })
  wrap('meals:delete', (_: unknown, id: number) => mealsDb.deleteMeal(id))

  wrap('calendar:getCurrentWeekStart', () => calendarDb.getCurrentWeekStart())
  wrap('calendar:getSlots', (_: unknown, weekStart: string) => calendarDb.getSlots(weekStart))
  wrap('calendar:setSlot', (_: unknown, weekStart: string, dayOfWeek: number, slot: string, valueType: string, value: string | null) =>
    calendarDb.setSlot(weekStart, dayOfWeek, slot as 'lunch' | 'dinner', valueType as 'meal' | 'special' | 'text', value))
  wrap('calendar:clearWeek', (_: unknown, weekStart: string) => calendarDb.clearWeek(weekStart))
  wrap('calendar:saveWeek', (_: unknown, weekStart: string, slots: { dayOfWeek: number; slot: string; valueType: string; value: string | null }[]) =>
    calendarDb.saveWeek(weekStart, slots.map((s) => ({ ...s, slot: s.slot as 'lunch' | 'dinner', valueType: s.valueType as 'meal' | 'special' | 'text' }))))

  wrap('favourites:list', () => favouritesDb.listFavourites())
  wrap('favourites:create', (_: unknown, name: string, slots: { dayOfWeek: number; slot: string; valueType: string; value: string | null }[]) =>
    favouritesDb.createFavourite(name, slots.map((s) => ({ ...s, slot: s.slot as 'lunch' | 'dinner', valueType: s.valueType as 'meal' | 'special' | 'text' }))))
  wrap('favourites:getSlots', (_: unknown, id: number) => favouritesDb.getFavouriteSlots(id))
  wrap('favourites:delete', (_: unknown, id: number) => favouritesDb.deleteFavourite(id))

  wrap('essentials:list', () => essentialsDb.listEssentials())
  wrap('essentials:create', (_: unknown, name: string, isActive: boolean, sortOrder: number, categoryId: number) =>
    essentialsDb.createEssential(name, isActive, sortOrder, categoryId))
  wrap('essentials:update', (_: unknown, id: number, name: string, isActive: boolean, sortOrder: number, categoryId: number) =>
    essentialsDb.updateEssential(id, name, isActive, sortOrder, categoryId))
  wrap('essentials:delete', (_: unknown, id: number) => essentialsDb.deleteEssential(id))
  wrap('essentials:setActive', (_: unknown, id: number, isActive: boolean) =>
    essentialsDb.setEssentialActive(id, isActive))

  wrap('shopping:generate', (_: unknown, weekStart: string) => shoppingDb.generateShoppingList(weekStart))
  wrap('shopping:setIngredientCategory', (_: unknown, ingredientName: string, categoryId: number) =>
    shoppingDb.setIngredientCategory(ingredientName, categoryId))

  wrap('settings:getDbPath', () => getDbPathForSettings())

  wrap('ingredients:listKnown', () => shoppingDb.listIngredientCategories())

  wrap('settings:backupDb', async () => {
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow!, {
      title: 'Save database backup',
      defaultPath: `meal-planner-backup-${new Date().toISOString().slice(0, 10)}.db`,
      filters: [{ name: 'Database', extensions: ['db'] }],
    })
    if (canceled || !filePath) return { success: false }
    await backupDbTo(filePath)
    logger.info(`Database backed up to ${filePath}`)
    return { success: true }
  })

  wrap('settings:restoreDb', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow!, {
      title: 'Restore from backup',
      filters: [{ name: 'Database', extensions: ['db'] }],
      properties: ['openFile'],
    })
    if (canceled || !filePaths[0]) return { success: false }
    const result = await restoreDbFrom(filePaths[0])
    if (result.success) {
      logger.info(`Database restored from ${filePaths[0]}`)
      mainWindow?.webContents.reload()
    }
    return result
  })

  ipcMain.on('window:close', () => { mainWindow?.close() })
  ipcMain.on('window:minimize', () => { mainWindow?.minimize() })
}

app.whenReady().then(() => {
  try {
    logger.info('App ready; opening database...')
    getDb()
    logger.info('Database opened; registering IPC...')
    registerHandlers()
    logger.info('Creating window...')
    createWindow()
    logger.info('App started')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const stack = err instanceof Error ? err.stack : undefined
    logger.error('Startup failed', { error: message, stack })
    logErrorToErrorsFile(`Startup failed: ${message}`, stack)
    dialog.showErrorBox('Meal Planner — Startup Failed', `${message}\n\n${stack ?? ''}`)
    app.exit(1)
  }
}).catch((err) => {
  const message = err instanceof Error ? err.message : String(err)
  const stack = err instanceof Error ? err.stack : undefined
  logger.error('App whenReady failed', { error: message, stack })
  logErrorToErrorsFile(`App whenReady failed: ${message}`, stack)
})

app.on('window-all-closed', () => {
  closeDb()
  app.quit()
})

process.on('uncaughtException', (err) => {
  try {
    logger.error('Uncaught exception', { error: err.message, stack: err.stack })
    logErrorToErrorsFile(err.message, err.stack)
  } catch {
    // logger not available — write directly
  }
  dialog.showErrorBox('Meal Planner — Unexpected Error', `${err.message}\n\n${err.stack ?? ''}`)
  process.exit(1)
})

process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? reason.message : String(reason)
  const stack = reason instanceof Error ? reason.stack : undefined
  try {
    logger.error('Unhandled rejection', { message, stack })
    logErrorToErrorsFile(message, stack)
  } catch {
    const logFile = path.join(process.cwd(), 'logs', 'errors.log')
    try { fs.appendFileSync(logFile, `${new Date().toISOString()} Unhandled rejection: ${message}\n${stack ?? ''}\n`) } catch { /* ignore */ }
  }
})
