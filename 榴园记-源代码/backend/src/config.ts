/**
 * 环境变量校验。**意义是「缺配置就拒绝启动」，不是「给个默认值先跑起来」**。
 *
 * 三条不许破的规矩（AC01 会验）：
 *  ① 生产不许有 dev 兜底（`SMS_PROVIDER=dev` 直接拒启动）—— 否则就是假短信。
 *  ② 生产不许指向 localhost（`APP_ORIGIN` / `DATABASE_URL` / `S3_ENDPOINT`）。
 *  ③ 不许内置默认密钥：缺失就是缺失，生成临时的顶上会让旧数据重启后解不开。
 *
 * ⚠️ 开发环境也不全放开：只允许 `SMS_PROVIDER=dev`，且必须显式写出来。
 */

/** 配置错误的收集器。**一次把所有问题报完**，不要让运维改一个跑一次。 */
export interface ConfigProblem {
  /** 环境变量名 */
  key: string
  /** 人话说明：哪里不对、该怎么办 */
  detail: string
}

export class ConfigError extends Error {
  readonly problems: ConfigProblem[]
  constructor(problems: ConfigProblem[]) {
    const lines = problems.map((p) => `  · ${p.key}：${p.detail}`).join('\n')
    super(`配置不合法，拒绝启动（${problems.length} 项）：\n${lines}`)
    this.name = 'ConfigError'
    this.problems = problems
  }
}

export type NodeEnv = 'development' | 'test' | 'production'
export type SmsProviderName = 'dev' | 'aliyun' | 'tencent'

export interface AppConfig {
  /** NODE_ENV 的解析结果。app.ts 用它定日志级别（test 走 error）、dev-inbox 路由用它判能不能注册 */
  nodeEnv: NodeEnv
  /** `nodeEnv === 'production'` 的别名。refresh cookie 的 Secure 开关（auth/routes.ts）与 /health 的措辞读它 */
  isProduction: boolean
  /**
   * ⚠️ **开发专用**：把验证码通过 HTTP 露出来，方便前端联调。
   *    **不给默认值**（不写就是关）。production 下即使写了也是关的。
   */
  devOtpInbox: boolean
  /** 监听端口。只有 main.ts 的 `app.listen` 读它；worker 不监听端口 */
  port: number
  /** Postgres 连接串。main/worker 各建一个池 + db.ts 建 Kysely 实例，三处都读它；配错就是启动即退出 */
  databaseUrl: string
  /**
   * 浏览器来源。生产必须是 https 且不是 localhost。
   * ⚠️ 目前**只做格式校验，运行时没有读取方** —— CORS 白名单走 `allowedOrigins`
   */
  appOrigin: string
  /** CORS 白名单。**不用 `*`** —— 规格 01 §5 要求严格白名单 */
  allowedOrigins: string[]
  /**
   * 现场演示模式。⚠️ 为 true 时 CORS 额外放行**局域网私有网段**来源 ——
   * 因为现场是"电脑跑后端 + 手机连电脑"，IP 每次都不同，逐个写白名单不现实。
   * ⚠️ 生产不许开（config 里已挡 `production + DEMO_LAN=1`）。
   */
  demoLan: boolean
  /** EdDSA 密钥对 + iss/aud。auth/token.ts 签发与验签、admin/token.ts 派生管理员那对（加 ::admin 后缀） */
  jwt: { privateKey: string; publicKey: string; issuer: string; audience: string }
  /** refresh 回执的加密密钥。auth/token.ts 两次 `createHash` 派生子密钥；换掉等于所有在途 refresh 作废 */
  refreshReplayKey: string
  /** 验证码的 HMAC pepper。auth/service.ts 读它，并作为 `pepper` 传给 auth/otp.ts 算摘要；换掉等于未用验证码全部作废 */
  otpHmacKey: string
  /** ⚠️ 声明后**当前没有读取方**（只在 config.ts 出现）：手机号入库只存 HMAC，没有明文列。改它不影响行为 */
  phoneEncryptionKey: string
  /** 手机号的 HMAC 唯一索引密钥。auth/service.ts 各条按手机号查账号的路径都读它；换掉等于查不到老账号 */
  phoneIndexKey: string
  /** 同步游标的签名密钥。app.ts 传给 SyncService 的 `cursorKey`；换掉之后旧游标验签不过，
   *  SyncService.validate 报 400 VALIDATION_FAILED，客户端只能重新登录/重新全量 */
  cursorHmacKey: string
  /** 照片短时签名 URL 的 HMAC 密钥（`<image src>` 带不了 Authorization 头，只能签名） */
  mediaUrlKey: string
  /**
   * 照片存哪。⚠️ **生产必须是 s3** ——
   *    本地文件系统存照片在容器里重启就没了，而且多副本之间不共享。
   *    检查在 `config.ts` 自己这里（生产 + local-fs 直接拒启动）。
   */
  mediaStorageDriver: 's3' | 'local-fs'
  /** local-fs 的根目录。**只在开发用** */
  mediaLocalRoot: string | null
  /** 对象存储参数。app.ts / worker.ts 的 `createStorage` 读它；选了 s3 却缺字段会在上传第一张照片时炸 */
  s3: { endpoint: string; region: string; bucket: string; accessKey: string; secretKey: string }
  /** 短信通道。app.ts 用它建 provider；`dev` 只在开发/测试可用（生产配 dev 直接拒启动） */
  sms: { provider: SmsProviderName; credentials: string | null }
  /**
   * 知识库签名私钥（base64 的 PKCS#8 DER）。
   *
   * ⚠️ **只有 worker 需要它**（发布在 worker 里签名）。API 进程不该有这个值 ——
   *    见 docs/backend-v1/01-architecture.md：签名由受控发布任务取密钥，
   *    不把私钥发给 API/客户端。`main.ts` 发现 API 上有它会**明确告警**。
   * ⚠️ 没配不拒绝启动（开发环境不需要发布能力），但发布时会明确报"这台 worker 没密钥"。
   */
  kbSigningKey: string | null
  /** 构建标识。/health/live 与 /health/ready 都回它，用来分清线上跑的是哪一版 */
  buildSha: string
}

type Raw = Record<string, string | undefined>

/** 本机地址。生产出现任何一个都是配置事故 */
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '0.0.0.0', '::1']

function looksLocal(value: string): boolean {
  try {
    const u = new URL(value.includes('://') ? value : `http://${value}`)
    return LOCAL_HOSTS.includes(u.hostname)
  } catch {
    // 解析不了就交给各自的格式校验去报，这里不重复报
    return false
  }
}

/**
 * 解析并校验。**没有副作用、不读全局** —— 测试可以传任意 env 进来，
 * 这是 AC01 能被自动化验证的前提（不然只能起进程看它挂不挂）。
 */
/**
 * @param env 环境变量表。生产传 `process.env`（经 loadConfig），测试传手搓对象 —— 因此这里不读全局
 * @returns 校验通过的完整配置；`problems` 非空时改为抛 ConfigError（一次报完所有问题）
 * @throws ConfigError 缺配置/格式不对/生产用了开发兜底（见文件头三条规矩）
 * @sideEffect 无：不建连接、不写文件、不改 process.env
 */
export function parseConfig(env: Raw): AppConfig {
  const problems: ConfigProblem[] = []

  /* ── NODE_ENV ── */
  const nodeEnvRaw = env.NODE_ENV ?? ''
  if (!['development', 'test', 'production'].includes(nodeEnvRaw)) {
    problems.push({
      key: 'NODE_ENV',
      detail: `要 development / test / production 之一，现在给的是「${nodeEnvRaw || '(空)'}」。不给默认值——默认成 production 会把开发配置当生产放行`,
    })
  }
  const nodeEnv = nodeEnvRaw as NodeEnv
  const isProduction = nodeEnv === 'production'
  // ⚠️ 开发验证码出口。**两层判断**：既要显式写，又要不是生产。
  //    只判一层的话，一个开发 .env 被带到预发就成了真后门
  const devOtpInbox = nodeEnv === 'development' && (env.DEV_OTP_INBOX ?? '').trim() === '1'
  // ⚠️ 只有明确判成生产时才按生产校验。NODE_ENV 非法时 nodeEnv 是 undefined，
  //    上面已经报过错，这里不能再按生产报第二遍（会淹掉真正的原因）
  const strict = nodeEnvRaw === 'production'

  /**
   * 现场演示模式（`DEMO_LAN=1`）。现场是"一台电脑跑后端 + 手机连它"，走局域网 http，
   * 按生产那套校验起不来。
   *
   * ⚠️ 只放宽两件事：允许 http 来源、允许局域网私有网段来源（现场 IP 会变，
   *    没法逐个写）。别的校验一条不动。
   * ⚠️ 生产用它等于把严格校验关掉，所以显式挡住 `production + DEMO_LAN=1`。
   */
  const demoLan = (env.DEMO_LAN ?? '').trim() === '1'
  if (demoLan && strict) {
    problems.push({
      key: 'DEMO_LAN',
      detail: 'DEMO_LAN=1 不许跟 NODE_ENV=production 一起用 —— 那会把生产的安全校验关掉',
    })
  }

  /* ── 必填字符串（空串算缺失） ── */
  // 统一入口：缺失就记一条 ConfigProblem 并返回空串，让后面所有校验继续跑完（一次报全）
  const required = (key: string, why: string): string => {
    const v = env[key]
    if (v === undefined || v.trim() === '') {
      problems.push({ key, detail: `缺失。${why}` })
      return ''
    }
    return v.trim()
  }

  /* ── PORT ── */
  const portRaw = env.PORT?.trim() ?? ''
  let port = 0
  if (portRaw === '') {
    problems.push({ key: 'PORT', detail: '缺失。要不给个端口，要不就别启动' })
  } else {
    const n = Number(portRaw)
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      problems.push({ key: 'PORT', detail: `要 1-65535 的整数，现在给的是「${portRaw}」` })
    } else {
      port = n
    }
  }

  /* ── 数据库 ── */
  const databaseUrl = required('DATABASE_URL', '没有数据库连不上，记账就无从谈起')
  if (databaseUrl && !/^postgres(ql)?:\/\//.test(databaseUrl)) {
    problems.push({ key: 'DATABASE_URL', detail: '要以 postgres:// 或 postgresql:// 开头' })
  }
  if (strict && databaseUrl && looksLocal(databaseUrl)) {
    problems.push({
      key: 'DATABASE_URL',
      detail: '生产环境指向本机数据库。生产要用托管库；本机地址只允许开发/测试',
    })
  }

  /* ── 来源与 CORS ── */
  const appOrigin = required('APP_ORIGIN', 'H5 的 cookie 域和 Origin 校验都靠它')
  if (appOrigin && !/^https?:\/\//.test(appOrigin)) {
    problems.push({ key: 'APP_ORIGIN', detail: '要带协议，例如 https://example.com' })
  }
  if (strict && appOrigin) {
    if (!appOrigin.startsWith('https://')) {
      problems.push({ key: 'APP_ORIGIN', detail: '生产必须 https —— refresh cookie 是 Secure 的，http 下浏览器根本不会带' })
    }
    if (looksLocal(appOrigin)) {
      problems.push({ key: 'APP_ORIGIN', detail: '生产指向本机地址，这不对' })
    }
  }

  const originsRaw = env.ALLOWED_ORIGINS?.trim() ?? ''
  let allowedOrigins: string[] = []
  if (originsRaw === '') {
    problems.push({
      key: 'ALLOWED_ORIGINS',
      detail: '缺失。**不给 `*` 兜底** —— 规格要求严格白名单，通配等于拿 CORS 当授权',
    })
  } else {
    allowedOrigins = originsRaw.split(',').map((s) => s.trim()).filter(Boolean)
    if (allowedOrigins.includes('*')) {
      problems.push({ key: 'ALLOWED_ORIGINS', detail: '不许用 `*`' })
    }
    for (const o of allowedOrigins) {
      if (!/^https?:\/\//.test(o)) {
        problems.push({ key: 'ALLOWED_ORIGINS', detail: `「${o}」要带协议` })
      }
      // ⚠️ 现场演示模式允许 http（局域网必然没有证书）
      if (strict && !demoLan && o.startsWith('http://')) {
        problems.push({ key: 'ALLOWED_ORIGINS', detail: `生产不许有 http 来源：「${o}」` })
      }
    }
  }

  /* ── 密钥。**一个都不给默认值** ── */
  const jwtPrivateKey = required('JWT_PRIVATE_KEY', '签 access token 用（EdDSA 私钥）。丢了所有 token 失效')
  const jwtPublicKey = required('JWT_PUBLIC_KEY', '验 access token 用')
  const jwtIssuer = required('JWT_ISSUER', 'token 的 iss 声明，防跨服务串用')
  const jwtAudience = required('JWT_AUDIENCE', 'token 的 aud 声明')
  const refreshReplayKey = required('REFRESH_REPLAY_KEY', 'refresh 回执的短时加密密钥（重放同一轮换结果用）')
  const otpHmacKey = required('OTP_HMAC_KEY', '验证码只存 HMAC 摘要，这是那个 pepper。没有它就没法安全存码')
  const phoneEncryptionKey = required('PHONE_ENCRYPTION_KEY', '明文手机号的受控字段加密密钥')
  const phoneIndexKey = required('PHONE_INDEX_KEY', '手机号的 HMAC 唯一索引密钥')
  const cursorHmacKey = required('CURSOR_HMAC_KEY', '同步游标签名，防篡改（AC32 要验）')
  const mediaUrlKey = required('MEDIA_URL_KEY', '照片短时签名 URL 用；没有它 <image> 加载不了私有照片')

  // ⚠️ 存储驱动。**默认 's3'**（安全的那个），local-fs 必须**显式写**。
  //
  //    为什么不"不写就拒启动"：那样开发环境每次都要配一个跟业务无关的变量。
  //    为什么不默认 local-fs：那样生产忘了配就把照片写到容器磁盘，
  //    **而且要等重启后才发现照片没了**。默认取安全侧。
  const driverRaw = (env.MEDIA_STORAGE_DRIVER?.trim() ?? '') || 's3'
  if (driverRaw !== 's3' && driverRaw !== 'local-fs') {
    problems.push({ key: 'MEDIA_STORAGE_DRIVER', detail: `只认 's3' 或 'local-fs'，收到「${driverRaw}」` })
  }
  const mediaStorageDriver = (driverRaw === 'local-fs' ? 'local-fs' : 's3') as 's3' | 'local-fs'

  // ⚠️ **生产 + local-fs 在这里就拒** —— 不留到 app.ts。
  //    配置校验该管的就在配置里管完，"启动到一半才炸"更难查。
  if (strict && mediaStorageDriver === 'local-fs') {
    problems.push({
      key: 'MEDIA_STORAGE_DRIVER',
      detail: '**生产不许用本地文件系统存照片** —— 容器重启就没了，多副本之间也不共享',
    })
  }
  const mediaLocalRoot =
    mediaStorageDriver === 'local-fs'
      ? ((env.MEDIA_LOCAL_ROOT?.trim() ?? '') || '/tmp/shiliu-media')
      : null

  /**
   * 对象存储。**只有真用 s3 时才要求这几个** —— 无条件要求会让
   * `MEDIA_STORAGE_DRIVER=local-fs` 也因"缺 S3_ENDPOINT"起不来，
   * 而本地开发根本不需要对象存储。
   * ⚠️ 选 s3 时它们仍然必填（少一个就是第一次上传照片时炸）。
   */
  const usesS3 = mediaStorageDriver === 's3'
  const s3Endpoint = usesS3 ? required('S3_ENDPOINT', '照片存这儿') : ''
  const s3Region = usesS3 ? required('S3_REGION', '') : ''
  const s3Bucket = usesS3 ? required('S3_BUCKET', '') : ''
  const s3AccessKey = usesS3 ? required('S3_ACCESS_KEY', '') : ''
  const s3SecretKey = usesS3 ? required('S3_SECRET_KEY', '') : ''
  if (strict && s3Endpoint && looksLocal(s3Endpoint)) {
    problems.push({ key: 'S3_ENDPOINT', detail: '生产指向本机 MinIO。生产要用私有对象存储' })
  }

  /* ── 短信 ── */
  const smsProviderRaw = env.SMS_PROVIDER?.trim() ?? ''
  let smsProvider: SmsProviderName = 'dev'
  if (smsProviderRaw === '') {
    // ⚠️ **不给默认值**。默认成 dev 会让生产悄悄发不出真短信
    problems.push({
      key: 'SMS_PROVIDER',
      detail: '缺失。要 dev / aliyun / tencent 之一；**不默认** —— 默认成 dev 等于生产发假短信',
    })
  } else if (!['dev', 'aliyun', 'tencent'].includes(smsProviderRaw)) {
    problems.push({ key: 'SMS_PROVIDER', detail: `认不出「${smsProviderRaw}」` })
  } else {
    smsProvider = smsProviderRaw as SmsProviderName
  }

  if (strict && smsProvider === 'dev') {
    // AC01 的核心一条：生产配 dev 短信必须拒启动
    problems.push({
      key: 'SMS_PROVIDER',
      detail: '**生产不许用 dev**。dev provider 不发真短信，农户永远收不到验证码 —— 拒绝启动',
    })
  }
  if (smsProvider !== 'dev' && (env.SMS_CREDENTIALS?.trim() ?? '') === '') {
    problems.push({ key: 'SMS_CREDENTIALS', detail: `选了 ${smsProvider} 就得给凭证` })
  }

  /* ── 构建标识 ── */
  const buildSha = required('BUILD_SHA', '/health 要显示实际构建，不然分不清跑的是哪版代码（AC48）')

  const kbSigningKey = env.KB_SIGNING_KEY?.trim() || null

  // 攒完再抛：运维改一轮就能全部改完，不用改一个跑一次
  if (problems.length > 0) throw new ConfigError(problems)

  return {
    nodeEnv,
    isProduction,
    devOtpInbox,
    port,
    databaseUrl,
    appOrigin,
    allowedOrigins,
    /** 现场演示模式：允许局域网私有网段来源（见上面说明） */
    demoLan,
    jwt: { privateKey: jwtPrivateKey, publicKey: jwtPublicKey, issuer: jwtIssuer, audience: jwtAudience },
    refreshReplayKey,
    otpHmacKey,
    phoneEncryptionKey,
    phoneIndexKey,
    cursorHmacKey,
    mediaUrlKey,
    mediaStorageDriver,
    mediaLocalRoot,
    // ⚠️ 用**已有**的构造（我一开始另加了一个 `s3,` 简写 —— 那是重复）
    s3: { endpoint: s3Endpoint, region: s3Region, bucket: s3Bucket, accessKey: s3AccessKey, secretKey: s3SecretKey },
    sms: { provider: smsProvider, credentials: env.SMS_CREDENTIALS?.trim() || null },
    kbSigningKey,
    buildSha,
  }
}

/**
 * 从 `process.env` 读并校验。
 *
 * ⚠️ **失败就抛，不返回半成品** —— 调用方（main.ts / worker.ts）不许 catch 了继续跑。
 *    带着半份配置启动，比启动失败危险得多。
 */
export function loadConfig(): AppConfig {
  return parseConfig(process.env)
}

/**
 * 启动前的自检，**只打印结果，不打印值**。
 *
 * ⚠️ 密钥绝不进日志（规格 01 §5 + AC51）。
 */
export function describeConfig(c: AppConfig): string[] {
  return [
    `NODE_ENV=${c.nodeEnv}`,
    `PORT=${c.port}`,
    `BUILD_SHA=${c.buildSha}`,
    `SMS_PROVIDER=${c.sms.provider}`,
    `数据库=${c.isProduction ? '托管' : '本地/开发'}`,
    `允许来源=${c.allowedOrigins.length} 个`,
  ]
}
