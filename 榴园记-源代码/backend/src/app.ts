/**
 * 组装 Fastify 实例。**不监听端口** —— 测试用 `app.inject()` 走同一个实例，
 * 保证测的和跑的是同一条链路（规格 01 §3：`src/app.ts` 可注入依赖，不监听端口）。
 */
import cookie from '@fastify/cookie'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Pool } from 'pg'

import { AuthService } from './modules/auth/service.ts'
import { RefreshService } from './modules/auth/refresh.ts'
import { registerAuthRoutes } from './modules/auth/routes.ts'
import { TokenService } from './modules/auth/token.ts'
import { createSmsProvider, type SmsProvider } from './modules/auth/sms.ts'
import { registerAuthGuard } from './plugins/auth-guard.ts'
import { registerDevInboxRoutes } from './modules/auth/dev-inbox-routes.ts'
import { registerMeRoutes } from './modules/auth/me-routes.ts'
import { DevSmsProvider } from './modules/auth/sms.ts'
import { OperationsService } from './modules/operations/service.ts'
import { ensureFarm } from './modules/farms/provision.ts'
import { registerOperationRoutes } from './modules/operations/routes.ts'
import { registerExtraRoutes } from './modules/routes-ledger.ts'
import { registerSyncRoutes } from './modules/sync/routes.ts'
import { registerMediaRoutes } from './modules/media/routes.ts'
import { registerVisionRoutes } from './modules/vision/routes.ts'
import { VisionService } from './modules/vision/service.ts'
import { registerJobRoutes } from './modules/jobs/routes.ts'
import { JobService } from './modules/jobs/service.ts'
import { Queue } from './queue/index.ts'
import { MediaService } from './modules/media/service.ts'
import { createStorage } from './modules/media/storage.ts'
import { SyncService } from './modules/sync/service.ts'
import { LedgerService } from './modules/ledger/service.ts'
import { HarvestService } from './modules/harvests/service.ts'
import { TasksService } from './modules/tasks/service.ts'
import { ScopeService } from './modules/farms/service.ts'
import { ObservationService } from './modules/observations/service.ts'
import { createDb, EXPECTED_SCHEMA_VERSION, type Db } from './plugins/db.ts'
import { ApiError, registerErrorHandler } from './plugins/errors.ts'
import { AdminService } from './modules/admin/service.ts'
import { AdminTokenService } from './modules/admin/token.ts'
import { registerAdminRoutes } from './modules/admin/routes.ts'
import { ContentService } from './modules/admin/content.ts'
import { AuditService } from './modules/admin/audit.ts'
import { AdminAccountService } from './modules/admin/admins.ts'
import { FarmLedgerService } from './modules/admin/farmers.ts'
import { MarketService } from './modules/admin/market.ts'
import { ObservationService as RegionObservationService } from './modules/admin/observations.ts'
import { SourceService } from './modules/admin/sources.ts'
import { registerBackofficeRoutes } from './modules/admin/backoffice-routes.ts'
import { registerContentRoutes } from './modules/admin/content-routes.ts'
import { registerKbRoutes } from './modules/kb/routes.ts'
import { PublishService } from './modules/admin/publish.ts'
import { registerPublishRoutes } from './modules/admin/publish-routes.ts'
import { registerWeatherRoutes } from './modules/weather/routes.ts'
import { registerRiskRoutes } from './modules/risk/routes.ts'
import { RiskService } from './modules/risk/service.ts'
import type { AppConfig } from './config.ts'
import { isPrivateLanOrigin } from './shared/lan.ts'

export interface AppDeps {
  config: AppConfig
  /** 注入时钟。规格要求时间统一由注入的 Clock 产生，不直接 Date.now() */
  now?: () => number
  /**
   * 注入数据库。**测试可以传 null** 来表示"没有数据库"——
   * 那样 `/health/ready` 必须报 `DB_NOT_WIRED` 而不是假装就绪（AC48）。
   */
  db?: Db | null
  /**
   * 注入池和短信 provider。**测试注入 DevSmsProvider 来读验证码**（规格 01 §4），
   * 不给公网开"查验证码"后门。
   */
  pool?: Pool | null
  sms?: SmsProvider
  /**
   * 队列。**注入而不是在里面建** ——
   *    在 buildApp 里建的话，所有测试（哪怕不碰任务）都要连一次队列，
   *    实测报 `getaddrinfo ENOTFOUND db.invalid`（测试配置的库地址是假的）。
   *    没给就**不注册导出路由**，而不是"注册一堆必然 500 的路由"。
   */
  queue?: Queue | null
}

  /* ⚠️ `isPrivateLanOrigin` 搬到 `shared/lan.ts` 了——
     开发验证码收件箱也要判私有网段，RFC1918 的判定只能有一处。 */


export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config } = deps
  const now = deps.now ?? (() => Date.now())
  // ⚠️ 不传 db 就**不建连**，也不假装有 —— 生产路径会显式传
  const db = deps.db ?? null
  if (db) {
    // 启动时就探一次。连不上直接抛 —— 带一个坏连接池启动，第一个请求才会炸，
    // 那时候错误现场已经丢了
    await db.ping()
  }

  const app = Fastify({
    // ⚠️ 默认请求体 512KiB（规格 01 §5）。sync 单批 2MiB 是那个路由单独放宽，
    //    不是全局放开 —— 全局放开等于给所有接口开了大 body。
    bodyLimit: 512 * 1024,

    /**
     * ⚠️ Ajv 配置是**安全设置**不是调优：Fastify 默认会静默删掉 Schema 之外的字段
     *    然后放行（塞 `role:"admin"` 会返回 200 而不是拒绝）。
     *    静默丢弃比报错危险 —— 将来某个中间件真读了这个字段就是提权入口。
     *    `allErrors: true` 是让 fieldErrors 一次报全。
     */
    ajv: {
      customOptions: {
        removeAdditional: false,
        allErrors: true,
        coerceTypes: false,
        useDefaults: false,
      },
    },
    // requestId 进日志，出故障能追（AC47 要查这个）
    genReqId: () => crypto.randomUUID(),
    logger: {
      // ⚠️ test 模式**关日志**（level:'silent'）—— 集成测试会故意打 429/500 分支，
      //    日志刷屏会把真正的失败信息淹掉。开发/生产不受影响。
      // ⚠️ test 模式用 'error' 不是 'silent' —— silent 会把**错误日志也吞掉**，
      //    500 就只剩一句服务端出错了，查不出原因（实测踩到）。
      level: config.nodeEnv === 'test' ? 'error' : config.isProduction ? 'info' : 'debug',
      // ⚠️ **日志不许出现 token/验证码/手机号全文/照片 URL/备注正文**（规格 01 §5、AC51）。
      //    这里用 redact 兜一层；业务代码也不许主动塞这些字段。
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers["idempotency-key"]',
          'req.body.phone',
          'req.body.code',
          'req.body.refreshToken',
        ],
        censor: '[已隐去]',
      },
    },
  })

  /* ── 安全插件 ──
     ⚠️ 顺序有意义：helmet/cors 要在路由之前注册，不然先注册的路由拿不到这些 hook。 */
  await app.register(helmet, {
    // ⚠️ 这是 **API 站点**，不是页面站点。CSP 设成最严：什么都不许加载。
    //    真要有 H5 页面在同域，那是 Caddy 的事，不是 API 的。
    contentSecurityPolicy: {
      directives: { 'default-src': ["'none'"], 'frame-ancestors': ["'none'"] },
    },
  })

  await app.register(cookie, { hook: 'onRequest' })

  /**
   * ⚠️ `application/octet-stream` 默认被 Fastify 拒（415），而媒体直传要的
   *    就是原始图片字节，不是 multipart 也不是 JSON。
   * ⚠️ 这里**不校验大小** —— 由路由的 `bodyLimit` 和媒体表的 CHECK 管，
   *    再写一遍就是第二处出处。
   */
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body)
  })

  await app.register(cors, {
    // ⚠️ **严格白名单，绝不 `*`**（规格 01 §5：不能拿 CORS 代替鉴权）。
    //    origin 为 undefined（同源/非浏览器）时也拒绝 —— 浏览器跨域一定带 Origin。
    origin(origin, cb) {
      if (origin === undefined) return cb(null, false)
      if (config.allowedOrigins.includes(origin)) return cb(null, true)
      /**
       * ⚠️ 现场演示放行局域网私有网段来源：现场 IP 每次都不同，逐个写进
       *    `ALLOWED_ORIGINS` 的话换个网就要改配置重启。
       * ⚠️ 只放行 RFC1918 和回环，**不等于 `*`**（公网域名依然进不来），
       *    且 config 已挡住 `production + DEMO_LAN=1`。
       */
      if (config.demoLan && isPrivateLanOrigin(origin)) return cb(null, true)
      // ⚠️ **话术要说清是"来源"被拒**。默认的 FORBIDDEN 话术是"换个账号或联系管理员"，
      //    跟浏览器跨域被拒的场景对不上 —— 农户看到会一头雾水。
      cb(
        new ApiError('FORBIDDEN', {
          message: '这个来源不允许访问',
          hint: '如果你的页面是正常部署的，把这个域名加进 ALLOWED_ORIGINS',
        }),
        false
      )
    },
    credentials: true, // refresh cookie 要走，必须是 true；配合精确白名单才安全
    maxAge: 600,
    /**
     * ⚠️ 必须显式列全允许的方法：这个版本的 `@fastify/cors` 默认只给
     *    `GET,HEAD,POST`，预检里没有 PUT 时**浏览器直接拦下不发** ——
     *    后端日志里只有 OPTIONS、看起来像"路由没注册"。
     * ⚠️ 这个后端全靠 PUT/DELETE，漏一个就是"那个功能点了没反应"。
     */
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  })

  await app.register(rateLimit, {
    // ⚠️ 规格 01 §4：默认每 session 每分钟 120 次、突发 30。
    //    真按 session 限流要等 auth 接上（M0 后续）；现在先按 IP，
    //    并且**明确记下这是临时口径**，不是完成态。
    /**
     * ⚠️ 120 次/分钟按 IP 算，在**真机上不够用**：果园页一屏 33 张缩略图，
     *    每张要「签名 URL + 取图」两次请求 —— 一进页面就 60+ 次，
     *    再叠加观测/知识库/媒体，分分钟 429（实测在模拟器上就复现了：
     *    媒体签名接口与 `/me` 成片 429，界面表现成"登录没反应"）。
     *    这里放到 300，并把**读图的签名路径**排除在限流外：
     *    那条路是只读的、且授权本身就是签名，不构成刷接口的入口。
     */
    max: 300,
    timeWindow: '1 minute',
    allowList: (req) =>
      req.url.startsWith('/health') || /\/media\/[^/]+\/signed/.test(req.url),
    // ⚠️ 429 必须带 Retry-After（规格 03 §1 表格明写）。
    //    这里**不配** addHeadersOnExceeding —— 实测该插件在 429 上默认就带，
    //    而那个选项的形状跟我想的不一样（TS 报错）。靠实测确认，不靠猜。
    // ⚠️ 这个 builder 的返回值是**抛出的错的属性**，不是最终响应体 ——
    //    最终响应体由 plugins/errors.ts 统一生成（保证信封一致）。
    //    这里给 statusCode，让错误处理器能认出是 429 而不是 500。
    errorResponseBuilder: () => {
      const e = new Error('rate limited') as Error & { statusCode: number }
      e.statusCode = 429
      return e
    },
  })

  await registerErrorHandler(app)

  /* ── 认证路由。⚠️ 没有 pool 就**不注册** —— 不挂一堆必然 500 的空路由 ── */
  const pool = deps.pool ?? null
  if (pool) {
    const sms = deps.sms ?? createSmsProvider(config.sms.provider, config.sms.credentials)
    const tokens = new TokenService(config)
    // ⚠️ 启动期就验密钥 —— 坏密钥不许等到第一个请求才炸
    await tokens.checkKeys()
    const auth = new AuthService({ pool, config, sms, tokens, now })
    const refreshSvc = new RefreshService({ pool, config, tokens, now })
    /**
     * ⚠️ 必须挂在 `registerAuthRoutes` **之前**：挂晚了的话
     *    `preHandler: app.requireAuth` 拿到的是 `undefined` —— 路由照样注册但
     *    **没有鉴权**，进到处理函数才炸成 500，而真实原因完全看不出来。
     * ⚠️ `app.decorate` 是运行期挂的，TS 检查不出来（类型来自声明合并），
     *    只能靠**注册顺序**保证。
     */
    await registerAuthGuard(app, { tokens, refresh: refreshSvc })

    /**
     * 后台管理接口。**要 pool** —— 它每次都要查库确认"这个人现在还是不是管理员"。
     *
     * ⚠️ 整个 `/api/v1/admin/*` 都挂 `requireAdmin`，而它用的是**管理员那对
     *    `iss`/`aud`**（基值加 `:admin` 后缀）—— 所以农户 token 在这里会因
     *    `iss` 不匹配被拒。**这是安全属性，有自动化测试**
     *    （`admin-auth.test.ts`：拿真农户 token 打管理接口必须 401）。
     * ⚠️ 管理员账号只能用 CLI 建（`scripts/admin-add.ts`），**没有 HTTP 建号接口** ——
     *    HTTP 能建的话，任何拿到管理员 token 的人都能再开一个，权限没法回收。
     */
    const adminTokens = new AdminTokenService(config)
    /** ⚠️ 只建一个：审计服务没状态，但"谁在用哪个实例"不该有第二种说法 */
    const audit = new AuditService()
    await registerAdminRoutes(app, {
      service: new AdminService({ pool }),
      tokens: adminTokens,
      audit,
      pool,
    })

    /**
     * 内容管理接口。⚠️ 跟上面共用**同一个** `requireAdmin` 语义 ——
     *    两边各建一个 `AdminTokenService` 的话，万一有人改了一处 iss/aud，
     *    就会出现"登录能过、内容接口 401"这种极难查的不一致。
     */
    await registerContentRoutes(app, {
      service: new AdminService({ pool }),
      tokens: adminTokens,
      content: new ContentService(pool),
      audit,
      pool,
    })

    /**
     * 发布（排任务 / 看记录）。
     *
     * ⚠️ 这里**只入队、不签名** —— 私钥只在 worker 进程里
     *    （见 `modules/admin/publish.ts` 文件头与
     *    docs/backend-v1/01-architecture.md："KB 签名由受控发布任务取密钥"）。
     * ⚠️ 队列由外部注入（`main.ts` 建）。没有队列时路由照样注册，
     *    但 `POST /publish` 会明确回 503 —— **不许返回"已排队"却没人在取**。
     */
    const publish = new PublishService(pool)
    await registerPublishRoutes(app, {
      service: new AdminService({ pool }),
      tokens: adminTokens,
      publish,
      queue: deps.queue ?? null,
      audit,
      pool,
    })

    /**
     * 其余几张表：操作日志 / 来源库 / 行情 / 区域观测 / 管理员 / 台账。
     * ⚠️ 共用上面那个 `adminTokens` 跟 `audit` —— 各建一份的话，
     *    改了一处 iss/aud 或审计实例就会"有的接口记了、有的没记"。
     */
    await registerBackofficeRoutes(app, {
      service: new AdminService({ pool }),
      tokens: adminTokens,
      audit,
      sources: new SourceService(pool),
      market: new MarketService(pool),
      observations: new RegionObservationService(pool),
      admins: new AdminAccountService(pool),
      ledger: new FarmLedgerService(pool),
      publish,
      pool,
    })

    await registerAuthRoutes(app, {
      auth,
      refresh: refreshSvc,
      config,
      // ⚠️ 开园。登录成功时幂等调用 —— 新用户第一次登录就有自己的园子
      ensureFarm: (userId: string) => ensureFarm({ pool }, userId),
    })

    /* ⚠️ **开发专用**的验证码出口。生产不注册。
       开关在 config 里（`DEV_OTP_INBOX=1` + NODE_ENV=development 两层）。 */
    if (config.devOtpInbox && sms instanceof DevSmsProvider) {
      await registerDevInboxRoutes(app, {
        sms,
        nodeEnv: config.nodeEnv,
        // ⚠️ 现场演示时放行局域网读验证码（手机连局域网、短信不真发）
        demoLan: config.demoLan,
      })
      // ⚠️ **启动时打一行警告** —— 让人知道这个口子开着，别以为它是生产的一部分
      app.log.warn('⚠️ 开发验证码出口已开启：GET /api/v1/dev/otp-inbox?phone=…（**生产不会注册**）')
    }

    /* ── 农事路由 ── */
    const operations = new OperationsService({ pool })
    const farmOf = async (userId: string) => {
      const r = await pool.query<{ id: string }>(
        // ⚠️ **排除已归档的园子**（014 迁移把重复的标记成了归档）。
        //    不排除的话会写进一个已经作废的园子
        'SELECT id FROM farms WHERE owner_user_id = $1 AND archived = false ORDER BY created_at LIMIT 1',
        [userId]
      )
      return r.rows[0]?.id ?? null
    }

    /**
     * ⚠️ `/me`：刷新页面后前端靠它拿回 farmId。
     *    refresh 只换 token，响应里**没有 farmId** ——
     *    没有它前端知道"登录有效"却不知道该读哪个园子。
     *    ⚠️ 定义在 `farmOf` **之后** —— 挪前面会报 TS2448（用了还没声明的变量）。
     */
    // ⚠️ 天气**无鉴权**（公开数据），也不写 change_log —— 它不落库
  await registerWeatherRoutes(app)

  /* ── 天气风险（后端算）──
     ⚠️ 规则本体在 `@shiliu/contracts` 的 `risk.ts`（与端上同一份），
        这里只负责取天气 + 组装输入，**不重新实现判定**。 */
  await registerRiskRoutes(app, { risk: new RiskService() })

  /**
   * 知识库更新包。**也无鉴权** —— 它是已签名的公开内容包，
   * 而且前端在**登录之前**就会拉（冷启动恢复会话的同时）。
   * ⚠️ 它原来在**老的 `server/` 原型**上（8787 端口），新后端里一直没有 ——
   *    所以前端那条热更新路径一直是断的，后台发布了也送不到手机。
   */
  await registerKbRoutes(app, { publish: new PublishService(pool) })


  await registerMeRoutes(app, {
      farmOf,
      profileOf: async (userId: string) => {
        const r = await pool.query<{ nickname: string | null; avatar_media_id: string | null }>(
          'SELECT nickname, avatar_media_id FROM users WHERE id = $1',
          [userId]
        )
        const row = r.rows[0]
        // ⚠️ 缺就是 null，不编
        return {
          nickname: row?.nickname ?? null,
          avatarMediaId: row?.avatar_media_id ?? null,
        }
      },
      setNicknameOf: async (userId: string, nickname: string | null) => {
        const r = await pool.query<{ nickname: string | null }>(
          'UPDATE users SET nickname = $2 WHERE id = $1 RETURNING nickname',
          [userId, nickname]
        )
        return r.rows[0]?.nickname ?? null
      },
      /**
       * ⚠️ **头像的 media 必须属于这个账号自己的 farm**。
       *    不查的话，拿到任何 media id 都能绑 —— 就能把自己的头像
       *    指到别人的照片上（IDOR）。
       *    ⚠️ 还要求 state='ready'：awaiting_upload 的没有可展示的图。
       */
      setAvatarOf: async (userId: string, mediaId: string) => {
        const farmId = await farmOf(userId)
        if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
        const r = await pool.query<{ id: string }>(
          `SELECT m.id FROM media m
           WHERE m.id = $1 AND m.farm_id = $2 AND m.state = 'ready'`,
          [mediaId, farmId]
        )
        if (r.rows.length === 0) {
          throw new ApiError('NOT_FOUND', { message: '找不到这张图片，或它还没上传完' })
        }
        await pool.query('UPDATE users SET avatar_media_id = $2 WHERE id = $1', [userId, mediaId])
        return mediaId
      },
      hasPasswordOf: async (userId: string) => {
        const r = await pool.query<{ has: boolean }>(
          'SELECT (password_hash IS NOT NULL) AS has FROM users WHERE id = $1',
          [userId]
        )
        return r.rows[0]?.has ?? false
      },
    })
    await registerExtraRoutes(app, {
      pool,
      ledger: new LedgerService({ pool }),
      harvests: new HarvestService({ pool }),
      tasks: new TasksService({ pool }),
      scopes: new ScopeService({ pool }),
      observations: new ObservationService({ pool }),
      farmOf,
    })
    await registerSyncRoutes(app, {
      sync: new SyncService({ pool, cursorKey: config.cursorHmacKey }),
      farmOf,
    })

    /* ── 媒体 ──
       ⚠️ 存储驱动由配置决定。生产选 s3 但缺凭证时 `createStorage` **会抛** ——
          服务直接起不来，而不是悄悄把照片写到容器磁盘。 */
    // ⚠️ 生产 + local-fs 的检查在 **config.ts** 里（配置校验该管的就在配置里管完）
    const storage = createStorage({
      driver: config.mediaStorageDriver,
      ...(config.mediaLocalRoot !== null ? { localRoot: config.mediaLocalRoot } : {}),
      s3: config.s3,
    })
    const media = new MediaService({ pool, storage })
    await registerMediaRoutes(app, { media, storage, farmOf, mediaUrlKey: config.mediaUrlKey })

    /* ── 识别（服务端推理）──
       ⚠️ 模型在服务端跑（不是端上）。缺模型时**服务要能起来**，
          只是这个接口如实报 `ready:false` —— 否则少拷一个 16MB 的文件就整站起不来。
       ⚠️ 照片按 mediaId 从存储读，不重新收一份。
          `processed_object_key` 是剥过 EXIF 的那份，识别用它对得上农户看到的图。 */
    await registerVisionRoutes(app, {
      vision: new VisionService({
        readImage: async (farmId, mediaId) => {
          const key = await media.processedKeyOf(farmId, mediaId)
          if (key === null) throw new Error('找不到这张照片的处理后文件')
          return await storage.get(key)
        },
      }),
      farmOf,
    })

    /* ── 导出任务 ──
       ⚠️ API 侧只需要**入队**，真正的生成在 worker 里。
          API 进程**不注册处理器** —— 否则 worker 挂了 API 还在默默干活，
          扩容时两个进程抢同一批任务。
       ⚠️ 队列**由外部注入**（`main.ts` 建），没注入就不注册路由。 */
    const queue = deps.queue ?? null
    if (queue) {
      await registerJobRoutes(app, { jobs: new JobService({ pool, storage, queue, tokens }), farmOf })
    }
    await registerOperationRoutes(app, {
      operations,
      // ⚠️ 一个用户可拥有多园，v1 先取第一个（规格：首版按"一位农户多个果园"设计，
      //    但多园切换的 UI/接口在 M3 才接）
      farmOf,
    })
  }

  /* ── 健康检查 ──
     ⚠️ `live` 和 `ready` **必须分开**（规格 01 §6）：
        live  只表示"进程活着" —— 数据库挂了也不该让编排系统重启进程，
              重启解决不了数据库问题，只会把在途请求全打断。
        ready 检查数据库和 schema 版本 —— 不 ready 就不能接流量。
     ⚠️ 现在 ready 只报"数据库未接入"，**不返回 200 冒充就绪**。 */
  app.get('/health/live', async () => ({ ok: true, buildSha: config.buildSha }))

  /**
   * ⚠️ 几种失败要**分开报**（处理方式不同）：`DB_NOT_WIRED`（部署配置）、
   *    `DB_UNREACHABLE`（数据库挂了）、`SCHEMA_MISSING`（没跑迁移）、
   *    `SCHEMA_BEHIND`（版本落后）、`SCHEMA_AHEAD`（回滚了代码没回滚库，同样危险）。
   */
  app.get('/health/ready', async (_req, reply) => {
    const checkedAt = new Date(now()).toISOString()
    const fail = (reason: string, detail: string) =>
      reply.code(503).send({ ok: false, buildSha: config.buildSha, reason, detail, checkedAt })

    if (!db) return fail('DB_NOT_WIRED', '这个进程没有注入数据库连接')

    try {
      await db.ping()
    } catch (e) {
      return fail('DB_UNREACHABLE', e instanceof Error ? e.message : String(e))
    }

    const v = await db.schemaVersion()
    if (v === null) return fail('SCHEMA_MISSING', '连上了，但 schema_migrations 是空的 —— 先跑 npm run db:migrate')
    if (v < EXPECTED_SCHEMA_VERSION) {
      return fail('SCHEMA_BEHIND', `数据库迁移到 ${v}，代码要 ${EXPECTED_SCHEMA_VERSION} —— 先跑迁移`)
    }
    if (v > EXPECTED_SCHEMA_VERSION) {
      return fail('SCHEMA_AHEAD', `数据库迁移到 ${v}，代码只认 ${EXPECTED_SCHEMA_VERSION} —— 代码比库旧，先发新代码`)
    }

    return reply.code(200).send({
      ok: true,
      buildSha: config.buildSha,
      schemaVersion: v,
      checkedAt,
    })
  })

  return app
}
