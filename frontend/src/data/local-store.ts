/**
 * 本地数据读取门面（兼容既有模块与跨模块数据流）。
 *
 * 实际持久化与迁移/对账逻辑在 `./ledger-store`（独立登记版本台账 v2）。
 * 本文件保留旧的同步读取 API：`allRows / listRows`，
 * 以及旧版台账键名常量，供导出/说明与旧页面桥接使用。
 */

import {
  LEGACY_STORAGE_KEY,
  LEDGER_STORAGE_KEY,
} from './ledger-core'
import {
  allLedgerRows,
  listLedgerRows,
  resetModuleRows,
  replaceModuleRows,
} from './ledger-store'
import type { EntryRow } from './types'

/** 旧版扁平台账键（旧页面仍可能读写）。 */
export const STORAGE_KEY = LEGACY_STORAGE_KEY

/** 新版独立登记版本台账键。 */
export const LEDGER_KEY = LEDGER_STORAGE_KEY

export function allRows(): Record<string, EntryRow[]> {
  return allLedgerRows()
}

export function listRows(key: string): EntryRow[] {
  return listLedgerRows(key)
}

/**
 * 整模块覆盖写（兼容旧调用路径）。新代码请优先走 local-service 的动作流转，
 * 以便追加版本链与跨模块同步。
 */
export function saveRows(key: string, rows: EntryRow[]): void {
  void replaceModuleRows(key, rows)
}

export function resetRows(key: string): EntryRow[] {
  // 重置是异步落盘；同步返回示例行以保持旧签名，调用方随后重新读取即可。
  void resetModuleRows(key)
  const seed = allRows()[key] ?? []
  return seed.map((row) => ({ ...row }))
}

export function storageKey(): string {
  return STORAGE_KEY
}

export function ledgerStorageKey(): string {
  return LEDGER_KEY
}
