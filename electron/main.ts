import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  clipboard,
  shell,
  Tray
} from 'electron'
import type { WebContents } from 'electron'
import fs from 'node:fs'
import { isDumpArchive, unpackDump } from './modules/archive'
import path from 'node:path'
import type {
  AppConfig,
  AppInfo,
  ByteValueRequest,
  CellUpdate,
  ConnectionConfig,
  DdlOp,
  DropObjectOp,
  DumpRequest,
  DbMonitorRequest,
  FindInDbRequest,
  GeomValueRequest,
  ImportRequest,
  MongoWriteOp,
  MongoDocQuery,
  MongoIoRequest,
  MongoUserOp,
  MongoCollectionGrant,
  EsDocWrite,
  EsIndexOp,
  EsQuery,
  EsApiQuery,
  TableDumpRequest,
  TableIoRequest,
  RedisWriteOp,
  RenameTarget,
  DbRolePrivChange,
  RoleGrantChange,
  RoleInput,
  RowChanges,
  SequenceInfo,
  SourceTarget,
  TriggerInfo,
  TypeInfo,
  UpdateAsset
} from './types'
import { ConfigStore } from './modules/config-store'
import {
  listObjects,
  objectOptions,
  saveSequence,
  saveTrigger,
  saveType,
  sequenceInfo,
  triggerInfo,
  typeInfo
} from './modules/objects'
import {
  databaseRolePrivileges,
  dropRole,
  listRoles,
  roleGrants,
  saveDatabaseRolePrivileges,
  saveRole,
  saveRoleGrants
} from './modules/roles'
import { driverReport } from './modules/drivers'
import {
  cancelDownload,
  checkForUpdates,
  downloadUpdate,
  installUpdate
} from './modules/updater'
import {
  cancel,
  closeAll,
  closeSession,
  databaseOptions,
  execute,
  installExtension,
  listExtensions,
  listForeignKeys,
  listFunctions,
  listStructure,
  openSession,
  objectSource,
  previewDdl,
  redisDel,
  redisPut,
  redisRename,
  redisExpire,
  redisKeys,
  redisKv,
  redisValue,
  relationAccess,
  removeExtension,
  renameObject,
  dropObject,
  runDdl,
  saveObjectSource,
  schemaInfo,
  databaseInfo,
  userInfo,
  filegroups,
  profiles,
  sessionDatabase,
  sessionDriver,
  columnPicks,
  geomSrids,
  tableObjects,
  tableStats,
  mongoDocuments,
  mongoIndexes,
  mongoStats,
  mongoDropCollection,
  mongoClearCollection,
  mongoFunctions,
  mongoInsert,
  mongoReplace,
  mongoDelete,
  mongoCreateCollection,
  mongoRenameCollection,
  mongoCopyCollection,
  mongoCreateIndex,
  mongoDropIndex,
  mongoExport,
  mongoImport,
  mongoFunction,
  mongoUsers,
  mongoSaveUser,
  mongoDropUser,
  mongoCollectionGrants,
  mongoSaveCollectionGrant,
  mongoDropCollectionGrant,
  mongoAggregate,
  mongoCommand,
  esVersion,
  esIndices,
  esAliases,
  esMapping,
  esCreateIndex,
  esDeleteIndex,
  esPutMapping,
  esSettings,
  esMappings,
  esPutSettings,
  esRemoveField,
  esRefresh,
  esSearch,
  esApi,
  esPutDoc,
  esGetDoc,
  esDeleteDoc,
  findInDatabase,
  monitorDatabase,
  geojsonExport,
  geomCheck,
  geomIndexes,
  geomTransformSql,
  testConnection,
  updateCell,
  readGeomValue,
  writeByteFile,
  applyEdits,
  applyChanges,
  dumpDatabase,
  dumpTable,
  exportTableCsv,
  exportTableXlsx,
  exportTableShp,
  importSql,
  importTableCsv,
  importTableXlsx,
  importTableShp,
  useDatabase,
  useSchema
} from './modules/db-manager'
import { controlIoTask, runIoTask } from './modules/io-task'

/**
 * 渲染进程的刷新键在打包后是禁用的（没菜单），
 * 开发时留个 F5 —— 改样式不用重启 Electron。
 */
const isDev = !app.isPackaged

let mainWindow: BrowserWindow | null = null
let store: ConfigStore

/* -------------------------------------------------------------------- 窗口 */

/**
 * 窗口底色 = 界面的 --bg（style.css 里 :root / :root[data-theme='dark'] 那两个值）。
 *
 * 这两边一旦不一致，窗口 show 出来的第一帧就是错的色：用户看到整片"暗一下"，
 * 底部状态栏跟着变一档，观感就是"进来闪了一下、状态栏后冒出来"。
 * 三处用到（创建窗口 / 保存配置 / 切主题），所以收成一个常量，别各写各的。
 */
const UI_BG = { dark: '#0f1218', light: '#ebeff5' } as const

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 880,
    minWidth: 980,
    minHeight: 600,
    /*
     * 窗口底色必须等于界面的 --bg（深色 #0f1218 / 浅色 #ebeff5），不是面板色。
     *
     * 之前这里用的是 --bg-panel-2(#1b1d23)：窗口 show 出来的那一帧铺的是这层，
     * 页面画完后换成更深的 --bg，整片会"暗一下"；底部状态栏又从 #1b1d23 变成
     * --bg-panel(#161a23)，那条尤其明显 —— 看起来就是"状态栏突然冒出来"。
     * 底色对齐之后，show 前后的像素是同一个颜色，没有可感知的切换。
     */
    backgroundColor: store.load().settings.theme === 'light' ? UI_BG.light : UI_BG.dark,
    /*
     * 窗口 / 任务栏图标必须显式给。
     * 不给的话：打包后 Windows 从 ThBD.exe 里拿到 electron-builder 塞进去的新图标，
     * 但本地跑 `electron .` 时 exe 是 node_modules 里的 electron.exe ——
     * 标题栏和任务栏就变成 Electron 的默认原子图标（看起来像"图标没换"）。
     * 打包后 __dirname = app.asar/dist-electron，../build/icon.ico 也在包里
     * （见 electron-builder.yml 的 files），所以开发和打包两条路都能取到。
     */
    icon: path.join(__dirname, '../build/icon.ico'),
    // 数据库工具用系统原生标题栏：窗口要能被拖到副屏、能双击最大化，
    // 自绘标题栏在这些系统行为上永远差一口气
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // 三个安全开关，一个都不能松
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      // preload 里要用 electron 的 clipboard / ipcRenderer，
      // sandbox: true 会把可用的模块砍到只剩极少数，这里得关
      sandbox: false
    }
  })

  /*
   * 窗口出现 ≠ 界面出现。
   *
   * 在 Windows 上实测：ready-to-show 触发的时刻，合成器提交的那一帧往往只有
   * 窗口底色 —— 首个 FCP 记录比它晚 50~120ms。这段空窗期里用户看到的是一个
   * 纯色底板，随后侧栏、标签栏、状态栏一起"冒"出来，观感就是进来的一瞬间
   * 界面被动地撑了一下。
   *
   * 所以两边对齐才 show：本进程等 ready-to-show，渲染进程等自己把首屏画完
   * （store.init() 读完配置之后、再等两帧 rAF，见 App.vue），两边都齐了才
   * 露脸。这样窗口一出现就是完整的界面，没有"先空后满"。
   *
   * 兜底 2600ms：配置读不动、IPC 出岔子也不能让窗口一直不出来 —— 宁可不好看，
   * 不能不出来。但兜底不能太紧：0.8s 那档在冷启动 / 杀软扫盘时常常是界面还没
   * 挂载就先露脸，窗口里先是一块底色、随后侧栏和状态栏一起长出来，正是那种
   * "进来闪一下"。真到了兜底这一步，窗口里还有 index.html 画好的底部骨架条
   * （见 index.html 的 #boot-bar），至少底部那条不会缺。
   */
  let readyToShow = false
  let uiPainted = false
  let shown = false
  const showOnce = (): void => {
    if (shown || !readyToShow || !uiPainted) return
    shown = true
    const w = mainWindow
    if (!w) return
    /*
     * show() 之前先强迫渲染进程重画一帧。
     *
     * 实测（scripts/show-capture-burst.cjs）：Vue 挂载是一次性插入整棵 DOM 的，
     * 从挂载到 5 秒后每一帧的 rect 都一模一样（标签栏 40、结果区 775、状态栏 26），
     * 连 resize 都没有 —— 页面自己不会"把居中的提示挪一下"。会挪的是窗口首次
     * 上屏的那一帧：show() 之后提交给合成器的常常还是**排队中、样式还没算完**的
     * 旧帧，那一帧里顶部的标签栏还没占到 40px、底部状态栏还没占到 26px，内容区
     * 就占满了整个窗口，居中提示的位置比最终位置高二十来像素。下一帧换成最终
     * 画面，眼睛看到的就是"进来的一瞬间，中间那块提示往下移了一下，闪了一下"。
     *
     * invalidate() 让渲染进程立刻重画；等两帧（32ms）再 show，合成器里待提交的
     * 就是最终画面。用户感知不到这 32ms（窗口本来就还没露脸），但少了一次
     * 旧帧 → 新帧的跳变。
     */
    try {
      // 老版本 / 特殊构建里没有这个方法时退回原来的行为，不能因为一次重绘把窗口卡住
      if (typeof w.webContents.invalidate === 'function') w.webContents.invalidate()
    } catch {
      /* 重绘失败不影响 show */
    }
    setTimeout(() => {
      if (!w.isDestroyed()) w.show()
    }, 32)
  }
  mainWindow.once('ready-to-show', () => {
    readyToShow = true
    showOnce()
  })
  // 窗口可能被关掉重开，上一次的监听不能留着抢答
  ipcMain.removeAllListeners('app:painted')
  ipcMain.once('app:painted', () => {
    uiPainted = true
    showOnce()
  })
  setTimeout(() => {
    uiPainted = true
    showOnce()
  }, 2600)

  // 外链一律丢给系统浏览器，别在应用里开新窗口——那里没有地址栏，用户回不去
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (isDev) {
    mainWindow.webContents.on('before-input-event', (_e, input) => {
      if (input.type === 'keyDown' && input.key === 'F5') mainWindow?.webContents.reload()
    })
  }

  const devUrl = process.env.VITE_DEV_SERVER_URL
  if (devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../dist/index.html'))
  }

  /*
   * 关闭窗口 ≠ 退出程序（固定行为，不提供开关）。
   *
   * 数据库工具常常是"开着备查"的：用户关掉窗口去干别的，回来还想接着用同一个会话
   * —— 连接、未保存的 SQL、结果集都在内存里。所以把窗口收进托盘、进程留着；
   * 真要退出走托盘右键菜单里的「退出 ThBD」。
   *
   * 三个必须守住的点：
   * ① quitting 置位后不能再拦，否则 app.quit() 会被自己的 preventDefault 弹回来，
   *    程序关不掉，只能去任务管理器杀进程。
   * ② 托盘建不出来（Linux 缺 appindicator、图标路径取不到）时**不能**拦，
   *    否则窗口一关就彻底消失，连任务栏都没有，用户只能杀进程。
   * ③ 重复关闭不重复建 Tray —— 每次 new Tray 都会在托盘区多叠一个图标。
   */
  mainWindow.on('close', (e) => {
    if (quitting) return
    const t = ensureTray()
    if (!t) return
    e.preventDefault()
    mainWindow?.hide()
    hintToTray(t)
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

/* -------------------------------------------------------------------- 托盘 */

/** 托盘图标。见 createWindow 里 close 处理的注释 */
let tray: Tray | null = null
/** 退出流程已开始：close 事件一律放行 */
let quitting = false
/** 本次运行是否已经提示过"窗口收到托盘了" —— 只提示一次，别每次关窗都糊一脸 */
let trayHinted = false

/** 显示并聚焦主窗口；窗口已经销毁就重建（托盘点两下的兜底） */
function showMainWindow(): void {
  if (!mainWindow) {
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  if (!mainWindow.isVisible()) mainWindow.show()
  mainWindow.focus()
}

function ensureTray(): Tray | null {
  if (tray) return tray
  /*
   * 托盘图标用 32px 那档 png，不用 256px 的 icon.ico：
   * 托盘区在 100% 缩放下只画 16px，256 图缩下去边缘会糊；32 缩到 16 仍然干净，
   * 125% / 150% 缩放时也够用。图标路径跟窗口图标同一个来源：打包后
   * __dirname = app.asar/dist-electron，两个文件都在 electron-builder 的 files 白名单里。
   */
  const candidates = [
    path.join(__dirname, '../build/icons/32x32.png'),
    path.join(__dirname, '../build/icon.ico')
  ]
  const iconPath = candidates.find((p) => fs.existsSync(p))
  if (!iconPath) {
    console.warn('[tray] 找不到托盘图标，关窗将直接退出：', candidates.join(' | '))
    return null
  }
  const image = nativeImage.createFromPath(iconPath)
  if (image.isEmpty()) {
    console.warn('[tray] 托盘图标读不到，关窗将直接退出：', iconPath)
    return null
  }
  try {
    tray = new Tray(image)
  } catch (err) {
    console.warn('[tray] 托盘创建失败（Linux 缺 appindicator？），关窗将直接退出', err)
    return null
  }
  tray.setToolTip('ThBD · 单击打开')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开 ThBD', click: () => showMainWindow() },
      { type: 'separator' },
      {
        label: '退出 ThBD',
        click: () => {
          // 先置位再 quit：不然 close 事件会把它拦回托盘
          quitting = true
          app.quit()
        }
      }
    ])
  )
  // 单击就打开：Windows 上托盘图标点一下没反应是很反直觉的（右键才是菜单）
  tray.on('click', () => showMainWindow())
  tray.on('double-click', () => showMainWindow())
  return tray
}

/** 第一次收进托盘时告诉用户去哪儿找它，否则"关掉就没了"的错觉会一直在 */
function hintToTray(t: Tray): void {
  if (trayHinted) return
  trayHinted = true
  const title = 'ThBD 还在后台运行'
  const content = '窗口已收到托盘。单击图标可以再打开，右键菜单里可以退出。'
  try {
    // 气球提示从托盘图标里冒出来，指向性比系统通知强
    if (process.platform === 'win32') {
      t.displayBalloon({ title, content })
      return
    }
  } catch {
    /* 气球被系统策略挡掉就退回通知，别为了提示把关闭流程搞崩 */
  }
  if (Notification.isSupported()) new Notification({ title, body: content }).show()
}

/* -------------------------------------------------------------------- IPC */

/**
 * ipcMain.handle 的薄壳：把 (event, ...args) 摊平成正常的函数参数。
 *
 * 顺手统一收口错误 —— 每个 handler 自己 try/catch 会把代码刷成一堆 noise，
 * 而 Electron 本来就会把抛出的错误带回渲染层的 Promise reject 里，
 * 界面只需在调用处 catch 一次。
 */
function register<A extends unknown[], R>(
  channel: string,
  fn: (...args: A) => R | Promise<R>
): void {
  ipcMain.handle(channel, (_e, ...args) => fn(...(args as A)))
}

/** 需要知道"是谁在问"的通道（进度事件要发回发起它的那个窗口） */
function registerWithSender<A extends unknown[], R>(
  channel: string,
  fn: (sender: WebContents, ...args: A) => R | Promise<R>
): void {
  ipcMain.handle(channel, (e, ...args) => fn(e.sender, ...(args as A)))
}

function registerIpc(): void {
  /* ---------------- 配置 ---------------- */

  register('config:load', () => store.load())
  register('config:save', (config: AppConfig) => {
    store.save(config)
    // 主题跟着配置走：存了就立刻应用，不用等下次启动
    nativeTheme.themeSource = config.settings.theme
    mainWindow?.setBackgroundColor(config.settings.theme === 'light' ? UI_BG.light : UI_BG.dark)
  })
  register('config:path', () => store.path)
  register('config:export', async () => {
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow!, {
      title: '导出连接配置（不含密码）',
      defaultPath: 'thbd-connections.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (canceled || !filePath) return null
    fs.writeFileSync(filePath, store.exportSanitized(), 'utf-8')
    return filePath
  })
  register('config:import', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow!, {
      title: '导入连接配置',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (canceled || !filePaths[0]) return null
    const raw = JSON.parse(fs.readFileSync(filePaths[0], 'utf-8')) as AppConfig
    // 导入的东西不可信：补默认值、丢掉奇怪字段，别让它把现有配置带崩
    const current = store.load()
    const imported: AppConfig = {
      connections: Array.isArray(raw.connections) ? raw.connections : [],
      settings: current.settings
    }
    store.save(imported)
    return store.load()
  })

  register('theme:set', (theme: 'light' | 'dark') => {
    nativeTheme.themeSource = theme
    mainWindow?.setBackgroundColor(theme === 'light' ? UI_BG.light : UI_BG.dark)
  })

  /* ---------------- 连接与查询 ---------------- */

  register('conn:test', (cfg: ConnectionConfig) => testConnection(cfg))
  register('conn:open', (cfg: ConnectionConfig) => openSession(cfg))
  register('conn:close', (sessionId: string) => closeSession(sessionId))

  register('db:databases', (sessionId: string) => sessionDriver(sessionId).databases())
  register('db:databaseOptions', (sessionId: string) => databaseOptions(sessionId))
  register('db:schemas', (sessionId: string, database?: string) =>
    sessionDriver(sessionId).schemas(database)
  )
  register('db:tablespaces', (sessionId: string, database?: string) => {
    const drv = sessionDriver(sessionId)
    return drv.tablespaces ? drv.tablespaces(database) : Promise.resolve([])
  })
  register('db:users', (sessionId: string, database?: string) => {
    const drv = sessionDriver(sessionId)
    return drv.users ? drv.users(database) : Promise.resolve([])
  })
  register('db:roleNames', (sessionId: string, database?: string) => {
    const drv = sessionDriver(sessionId)
    return drv.roleNames ? drv.roleNames(database) : Promise.resolve([])
  })
  // 管理器列表页（Navicat「用户 / 角色 / 表空间」标签页）用的整行数据。
  // 驱动不实现 = 返回空数组，界面显示"这个库读不到清单"，不报错。
  register('db:userRows', async (sessionId: string, database?: string) => {
    const drv = sessionDriver(sessionId)
    return drv.userRows ? drv.userRows(database) : []
  })
  // 角色明细 / 系统权限清单：Navicat 角色属性页要用，读不到就返回空壳，不抛错
  register('db:roleInfo', async (sessionId: string, role: string) => {
    const drv = sessionDriver(sessionId)
    if (drv.roleInfo) return drv.roleInfo(role)
    return { name: role, roles: [], members: [], sysPrivs: [], objPrivs: [] }
  })
  register('db:systemPrivileges', async (sessionId: string) => {
    const drv = sessionDriver(sessionId)
    return drv.systemPrivileges ? drv.systemPrivileges() : []
  })
  register('db:roleRows', async (sessionId: string, database?: string) => {
    const drv = sessionDriver(sessionId)
    return drv.roleRows ? drv.roleRows(database) : []
  })
  register('db:tablespaceRows', async (sessionId: string, database?: string) => {
    const drv = sessionDriver(sessionId)
    return drv.tablespaceRows ? drv.tablespaceRows(database) : []
  })
  register('db:filegroups', (sessionId: string, database?: string) =>
    filegroups(sessionId, database)
  )
  register('db:profiles', (sessionId: string, database?: string) => profiles(sessionId, database))
  register(
    'db:userInfo',
    (sessionId: string, database: string | undefined, name: string, host?: string) =>
      userInfo(sessionId, database, name, host)
  )
  register('db:tables', (sessionId: string, database: string | undefined, schema: string) =>
    sessionDriver(sessionId).tables(database, schema)
  )
  register('db:columns', (
    sessionId: string,
    database: string | undefined,
    schema: string,
    table: string
  ) => sessionDriver(sessionId).columns(database, schema, table))
  register('db:routines', (sessionId: string, database: string | undefined, schema: string) =>
    sessionDriver(sessionId).routines(database, schema)
  )
  register('db:foreignKeys', (
    sessionId: string,
    database: string | undefined,
    schema: string,
    table: string
  ) => listForeignKeys(sessionId, database, schema, table))
  register('db:updateCell', (sessionId: string, upd: CellUpdate) => updateCell(sessionId, upd))
  register('db:readGeom', (sessionId: string, req: GeomValueRequest) => readGeomValue(sessionId, req))
  /*
   * 二进制列「导出文件」：弹保存框 + 写盘都在主进程。
   * 内容几十 MB 时过 IPC 走两趟没有任何意义，而且"写完了才算完成"这条
   * 也只有在这里才说得清 —— 界面上不能先报成功、再弹写盘失败。
   */
  register(
    'db:saveBytes',
    async (sessionId: string, req: ByteValueRequest, defaultName: string) => {
      const { canceled, filePath } = await dialog.showSaveDialog(mainWindow!, {
        title: '导出二进制内容',
        defaultPath: defaultName,
        filters: [{ name: '所有文件', extensions: ['*'] }]
      })
      if (canceled || !filePath) return { path: null, bytes: 0 }
      const bytes = await writeByteFile(sessionId, req, filePath)
      return { path: filePath, bytes }
    }
  )
  register('db:applyEdits', (sessionId: string, edits: CellUpdate[]) => applyEdits(sessionId, edits))
  register('db:applyChanges', (sessionId: string, changes: RowChanges) =>
    applyChanges(sessionId, changes)
  )
  /*
   * 导入 / 导出都走 runIoTask：有 taskId 就有进度、暂停、取消，
   * 没有就退化成一次普通调用（探针脚本、内部调用）。
   */
  register('io:control', (taskId: string, action: 'pause' | 'resume' | 'cancel') =>
    controlIoTask(taskId, action)
  )
  registerWithSender(
    'db:dump',
    (sender, sessionId: string, req: DumpRequest) =>
      runIoTask(sender, req.taskId, async (task) => {
        const res = await dumpDatabase(sessionId, req, task)
        if (res.format === 'dump') {
          // 归档是二进制，按 base64 落盘；写盘失败会让这条任务变成「出错」
          return { ...res, base64: landBin(req.savePath, res.base64 ?? ''), bytes: written(req.savePath) }
        }
        return { ...res, sql: land(req.savePath, res.sql), bytes: written(req.savePath) }
      })
  )
  registerWithSender(
    'db:importSql',
    (sender, sessionId: string, req: ImportRequest) =>
      runIoTask(
        sender,
        req.taskId,
        (task) => importSql(sessionId, req, task),
        (r) => (r.error ? `第 ${r.failedAt ?? '?'} 条语句失败：${r.error}` : undefined)
      )
  )

  /* ---- 单表导出 / 导入 ---- */
  registerWithSender(
    'db:dumpTable',
    (sender, sessionId: string, req: TableDumpRequest) =>
      runIoTask(sender, req.taskId, async (task) => {
        const res = await dumpTable(sessionId, req, task)
        return { ...res, sql: land(req.savePath, res.sql), bytes: written(req.savePath) }
      })
  )
  registerWithSender(
    'db:exportTableCsv',
    (sender, sessionId: string, req: TableIoRequest) =>
      runIoTask(sender, req.taskId, async (task) => {
        const res = await exportTableCsv(sessionId, req, task)
        // CSV 要带 BOM：Excel 认它，否则中文列名全成乱码
        return { ...res, csv: land(req.savePath, res.csv, true), bytes: written(req.savePath) }
      })
  )
  registerWithSender(
    'db:exportTableXlsx',
    (sender, sessionId: string, req: TableIoRequest) =>
      runIoTask(sender, req.taskId, async (task) => {
        const res = await exportTableXlsx(sessionId, req, task)
        // xlsx 是 zip 二进制，走 landBin（base64 → 文件），不能当文本写
        return { ...res, base64: landBin(req.savePath, res.base64), bytes: written(req.savePath) }
      })
  )
  registerWithSender(
    'db:exportTableShp',
    (sender, sessionId: string, req: TableIoRequest) =>
      runIoTask(sender, req.taskId, async (task) => {
        const res = await exportTableShp(sessionId, req, task)
        return { ...res, base64: landBin(req.savePath, res.base64), bytes: written(req.savePath) }
      })
  )
  registerWithSender(
    'db:importTableCsv',
    (sender, sessionId: string, req: TableIoRequest, content: string) =>
      runIoTask(
        sender,
        req.taskId,
        (task) => importTableCsv(sessionId, req, content, task),
        (r) => (r.error ? `第 ${r.failedAt ?? '?'} 行失败，已整体回滚：${r.error}` : undefined)
      )
  )
  registerWithSender(
    'db:importTableXlsx',
    (sender, sessionId: string, req: TableIoRequest, base64: string) =>
      runIoTask(
        sender,
        req.taskId,
        (task) => importTableXlsx(sessionId, req, base64, task),
        (r) => (r.error ? `第 ${r.failedAt ?? '?'} 行失败，已整体回滚：${r.error}` : undefined)
      )
  )
  registerWithSender(
    'db:importTableShp',
    (sender, sessionId: string, req: TableIoRequest, file: string) =>
      runIoTask(
        sender,
        req.taskId,
        (task) => importTableShp(sessionId, req, file, task),
        (r) => (r.error ? `第 ${r.failedAt ?? '?'} 个要素失败，已整体回滚：${r.error}` : undefined)
      )
  )
  register('db:access', (
    sessionId: string,
    database: string | undefined,
    schema: string,
    table: string
  ) => relationAccess(sessionId, database, schema, table))
  register('db:extensions', (sessionId: string, database?: string) =>
    listExtensions(sessionId, database))
  register('db:extensionInstall', (
    sessionId: string,
    database: string | undefined,
    name: string
  ) => installExtension(sessionId, database, name))
  register('db:extensionRemove', (
    sessionId: string,
    database: string | undefined,
    name: string
  ) => removeExtension(sessionId, database, name))
  register('redis:keys', (
    sessionId: string,
    db: string,
    cursor?: string,
    pattern?: string,
    limit?: number
  ) => redisKeys(sessionId, db, cursor, pattern, limit))
  register('redis:value', (sessionId: string, db: string, key: string) =>
    redisValue(sessionId, db, key))
  register('redis:kv', (
    sessionId: string,
    db: string,
    cursor?: string,
    pattern?: string,
    limit?: number
  ) => redisKv(sessionId, db, cursor, pattern, limit))
  register('redis:del', (sessionId: string, db: string, keys: string[]) =>
    redisDel(sessionId, db, keys))
  register('redis:put', (sessionId: string, op: RedisWriteOp) => redisPut(sessionId, op))
  register('redis:rename', (sessionId: string, db: string, from: string, to: string) =>
    redisRename(sessionId, db, from, to))
  register('redis:expire', (sessionId: string, db: string, key: string, seconds: number) =>
    redisExpire(sessionId, db, key, seconds))
  register('db:use', (sessionId: string, database: string) => useDatabase(sessionId, database))
  register('db:useSchema', (sessionId: string, schema: string) => useSchema(sessionId, schema))
  register('db:current', (sessionId: string) => sessionDatabase(sessionId) ?? '')
  register('db:rename', (sessionId: string, target: RenameTarget) =>
    renameObject(sessionId, target)
  )
  register('db:dropObject', (sessionId: string, op: DropObjectOp) => dropObject(sessionId, op))
  register('db:ddl', (sessionId: string, op: DdlOp) => runDdl(sessionId, op))
  register('db:ddlPreview', (sessionId: string, op: DdlOp) => previewDdl(sessionId, op))
  register('db:databaseInfo', (sessionId: string, name: string) => databaseInfo(sessionId, name))
  register(
    'db:schemaInfo',
    (sessionId: string, database: string | undefined, schema: string) =>
      schemaInfo(sessionId, database, schema)
  )
  register('db:tableObjects', (
    sessionId: string,
    database: string | undefined,
    schema: string,
    table: string
  ) => tableObjects(sessionId, database, schema, table))
  register(
    'db:mongoDocuments',
    (sessionId: string, database: string, collection: string, opts?: MongoDocQuery) =>
      mongoDocuments(sessionId, database, collection, opts)
  )
  register('db:mongoIndexes', (sessionId: string, database: string, collection: string) =>
    mongoIndexes(sessionId, database, collection)
  )
  register('db:mongoStats', (sessionId: string, database: string, collection: string) =>
    mongoStats(sessionId, database, collection)
  )
  register('db:mongoDropCollection', (sessionId: string, database: string, collection: string) =>
    mongoDropCollection(sessionId, database, collection)
  )
  register('db:mongoClearCollection', (sessionId: string, database: string, collection: string) =>
    mongoClearCollection(sessionId, database, collection)
  )
  register('db:mongoFunctions', (sessionId: string, database: string) =>
    mongoFunctions(sessionId, database)
  )
  register('db:mongoInsert', (sessionId: string, op: MongoWriteOp) => mongoInsert(sessionId, op))
  register('db:mongoReplace', (sessionId: string, op: MongoWriteOp) => mongoReplace(sessionId, op))
  register(
    'db:mongoDelete',
    (sessionId: string, database: string, collection: string, ids: string[]) =>
      mongoDelete(sessionId, database, collection, ids)
  )
  register('db:mongoCreateCollection', (sessionId: string, database: string, name: string) =>
    mongoCreateCollection(sessionId, database, name)
  )
  register(
    'db:mongoRenameCollection',
    (sessionId: string, database: string, from: string, to: string) =>
      mongoRenameCollection(sessionId, database, from, to)
  )
  register(
    'db:mongoCopyCollection',
    (sessionId: string, database: string, from: string, to: string) =>
      mongoCopyCollection(sessionId, database, from, to)
  )
  register('db:mongoCreateIndex', (sessionId: string, op: MongoWriteOp) =>
    mongoCreateIndex(sessionId, op)
  )
  register(
    'db:mongoDropIndex',
    (sessionId: string, database: string, collection: string, name: string) =>
      mongoDropIndex(sessionId, database, collection, name)
  )
  /**
   * MongoDB 导出：生成文本 → 写盘 → 只把摘要回传。
   *
   * 和关系库导出一条路子：几十 MB 的 JSON 不往渲染进程搬。
   * CSV 加 BOM（Excel 认它），JSON 不加 —— 有些解析器会把 BOM 当内容的一部分。
   */
  register('db:mongoExport', async (sessionId: string, req: MongoIoRequest) => {
    const r = await mongoExport(sessionId, req)
    land(req.path, r.text, req.format === 'csv')
    const { text: _text, ...rest } = r
    void _text
    return { ...rest, bytes: written(req.path) ?? rest.bytes }
  })
  register('db:mongoImport', async (sessionId: string, req: MongoIoRequest) => {
    const size = fs.statSync(req.path).size
    if (size > 200 * 1024 * 1024) {
      throw new Error(`文件有 ${(size / 1024 / 1024).toFixed(0)} MB，超过 200 MB 上限`)
    }
    return mongoImport(sessionId, req, decodeText(fs.readFileSync(req.path)))
  })
  register('db:mongoFunction', (sessionId: string, database: string, name: string) =>
    mongoFunction(sessionId, database, name)
  )
  register('db:mongoUsers', (sessionId: string, database: string) =>
    mongoUsers(sessionId, database)
  )
  register('db:mongoSaveUser', (sessionId: string, op: MongoUserOp) =>
    mongoSaveUser(sessionId, op)
  )
  register('db:mongoDropUser', (sessionId: string, database: string, name: string) =>
    mongoDropUser(sessionId, database, name)
  )
  register('db:mongoCollectionGrants', (sessionId: string, database: string, user: string) =>
    mongoCollectionGrants(sessionId, database, user)
  )
  register('db:mongoSaveCollectionGrant', (sessionId: string, database: string, user: string, grant: MongoCollectionGrant) =>
    mongoSaveCollectionGrant(sessionId, database, user, grant)
  )
  register('db:mongoDropCollectionGrant', (sessionId: string, database: string, user: string, grant: MongoCollectionGrant) =>
    mongoDropCollectionGrant(sessionId, database, user, grant)
  )
  register(
    'db:mongoAggregate',
    (sessionId: string, database: string, collection: string, pipeline: string, limit?: number) =>
      mongoAggregate(sessionId, database, collection, pipeline, limit)
  )
  register('db:mongoCommand', (sessionId: string, database: string, command: string) =>
    mongoCommand(sessionId, database, command)
  )
  /* Elasticsearch：索引 / 映射 / DSL 搜索 / 文档 CRUD */
  register('db:esVersion', (sessionId: string) => esVersion(sessionId))
  register('db:esIndices', (sessionId: string) => esIndices(sessionId))
  register('db:esAliases', (sessionId: string) => esAliases(sessionId))
  register('db:esMapping', (sessionId: string, index: string) => esMapping(sessionId, index))
  register('db:esCreateIndex', (sessionId: string, op: EsIndexOp) => esCreateIndex(sessionId, op))
  register('db:esDeleteIndex', (sessionId: string, name: string) => esDeleteIndex(sessionId, name))
  register('db:esPutMapping', (sessionId: string, op: EsIndexOp) => esPutMapping(sessionId, op))
  register('db:esSettings', (sessionId: string, index: string) => esSettings(sessionId, index))
  register('db:esMappings', (sessionId: string, index: string) => esMappings(sessionId, index))
  register('db:esPutSettings', (sessionId: string, op: EsIndexOp) => esPutSettings(sessionId, op))
  register('db:esRemoveField', (sessionId: string, index: string, field: string) =>
    esRemoveField(sessionId, index, field)
  )
  register('db:esRefresh', (sessionId: string, index: string) => esRefresh(sessionId, index))
  register('db:esSearch', (sessionId: string, q: EsQuery) => esSearch(sessionId, q))
  register('db:esApi', (sessionId: string, q: EsApiQuery) => esApi(sessionId, q))
  register('db:esPutDoc', (sessionId: string, op: EsDocWrite) => esPutDoc(sessionId, op))
  register('db:esGetDoc', (sessionId: string, index: string, id: string) =>
    esGetDoc(sessionId, index, id)
  )
  register('db:esDeleteDoc', (sessionId: string, index: string, id: string) =>
    esDeleteDoc(sessionId, index, id)
  )
  register('db:findInDatabase', (sessionId: string, req: FindInDbRequest) =>
    findInDatabase(sessionId, req)
  )
  register('db:monitor', (sessionId: string, req: DbMonitorRequest) =>
    monitorDatabase(sessionId, req)
  )
  register('db:geojsonExport', (sessionId: string, req: TableIoRequest, savePath?: string) =>
    geojsonExport(sessionId, req, savePath)
  )
  register('db:geomCheck', (sessionId: string, req: TableIoRequest) =>
    geomCheck(sessionId, req)
  )
  register('db:geomIndexes', (sessionId: string, req: TableIoRequest) =>
    geomIndexes(sessionId, req)
  )
  register('db:geomTransformSql', (sessionId: string, req: TableIoRequest, toSrid: number) =>
    geomTransformSql(sessionId, req, toSrid)
  )
  register('db:tableStats', (
    sessionId: string,
    database: string | undefined,
    schema: string,
    table: string
  ) => tableStats(sessionId, database, schema, table))
  register('db:columnPicks', (
    sessionId: string,
    database: string | undefined,
    schema: string
  ) => columnPicks(sessionId, database, schema))
  register('db:geomSrids', (
    sessionId: string,
    database: string | undefined,
    query: string,
    limit?: number
  ) => geomSrids(sessionId, database, query, limit))
  register('db:functions', (sessionId: string) => listFunctions(sessionId))
  register('db:structure', (sessionId: string) => listStructure(sessionId))

  /* ---------------------------------------- 序列 / 类型 / 触发器（双击进编辑） */
  register(
    'db:objects',
    (
      sessionId: string,
      database: string | undefined,
      schema: string,
      kind: 'sequence' | 'type' | 'trigger'
    ) => listObjects(sessionId, database, schema, kind)
  )
  register('db:objectOptions', (sessionId: string, database: string | undefined, schema: string) =>
    objectOptions(sessionId, database, schema)
  )
  register(
    'db:sequenceInfo',
    (sessionId: string, database: string | undefined, schema: string, name: string) =>
      sequenceInfo(sessionId, database, schema, name)
  )
  register(
    'db:typeInfo',
    (sessionId: string, database: string | undefined, schema: string, name: string) =>
      typeInfo(sessionId, database, schema, name)
  )
  register(
    'db:triggerInfo',
    (sessionId: string, database: string | undefined, schema: string, name: string) =>
      triggerInfo(sessionId, database, schema, name)
  )
  register(
    'db:saveSequence',
    (
      sessionId: string,
      database: string | undefined,
      schema: string,
      data: SequenceInfo,
      original?: string
    ) => saveSequence(sessionId, database, schema, data, original)
  )
  register(
    'db:saveType',
    (sessionId: string, database: string | undefined, schema: string, data: TypeInfo, original?: string) =>
      saveType(sessionId, database, schema, data, original)
  )
  register(
    'db:saveTrigger',
    (
      sessionId: string,
      database: string | undefined,
      schema: string,
      data: TriggerInfo,
      original?: string
    ) => saveTrigger(sessionId, database, schema, data, original)
  )

  /* ------------------------------------------------------------ 角色维护 */
  register('db:roles', (sessionId: string) => listRoles(sessionId))
  register(
    'db:roleGrants',
    (
      sessionId: string,
      role: string,
      kind: 'database' | 'schema' | 'table',
      database?: string,
      schema?: string
    ) => roleGrants(sessionId, role, kind, database, schema)
  )
  register(
    'db:saveRole',
    (sessionId: string, data: RoleInput, original?: string) =>
      saveRole(sessionId, data, original)
  )
  register('db:dropRole', (sessionId: string, role: string) => dropRole(sessionId, role))
  register(
    'db:saveRoleGrants',
    (sessionId: string, role: string, changes: RoleGrantChange[]) =>
      saveRoleGrants(sessionId, role, changes)
  )
  /* 权限总览：一个库 × 所有角色，对着 Navicat 的 Privilege Manager */
  register('db:dbRolePrivileges', (sessionId: string, database: string) =>
    databaseRolePrivileges(sessionId, database)
  )
  register(
    'db:saveDbRolePrivileges',
    (sessionId: string, database: string, changes: DbRolePrivChange[]) =>
      saveDatabaseRolePrivileges(sessionId, database, changes)
  )

  /* ------------------------------------------- 视图 / 函数：源码编辑 */
  register('db:objectSource', (sessionId: string, target: SourceTarget) =>
    objectSource(sessionId, target)
  )
  register('db:saveObjectSource', (sessionId: string, target: SourceTarget, sql: string) =>
    saveObjectSource(sessionId, target, sql)
  )

  /*
   * 不设行数上限：设置里已经没有「一次取回上限」这一项，手写 SQL 有多少行就取回多少行。
   * 调用方仍可以显式传一个上限（探测 / count 只要一行时传 1，省一趟内存）。
   */
  register('sql:execute', (sessionId: string, sql: string, maxRows?: number) =>
    execute(sessionId, sql, maxRows)
  )
  register('sql:cancel', (sessionId: string) => cancel(sessionId))

  /* ---------------- 应用信息 ---------------- */

  register('app:info', (): AppInfo => ({
    version: app.getVersion(),
    platform: process.platform,
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
    drivers: driverReport()
  }))

  /* ---------------- 检查更新 ---------------- */

  register('update:check', (feed: string) => checkForUpdates(feed))
  register('update:download', async (asset: UpdateAsset) => {
    const filePath = await downloadUpdate(asset, (progress) => {
      mainWindow?.webContents.send('update:progress', progress)
    })
    // null = 用户取消，不是错误
    return filePath ? { path: filePath } : null
  })
  ipcMain.on('update:cancel', () => cancelDownload())
  register('update:install', (filePath: string) => installUpdate(filePath))

  /* ---------------- 文件与剪贴板 ---------------- */

  /**
   * 导出第一步：先问存哪儿，**不写文件**。
   *
   * 拿到路径就返回，真正的数据等导出跑完再写（见下面的 land / landBin）。
   * 这样用户在等导出之前就已经定好了落点：导出中途想取消、或者跑完才想起来
   * 存错盘，都不用重来一遍。
   */
  register(
    'dialog:pickSave',
    async (title: string, defaultName: string, filterName: string, ext: string) => {
      const { canceled, filePath } = await dialog.showSaveDialog(mainWindow!, {
        title,
        defaultPath: defaultName,
        filters: [{ name: filterName, extensions: [ext] }]
      })
      if (canceled || !filePath) return null
      return filePath
    }
  )

  /**
   * 导出落盘：给了落点就写进去，并把内容从回传里清空。
   *
   * 为什么在主进程写、而不是回传渲染进程再写：
   *  ① 一份几百 MB 的 .sql（或 Shapefile 的 base64）过 IPC 要走结构化克隆，
   *     来回两趟纯属白烧内存，慢的就是这一下；
   *  ② 写完才算这条任务结束。否则面板会在「已完成」的同一秒弹出写盘失败，
   *     顺序是反的 —— 用户看着"成功"，文件其实没落下来。
   */
  function land(filePath: string | undefined, content: string, bom = false): string {
    if (!filePath) return content
    fs.writeFileSync(filePath, bom ? '\uFEFF' + content : content, 'utf-8')
    return ''
  }

  /**
   * 文本文件的解码。
   *
   * 先按严格 UTF-8 解：中文 Windows 上的 Excel / 老工具导出的 CSV 大多是 GBK，
   * 而 GBK 的中文字节基本不可能通过 UTF-8 的合法性检查，所以"严格 UTF-8 失败
   * 就退 GBK"是可靠的判据，比嗅探前几个字节稳。
   */
  function decodeText(buf: Buffer): string {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf)
    } catch {
      return new TextDecoder('gbk').decode(buf)
    }
  }

  function landBin(filePath: string | undefined, base64: string): string {
    if (!filePath) return base64
    fs.writeFileSync(filePath, Buffer.from(base64, 'base64'))
    return ''
  }

  /**
   * 刚写出去的那个文件多大。
   *
   * 面板上「传输」一栏要有个实数 —— 用户在等的是"到底写了多少"，
   * 而我们手里已经有路径了，stat 一下比从内容长度推算更准（dump 是压缩过的，
   * CSV 还多了 BOM）。拿不到就算了，不为此报错。
   */
  function written(filePath: string | undefined): number | undefined {
    if (!filePath) return undefined
    try {
      return fs.statSync(filePath).size
    } catch {
      return undefined
    }
  }

  register('dialog:reveal', async (path: string) => {
    shell.showItemInFolder(path)
  })

  register('dialog:saveCsv', async (defaultName: string, content: string) => {
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow!, {
      title: '导出结果集',
      defaultPath: defaultName,
      filters: [{ name: 'CSV', extensions: ['csv'] }]
    })
    if (canceled || !filePath) return null
    /**
     * 必须加 UTF-8 BOM。
     * 不加的话 Excel（尤其是中文 Windows 上的 Office 2016/2019）会按 GBK 解，
     * 中文列名全变成乱码 —— 这是导出 CSV 最高频的投诉，一个 BOM 就解决。
     */
    fs.writeFileSync(filePath, '\uFEFF' + content, 'utf-8')
    return filePath
  })

  /**
   * 二进制列「导入文件」：选一个文件，按字节读进来。
   *
   * 返回 base64 而不是文本 —— 图片 / 压缩包 / PDF 走一遍 UTF-8 解码就废了。
   * 上限 32 MB：再大的东西该用专门的上传工具，而不是塞进一格 blob；
   * 而且这一份 base64 要过 IPC、最后还要拼成两倍长的十六进制 SQL。
   */
  register('dialog:openBinary', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow!, {
      title: '选择要导入的文件',
      properties: ['openFile']
    })
    const file = filePaths?.[0]
    if (canceled || !file) return null
    const size = fs.statSync(file).size
    if (size > 32 * 1024 * 1024) {
      throw new Error(`文件有 ${(size / 1024 / 1024).toFixed(1)} MB，超过 32 MB 上限`)
    }
    return {
      path: file,
      name: path.basename(file),
      size,
      base64: fs.readFileSync(file).toString('base64')
    }
  })

  /** 把已经导入（还在草稿里）的那份字节另存到别处，用来核对"导进去的到底是什么" */
  register('dialog:saveBinary', async (defaultName: string, base64: string) => {
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow!, {
      title: '保存二进制内容',
      defaultPath: defaultName,
      filters: [{ name: '所有文件', extensions: ['*'] }]
    })
    if (canceled || !filePath) return null
    fs.writeFileSync(filePath, Buffer.from(base64, 'base64'))
    return filePath
  })

  /**
   * 选一个要导入的 CSV。
   *
   * 编码这里就归一掉：国内 Excel 存出来的 CSV 十有八九是 GBK，
   * 直接按 utf-8 读会把中文列名读成一串问号，导进去以后才发现。
   * 先严格按 UTF-8 解，解不动再按 GBK —— 顺序不能反：UTF-8 的字节流
   * 有很大概率能被"成功"按 GBK 解出乱码，而反过来几乎不会误判。
   */
  register('dialog:openCsv', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow!, {
      title: '选择要导入的 CSV',
      properties: ['openFile'],
      filters: [{ name: 'CSV', extensions: ['csv', 'txt'] }]
    })
    const file = filePaths?.[0]
    if (canceled || !file) return null
    const size = fs.statSync(file).size
    if (size > 200 * 1024 * 1024) {
      throw new Error(`文件有 ${(size / 1024 / 1024).toFixed(0)} MB，超过 200 MB 上限`)
    }
    return { path: file, content: decodeText(fs.readFileSync(file)) }
  })

  register('dialog:openXlsx', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow!, {
      title: '选择要导入的 Excel',
      properties: ['openFile'],
      filters: [{ name: 'Excel 工作簿', extensions: ['xlsx', 'xls'] }]
    })
    const file = filePaths?.[0]
    if (canceled || !file) return null
    const size = fs.statSync(file).size
    if (size > 200 * 1024 * 1024) {
      throw new Error(`文件有 ${(size / 1024 / 1024).toFixed(0)} MB，超过 200 MB 上限`)
    }
    return { path: file, base64: fs.readFileSync(file).toString('base64') }
  })

  register('dialog:openShp', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow!, {
      title: '选择 Shapefile 压缩包',
      properties: ['openFile'],
      filters: [{ name: 'Shapefile 压缩包', extensions: ['zip'] }]
    })
    const file = filePaths?.[0]
    if (canceled || !file) return null
    return { path: file }
  })

  /**
   * 通用选文件，只要路径 —— 连接配置里 SSL 证书 / 密钥、初始查询脚本的
   * 「...」按钮用。不读文件内容，也不需要 32/500 MB 那种体积限制。
   */
  register('dialog:pickFile', async (title: string, filterName?: string, ext?: string) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow!, {
      title: title || '选择文件',
      properties: ['openFile'],
      filters: filterName && ext ? [{ name: filterName, extensions: [ext] }] : undefined
    })
    if (canceled || !filePaths?.[0]) return null
    return filePaths[0]
  })

  /**
   * 挑一个脚本。
   *
   * allowDump 为真时连 .dump 一起收：**按文件头认，不看扩展名** ——
   * 归档被改名成 .sql 也照样解得开，反过来一份 .sql 就算叫 .dump 也不会被
   * 拿去 gunzip。解出来的 meta 一并带回，确认框里好告诉用户这份是什么。
   */
  register('dialog:openScript', async (allowDump?: boolean) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow!, {
      title: allowDump ? '选择要导入的 SQL 脚本或 dump 归档' : '选择要导入的 SQL 脚本',
      properties: ['openFile'],
      filters: allowDump
        ? [
            { name: 'SQL 脚本 / dump 归档', extensions: ['sql', 'dump'] },
            { name: 'SQL 脚本', extensions: ['sql'] },
            { name: 'dump 归档', extensions: ['dump'] }
          ]
        : [{ name: 'SQL 脚本', extensions: ['sql', 'txt'] }]
    })
    const file = filePaths?.[0]
    if (canceled || !file) return null
    const size = fs.statSync(file).size
    // 整份读进内存再拆语句：500 MB 以上的脚本该用数据库自带的工具导
    if (size > 500 * 1024 * 1024) {
      throw new Error(`文件有 ${(size / 1024 / 1024).toFixed(0)} MB，超过 500 MB 上限`)
    }

    const buf = fs.readFileSync(file)
    if (isDumpArchive(buf)) {
      const { sql, meta } = unpackDump(buf)
      return { path: file, content: sql, format: 'dump' as const, meta }
    }
    return { path: file, content: decodeText(buf), format: 'sql' as const }
  })

  // 复制走主进程：file:// 协议下 navigator.clipboard 会被 Chromium 以"非安全上下文"禁掉
  register('clipboard:write', (text: string) => {
    clipboard.writeText(text)
  })

  // 粘贴同理。右键菜单里的"粘贴"由渲染层自己实现（无原生菜单可用）
  register('clipboard:read', () => clipboard.readText())
}

/* ------------------------------------------------------------------ 生命周期 */

/**
 * 单实例锁只在打包后启用。
 *
 * 开发时锁上会很难受：`pnpm dev` 重启主进程那一刻，旧实例还没退干净，
 * 新实例一看锁被占就自己退出了 —— 结果改了 main.ts 反而什么窗口都不出现。
 */
const hasLock = app.isPackaged ? app.requestSingleInstanceLock() : true

if (!hasLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    // 窗口可能正收在托盘里（isVisible=false）：只 focus 等于什么都没发生，
    // 用户会以为"点第二次没反应"，所以走 showMainWindow 一并 show 出来
    showMainWindow()
  })

  app.whenReady().then(() => {
    // Windows 上不设这个，任务栏图标和通知会归到 electron.exe 名下
    app.setAppUserModelId('com.meng.thbd')

    /*
     * 干掉默认菜单。
     *
     * electron 不设菜单时会塞一份自带的 File / Edit / View … 菜单进来，
     * 配合 autoHideMenuBar 平时看不见，但**按一下 Alt 它就会从标题栏下面掉出来**
     * —— 用户只是想按 Alt 组合键，结果啪地弹一排英文菜单，非常突兀。
     * autoHideMenuBar 只治"显示"，治不了 Alt 这一个快捷键，只有置空菜单才治本。
     *
     * 顺带说明：置空后 F5 刷新也没了，dev 下的刷新在上面 before-input-event
     * 里单独兜着；打包后本来就不需要（用户不该在数据库工具里按 F5 重载界面）。
     */
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null)

    store = new ConfigStore()
    nativeTheme.themeSource = store.load().settings.theme

    registerIpc()
    createWindow()
    // 托盘图标从启动就在，不是等第一次关窗才冒出来 ——
    // "常驻"意味着用户在托盘区能随时看到它、右键能直接退出
    ensureTray()

    app.on('activate', () => {
      // macOS 点 Dock 图标：窗口可能只是藏起来了，不该重建一个新窗口
      showMainWindow()
    })
  })

  app.on('window-all-closed', () => {
    /*
     * 托盘常驻时窗口全关也不退出（用户是"收起"不是"关掉"）。
     * quitting 已置位说明是托盘菜单 / 系统发起的退出，必须放行。
     */
    if (!quitting && tray) return
    if (process.platform !== 'darwin') app.quit()
  })

  // 退出前把连接全关了，否则数据库那边会挂着一堆空闲会话直到超时
  app.on('before-quit', () => {
    // 先置位：quit 过程中每个窗口都会收到 close，不置位会被"收托盘"拦回去
    quitting = true
    void closeAll()
  })

  // 进程真要退了就把图标摘掉，否则 Windows 上会留一个"幽灵图标"直到鼠标划过
  app.on('will-quit', () => {
    tray?.destroy()
    tray = null
  })
}
