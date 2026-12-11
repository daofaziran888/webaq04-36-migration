/**
 * 旧版巡线交接页面（legacy.html）的脚本。
 *
 * 刻意复刻迁移前工作台的数据行为：
 * - 只读写旧版台账键 `fiber-patrol-desk:entries`（扁平 Record<module, rows>）；
 * - 首次读取时按旧 local-store 语义合并示例数据；
 * - 「确认交接」动作把该行状态置为「已确认」、pending=false，并整文档写回；
 * - 不读取、不理解新版 `fiber-patrol-desk:ledger:v2`。
 *
 * 用于复现「上线后旧页面仍用旧版台账提交确认，两页读到不同版本的同一待办」。
 */

import { SEED_ROWS } from '@/data/seed'
import type { EntryRow } from '@/data/types'

const STORAGE_KEY = 'fiber-patrol-desk:entries'
const MODULE_KEY = 'handover'
const FIELDS = ['交出人员', '接手人员', '交接区段', '登记编号', '负责人', '生效版本', '附注'] as const
const CONFIRM_ACTION = '确认交接'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function readStorage(): Record<string, EntryRow[]> {
  const fallback = clone(SEED_ROWS)
  if (typeof window === 'undefined' || !window.localStorage) return fallback
  const raw = window.localStorage.getItem(STORAGE_KEY)
  if (!raw) {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fallback))
    return fallback
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, EntryRow[]>
    return { ...fallback, ...parsed }
  } catch {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fallback))
    return fallback
  }
}

// 旧页面的内存缓存：打开页面时读一次，之后整文档覆盖写（与旧 local-store.cache 一致）。
let cache: Record<string, EntryRow[]> = readStorage()
let lastMessage = ''

const app = document.querySelector<HTMLDivElement>('#legacy-app')
const note = document.querySelector<HTMLDivElement>('#legacy-note')

function handoverRows(): EntryRow[] {
  return cache[MODULE_KEY] ?? []
}

function render(message?: string): void {
  if (!app) return
  const rows = handoverRows()
  const pending = rows.filter((row) => row.status === '待确认' || row.status === '草稿').length
  if (note) {
    note.textContent = `旧版台账 ${STORAGE_KEY}：共 ${rows.length} 笔交接，其中未签收 ${pending} 笔。本页确认只会写入旧台账，等待新版工作台重新打开后对账恢复。`
  }

  const table = document.createElement('table')
  table.className = 'legacy-table'
  const thead = document.createElement('thead')
  const headRow = document.createElement('tr')
  for (const field of FIELDS) {
    const th = document.createElement('th')
    th.textContent = field
    headRow.appendChild(th)
  }
  const statusTh = document.createElement('th')
  statusTh.textContent = '当前状态'
  headRow.appendChild(statusTh)
  const actionTh = document.createElement('th')
  actionTh.textContent = '旧版动作'
  headRow.appendChild(actionTh)
  thead.appendChild(headRow)
  table.appendChild(thead)

  const tbody = document.createElement('tbody')
  for (const row of rows) {
    const tr = document.createElement('tr')
    tr.dataset.testid = `legacy-row-${row.id}`
    tr.dataset.status = String(row.status)
    for (const field of FIELDS) {
      const td = document.createElement('td')
      td.dataset.label = field
      td.textContent = String(row[field] ?? '—')
      tr.appendChild(td)
    }
    const statusTd = document.createElement('td')
    statusTd.dataset.label = '当前状态'
    const badge = document.createElement('span')
    badge.className = `badge ${String(row.status)}`
    badge.textContent = String(row.status)
    statusTd.appendChild(badge)
    tr.appendChild(statusTd)

    const actionTd = document.createElement('td')
    actionTd.dataset.label = '旧版动作'
    actionTd.className = 'legacy-actions-cell'
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'confirm'
    btn.textContent = CONFIRM_ACTION
    btn.dataset.testid = `action-${row.id}-${CONFIRM_ACTION}`
    btn.addEventListener('click', () => confirmInLegacy(row.id, btn))
    actionTd.appendChild(btn)
    tr.appendChild(actionTd)
    tbody.appendChild(tr)
  }
  table.appendChild(tbody)

  app.replaceChildren(table)

  if (message) {
    const msg = document.createElement('p')
    msg.className = 'legacy-msg'
    msg.dataset.testid = 'legacy-message'
    msg.textContent = message
    app.appendChild(msg)
  } else if (lastMessage) {
    const msg = document.createElement('p')
    msg.className = 'legacy-msg'
    msg.dataset.testid = 'legacy-message'
    msg.textContent = lastMessage
    app.appendChild(msg)
  }
}

/** 完全复刻旧 WorkbenchView + local-service 的确认流转。 */
function confirmInLegacy(id: number, button: HTMLButtonElement): void {
  const rows = handoverRows()
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    lastMessage = `旧台账里没有编号 ${id} 的交接`
    render()
    return
  }
  const current = rows[index]
  // 旧 actionTargets：确认交接 → 已确认；旧 runAction 的 pending/abnormal 计算。
  const target = '已确认'
  const updated: EntryRow = {
    ...current,
    status: target,
    pending: target !== '已确认' && target !== '已撤回',
    abnormal: false,
  }
  const next = [...rows]
  next[index] = updated
  cache = { ...cache, [MODULE_KEY]: next }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cache))
    lastMessage = `旧页面已用旧版台账提交：${current['交接区段'] ?? ''}交接（#${id}）状态→已确认，签收人 ${current['接手人员'] ?? '—'}。`
  } catch (error) {
    lastMessage = `旧台账写入失败：${error instanceof Error ? error.message : String(error)}`
  }
  button.disabled = true
  render(lastMessage)
}

render()

// 自动化核验钩子：供测试在同一旧页面上下文里直接读取/提交旧台账。
;(window as unknown as Record<string, unknown>).__legacyHandover = {
  storageKey: STORAGE_KEY,
  rows: () => readStorage()[MODULE_KEY] ?? [],
  confirm: (id: number) => {
    const btn = document.querySelector<HTMLButtonElement>(`button[data-testid="action-${id}-${CONFIRM_ACTION}"]`)
    btn?.click()
    return lastMessage
  },
  raw: () => window.localStorage.getItem(STORAGE_KEY),
}
