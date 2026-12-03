<script setup lang="ts">
/**
 * 果树录入。入口在果园页「树与果实」右上角的「建一株」。
 *
 * 「详情描述」（词条）和「健康状态」**已经接通后端**（`scopes.traits` /
 * `reported_health`），填了就真存。
 *
 * ⚠️ 「树龄」**整块去掉了**（原来有个框 + 「还没存」黄标）：
 *    它要换算成 `planted_on`（今年减树龄），而农户说的"8 年"通常是估的，
 *    换算出来的栽种年份会假装精确到年。**填了不存的框比没有更糟**，
 *    所以不留半成品 —— 要的话从「果树详细信息」里填具体种植时间（那个真存）。
 * ⚠️ 「图片上传」整块**删掉了**：后端 `record_media` 的 entity_type 里没有 tree，
 *    链路要动迁移才能通。留一个点了没用的假入口比没有更糟。
 */
import { computed, ref } from 'vue'
import { onLoad } from '@dcloudio/uni-app'

import V2Nav from '@/components/V2Nav.vue'
import { CULTIVARS as CULTIVARS_ALL, CULTIVARS_LOCAL as LOCAL_CULTIVARS } from '@/domain/cultivars'
import { store } from '@/store'
import { saveTree } from '@/store/tree-actions'

/**
 * 品种列表来自 `domain/cultivars.ts`（唯一出处），这里不另抄一份。
 */
// ⚠️ 品种表**搬到 `domain/cultivars.ts` 了**（唯一出处）。
//    原来在这里，而"新建果园"页又抄了一份还抄歪了 —— 见那个文件的注释。
const CULTIVARS = CULTIVARS_ALL
const CULTIVARS_LOCAL = LOCAL_CULTIVARS

/** 原型里的详情词条 */
const TRAITS = ['生长良好', '需施肥', '有病虫害', '待修剪', '果实饱满', '土壤湿润', '需浇水', '叶片发黄']

const HEALTHS = ['健康', '一般', '需关注'] as const

/**
 * **真片区**。
 *
 * ⚠️ `store.blocks` 里可能有一条 `isPlaceholder` 的**合成片区**（园子还没分片区时，
 *    映射层把 plot 冒充成片区，好让"记农事挂园子级"能走通）。
 *    那条**不能拿来建树** —— 它的真实 id 是 plot，后端会拒「tree 的上级必须是 block」，
 *    而这句话是给开发看的术语。所以这里先滤掉：没有真片区就老老实实让人去建。
 */
const realBlocks = computed(() => store.blocks.filter((b) => !b.isPlaceholder))

/** 从果园页带过来的片区。**不传就用当前片区** —— 别让用户再选一次 */
const blockId = ref('')
/**
 * 取什么：路由 query 的 `blockId`（果园页「建一株」按钮带过来），取不到就用 `store.currentBlockId`。
 * 为什么还要筛：带过来的可能是合成占位片区的 id，那种提交必被后端拒，干脆退到第一个真片区。
 */
onLoad((q) => {
  const raw = ((q ?? {}) as Record<string, string>).blockId
  const wanted = raw || store.currentBlockId
  // ⚠️ 带过来的可能是占位片区 id —— 那种要**忽略**，别默认选中一个提交不了的值
  blockId.value = realBlocks.value.some((b) => b.id === wanted) ? wanted : realBlocks.value[0]?.id || ''
})

/** 选中的片区对象。只为编号建议里那句「片区名-年份-序号」取名字；选不到就是 null */
const block = computed(() => realBlocks.value.find((x) => x.id === blockId.value) ?? null)

// 用户手填的编号。提交时 trim 后当 `label` 发给后端，空串不许提交
const code = ref('')
// 必选品种。空串 = 还没选，`canSave` 会拦住
const cultivar = ref('')
// 勾选的详情词条，提交时原样当后端 `traits` 数组发
const picked = ref<string[]>([])
// 健康状态三选一。界面词到这里还是中文，`saveTree` 那一层才映射成后端词表
const health = ref<(typeof HEALTHS)[number]>('健康')

/** 编号建议：园区编号 + 年份 + 序号（原型那行提示里写的） */
const suggested = computed(() => {
  const n = store.trees.filter((t) => t.blockId === blockId.value).length + 1
  const y = new Date().getFullYear()
  return `${block.value?.name ?? '片区'}-${y}-${String(n).padStart(3, '0')}`
})

/**
 * 点一下词条：已选就取消，没选就加上。
 * @param t 词条文字，来自模板 `TRAITS` 循环里的 `t`
 * @returns 无
 * @sideEffect 只改本地 `picked`，提交时才落库
 */
function toggleTrait(t: string) {
  const i = picked.value.indexOf(t)
  if (i >= 0) picked.value.splice(i, 1)
  else picked.value.push(t)
}

/** 能否提交：编号非空 + 品种选了 + 至少有一个真片区。模板拿它置灰按钮，`save()` 拿它拦一次 */
const canSave = computed(() => code.value.trim().length > 0 && !!cultivar.value && realBlocks.value.length > 0)

/** 重置四个输入项。片区选择不动 —— 重新选一遍最烦人 */
function reset() {
  code.value = ''
  cultivar.value = ''
  picked.value = []
  health.value = '健康'
}

/**
 * 保存。
 *
 * ⚠️ **顺序改了**：原来先 `addTree`（改内存）再弹「建好了」、再 `navigateBack()`。
 *    接后端之后那样是错的 —— 请求失败时**界面已经返回上一页了**，
 *    而农户的树根本没建上。他会以为建成了，回头找不到。
 *    现在：**先写后端，成功了才提示、才返回**。
 */
/** 提交中。**防连点** —— 连点两次会建出两株树（后端没有幂等键，两次请求就是两株） */
const saving = ref(false)

/** 去建片区。没有片区时"附加信息"里那个入口用 */
function goGarden(): void {
  uni.navigateTo({ url: '/pages/v2-garden/index' })
}

/**
 * 提交这一株。
 * @returns 无
 * @sideEffect 调 `saveTree`：写后端 → 落 `store.trees` → 设为当前树。
 *   失败只 toast（留在本页改），成功 600ms 后返回果园页；连点由 `saving` 挡。
 */
async function save() {
  if (!canSave.value) {
    uni.showToast({ title: '编号和品种是必填的', icon: 'none' })
    return
  }
  // ⚠️ 编号唯一：**本地也校验一次**（省一次往返、话术更贴上下文），
  //    但真正的唯一性靠后端的索引 —— 并发时上面那句 `some()` 挡不住
  if (store.trees.some((t) => t.blockId === blockId.value && t.label === code.value.trim())) {
    uni.showToast({ title: `这片地已经有一株叫「${code.value.trim()}」`, icon: 'none' })
    return
  }
  saving.value = true
  try {
    const r = await saveTree({
      label: code.value.trim(),
      cultivar: cultivar.value === '' ? null : cultivar.value,
      blockId: blockId.value,
      traits: picked.value,
      health: health.value,
    })
    if (!r.ok) {
      // ⚠️ **失败不返回上一页** —— 让用户能改了再提交，也让他看到失败原因
      uni.showToast({ title: r.message ?? '没建成', icon: 'none' })
      return
    }
    uni.showToast({ title: '建好了', icon: 'none' })
    setTimeout(() => uni.navigateBack(), 600)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <view class="page">
    <V2Nav overlay title="果树录入" />

    <scroll-view class="scroll" scroll-y>
      <view class="body">
        <!-- ① 果树编号 -->
        <view class="card">
          <view class="fh"><text class="h2">果树编号</text><text class="req">*</text></view>
          <input v-model="code" class="input" :placeholder="suggested" placeholder-class="ph" />
          <text class="hint">编号需唯一，建议使用园区编号+年份+序号</text>
        </view>

        <!-- ② 果树品种 -->
        <view class="card">
          <view class="fh"><text class="h2">果树品种</text><text class="req">*</text></view>
          <view class="opts">
            <view hover-class="pressed" v-for="c in CULTIVARS" :key="c" class="opt" :class="{ on: cultivar === c }" @click="cultivar = c">
              <text>{{ c }}</text>
              <!-- 本地品种标一下，免得用户以为这些是一类 -->
              <text v-if="CULTIVARS_LOCAL.includes(c)" class="loc">本地</text>
            </view>
          </view>
        </view>

        <!-- ③ 详情描述（原型有，我们装不下） -->
        <view class="card">
          <view class="fh">
            <text class="h2">详情描述</text>
          </view>
          <text class="hint">已选 {{ picked.length }} 项 · 点一下选/取消</text>
          <view class="opts">
            <view hover-class="pressed" v-for="t in TRAITS" :key="t" class="opt" :class="{ on: picked.includes(t) }" @click="toggleTrait(t)">
              <text>{{ t }}</text>
            </view>
          </view>
        </view>


        <!-- ④ 附加信息 -->
        <view class="card">
          <view class="fh"><text class="h2">附加信息</text></view>

            <text class="fl">挂在哪个片区</text>
            <!-- ⚠️ 2026-10-15 修一个实测断点：**新用户园子里一个片区都没有**。
                 前端映射层会把 plot 合成"默认片区"（记农事挂园子级合法），
                 但**建树挂 plot 后端拒绝**（tree 的上级必须是 block）——
                 实测新用户「建一株」必失败，提示还是后端术语。
                 所以：没片区就**不给提交**，说清楚先去建片区。 -->
            <view v-if="realBlocks.length === 0" class="noblk">
              <text class="noblk-t">这个园子还没有片区。树要挂在片区下（园子 → 片区 → 树），先去新建一个片区。</text>
              <view class="btn btn-s noblk-btn" @click="goGarden">
                <text>去建片区</text>
              </view>
            </view>
            <view v-else class="opts">
              <view hover-class="pressed" v-for="b in realBlocks" :key="b.id" class="opt" :class="{ on: blockId === b.id }" @click="blockId = b.id">
                <text>{{ b.name }}</text>
              </view>
            </view>


          <view class="fh2">
            <text class="fl">健康状态</text>
          </view>
          <view class="opts">
            <view hover-class="pressed" v-for="h in HEALTHS" :key="h" class="opt" :class="{ on: health === h }" @click="health = h">
              <text>{{ h }}</text>
            </view>
          </view>
        </view>

        <text class="foot">建好之后，每次拍的果子会挂到这一株上，农事记录也能记到它头上。</text>
      </view>
    </scroll-view>

    <!-- ⑥ 底部操作栏 -->
    <view class="bar">
      <view class="btn ghost" @click="reset"><text>重置</text></view>
      <!-- ⚠️ `dim` 加上 `saving` —— 提交中按钮要变灰。
           只靠 `save()` 里的 `saving.value` 挡不住 UI：
           用户连点两下，第二下在第一次 await 完成前就进去了（那两句都在同一个 tick）。 -->
      <view class="btn" :class="{ dim: !canSave || saving }" @click="saving ? null : save()">
        <text>{{ saving ? '保存中…' : '提交保存' }}</text>
      </view>
    </view>
  </view>
</template>

<style scoped>
.page {
  height: 100vh;
  display: flex;
  flex-direction: column;
  /* 透明 —— 让全局底图透上来（见 App.vue 的 page::before） */
  background: transparent;
}
.scroll {
  flex: 1;
  overflow: hidden;
}
.body {
    /* ⚠️ 2026-10-14 统一页边距：横向 16、上 8、下 24。
     原来是 0/6/14/18/40 各写各的，切页时第一张卡片的位置会跳。 */
  padding: calc(var(--nav-h) + 8px) 16px 24px;
}
.card {
  background: var(--card);
  border-radius: 16px;
  padding: 16px;
  margin-bottom: 12px;
  box-shadow: var(--shadow-soft);
}
.fh {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-bottom: 10px;
}
.fh2 {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin: 16px 0 8px;
}
.h2 {
  font-size: 17px;
  font-weight: 700;
  color: var(--ink);
}
.req {
  color: var(--cta);
}
.fl {
  font-size: 15px;
  color: var(--ink2);
}
.ph {
  color: var(--faint);
}
.hint {
  display: block;
  font-size: 13px;
  color: var(--muted);
  margin-top: 8px;
}
.opts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.opt {
  padding: 9px 14px;
  border-radius: var(--r-pill);
  background: var(--surface);
  border: 1px solid var(--line);
  color: var(--ink2);
  font-size: 15px;
}
.opt.on {
  background: var(--primary);
  border-color: var(--primary);
  color: #fff;
  font-weight: 600;
}
/* 「本地」标记：本地自己的品种，跟原型的通用品种区分开 */
.loc {
  font-size: 11px;
  margin-left: 5px;
  padding: 1px 5px;
  border-radius: var(--r-pill);
  background: var(--primary-soft);
  color: var(--primary-dark);
}
.opt.on .loc {
  background: rgba(255, 255, 255, 0.25);
  color: #fff;
}
.foot {
  display: block;
  font-size: 13px;
  line-height: 1.6;
  color: var(--muted);
  padding: 4px 2px 0;
}

/* 底部操作栏 */
.bar {
  flex: none;
  display: flex;
  gap: 10px;
  padding: 12px 16px calc(12px + env(safe-area-inset-bottom));
  background: var(--card);
  border-top: 1px solid var(--line);
}
/* 结构（高 54 / 圆角 14 / 字号 18 / 字重 700 / 占满宽）由 App.vue 的全局 .btn 提供。
   2026-10-15 统一：本页原来自己写了 min-height / border-radius / font-size / font-weight / display / align-items / justify-content。
   其中 init/login 的按钮高 47 还低于 docs/前端设计.md §5 的 48dp 最小点击区。
   这里只留本页真正专属的：flex / background / color */
.btn {
  flex: 1;
}
.btn.ghost {
  flex: 0 0 96px;
  background: var(--surface);
  color: var(--ink2);
}
.btn.dim {
  opacity: 0.5;
}
.noblk {
  border: 1px dashed var(--line);
  border-radius: var(--r-btn);
  padding: 14px;
}
.noblk-t {
  font-size: 14px;
  color: var(--ink2);
  line-height: 1.6;
  display: block;
}
.noblk-btn {
  margin-top: 12px;
}
</style>
