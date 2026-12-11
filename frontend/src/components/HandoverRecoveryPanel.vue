<template>
  <section
    class="ledger-recovery"
    data-testid="handover-recovery"
    :data-migrated="String(ledgerState.migratedFromLegacy)"
    :data-ready="String(ledgerState.ready)"
  >
    <!-- 迁移状态条：说明旧台账已迁入独立登记版本台账（聚焦恢复时收敛为细条） -->
    <div
      class="migrate-banner"
      :class="{ 'is-compact': selectedId !== null }"
      data-testid="ledger-migration-banner"
    >
      <div class="migrate-banner__icon" aria-hidden="true">账</div>
      <div class="migrate-banner__text">
        <strong>独立登记版本台账已启用</strong>
        <p>
          旧版台账数据已按登记逐条迁移到版本台账：每条交接拥有独立版本号与版本链，
          旧台账里的<span class="hl">未签收交接</span>与<span class="hl">已确认接收</span>均按原状态、原经办人保留。
          <template v-if="ledgerState.migratedAt">迁移时间 {{ formatTime(ledgerState.migratedAt) }}。</template>
        </p>
      </div>
      <div class="migrate-banner__counts" data-testid="migration-counts">
        <span class="count-pill">旧待办 {{ ledgerState.todos.length }}</span>
        <span class="count-pill">历史接收 {{ confirmedCount }}</span>
      </div>
    </div>

    <!-- 未选中具体旧待办：列出可恢复的旧待办，供「选中后恢复」 -->
    <div v-if="!selectedId" class="legacy-todo-list" data-testid="legacy-todo-list">
      <article
        v-for="todo in ledgerState.todos"
        :key="todo.ledgerId"
        class="legacy-todo-card"
        :data-testid="`legacy-todo-card-${todo.id}`"
        :data-id="todo.id"
        :data-segment="todo.segment"
        :data-out="todo.out"
        :data-receiver="todo.receiver"
        :data-status="todo.status"
        role="button"
        tabindex="0"
        @click="choose(todo.id)"
        @keydown.enter="choose(todo.id)"
      >
        <div class="legacy-todo-card__body">
          <div class="legacy-todo-card__title">
            <span class="status-chip" :data-status="todo.status">{{ todo.status }}</span>
            <strong class="seg-name">{{ todo.segment || '未填区段' }}</strong>
            <span v-if="todo.origin === 'legacy'" class="origin-tag">旧台账</span>
          </div>
          <p class="legacy-todo-card__people">
            交出 <b>{{ todo.out || '—' }}</b>
            <span class="arrow" aria-hidden="true">→</span>
            接手 <b>{{ todo.receiver || '—' }}</b>
          </p>
          <p class="legacy-todo-card__meta">
            登记编号 {{ todo.regNo || todo.id }} ｜ 独立版本 V{{ todo.version }}
          </p>
        </div>
        <button
          class="btn primary restore-btn"
          type="button"
          :data-testid="`restore-legacy-handover-${todo.id}`"
          @click="choose(todo.id)"
        >
          恢复办理
        </button>
      </article>

      <p v-if="ledgerState.ready && ledgerState.todos.length === 0" class="todo-empty" data-testid="legacy-todo-empty">
        当前没有待恢复的未签收交接。历史已确认的接收记录仍保存在下方台账中，可按「接手人员」检索核对。
      </p>
    </div>

    <!-- 选中旧待办后的聚焦恢复面：先核对关键原待办并把确认动作放在首屏上部 -->
    <div v-else-if="selectedEntry" class="recovery-focus" data-testid="recovery-focus" :data-id="selectedEntry.id">
      <button class="link back-link" type="button" data-testid="recovery-back" @click="clearSelection">
        ← 返回旧待办列表
      </button>

      <h3 class="recovery-title">恢复旧待办 · 核对实际签收</h3>

      <div class="recovery-identity" data-testid="recovery-identity">
        <span class="identity-chip"><em>区段</em><b>{{ selectedEntry['交接区段'] || '—' }}</b></span>
        <span class="identity-chip"><em>交出</em><b>{{ selectedEntry['交出人员'] || '—' }}</b></span>
        <span class="identity-arrow" aria-hidden="true">→</span>
        <span class="identity-chip identity-chip--receiver"><em>接手</em><b>{{ selectedEntry['接手人员'] || '—' }}</b></span>
        <span class="identity-chip"><em>登记编号</em><b>{{ selectedEntry['登记编号'] || selectedEntry.id }}</b></span>
        <span class="identity-chip"><em>版本</em><b>V{{ selectedEntry.version }}</b></span>
      </div>

      <div class="recovery-actions">
        <button
          class="btn primary recovery-confirm"
          type="button"
          data-testid="recovery-confirm-handover"
          :disabled="busy"
          @click="confirmSignoff"
        >
          {{ busy ? '签收写入中…' : '确认交接' }}
        </button>
        <span v-if="selectedEntry.status === '已确认'" class="already-signed" data-testid="recovery-already-signed">
          该待办已完成签收（V{{ selectedEntry.version }}）
        </span>
      </div>

      <p
        v-if="feedback"
        class="recovery-feedback"
        :class="feedback.ok ? 'is-ok' : 'is-error'"
        role="status"
        data-testid="recovery-feedback"
      >
        {{ feedback.message }}
      </p>

      <details class="recovery-details" data-testid="recovery-details">
        <summary>核对原台账全部字段与签收信息</summary>
        <dl class="recovery-fields" data-testid="recovery-fields">
          <div v-for="field in detailFields" :key="field" class="recovery-field">
            <dt>{{ field }}</dt>
            <dd :data-field="field">{{ selectedEntry[field] ?? '—' }}</dd>
          </div>
        </dl>
        <div class="recovery-signoff" data-testid="recovery-signoff-hint">
          <span class="signoff-dot" aria-hidden="true">●</span>
          实际签收人核对：<b>{{ selectedEntry['接手人员'] || '—' }}</b>
          <template v-if="selectedEntry.signoff">
            ｜ 已签收于 {{ formatTime(selectedEntry.signoff.at) }}（{{ signoffSourceText(selectedEntry.signoff.source) }}）
          </template>
        </div>
      </details>
    </div>

    <div v-else class="recovery-focus recovery-missing" data-testid="recovery-missing">
      <p>未找到编号为 {{ selectedId }} 的旧待办，可能已被迁移流程合并。</p>
      <button class="btn" type="button" @click="clearSelection">返回旧待办列表</button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'

import { runAction, type ActionOutcome } from '@/api/local-service'
import { ledgerState } from '@/data/ledger-state'
import { reconcileLegacyStore } from '@/data/ledger-store'
import { HANDOVER_MODULE } from '@/data/ledger-core'

const props = defineProps<{ selectedId: number | null }>()
const emit = defineEmits<{
  (event: 'update:selectedId', value: number | null): void
  (event: 'changed'): void
}>()

const detailFields = ['交出人员', '接手人员', '交接区段', '登记编号', '负责人', '生效版本', '附注']
const busy = ref(false)
const feedback = ref<ActionOutcome | null>(null)

const confirmedCount = computed(
  () => ledgerState.handoverEntries.filter((entry) => entry.status === '已确认').length,
)

const selectedEntry = computed(() =>
  ledgerState.handoverEntries.find((entry) => Number(entry.id) === Number(props.selectedId)) ?? null,
)

function formatTime(iso: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function signoffSourceText(source: string): string {
  if (source === 'migration') return '迁移时已确认的历史接收'
  if (source === 'legacy-ledger') return '旧页面台账确认'
  return '新版工作台确认'
}

function choose(id: number): void {
  feedback.value = null
  emit('update:selectedId', id)
}

function clearSelection(): void {
  feedback.value = null
  emit('update:selectedId', null)
}

async function confirmSignoff(): Promise<void> {
  if (props.selectedId === null || busy.value) return
  busy.value = true
  feedback.value = null
  try {
    // runAction 内部会先对账旧台账，再做幂等流转与巡线安排同步。
    const result = await runAction(HANDOVER_MODULE, props.selectedId, '确认交接')
    feedback.value = result
    await reconcileLegacyStore().catch(() => undefined)
    emit('changed')
  } catch (error) {
    feedback.value = {
      ok: false,
      message: error instanceof Error ? error.message : '确认交接失败，请重试',
    }
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  // 进入交接页时先合并一次旧台账写入，恢复中心展示的就是实际办到的步骤。
  void reconcileLegacyStore().catch(() => undefined)
})
</script>

<style scoped>
.ledger-recovery {
  margin: 4px 0 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.migrate-banner {
  display: flex;
  align-items: center;
  gap: 14px;
  background: linear-gradient(180deg, #eef6f1, #e7f1ea);
  border: 1px solid #b9d4c4;
  border-left: 5px solid #175849;
  border-radius: 12px;
  padding: 14px 16px;
}
.migrate-banner__icon {
  flex: 0 0 auto;
  width: 40px;
  height: 40px;
  border-radius: 10px;
  background: #175849;
  color: #fff;
  display: grid;
  place-items: center;
  font-size: 18px;
  font-weight: 700;
}
.migrate-banner__text { flex: 1 1 auto; min-width: 0; }
.migrate-banner__text strong { font-size: 15px; color: #163e32; }
.migrate-banner__text p { margin: 4px 0 0; font-size: 12.5px; line-height: 1.6; color: #41584e; }
.migrate-banner .hl { color: #175849; font-weight: 700; }
.migrate-banner__counts { display: flex; flex-direction: column; gap: 6px; align-items: flex-end; flex: 0 0 auto; }
.migrate-banner.is-compact { padding: 9px 14px; gap: 10px; }
.migrate-banner.is-compact .migrate-banner__icon { width: 30px; height: 30px; border-radius: 8px; font-size: 15px; }
.migrate-banner.is-compact .migrate-banner__text p,
.migrate-banner.is-compact .migrate-banner__counts { display: none; }
.migrate-banner.is-compact .migrate-banner__text strong { font-size: 14px; }
.count-pill {
  background: #fff;
  border: 1px solid #b9d4c4;
  color: #175849;
  border-radius: 999px;
  padding: 3px 12px;
  font-size: 12px;
  white-space: nowrap;
}
.legacy-todo-list { display: flex; flex-direction: column; gap: 10px; }
.legacy-todo-card {
  display: flex;
  align-items: center;
  gap: 12px;
  background: #fff;
  border: 1px solid var(--border, #cfdbd5);
  border-radius: 12px;
  padding: 12px 14px;
  box-shadow: 0 1px 2px rgb(23 60 50 / 0.04);
  cursor: pointer;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.legacy-todo-card:hover,
.legacy-todo-card:focus-visible {
  border-color: #175849;
  box-shadow: 0 6px 18px rgb(23 60 50 / 0.1);
  outline: none;
}
.legacy-todo-card__body { flex: 1 1 auto; min-width: 0; }
.legacy-todo-card__title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.seg-name { font-size: 16px; color: #192e27; }
.status-chip {
  font-size: 12px;
  border-radius: 999px;
  padding: 2px 10px;
  background: #fdf3e2;
  color: #9a6200;
  border: 1px solid #ecd2a3;
}
.status-chip[data-status='已确认'] { background: #e4f4ea; color: #175849; border-color: #b9d4c4; }
.status-chip[data-status='草稿'] { background: #eef2f7; color: #50665e; border-color: #cfdbd5; }
.status-chip[data-status='已撤回'] { background: #fdecec; color: #b42318; border-color: #f0c4c0; }
.origin-tag {
  font-size: 11px;
  color: #7a4b12;
  background: #f6e7cf;
  border-radius: 4px;
  padding: 1px 7px;
}
.legacy-todo-card__people { margin: 6px 0 2px; font-size: 13px; color: #344e40; }
.legacy-todo-card__people b { color: #192e27; }
.legacy-todo-card__people .arrow { margin: 0 6px; color: #708c70; }
.legacy-todo-card__meta { margin: 0; font-size: 12px; color: #50665e; }
.restore-btn { flex: 0 0 auto; min-height: 44px; padding: 8px 18px; font-size: 14px; }
.todo-empty {
  margin: 0;
  padding: 16px;
  background: #fff;
  border: 1px dashed var(--border, #cfdbd5);
  border-radius: 12px;
  color: var(--muted, #50665e);
  font-size: 13px;
  text-align: center;
}
.recovery-focus {
  background: #fff;
  border: 1px solid #b9d4c4;
  border-radius: 14px;
  padding: 12px 16px 14px;
  box-shadow: 0 10px 30px rgb(23 60 50 / 0.08);
}
.back-link { font-size: 13px; margin-bottom: 2px; min-height: 26px !important; padding: 0; }
.recovery-title { margin: 0 0 8px; font-size: 18px; color: #163e32; letter-spacing: -0.01em; line-height: 1.3; }
.recovery-identity {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  margin: 0 0 12px;
}
.identity-chip {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  background: #f2f7f4;
  border: 1px solid #d8e6dd;
  border-radius: 8px;
  padding: 4px 9px;
  font-size: 12.5px;
  line-height: 1.4;
  max-width: 100%;
}
.identity-chip em { font-style: normal; color: #50665e; font-size: 11.5px; flex: 0 0 auto; }
.identity-chip b { color: #192e27; font-weight: 700; word-break: break-all; }
.identity-chip--receiver { background: #e4f4ea; border-color: #b9d4c4; }
.identity-arrow { color: #708c70; font-weight: 700; }
.recovery-actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 4px; }
.recovery-confirm { min-height: 46px; padding: 9px 26px; font-size: 16px; border-radius: 9px; }
.already-signed { font-size: 13px; color: #175849; font-weight: 700; }
.recovery-details { margin-top: 10px; border-top: 1px dashed #cfdbd5; padding-top: 8px; }
.recovery-details > summary {
  cursor: pointer;
  font-size: 12.5px;
  color: #175849;
  font-weight: 700;
  padding: 4px 0;
  user-select: none;
}
.recovery-fields {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 12px;
  margin: 10px 0 12px;
}
.recovery-field {
  background: #f6f9f7;
  border: 1px solid #dde8e1;
  border-radius: 8px;
  padding: 7px 10px;
  min-width: 0;
}
.recovery-field dt { font-size: 11.5px; color: #50665e; margin-bottom: 2px; }
.recovery-field dd {
  margin: 0;
  font-size: 13px;
  color: #192e27;
  word-break: break-all;
  white-space: pre-wrap;
  line-height: 1.45;
}
.recovery-signoff {
  font-size: 13px;
  color: #344e40;
  background: #eef6f1;
  border-radius: 8px;
  padding: 9px 12px;
  margin-bottom: 4px;
  line-height: 1.6;
}
.signoff-dot { color: #175849; margin-right: 4px; }
.recovery-feedback {
  margin: 10px 0 0;
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 13px;
  line-height: 1.6;
}
.recovery-feedback.is-ok { background: #e4f4ea; color: #163e32; border: 1px solid #b9d4c4; }
.recovery-feedback.is-error { background: #fdecec; color: #b42318; border: 1px solid #f0c4c0; }
.recovery-missing { text-align: center; color: #50665e; }
@media (max-width: 720px) {
  .migrate-banner { flex-wrap: wrap; padding: 12px; gap: 10px; }
  .migrate-banner__counts { flex-direction: row; align-items: center; width: 100%; }
  .legacy-todo-card { flex-direction: column; align-items: stretch; }
  .restore-btn { width: 100%; }
  .recovery-focus { padding: 12px; }
  .recovery-confirm { flex: 1 1 auto; width: 100%; }
  .identity-chip { padding: 3px 8px; }
}
</style>
