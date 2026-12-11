import { reactive } from 'vue'

import { HANDOVER_MODULE, type LedgerDocument, type LedgerEntry } from './ledger-core'

/** 恢复中心里的一条旧待办视图模型。 */
export interface HandoverTodo {
  id: number
  ledgerId: string
  regNo: string
  segment: string
  out: string
  receiver: string
  owner: string
  status: string
  version: number
  origin: 'seed' | 'legacy' | 'ui'
  abnormal: boolean
}

export interface LedgerUiState {
  /** 首次引导（迁移/播种）是否完成。 */
  ready: boolean
  /** 当前台账是否来自旧版浏览器数据迁移。 */
  migratedFromLegacy: boolean
  legacyPresent: boolean
  migratedAt: string
  ledgerKey: string
  legacyKey: string
  totalEntries: number
  /** 各模块迁入行数。 */
  counts: Record<string, number>
  /** 交接模块全量登记（含历史已确认接收人，供检索与恢复面板核对）。 */
  handoverEntries: LedgerEntry[]
  /** 仍未签收的交接待办（恢复入口）。 */
  todos: HandoverTodo[]
  /** 最近一次对账/写入的提示。 */
  notice: string
  /** 最近一次对账恢复的签收笔数（用于并发去重后的结果展示）。 */
  lastRecoveredSignoffs: number
}

export const ledgerState = reactive<LedgerUiState>({
  ready: false,
  migratedFromLegacy: false,
  legacyPresent: false,
  migratedAt: '',
  ledgerKey: 'fiber-patrol-desk:ledger:v2',
  legacyKey: 'fiber-patrol-desk:entries',
  totalEntries: 0,
  counts: {},
  handoverEntries: [],
  todos: [],
  notice: '',
  lastRecoveredSignoffs: 0,
})

export function toTodo(entry: LedgerEntry): HandoverTodo {
  const field = (name: string): string => {
    const value = entry[name]
    return value === null || value === undefined ? '' : String(value)
  }
  return {
    id: Number(entry.id),
    ledgerId: entry.ledgerId,
    regNo: field('登记编号'),
    segment: field('交接区段'),
    out: field('交出人员'),
    receiver: field('接手人员'),
    owner: field('负责人'),
    status: String(entry.status),
    version: entry.version,
    origin: entry.origin,
    abnormal: Boolean(entry.abnormal),
  }
}

/** 用台账文档刷新供 Vue 使用的响应式视图状态。 */
export function syncLedgerUiState(doc: LedgerDocument): void {
  const handovers = doc.entries[HANDOVER_MODULE] ?? []
  ledgerState.handoverEntries = handovers
  ledgerState.todos = handovers
    .filter((entry) => entry.status !== '已确认' && entry.status !== '已撤回')
    .map(toTodo)
    .sort((a, b) => Number(a.id) - Number(b.id))
  ledgerState.totalEntries = Object.values(doc.entries).reduce((sum, rows) => sum + rows.length, 0)
  ledgerState.counts = Object.fromEntries(Object.entries(doc.entries).map(([key, rows]) => [key, rows.length]))
  const migration = doc.migration
  if (migration) {
    ledgerState.migratedFromLegacy = true
    ledgerState.legacyPresent = migration.legacyPresent
    ledgerState.migratedAt = migration.at
    ledgerState.counts = { ...migration.counts }
  }
  ledgerState.ready = true
}
