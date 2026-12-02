import { createRequire } from 'node:module'
import net from 'node:net'
import type { ConnectionConfig } from '../types'

/**
 * SSH 隧道：把"直连数据库"改成"先连跳板机，再由跳板机转发到数据库"。
 *
 * 设计要点（决定了驱动层一行都不用改）：
 * - 在本地 127.0.0.1 上开一个随机端口的 TCP 监听；
 * - 每个连上来的 socket，都通过 SSH 的 forwardOut 在跳板机上开一条到
 *   **数据库真实 host:port** 的通道，然后两边 pipe；
 * - 调用方拿这个本地端口替换 cfg.host / cfg.port 去建驱动 —— 驱动看到的
 *   还是普通的 TCP 连接，完全不知道中间隔了一层 SSH。
 *
 * ssh2 用动态 require 而不是顶部 import：这是可选依赖，没装的时候只在"真的
 * 勾了 SSH 隧道"时才报错，不会让整个应用起不来。
 */
const req = createRequire(__filename)

export interface Tunnel {
  /** 本地转发地址，替换 cfg.host */
  host: string
  /** 本地转发端口，替换 cfg.port */
  port: number
  /** 关闭监听 + 断开 SSH；幂等 */
  close: () => Promise<void>
}

/** 没勾 SSH 就返回 null —— 现有连接走直连，零回归 */
export async function openTunnel(cfg: ConnectionConfig): Promise<Tunnel | null> {
  if (!cfg.ssh?.enabled) return null

  const s = cfg.ssh
  const jumpHost = (s.host || '').trim()
  if (!jumpHost) throw new Error('SSH 隧道已启用，请填写跳板机主机')
  if (!s.user?.trim()) throw new Error('SSH 隧道已启用，请填写 SSH 用户名')
  if (s.authMethod !== 'privateKey' && !s.password) {
    throw new Error('SSH 隧道用密码认证，请填写 SSH 密码（或改用公钥认证）')
  }
  if (s.authMethod === 'privateKey' && !s.privateKeyPath?.trim()) {
    throw new Error('SSH 隧道用公钥认证，请填写私钥文件路径')
  }

  // 目标 = 数据库真实地址；跳板机地址是 s.host，别搞混
  const targetHost = (cfg.host || '').trim()
  const targetPort = cfg.port || 5432

  let Client: any
  try {
    Client = req('ssh2').Client
  } catch {
    throw new Error('SSH 隧道需要 ssh2 依赖，当前未安装。请先安装依赖再启用隧道')
  }

  // 跟踪活跃 socket，关闭隧道时一并掐断（Node 18 的 net.Server 没有 closeAllConnections）
  const sockets = new Set<net.Socket>()
  const conn = new Client()
  const client = conn as {
    on(ev: string, cb: (...a: any[]) => void): void
    connect(opts: Record<string, unknown>): void
    forwardOut(
      srcIP: string,
      srcPort: number,
      dstIP: string,
      dstPort: number,
      cb: (err: Error | null, stream: any) => void
    ): void
    end(): void
  }

  const authOpts: Record<string, unknown> = {
    host: jumpHost,
    port: s.port || 22,
    username: s.user.trim(),
    readyTimeout: 20000,
    keepaliveInterval: 10000
  }
  if (s.authMethod === 'privateKey') {
    const fs = req('node:fs') as typeof import('node:fs')
    const keyPath = s.privateKeyPath!.trim()
    if (!fs.existsSync(keyPath)) throw new Error(`SSH 私钥文件不存在：${keyPath}`)
    authOpts.privateKey = fs.readFileSync(keyPath)
    if (s.password) authOpts.passphrase = s.password
  } else {
    authOpts.password = s.password
  }

  // 建立 SSH 连接，成功后再开本地监听
  await new Promise<void>((resolve, reject) => {
    client.on('ready', resolve)
    client.on('error', (err: Error) => reject(new Error(`SSH 跳板机连接失败：${err.message}`)))
    client.connect(authOpts)
  })

  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    client.forwardOut('127.0.0.1', 0, targetHost, targetPort, (err, stream) => {
      if (err) {
        socket.destroy()
        return
      }
      socket.pipe(stream).pipe(socket)
      socket.on('error', () => stream.destroy())
      stream.on('error', () => socket.destroy())
    })
  })
  // 本地监听出错必须冒泡成连接错误，否则 SSH 建好了、端口没起来，驱动连不上却没人知道
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  const addr = server.address() as net.AddressInfo
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    for (const sock of sockets) sock.destroy()
    sockets.clear()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    client.end()
  }

  return { host: '127.0.0.1', port: addr.port, close }
}

/**
 * 把隧道地址套到连接配置上。非隧道时原样返回（同一个引用），驱动层零改动。
 */
export function applyTunnel(cfg: ConnectionConfig, tunnel: Tunnel | null): ConnectionConfig {
  if (!tunnel) return cfg
  return { ...cfg, host: tunnel.host, port: tunnel.port }
}
