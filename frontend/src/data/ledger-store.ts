/**
 * 版本台账的持久化与并发合并层。
 *
 * - 浏览器：主存储为 localStorage 的 `fiber-patrol-desk:ledger:v2`；
 *   旧键 `fiber-patrol-desk:entries` 继续由旧页面使用，本层负责迁移与对账。
 * - 无 window 的环境（vitest/node）：退化为进程内内存存储，行为一致。
 * - 所有写操作经过一条 Promise 队列，并在写入前重读最新台账文档，
 *   配合 ledger-core 的事件键去重，保证并发/重开时同一签收只落一次。
 */

import {
  LEDGER_FORMAT,
  LEDGER_SCHEMA_VERSION,
  LEDGER_STORAGE_KEY,
  LEGACY_STORAGE_KEY,
  catchUpConfirmedHandoverPlans,
  createSeedLedger,
  migrateEffectiveLegacy,
  mergeSeedWithLegacy,
  parseLegacyRaw,
  reconcileLegacy,
  toLegacyRow,
  nowIso,
  type LedgerDocument,
  type LedgerEntry,
  type ReconcileOutcome,
} from './ledger-core'
import { ledgerState, syncLedgerUiState } from './ledger-state'
import type { EntryRow } from './types'

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

class MemoryStorage implements StorageLike {
  private map = new Map<string, string>()
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value))
  }
  removeItem(key: string): void {
    this.map.delete(key)
  }
}

function browserStorage(): StorageLike | null {
  if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
  return null
}

const memoryStorage = new MemoryStorage()

function storage(): StorageLike {
  return browserStorage() ?? memoryStorage
}

function readLedgerRaw(): string | null {
  return storage().getItem(LEDGER_STORAGE_KEY)
}

function writeLedgerDoc(doc: LedgerDocument): void {
  storage().setItem(LEDGER_STORAGE_KEY, JSON.stringify(doc))
}

function readLegacyRawText(): string | null {
  return storage().getItem(LEGACY_STORAGE_KEY)
}

function parseLedger(raw: string | null): LedgerDocument | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as LedgerDocument
    if (!parsed || parsed.format !== LEDGER_FORMAT || typeof parsed.entries !== 'object') return null
    return parsed
  } catch {
    return null
  }
}

let bootstrapDoc: LedgerDocument | null = null
let queue: Promise<unknown> = Promise.resolve()
let bridgeInstalled = false

function emitChanged(reason: string): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent('fiber-ledger-changed', { detail: { reason } }))
  }
}

/**
 * 首次引导：有新台账就读它；否则把旧键（按旧应用的种子合并语义）迁入；
 * 连旧键都没有时播种示例台账。幂等：同一页面生命周期只引导一次。
 */
export function bootstrapLedger(): LedgerDocument {
  if (bootstrapDoc) return bootstrapDoc
  const existing = parseLedger(readLedgerRaw())
  if (existing) {
    bootstrapDoc = existing
    syncLedgerUiState(existing)
    return existing
  }

  const legacyRaw = readLegacyRawText()
  const parsedLegacy = parseLegacyRaw(legacyRaw)
  if (parsedLegacy) {
    const effective = mergeSeedWithLegacy(parsedLegacy)
    bootstrapDoc = migrateEffectiveLegacy(effective, nowIso(), true)
    // 并发顺序兜底：若旧页面确认在迁移前已落进旧键，迁移后立即把签收结果同步到计划待办。
    catchUpConfirmedHandoverPlans(bootstrapDoc, nowIso())
  } else {
    bootstrapDoc = createSeedLedger()
  }
  writeLedgerDoc(bootstrapDoc)
  syncLedgerUiState(bootstrapDoc)
  emitChanged('bootstrap')
  return bootstrapDoc
}

/** 在最新文档上执行变更并持久化；mutator 返回的结果原样透传。 */
export function commitLedger<T>(
  mutator: (doc: LedgerDocument) => T,
  options: { mirrorModules?: string[]; reason?: string } = {},
): Promise<T> {
  const run = queue.then(() => {
    // 写入前重读，避免跨标签页/队列内的陈旧覆盖。
    const fresh = parseLedger(readLedgerRaw()) ?? bootstrapLedger()
    bootstrapDoc = fresh
    const result = mutator(fresh)
    fresh.updatedAt = nowIso()
    writeLedgerDoc(fresh)

    if (options.mirrorModules && options.mirrorModules.length > 0) {
      mirrorModulesToLegacy(fresh, options.mirrorModules)
    }

    bootstrapDoc = fresh
    syncLedgerUiState(fresh)
    if (options.reason) ledgerState.notice = options.reason
    emitChanged(options.reason ?? 'commit')
    return result
  })
  // 队列不能因为单个任务失败而卡死。
  queue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/** 把指定模块的台账行按旧扁平行形状外科式回写旧键（保留旧键里其他模块）。 */
export function mirrorModulesToLegacy(doc: LedgerDocument, moduleKeys: string[]): void {
  const currentRaw = readLegacyRawText()
  const legacyDoc = parseLegacyRaw(currentRaw) ?? {}
  for (const key of moduleKeys) {
    const rows = doc.entries[key] ?? []
    legacyDoc[key] = rows.map((entry) => toLegacyRow(entry) as EntryRow)
  }
  storage().setItem(LEGACY_STORAGE_KEY, JSON.stringify(legacyDoc))
}

/**
 * 对账旧台账的最新写入（旧页面确认）。返回对账结果。
 * 可在挂载、窗口聚焦、storage 事件、每次动作前调用；重复调用无副作用。
 */
export async function reconcileLegacyStore(): Promise<ReconcileOutcome> {
  return commitLedger(
    (doc) => {
      const outcome = reconcileLegacy(doc, readLegacyRawText(), nowIso())
      ledgerState.lastRecoveredSignoffs = outcome.handoverSigned.length
      return outcome
    },
    {
      // 对账带来的版本变化（含交接→计划联动）回写旧键对应模块，保持两套台账可互相核对。
      mirrorModules: undefined,
      reason: 'legacy-reconcile',
    },
  ).then((outcome) => {
    if (outcome.changedModules.length > 0) {
      // 计划联动可能改了 plan；交接本身也可能变化，统一镜像受影响模块。
      const doc = bootstrapLedger()
      mirrorModulesToLegacy(doc, Array.from(new Set([...outcome.changedModules, 'handover', 'plan'])))
      emitChanged('legacy-reconcile-mirrored')
    }
    return outcome
  })
}

/** 同步版本（不经过 Promise 队列的只读快照，供列表读取）。 */
export function currentLedger(): LedgerDocument {
  return bootstrapLedger()
}

export function listLedgerRows(moduleKey: string): EntryRow[] {
  const doc = bootstrapLedger()
  return (doc.entries[moduleKey] ?? []) as unknown as EntryRow[]
}

export function allLedgerRows(): Record<string, EntryRow[]> {
  const doc = bootstrapLedger()
  return Object.fromEntries(
    Object.entries(doc.entries).map(([key, rows]) => [key, rows as unknown as EntryRow[]]),
  )
}

export function getLedgerEntry(moduleKey: string, id: number): LedgerEntry | undefined {
  return bootstrapLedger().entries[moduleKey]?.find((entry) => Number(entry.id) === Number(id))
}

/** 整模块替换（供 createEntry / 兼容旧 saveRows 调用路径）。 */
export async function replaceModuleRows(moduleKey: string, rows: EntryRow[]): Promise<void> {
  await commitLedger((doc) => {
    doc.entries[moduleKey] = rows as unknown as LedgerEntry[]
  }, { mirrorModules: [moduleKey], reason: `replace:${moduleKey}` })
}

/** 把某模块重置回示例数据（台账版本链重新播种）。 */
export async function resetModuleRows(moduleKey: string): Promise<EntryRow[]> {
  const seed = createSeedLedger()
  const rows = seed.entries[moduleKey] ?? []
  await commitLedger((doc) => {
    doc.entries[moduleKey] = rows
    delete doc.migration
  }, { mirrorModules: [moduleKey], reason: `reset:${moduleKey}` })
  return rows as unknown as EntryRow[]
}

/**
 * 安装跨标签页/跨页面桥：
 * 旧键被旧页面改写 → 立即对账并通知 Vue 刷新；
 * 新台账键被其他标签页改写 → 丢弃内存快照并通知刷新。
 */
export function initLedgerBridge(): void {
  if (bridgeInstalled || typeof window === 'undefined') return
  bridgeInstalled = true

  window.addEventListener('storage', (event) => {
    if (event.key === LEGACY_STORAGE_KEY) {
      void reconcileLegacyStore()
        .catch(() => undefined)
        .then(() => emitChanged('storage:legacy'))
    } else if (event.key === LEDGER_STORAGE_KEY) {
      bootstrapDoc = null
      bootstrapLedger()
      emitChanged('storage:ledger')
    }
  })

  const refocus = (): void => {
    void reconcileLegacyStore().catch(() => undefined)
  }
  window.addEventListener('focus', refocus)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refocus()
  })

  // 供本地端到端核验/排障使用的只读钩子（不影响业务）。
  ;(window as unknown as Record<string, unknown>).__fiberLedger = {
    keys: { ledger: LEDGER_STORAGE_KEY, legacy: LEGACY_STORAGE_KEY },
    doc: () => JSON.parse(readLedgerRaw() ?? 'null'),
    legacy: () => parseLegacyRaw(readLegacyRawText()),
    reconcile: () => reconcileLegacyStore(),
    bootstrap: () => bootstrapLedger(),
  }
}
