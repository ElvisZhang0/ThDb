import { contextBridge, ipcRenderer } from 'electron'
import type {
  AppConfig,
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
  MongoDocQuery,
  ObjectKind,
  MongoIoRequest,
  MongoUserOp,
  MongoCollectionGrant,
  MongoWriteOp,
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
  RoleGrantKind,
  RoleInput,
  RowChanges,
  SequenceInfo,
  SourceTarget,
  ThDbApi,
  TriggerInfo,
  TypeInfo,
  UpdateAsset,
  UpdateCheckResult,
  UpdateProgress
} from './types'

/**
 * 渲染进程唯一的对外通道。
 *
 * 白名单式暴露：只把下面这些方法挂到 window.api 上，渲染层拿不到 ipcRenderer 本身，
 * 也就没法自己拼任意 channel 去调主进程。contextIsolation: true 保证
 * 这个对象和页面脚本在同一个世界里也不会互相篡改。
 */
const api: ThDbApi = {
  config: {
    load: () => ipcRenderer.invoke('config:load'),
    save: (config: AppConfig) => ipcRenderer.invoke('config:save', config),
    exportConfig: () => ipcRenderer.invoke('config:export'),
    importConfig: () => ipcRenderer.invoke('config:import'),
    path: () => ipcRenderer.invoke('config:path')
  },
  theme: {
    set: (theme: 'light' | 'dark') => ipcRenderer.invoke('theme:set', theme)
  },
  conn: {
    test: (config: ConnectionConfig) => ipcRenderer.invoke('conn:test', config),
    open: (config: ConnectionConfig) => ipcRenderer.invoke('conn:open', config),
    close: (sessionId: string) => ipcRenderer.invoke('conn:close', sessionId)
  },
  db: {
    databases: (sessionId: string) => ipcRenderer.invoke('db:databases', sessionId),
    databaseOptions: (sessionId: string) => ipcRenderer.invoke('db:databaseOptions', sessionId),
    schemas: (sessionId: string, database?: string) =>
      ipcRenderer.invoke('db:schemas', sessionId, database),
    tablespaces: (sessionId: string, database?: string) =>
      ipcRenderer.invoke('db:tablespaces', sessionId, database),
    users: (sessionId: string, database?: string) =>
      ipcRenderer.invoke('db:users', sessionId, database),
    roleNames: (sessionId: string, database?: string) =>
      ipcRenderer.invoke('db:roleNames', sessionId, database),
    userRows: (sessionId: string, database?: string) =>
      ipcRenderer.invoke('db:userRows', sessionId, database),
    roleRows: (sessionId: string, database?: string) =>
      ipcRenderer.invoke('db:roleRows', sessionId, database),
    roleInfo: (sessionId: string, role: string) =>
      ipcRenderer.invoke('db:roleInfo', sessionId, role),
    systemPrivileges: (sessionId: string) =>
      ipcRenderer.invoke('db:systemPrivileges', sessionId),
    tablespaceRows: (sessionId: string, database?: string) =>
      ipcRenderer.invoke('db:tablespaceRows', sessionId, database),
    filegroups: (sessionId: string, database?: string) =>
      ipcRenderer.invoke('db:filegroups', sessionId, database),
    profiles: (sessionId: string, database?: string) =>
      ipcRenderer.invoke('db:profiles', sessionId, database),
    userInfo: (sessionId: string, database: string | undefined, name: string, host?: string) =>
      ipcRenderer.invoke('db:userInfo', sessionId, database, name, host),
    tables: (sessionId: string, database: string | undefined, schema: string) =>
      ipcRenderer.invoke('db:tables', sessionId, database, schema),
    columns: (sessionId: string, database: string | undefined, schema: string, table: string) =>
      ipcRenderer.invoke('db:columns', sessionId, database, schema, table),
    routines: (sessionId: string, database: string | undefined, schema: string) =>
      ipcRenderer.invoke('db:routines', sessionId, database, schema),
    foreignKeys: (sessionId: string, database: string | undefined, schema: string, table: string) =>
      ipcRenderer.invoke('db:foreignKeys', sessionId, database, schema, table),
    access: (sessionId: string, database: string | undefined, schema: string, table: string) =>
      ipcRenderer.invoke('db:access', sessionId, database, schema, table),
    updateCell: (sessionId: string, upd: CellUpdate) =>
      ipcRenderer.invoke('db:updateCell', sessionId, upd),
    readGeom: (sessionId: string, req: GeomValueRequest) =>
      ipcRenderer.invoke('db:readGeom', sessionId, req),
    saveBytes: (sessionId: string, req: ByteValueRequest, defaultName: string) =>
      ipcRenderer.invoke('db:saveBytes', sessionId, req, defaultName),
    applyEdits: (sessionId: string, edits: CellUpdate[]) =>
      ipcRenderer.invoke('db:applyEdits', sessionId, edits),
    applyChanges: (sessionId: string, changes: RowChanges) =>
      ipcRenderer.invoke('db:applyChanges', sessionId, changes),
    dump: (sessionId: string, req: DumpRequest) => ipcRenderer.invoke('db:dump', sessionId, req),
    importSql: (sessionId: string, req: ImportRequest) =>
      ipcRenderer.invoke('db:importSql', sessionId, req),
    dumpTable: (sessionId: string, req: TableDumpRequest) =>
      ipcRenderer.invoke('db:dumpTable', sessionId, req),
    exportTableCsv: (sessionId: string, req: TableIoRequest) =>
      ipcRenderer.invoke('db:exportTableCsv', sessionId, req),
    exportTableXlsx: (sessionId: string, req: TableIoRequest) =>
      ipcRenderer.invoke('db:exportTableXlsx', sessionId, req),
    exportTableShp: (sessionId: string, req: TableIoRequest) =>
      ipcRenderer.invoke('db:exportTableShp', sessionId, req),
    importTableCsv: (sessionId: string, req: TableIoRequest, content: string) =>
      ipcRenderer.invoke('db:importTableCsv', sessionId, req, content),
    importTableXlsx: (sessionId: string, req: TableIoRequest, base64: string) =>
      ipcRenderer.invoke('db:importTableXlsx', sessionId, req, base64),
    importTableShp: (sessionId: string, req: TableIoRequest, file: string) =>
      ipcRenderer.invoke('db:importTableShp', sessionId, req, file),
    extensions: (sessionId: string, database: string | undefined) =>
      ipcRenderer.invoke('db:extensions', sessionId, database),
    extensionInstall: (sessionId: string, database: string | undefined, name: string) =>
      ipcRenderer.invoke('db:extensionInstall', sessionId, database, name),
    extensionRemove: (sessionId: string, database: string | undefined, name: string) =>
      ipcRenderer.invoke('db:extensionRemove', sessionId, database, name),
    use: (sessionId: string, database: string) =>
      ipcRenderer.invoke('db:use', sessionId, database),
    useSchema: (sessionId: string, schema: string) =>
      ipcRenderer.invoke('db:useSchema', sessionId, schema),
    current: (sessionId: string) => ipcRenderer.invoke('db:current', sessionId),
    rename: (sessionId: string, target: RenameTarget) =>
      ipcRenderer.invoke('db:rename', sessionId, target),
    dropObject: (sessionId: string, op: DropObjectOp) =>
      ipcRenderer.invoke('db:dropObject', sessionId, op),
    ddl: (sessionId: string, op: DdlOp) => ipcRenderer.invoke('db:ddl', sessionId, op),
    ddlPreview: (sessionId: string, op: DdlOp) =>
      ipcRenderer.invoke('db:ddlPreview', sessionId, op),
    databaseInfo: (sessionId: string, name: string) =>
      ipcRenderer.invoke('db:databaseInfo', sessionId, name),
    schemaInfo: (sessionId: string, database: string | undefined, schema: string) =>
      ipcRenderer.invoke('db:schemaInfo', sessionId, database, schema),
    tableObjects: (sessionId: string, database: string | undefined, schema: string, table: string) =>
      ipcRenderer.invoke('db:tableObjects', sessionId, database, schema, table),
    tableStats: (sessionId: string, database: string | undefined, schema: string, table: string) =>
      ipcRenderer.invoke('db:tableStats', sessionId, database, schema, table),
    mongoDocuments: (
      sessionId: string,
      database: string,
      collection: string,
      opts?: MongoDocQuery
    ) => ipcRenderer.invoke('db:mongoDocuments', sessionId, database, collection, opts),
    mongoIndexes: (sessionId: string, database: string, collection: string) =>
      ipcRenderer.invoke('db:mongoIndexes', sessionId, database, collection),
    mongoStats: (sessionId: string, database: string, collection: string) =>
      ipcRenderer.invoke('db:mongoStats', sessionId, database, collection),
    mongoDropCollection: (sessionId: string, database: string, collection: string) =>
      ipcRenderer.invoke('db:mongoDropCollection', sessionId, database, collection),
    mongoClearCollection: (sessionId: string, database: string, collection: string) =>
      ipcRenderer.invoke('db:mongoClearCollection', sessionId, database, collection),
    mongoFunctions: (sessionId: string, database: string) =>
      ipcRenderer.invoke('db:mongoFunctions', sessionId, database),
    mongoInsert: (sessionId: string, op: MongoWriteOp) =>
      ipcRenderer.invoke('db:mongoInsert', sessionId, op),
    mongoReplace: (sessionId: string, op: MongoWriteOp) =>
      ipcRenderer.invoke('db:mongoReplace', sessionId, op),
    mongoDelete: (sessionId: string, database: string, collection: string, ids: string[]) =>
      ipcRenderer.invoke('db:mongoDelete', sessionId, database, collection, ids),
    mongoCreateCollection: (sessionId: string, database: string, name: string) =>
      ipcRenderer.invoke('db:mongoCreateCollection', sessionId, database, name),
    mongoRenameCollection: (sessionId: string, database: string, from: string, to: string) =>
      ipcRenderer.invoke('db:mongoRenameCollection', sessionId, database, from, to),
    mongoCopyCollection: (sessionId: string, database: string, from: string, to: string) =>
      ipcRenderer.invoke('db:mongoCopyCollection', sessionId, database, from, to),
    mongoCreateIndex: (sessionId: string, op: MongoWriteOp) =>
      ipcRenderer.invoke('db:mongoCreateIndex', sessionId, op),
    mongoDropIndex: (sessionId: string, database: string, collection: string, name: string) =>
      ipcRenderer.invoke('db:mongoDropIndex', sessionId, database, collection, name),
    mongoExport: (sessionId: string, req: MongoIoRequest) =>
      ipcRenderer.invoke('db:mongoExport', sessionId, req),
    mongoImport: (sessionId: string, req: MongoIoRequest) =>
      ipcRenderer.invoke('db:mongoImport', sessionId, req),
    mongoFunction: (sessionId: string, database: string, name: string) =>
      ipcRenderer.invoke('db:mongoFunction', sessionId, database, name),
    mongoUsers: (sessionId: string, database: string) =>
      ipcRenderer.invoke('db:mongoUsers', sessionId, database),
    mongoSaveUser: (sessionId: string, op: MongoUserOp) =>
      ipcRenderer.invoke('db:mongoSaveUser', sessionId, op),
    mongoDropUser: (sessionId: string, database: string, name: string) =>
      ipcRenderer.invoke('db:mongoDropUser', sessionId, database, name),
    mongoCollectionGrants: (sessionId: string, database: string, user: string) =>
      ipcRenderer.invoke('db:mongoCollectionGrants', sessionId, database, user),
    mongoSaveCollectionGrant: (sessionId: string, database: string, user: string, grant: MongoCollectionGrant) =>
      ipcRenderer.invoke('db:mongoSaveCollectionGrant', sessionId, database, user, grant),
    mongoDropCollectionGrant: (sessionId: string, database: string, user: string, grant: MongoCollectionGrant) =>
      ipcRenderer.invoke('db:mongoDropCollectionGrant', sessionId, database, user, grant),
    mongoAggregate: (
      sessionId: string,
      database: string,
      collection: string,
      pipeline: string,
      limit?: number
    ) => ipcRenderer.invoke('db:mongoAggregate', sessionId, database, collection, pipeline, limit),
    mongoCommand: (sessionId: string, database: string, command: string) =>
      ipcRenderer.invoke('db:mongoCommand', sessionId, database, command),
    /* Elasticsearch */
    esVersion: (sessionId: string) => ipcRenderer.invoke('db:esVersion', sessionId),
    esIndices: (sessionId: string) => ipcRenderer.invoke('db:esIndices', sessionId),
    esAliases: (sessionId: string) => ipcRenderer.invoke('db:esAliases', sessionId),
    esMapping: (sessionId: string, index: string) =>
      ipcRenderer.invoke('db:esMapping', sessionId, index),
    esCreateIndex: (sessionId: string, op: EsIndexOp) =>
      ipcRenderer.invoke('db:esCreateIndex', sessionId, op),
    esDeleteIndex: (sessionId: string, name: string) =>
      ipcRenderer.invoke('db:esDeleteIndex', sessionId, name),
    esPutMapping: (sessionId: string, op: EsIndexOp) =>
      ipcRenderer.invoke('db:esPutMapping', sessionId, op),
    esSettings: (sessionId: string, index: string) =>
      ipcRenderer.invoke('db:esSettings', sessionId, index),
    esMappings: (sessionId: string, index: string) =>
      ipcRenderer.invoke('db:esMappings', sessionId, index),
    esPutSettings: (sessionId: string, op: EsIndexOp) =>
      ipcRenderer.invoke('db:esPutSettings', sessionId, op),
    esRemoveField: (sessionId: string, index: string, field: string) =>
      ipcRenderer.invoke('db:esRemoveField', sessionId, index, field),
    esRefresh: (sessionId: string, index: string) =>
      ipcRenderer.invoke('db:esRefresh', sessionId, index),
    esSearch: (sessionId: string, q: EsQuery) => ipcRenderer.invoke('db:esSearch', sessionId, q),
    esApi: (sessionId: string, q: EsApiQuery) => ipcRenderer.invoke('db:esApi', sessionId, q),
    esPutDoc: (sessionId: string, op: EsDocWrite) => ipcRenderer.invoke('db:esPutDoc', sessionId, op),
    esGetDoc: (sessionId: string, index: string, id: string) =>
      ipcRenderer.invoke('db:esGetDoc', sessionId, index, id),
    esDeleteDoc: (sessionId: string, index: string, id: string) =>
      ipcRenderer.invoke('db:esDeleteDoc', sessionId, index, id),
    findInDatabase: (sessionId: string, req: FindInDbRequest) =>
      ipcRenderer.invoke('db:findInDatabase', sessionId, req),
    monitor: (sessionId: string, req: DbMonitorRequest) =>
      ipcRenderer.invoke('db:monitor', sessionId, req),
    geojsonExport: (sessionId: string, req: TableIoRequest, savePath?: string) =>
      ipcRenderer.invoke('db:geojsonExport', sessionId, req, savePath),
    geomCheck: (sessionId: string, req: TableIoRequest) =>
      ipcRenderer.invoke('db:geomCheck', sessionId, req),
    geomIndexes: (sessionId: string, req: TableIoRequest) =>
      ipcRenderer.invoke('db:geomIndexes', sessionId, req),
    geomTransformSql: (sessionId: string, req: TableIoRequest, toSrid: number) =>
      ipcRenderer.invoke('db:geomTransformSql', sessionId, req, toSrid),
    columnPicks: (sessionId: string, database: string | undefined, schema: string) =>
      ipcRenderer.invoke('db:columnPicks', sessionId, database, schema),
    geomSrids: (sessionId: string, database: string | undefined, query: string, limit?: number) =>
      ipcRenderer.invoke('db:geomSrids', sessionId, database, query, limit),
    functions: (sessionId: string) => ipcRenderer.invoke('db:functions', sessionId),
    structure: (sessionId: string) => ipcRenderer.invoke('db:structure', sessionId),
    objects: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      kind: ObjectKind
    ) => ipcRenderer.invoke('db:objects', sessionId, database, schema, kind),
    objectOptions: (sessionId: string, database: string | undefined, schema: string) =>
      ipcRenderer.invoke('db:objectOptions', sessionId, database, schema),
    sequenceInfo: (sessionId: string, database: string | undefined, schema: string, name: string) =>
      ipcRenderer.invoke('db:sequenceInfo', sessionId, database, schema, name),
    typeInfo: (sessionId: string, database: string | undefined, schema: string, name: string) =>
      ipcRenderer.invoke('db:typeInfo', sessionId, database, schema, name),
    triggerInfo: (sessionId: string, database: string | undefined, schema: string, name: string) =>
      ipcRenderer.invoke('db:triggerInfo', sessionId, database, schema, name),
    saveSequence: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      data: SequenceInfo,
      original?: string
    ) => ipcRenderer.invoke('db:saveSequence', sessionId, database, schema, data, original),
    saveType: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      data: TypeInfo,
      original?: string
    ) => ipcRenderer.invoke('db:saveType', sessionId, database, schema, data, original),
    saveTrigger: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      data: TriggerInfo,
      original?: string
    ) => ipcRenderer.invoke('db:saveTrigger', sessionId, database, schema, data, original),
    objectSource: (sessionId: string, target: SourceTarget) =>
      ipcRenderer.invoke('db:objectSource', sessionId, target),
    saveObjectSource: (sessionId: string, target: SourceTarget, sql: string) =>
      ipcRenderer.invoke('db:saveObjectSource', sessionId, target, sql),
    roles: (sessionId: string) => ipcRenderer.invoke('db:roles', sessionId),
    roleGrants: (
      sessionId: string,
      role: string,
      kind: RoleGrantKind,
      database?: string,
      schema?: string
    ) => ipcRenderer.invoke('db:roleGrants', sessionId, role, kind, database, schema),
    saveRole: (sessionId: string, data: RoleInput, original?: string) =>
      ipcRenderer.invoke('db:saveRole', sessionId, data, original),
    dropRole: (sessionId: string, role: string) =>
      ipcRenderer.invoke('db:dropRole', sessionId, role),
    saveRoleGrants: (sessionId: string, role: string, changes: RoleGrantChange[]) =>
      ipcRenderer.invoke('db:saveRoleGrants', sessionId, role, changes),
    dbRolePrivileges: (sessionId: string, database: string) =>
      ipcRenderer.invoke('db:dbRolePrivileges', sessionId, database),
    saveDbRolePrivileges: (
      sessionId: string,
      database: string,
      changes: DbRolePrivChange[]
    ) => ipcRenderer.invoke('db:saveDbRolePrivileges', sessionId, database, changes)
  },
  sql: {
    execute: (sessionId: string, sql: string, maxRows?: number) =>
      ipcRenderer.invoke('sql:execute', sessionId, sql, maxRows),
    cancel: (sessionId: string) => ipcRenderer.invoke('sql:cancel', sessionId)
  },
  redis: {
    keys: (sessionId: string, db: string, cursor?: string, pattern?: string, limit?: number) =>
      ipcRenderer.invoke('redis:keys', sessionId, db, cursor, pattern, limit),
    value: (sessionId: string, db: string, key: string) =>
      ipcRenderer.invoke('redis:value', sessionId, db, key),
    kv: (sessionId: string, db: string, cursor?: string, pattern?: string, limit?: number) =>
      ipcRenderer.invoke('redis:kv', sessionId, db, cursor, pattern, limit),
    del: (sessionId: string, db: string, keys: string[]) =>
      ipcRenderer.invoke('redis:del', sessionId, db, keys),
    put: (sessionId: string, op: RedisWriteOp) =>
      ipcRenderer.invoke('redis:put', sessionId, op),
    rename: (sessionId: string, db: string, from: string, to: string) =>
      ipcRenderer.invoke('redis:rename', sessionId, db, from, to),
    expire: (sessionId: string, db: string, key: string, seconds: number) =>
      ipcRenderer.invoke('redis:expire', sessionId, db, key, seconds)
  },
  app: {
    info: () => ipcRenderer.invoke('app:info'),
    /**
     * 首屏真的画好了。
     *
     * 主进程拿这个当"可以露脸了"的信号：ready-to-show 只保证合成器提交了
     * 一帧，那一帧可能只有窗口底色，界面元素要再等一帧才出现（实测两者
     * 差 55ms 左右，看着就是界面"晃"出来一下）。
     */
    painted: () => ipcRenderer.send('app:painted')
  },
  update: {
    check: (feed: string) => ipcRenderer.invoke('update:check', feed),
    download: (asset: UpdateAsset) => ipcRenderer.invoke('update:download', asset),
    cancel: () => ipcRenderer.send('update:cancel'),
    install: (filePath: string) => ipcRenderer.invoke('update:install', filePath),
    onProgress: (cb: (p: UpdateProgress) => void) => {
      const handler = (_e: unknown, p: UpdateProgress): void => cb(p)
      ipcRenderer.on('update:progress', handler)
      return () => ipcRenderer.removeListener('update:progress', handler)
    }
  },
  dialog: {
    pickSave: (title: string, defaultName: string, filterName: string, ext: string) =>
      ipcRenderer.invoke('dialog:pickSave', title, defaultName, filterName, ext),
    saveCsv: (defaultName: string, content: string) =>
      ipcRenderer.invoke('dialog:saveCsv', defaultName, content),
    openScript: (allowDump?: boolean) => ipcRenderer.invoke('dialog:openScript', allowDump),
    openCsv: () => ipcRenderer.invoke('dialog:openCsv'),
    openXlsx: () => ipcRenderer.invoke('dialog:openXlsx'),
    openShp: () => ipcRenderer.invoke('dialog:openShp'),
    pickFile: (title: string, filterName?: string, ext?: string) =>
      ipcRenderer.invoke('dialog:pickFile', title, filterName, ext),
    openBinary: () => ipcRenderer.invoke('dialog:openBinary'),
    saveBinary: (defaultName: string, base64: string) =>
      ipcRenderer.invoke('dialog:saveBinary', defaultName, base64),
    /* 导出完「打开所在文件夹」：在资源管理器里选中刚写出来的那个文件 */
    reveal: (path: string) => ipcRenderer.invoke('dialog:reveal', path)
  },
  /*
   * 进度事件：主进程按 taskId 往回推，这里只是转一手。
   * 返回的退订函数要能被 contextBridge 带过去 —— 它是 preload 世界里的闭包，
   * 渲染进程调用时仍落在 preload 里执行，所以 removeListener 拿得到那个 listener。
   */
  io: {
    control: (taskId: string, action: 'pause' | 'resume' | 'cancel') =>
      ipcRenderer.invoke('io:control', taskId, action),
    onEvent: (cb: (ev: import('./types').IoEvent) => void) => {
      const handler = (_e: unknown, ev: import('./types').IoEvent): void => cb(ev)
      ipcRenderer.on('io:event', handler)
      return () => ipcRenderer.removeListener('io:event', handler)
    }
  },
  clipboard: {
    write: (text: string) => ipcRenderer.invoke('clipboard:write', text),
    read: () => ipcRenderer.invoke('clipboard:read')
  }
}

contextBridge.exposeInMainWorld('api', api)
