import { MODULE_BY_KEY } from '@/data/modules'
import { allRows, listRows } from '@/data/local-store'
import type { ActionResult, EntryRow, ModuleMeta, OverviewResult, PageResult } from '@/data/types'
import { domainFor } from '@/domain'
import {
  HANDOVER_CONFIRM_ACTION,
  HANDOVER_MODULE,
  applyTransition,
  syncHandoverToPlan,
  type LedgerEntry,
} from '@/data/ledger-core'
import {
  commitLedger,
  reconcileLegacyStore,
  resetModuleRows,
} from '@/data/ledger-store'

// 会写进数据的「往回走」动作：命中就把这条记录标成异常态，看板上能一眼看出来。
const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) {
    throw new Error(`没有登记名为 ${key} 的业务模块`)
  }
  return meta
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (pairs.length === 0) {
    return rows
  }
  return rows.filter((row) =>
    pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
  )
}

export function listEntries(key: string, filters: Record<string, string> = {}): PageResult {
  const matched = filterRows(listRows(key), filters)
  return { items: matched, total: matched.length, page: 1, size: matched.length }
}

/** 在台账文档里新建一条带独立版本的登记。 */
export async function createEntry(key: string, values: Record<string, string>): Promise<ActionResult> {
  const meta = moduleMeta(key)
  const missing = domainFor(key).validate(values)
  if (missing.length) {
    return { ok: false, message: `缺少必填字段：${missing.join('、')}` }
  }
  const at = new Date().toISOString()
  const created = await commitLedger(
    (doc) => {
      const rows = doc.entries[key] ?? (doc.entries[key] = [])
      const id = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
      const ledgerId = `${key}::id:${id}`
      const entry: LedgerEntry = {
        ...Object.fromEntries(meta.fields.map((field) => [field, values[field]?.trim() ?? ''])),
        id,
        status: meta.statuses[0],
        pending: true,
        abnormal: false,
        ledgerId,
        module: key,
        version: 1,
        origin: 'ui',
        revisions: [
          {
            key: `ui-create:${key}:${id}:v1`,
            version: 1,
            action: meta.actions[0],
            fromStatus: '',
            toStatus: meta.statuses[0],
            at,
            source: 'ui',
            note: '工作台新登记，独立登记版本 V1',
          },
        ],
      }
      // 新登记的首版本号直接写进「生效版本」列。
      entry['生效版本'] = 'V1'
      rows.push(entry)
      return entry
    },
    { mirrorModules: [key], reason: `create:${key}` },
  )
  return { ok: true, message: `${meta.entity}已登记（登记编号 ${created['登记编号'] || created.id}，版本 V1）` }
}

export interface ActionOutcome extends ActionResult {
  duplicated?: boolean
  planSynced?: boolean
  planMessage?: string
  signoffBy?: string
  version?: number
}

/**
 * 统一动作流转：
 * 1. 先对账旧台账（旧页面可能刚提交过同一待办的确认）；
 * 2. 在版本台账上做幂等流转，重复确认只返回已签收，不再追加版本；
 * 3. 交接「确认交接」成功后联动实际巡线安排待办；
 * 4. 把受影响模块按旧扁平行回写旧键，供仍在运行的旧页面核对。
 */
export async function runAction(key: string, id: number, action: string): Promise<ActionOutcome> {
  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action)
  if (!target) {
    return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }
  }

  // 动作前先合并旧页面可能写入的最新确认，避免两个页面各办一步。
  await reconcileLegacyStore()

  const at = new Date().toISOString()
  return commitLedger(
    (doc): ActionOutcome => {
      const rows = doc.entries[key] ?? []
      const index = rows.findIndex((row) => Number(row.id) === id)
      if (index < 0) {
        return { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` }
      }
      const entry = rows[index]

      const hold = meta.hold
      if (hold && action === hold.action) {
        const link = entry[hold.match_field]
        const blocked =
          !link ||
          (doc.entries[hold.source] ?? []).some(
            (row) => row[hold.match_field] === link && row.status === hold.source_status,
          )
        if (blocked) {
          return { ok: false, message: hold.message }
        }
      }

      // 幂等：目标状态已达成（典型：旧页面已确认，新页面再点一次）→ 只核对，不重复签收。
      if (entry.status === target) {
        const signoffBy =
          key === HANDOVER_MODULE && target === '已确认'
            ? String(entry.signoff?.by || entry['接手人员'] || '')
            : undefined
        return {
          ok: true,
          duplicated: true,
          version: entry.version,
          signoffBy,
          planSynced: Boolean(entry.planLinks?.length),
          planMessage: entry.planLinks?.[0]?.note,
          message:
            key === HANDOVER_MODULE && action === HANDOVER_CONFIRM_ACTION && target === '已确认'
              ? `该交接已完成签收（签收人：${signoffBy || '原接手人'}，台账版本 V${entry.version}），未重复登记`
              : `${meta.entity}当前已是「${target}」，无需重复执行「${action}」`,
        }
      }

      const lastStatus = meta.statuses[meta.statuses.length - 1]
      const pending = target !== lastStatus && target !== '已确认'
      const abnormal = NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb))
      const eventKey = `ui-action:${key}:${id}:${action}:v${entry.version + 1}`
      const applied = applyTransition(entry, {
        action,
        target,
        at,
        source: 'ui',
        key: eventKey,
        pending,
        abnormal,
        actor: key === HANDOVER_MODULE ? String(entry['接手人员'] ?? '') : undefined,
        note: action === HANDOVER_CONFIRM_ACTION ? '新版工作台核对原待办后确认交接' : undefined,
      })
      if (!applied) {
        return { ok: true, duplicated: true, message: `${meta.entity}的「${action}」已生效，未重复落版` }
      }

      let planSynced = false
      let planMessage: string | undefined
      let signoffBy: string | undefined
      if (key === HANDOVER_MODULE && action === HANDOVER_CONFIRM_ACTION && target === '已确认') {
        signoffBy = String(entry['接手人员'] ?? '')
        entry.signoff = { by: signoffBy, at, source: 'ui', key: `signoff-ui:${entry.ledgerId}` }
        const link = syncHandoverToPlan(doc, entry, at)
        planSynced = Boolean(link)
        planMessage = link?.note
      }

      const versionLabel = `V${entry.version}`
      let message = `${meta.entity}已${action}，当前状态「${target}」（独立版本 ${versionLabel}）`
      if (key === HANDOVER_MODULE && action === HANDOVER_CONFIRM_ACTION) {
        message = `交接已核对签收：${signoffBy || '原接手人'} 确认接收 ${entry['交接区段'] ?? ''}（${versionLabel}）`
        if (planSynced) message += `；已同步实际巡线安排待办`
        else message += '；未找到匹配的巡线安排，其他记录不受影响'
      }

      return { ok: true, message, version: entry.version, planSynced, planMessage, signoffBy }
    },
    {
      mirrorModules: key === HANDOVER_MODULE ? [HANDOVER_MODULE, 'plan'] : [key],
      reason: `action:${key}:${action}`,
    },
  )
}

export async function resetModule(key: string): Promise<PageResult> {
  await resetModuleRows(key)
  return listEntries(key)
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function exportEntries(
  key: string,
  filters: Record<string, string> = {},
): { filename: string; content: string } {
  const meta = moduleMeta(key)
  const header = ['id', ...meta.fields, 'status']
  const lines = [header.map(csvCell).join(',')]
  for (const row of filterRows(listRows(key), filters)) {
    lines.push([row.id, ...meta.fields.map((field) => row[field] ?? ''), row.status].map(csvCell).join(','))
  }
  return { filename: `${meta.key}.csv`, content: `﻿${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export function loadOverview(): OverviewResult {
  const rows = allRows()
  const modules = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = rows[meta.key] ?? []
    return {
      name: meta.name,
      created: entries.length,
      pending: entries.filter((row) => row.pending).length,
      abnormal: entries.filter((row) => row.abnormal).length,
    }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((sum, item) => sum + item.created, 0) },
    { label: '待处理', value: modules.reduce((sum, item) => sum + item.pending, 0) },
    { label: '异常量', value: modules.reduce((sum, item) => sum + item.abnormal, 0) },
  ]
  return { cards, modules }
}
