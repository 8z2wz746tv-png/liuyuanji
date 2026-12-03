/**
 * 对象存储适配器。
 *
 * ⚠️ 分成两个实现，因为**现在没有 S3 凭证**（规格 07 明写：缺生产凭证时标未测）：
 *
 *   · `S3Storage`    —— 真实实现，走 AWS SDK v4 签名。
 *                       **没有凭证时构造就会抛**，不静默降级。
 *   · `LocalFsStorage` —— 本地文件系统。开发/测试用，**真实读写真实文件**。
 *
 * ⚠️ **不许"没有凭证就悄悄用本地目录"** ——
 *    那样生产上会把照片写到容器磁盘，重启就没，
 *    而且所有人以为在用 S3。
 */
import { createHash, createHmac } from 'node:crypto'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'

export interface StoredObject {
  key: string
  byteSize: number
  sha256: string
}

export interface Storage {
  /** 人类可读的名字，健康检查和日志里用 */
  readonly kind: string
  /** 上传预签名 URL（PUT）。返回绝对 URL */
  presignPut(key: string, mimeType: string, expiresSeconds: number): Promise<string>
  /** 下载预签名 URL（GET）。**私有临时**，不是永久公开 URL */
  presignGet(key: string, expiresSeconds: number): Promise<string>
  /** 服务端直接读（处理时用） */
  get(key: string): Promise<Buffer>
  put(key: string, body: Buffer, mimeType: string): Promise<void>
  delete(key: string): Promise<void>
  exists(key: string): Promise<boolean>
}

/**
 * 本地文件系统实现。**真实读写磁盘**，不是内存 mock ——
 * 用它跑出来的测试能证明"文件真的落地了、sha256 真的对得上"。
 */
/**
 * @param root 存储根目录，来自 `config.mediaLocalRoot`（`createStorage` 传进来）
 * @returns 实例；键到路径的映射由 `pathOf` 统一做（含路径穿越防护）
 */
export class LocalFsStorage implements Storage {
  readonly kind = 'local-fs'
  private readonly root: string

  constructor(root: string) {
    this.root = resolve(root)
  }

  /**
   * ⚠️ **路径穿越防护**。
   *    key 里带 `../` 的话，文件会写到 root 外面 ——
   *    对象键虽然由服务端生成，但"服务端生成"不是不校验的理由：
   *    只要有一个调用方把用户输入当 key 传进来，就成了任意文件写。
   */
  private pathOf(key: string): string {
    const p = resolve(this.root, normalize(key))
    /**
     * ⚠️ **不能用 `p.startsWith(this.root + '/')` 判断**。
     *    `resolve()` 是**平台相关**的：Windows 上给 `D:\...\media\farms\x.jpg`，
     *    macOS/Linux 上给 `/app/media/farms/x.jpg`。拼一个正斜杠去 startsWith，
     *    在 Linux 上永远成立、在 Windows 上**永远不成立** ——
     *    结果是任何 key 都被判成"越界"，照片一张也传不上（实测踩过）。
     *
     * ⚠️ 改用 `relative()`：它是跨平台的，且三种情况能干净区分开 ——
     *    · 在根目录内 → 返回相对路径（不以 `..` 开头）→ 通过
     *    · 越界（`../` 之类）→ 返回以 `..` 开头的路径 → 拒绝
     *    · 跨盘符（Windows 上 `D:` 的根配 `C:\` 的 key）→ 返回绝对路径 → 拒绝
     *    同一个判断在 Windows / macOS / Linux 上结论一致，不存在哪边"顺便能用"。
     */
    const rel = relative(this.root, p)
    const escapes = rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)
    if (escapes) {
      throw new Error(`对象键越出了存储根目录：${key}`)
    }
    return p
  }

  /**
   * @param key 对象键，由 `mediaObjectKey()` 生成
   * @returns 一个 `local-fs://put/…` 伪 URL —— 本地没有 HTTP 端点，
   *   客户端看到它会改走 `PUT /media/:id/content` 中继上传
   */
  async presignPut(key: string, _mimeType: string, _expiresSeconds: number): Promise<string> {
    // 本地实现没有真的 HTTP 端点，返回一个明确标记的伪 URL。
    // ⚠️ **不假装是 S3 URL** —— 调用方一眼能看出这是本地模式
    void _mimeType; void _expiresSeconds
    return `local-fs://put/${encodeURIComponent(key)}`
  }

  /**
   * @param key 对象键
   * @returns `local-fs://get/…` 伪 URL；本地模式下取图走 `/media/:id/content`
   */
  async presignGet(key: string, _expiresSeconds: number): Promise<string> {
    void _expiresSeconds
    return `local-fs://get/${encodeURIComponent(key)}`
  }

  /**
   * @param key 对象键
   * @returns 文件字节；调用方是 `MediaService` 的校验/处理流程
   */
  async get(key: string): Promise<Buffer> {
    return readFile(this.pathOf(key))
  }

  /**
   * @param key 对象键；`body` 是原始或剥离后的字节
   * @returns 无返回值
   * @sideEffect 真实写磁盘（目录不存在就递归建）
   */
  async put(key: string, body: Buffer, _mimeType: string): Promise<void> {
    void _mimeType
    const p = this.pathOf(key)
    await mkdir(dirname(p), { recursive: true })
    await writeFile(p, body)
  }

  /**
   * @param key 对象键
   * @returns 无返回值；文件不存在也不报错
   * @sideEffect 删磁盘文件
   */
  async delete(key: string): Promise<void> {
    await rm(this.pathOf(key), { force: true })
  }

  /**
   * @param key 对象键
   * @returns 文件在不在（`stat` 失败即 false，不抛）
   */
  async exists(key: string): Promise<boolean> {
    try {
      await stat(this.pathOf(key))
      return true
    } catch {
      return false
    }
  }
}

export interface S3Options {
  endpoint: string
  region: string
  bucket: string
  accessKey: string
  secretKey: string
}

/**
 * S3 实现（私有桶 + 预签名 URL）。
 *
 * ⚠️ 构造时**强制要齐五项**。缺一项就抛 —— 不静默用一个默认 endpoint。
 * ⚠️ **本实现没有跑过真 S3**：没有对象存储凭证（规格 07 列的缺口之一）。
 *    签名算法按 AWS SigV4 写，但**未对真实 S3 验证**，这一点在
 *    `implementation-status.md` 里标成未测，不写成"已接对象存储"。
 */
/**
 * @param opts 五项 S3 配置，来自 `config.s3`；缺任何一项构造就抛
 */
export class S3Storage implements Storage {
  readonly kind = 's3'
  private readonly opts: S3Options

  constructor(opts: S3Options) {
    const missing = (['endpoint', 'region', 'bucket', 'accessKey', 'secretKey'] as const).filter((k) => !opts[k])
    if (missing.length > 0) {
      throw new Error(`S3 配置不完整，拒绝构造：缺 ${missing.join('、')}`)
    }
    this.opts = opts
  }

  private urlOf(key: string): string {
    const base = this.opts.endpoint.replace(/\/+$/, '')
    return `${base}/${this.opts.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`
  }

  private sign(key: string, method: string, expiresSeconds: number): string {
    // SigV4 查询串签名。⚠️ **未对真实 S3 验证**（见类注释）
    const host = new URL(this.opts.endpoint).host
    const now = new Date()
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
    const dateStamp = amzDate.slice(0, 8)
    const scope = `${dateStamp}/${this.opts.region}/s3/aws4_request`
    const cred = `${this.opts.accessKey}/${scope}`
    const params = new URLSearchParams({
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': cred,
      'X-Amz-Date': amzDate,
      'X-Amz-Expires': String(expiresSeconds),
      'X-Amz-SignedHeaders': 'host',
    })
    params.sort()
    const canonicalRequest = [
      method,
      `/${this.opts.bucket}/${key}`,
      params.toString(),
      `host:${host}\n`,
      'host',
      'UNSIGNED-PAYLOAD',
    ].join('\n')
    const stringToSign = [
      'AWS4-HMAC-SHA256', amzDate, scope,
      createHash('sha256').update(canonicalRequest).digest('hex'),
    ].join('\n')
    // ⚠️ 用顶部 import 的 createHmac。原来我写了 `require('node:crypto')` ——
    //    ESM 里**运行时会炸**，而 `tsc --noEmit` 查不出来（它认 Node 的 CJS 类型）。
    //    这类错误只有真跑一次才会暴露。
    const hmac = (k: Buffer | string, d: string): Buffer => createHmac('sha256', k).update(d).digest()
    const kDate = hmac(`AWS4${this.opts.secretKey}`, dateStamp)
    const kRegion = hmac(kDate, this.opts.region)
    const kService = hmac(kRegion, 's3')
    const kSigning = hmac(kService, 'aws4_request')
    const sig = hmac(kSigning, stringToSign).toString('hex')
    params.set('X-Amz-Signature', sig)
    return `${this.urlOf(key)}?${params.toString()}`
  }

  async presignPut(key: string, _mimeType: string, expiresSeconds: number): Promise<string> {
    void _mimeType
    return this.sign(key, 'PUT', expiresSeconds)
  }

  async presignGet(key: string, expiresSeconds: number): Promise<string> {
    return this.sign(key, 'GET', expiresSeconds)
  }

  async get(_key: string): Promise<Buffer> {
    // ⚠️ 不抛"没实现"而是明确说清：服务端直读要真实 SDK，
    //    而**没有凭证就没法验证**。宁可这里明确失败，也不要一个假的成功
    throw new Error('S3Storage.get 还没接（要 AWS SDK，且没有凭证可验证）')
  }

  async put(_key: string, _body: Buffer, _mimeType: string): Promise<void> {
    throw new Error('S3Storage.put 还没接（要 AWS SDK，且没有凭证可验证）')
  }

  async delete(_key: string): Promise<void> {
    throw new Error('S3Storage.delete 还没接（要 AWS SDK，且没有凭证可验证）')
  }

  async exists(_key: string): Promise<boolean> {
    throw new Error('S3Storage.exists 还没接（要 AWS SDK，且没有凭证可验证）')
  }
}

/** 按配置造一个。⚠️ 生产缺凭证时**抛**，不退回本地 */
/**
 * @param opts.driver `config.mediaStorageDriver`：'s3' | 'local-fs'
 * @param opts.localRoot `config.mediaLocalRoot`，local-fs 必填
 * @param opts.s3 `config.s3`，s3 必填
 * @returns Storage 实例，交给 `MediaService` 与媒体路由；配错就抛，不静默降级
 */
export function createStorage(opts: {
  driver: 's3' | 'local-fs'
  localRoot?: string
  s3?: S3Options
}): Storage {
  if (opts.driver === 's3') {
    if (!opts.s3) throw new Error('选了 s3 但没给 S3 配置')
    return new S3Storage(opts.s3)
  }
  if (!opts.localRoot) throw new Error('选了 local-fs 但没给目录')
  return new LocalFsStorage(opts.localRoot)
}

/** 算 sha256。**流式**，不把整个文件读两遍 */
/**
 * @param buf 任意字节（上传的原图或剥离后的图）
 * @returns 十六进制 sha256；进 `media.actual_sha256` / `media_strip_audit`
 */
export function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

/** 对象键。按 farm + 日期分层，便于按账号清理 */
/**
 * @param farmId 园子 id，来自当前用户；按它分层便于按账号清理
 * @param mediaId 新建的媒体 id
 * @param ext `MIME_EXT` 给的扩展名
 * @returns `farms/<farmId>/<YYYYMM>/<mediaId><ext>`，写进 `media.object_key`
 */
export function mediaObjectKey(farmId: string, mediaId: string, ext: string): string {
  const d = new Date()
  const ym = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`
  return `farms/${farmId}/${ym}/${mediaId}${ext}`
}

void join
