/**
 * 独立登记版本台账 —— 纯数据核心
 *
 * 旧台账（v1）：localStorage 键 `fiber-patrol-desk:entries`，
 * 结构为 `Record<模块key, EntryRow[]>`，行内只有「生效版本」文本字段，
 * 没有独立的登记版本链，也无法表达一次签收的去重事件。
 *
 * 新台账（v2）：键 `fiber-patrol-desk:ledger:v2`，
 * 每条登记拥有独立的 `version` 整数版本号与 `revisions` 版本链，
 * 迁移、新页面动作、旧页面回写都通过同一套幂等规则合并，
 * 保证同一笔交接在并发/重开场景下只恢复一次有效签收。
 *
 * 本文件不依赖 localStorage / Vue，便于单元测试与浏览器共用。
 */

import { MODULE_BY_KEY } from './modules'
import { SEED_ROWS } from './seed'
import type { EntryRow } from './types'

export const LEGACY_STORAGE_KEY = 'fiber-patrol-desk:entries'
export const LEDGER_STORAGE_KEY = 'fiber-patrol-desk:ledger:v2'
export const LEDGER_FORMAT = 'fiber-patrol:versioned-ledger'
export const LEDGER_SCHEMA_VERSION = 2

/** 交接模块及其「确认交接」动作（与 modules.ts / domain/handover.ts 保持一致）。 */
export const HANDOVER_MODULE = 'handover'
export const HANDOVER_CONFIRM_ACTION = '确认交接'
export const PLAN_MODULE = 'plan'

export type RevisionSource = 'seed' | 'migration' | 'ui' | 'legacy' | 'sync'

export interface LedgerRevision {
  /** 幂等事件键：同一事实重复合并时只保留一条版本记录。 */
  key: string
  /** 本次变更后该登记的独立版本号（从 1 开始，只增不减）。 */
  version: number
  action: string
  fromStatus: string
  toStatus: string
  at: string
  source: RevisionSource
  actor?: string
  note?: string
}

export interface SignoffRecord {
  /** 实际签收人（取原待办的「接手人员」，不允许另造经办人）。 */
  by: string
  at: string
  source: 'migration' | 'legacy-ledger' | 'ui'
  key: string
}

export interface PlanSyncLink {
  planId: number
  planSegment: string
  handoverKey: string
  at: string
  note: string
  /** 计划是否在本次联动中被推进到已确认。 */
  advanced: boolean
}

/**
 * 台账行：在旧 EntryRow 形状上叠加版本元数据。
 * 索引签名放宽为 any，是为了原样承载各模块的中文字段（数组/对象元数据另具名）。
 */
export interface LedgerEntry {
  id: number
  status: string
  pending: boolean
  abnormal: boolean
  [key: string]: any
  ledgerId: string
  module: string
  /** 该登记自己的版本序号（独立于其他登记）。 */
  version: number
  origin: 'seed' | 'legacy' | 'ui'
  legacyId?: number
  legacyRegNo?: string
  revisions: LedgerRevision[]
  signoff?: SignoffRecord
  planLinks?: PlanSyncLink[]
}

export interface LedgerMigrationInfo {
  at: string
  legacyPresent: boolean
  /** 每个模块迁入的行数（必须与旧台账逐行 1:1）。 */
  counts: Record<string, number>
  imported: number
  /** 迁移时直接识别为历史已确认接收的交接笔数。 */
  confirmedHandovers: number
  /** 迁移时保留为未签收待办的交接笔数。 */
  pendingHandovers: number
}

export interface LedgerDocument {
  format: string
  schemaVersion: number
  createdAt: string
  updatedAt: string
  entries: Record<string, LedgerEntry[]>
  /** 已应用的幂等事件键（跨重开/跨标签页去重）。 */
  eventKeys: string[]
  migration?: LedgerMigrationInfo
}

export interface ReconcileChange {
  type: 'import' | 'transition'
  module: string
  id: number
  ledgerId: string
  fromStatus?: string
  toStatus: string
  key: string
  action?: string
  planSync?: PlanSyncLink | null
}

export interface ReconcileOutcome {
  changes: ReconcileChange[]
  changedModules: string[]
  handoverSigned: ReconcileChange[]
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

export function nowIso(): string {
  return new Date().toISOString()
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** 稳定哈希：对键排序后的规范 JSON 做 FNV-1a，用于识别「同一份旧台账写入」。 */
export function stableHash(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.keys(v)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = (v as Record<string, unknown>)[k]
          return acc
        }, {})
    }
    return v
  })
  let hash = 0x811c9dc5
  for (let i = 0; i < canonical.length; i += 1) {
    hash ^= canonical.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function businessField(row: Record<string, unknown> | undefined | null, field: string): string {
  if (!row) return ''
  const value = row[field]
  return value === null || value === undefined ? '' : String(value).trim()
}

/** 区段名归一化：去掉空白与常见区段后缀/标点，便于「北坡」匹配「北坡段」。 */
export function normalizeSegment(value: unknown): string {
  return String(value ?? '')
    .replace(/[\s\-—–_·:：、,，.。;；()（）]/g, '')
    .replace(/(光缆)?(区段|路段|段|线|线路)$/g, '')
}

export function segmentMatches(a: unknown, b: unknown): boolean {
  const x = normalizeSegment(a)
  const y = normalizeSegment(b)
  if (!x || !y) return false
  if (x === y) return true
  return x.includes(y) || y.includes(x)
}

/**
 * 解析旧行「生效版本」文本对应的独立版本号。
 * 空值 → 0（迁移时补为 V1）；形如 V3 / v3 / 3 → 3；无法解析 → 1（保留原文展示）。
 */
function initialVersion(rawLabel: string): { version: number; canonicalEmpty: boolean } {
  const label = rawLabel.trim()
  if (!label) return { version: 1, canonicalEmpty: true }
  const matched = /^[Vv]?\s*(\d+)$/.exec(label)
  if (matched) return { version: Math.max(1, Number(matched[1])), canonicalEmpty: false }
  return { version: 1, canonicalEmpty: false }
}

export function defaultPendingForStatus(moduleKey: string, status: string): boolean {
  const meta = MODULE_BY_KEY.get(moduleKey)
  const lastStatus = meta ? meta.statuses[meta.statuses.length - 1] : '已撤回'
  return status !== lastStatus && status !== '已确认'
}

/** 旧台账文档解析与「首开合并示例」语义（与旧 local-store.readStorage 一致）。 */
export function parseLegacyRaw(raw: string | null | undefined): Record<string, EntryRow[]> | null {
  if (raw === null || raw === undefined || raw === '') return null
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, EntryRow[]>
  } catch {
    return null
  }
}

export function mergeSeedWithLegacy(parsed: Record<string, EntryRow[]>): Record<string, EntryRow[]> {
  return { ...cloneJson(SEED_ROWS), ...parsed }
}

// ---------------------------------------------------------------------------
// 身份与迁入
// ---------------------------------------------------------------------------

export interface RowIdentity {
  ledgerId: string
  legacyId: number
  regNo: string
}

export function rowIdentity(moduleKey: string, row: Record<string, unknown>): RowIdentity {
  const numericId = Number(row.id)
  const legacyId = Number.isFinite(numericId) && numericId > 0 ? Math.trunc(numericId) : 0
  const regNo = businessField(row, '登记编号')
  const ledgerId = regNo ? `${moduleKey}::reg:${regNo}` : `${moduleKey}::id:${legacyId || 'na'}`
  return { ledgerId, legacyId, regNo }
}

const LEDGER_META_KEYS = new Set([
  'ledgerId',
  'module',
  'version',
  'origin',
  'legacyId',
  'legacyRegNo',
  'revisions',
  'signoff',
  'planLinks',
])

/** 把台账行还原成旧版台账的扁平行形状（去掉版本元数据），用于回写旧键。 */
export function toLegacyRow(entry: LedgerEntry): Record<string, string | number | boolean> {
  const row: Record<string, string | number | boolean> = {
    id: Number(entry.id),
    status: String(entry.status),
    pending: Boolean(entry.pending),
    abnormal: Boolean(entry.abnormal),
  }
  for (const [key, value] of Object.entries(entry)) {
    if (LEDGER_META_KEYS.has(key) || key === 'id' || key === 'status' || key === 'pending' || key === 'abnormal') {
      continue
    }
    if (value === null || value === undefined) {
      row[key] = ''
    } else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      row[key] = value
    }
  }
  return row
}

interface ImportOptions {
  at: string
  /** 同一文档内已占用的 ledgerId，用于消解重复登记编号。 */
  usedIds?: Set<string>
  /** migration=存量迁移（基线版本）；legacy-import=旧页面在上线后新写入的行。 */
  kind: 'migration' | 'legacy-import' | 'seed'
}

/** 把一条旧台账行（或示例行）1:1 变成台账登记。绝不从已确认记录派生待办。 */
export function importEntry(
  moduleKey: string,
  sourceRow: Record<string, unknown>,
  options: ImportOptions,
): LedgerEntry {
  const row = cloneJson(sourceRow) as Record<string, any>
  const identity = rowIdentity(moduleKey, row)
  let ledgerId = identity.ledgerId
  if (options.usedIds) {
    let suffix = 1
    while (options.usedIds.has(ledgerId)) {
      ledgerId = `${identity.ledgerId}#dup${suffix}`
      suffix += 1
    }
    options.usedIds.add(ledgerId)
  }

  const rawLabel = businessField(row, '生效版本')
  const { version, canonicalEmpty } = initialVersion(rawLabel)
  // 两条北坡记录的「生效版本」在旧数据里为空：迁移时为其补上该登记的独立首版本 V1。
  if (canonicalEmpty) {
    row['生效版本'] = `V${version}`
  }

  const status = String(row.status ?? '草稿')
  const pending = typeof row.pending === 'boolean' ? row.pending : defaultPendingForStatus(moduleKey, status)
  const abnormal = typeof row.abnormal === 'boolean' ? row.abnormal : false

  const entry: LedgerEntry = {
    ...row,
    id: identity.legacyId || Number(row.id) || 0,
    status,
    pending,
    abnormal,
    ledgerId,
    module: moduleKey,
    version,
    origin: options.kind === 'seed' ? 'seed' : 'legacy',
    legacyId: identity.legacyId || undefined,
    legacyRegNo: identity.regNo || undefined,
    revisions: [],
  }

  if (options.kind === 'seed') {
    entry.revisions.push({
      key: `seed:${ledgerId}`,
      version,
      action: '示例播种',
      fromStatus: '',
      toStatus: status,
      at: options.at,
      source: 'seed',
      note: '首次打开工作台时播种的示例登记',
    })
  } else if (options.kind === 'migration') {
    entry.revisions.push({
      key: `migrate:${ledgerId}:${status}`,
      version,
      action: '旧台账迁移登记',
      fromStatus: '',
      toStatus: status,
      at: options.at,
      source: 'migration',
      note: '从旧版台账 1:1 迁入，保留原状态与原经办人',
    })
    if (moduleKey === HANDOVER_MODULE && status === '已确认') {
      // 历史已确认接收：只落成一条签收事实，绝不再生成一笔未办记录。
      entry.signoff = {
        by: businessField(row, '接手人员'),
        at: options.at,
        source: 'migration',
        key: `signoff-migrate:${ledgerId}`,
      }
    }
  } else {
    entry.revisions.push({
      key: `legacy-import:${ledgerId}:${status}`,
      version,
      action: '旧台账新增登记',
      fromStatus: '',
      toStatus: status,
      at: options.at,
      source: 'legacy',
      note: '上线后旧页面仍写入旧台账，按同一身份并入版本台账',
    })
    if (moduleKey === HANDOVER_MODULE && status === '已确认' && !entry.signoff) {
      entry.signoff = {
        by: businessField(row, '接手人员'),
        at: options.at,
        source: 'legacy-ledger',
        key: `signoff-legacy:${ledgerId}`,
      }
    }
  }

  return entry
}

/** 用示例数据构建全新台账（浏览器里没有任何旧数据时的首开路径）。 */
export function createSeedLedger(at: string = nowIso()): LedgerDocument {
  const entries: Record<string, LedgerEntry[]> = {}
  const usedIds = new Set<string>()
  for (const [moduleKey, rows] of Object.entries(SEED_ROWS)) {
    entries[moduleKey] = rows.map((row) => importEntry(moduleKey, row, { at, usedIds, kind: 'seed' }))
  }
  return {
    format: LEDGER_FORMAT,
    schemaVersion: LEDGER_SCHEMA_VERSION,
    createdAt: at,
    updatedAt: at,
    entries,
    eventKeys: [],
  }
}

/** 把「旧应用实际会读到的合并文档」整体迁入新台账。 */
export function migrateEffectiveLegacy(
  effective: Record<string, EntryRow[]>,
  at: string = nowIso(),
  legacyPresent = true,
): LedgerDocument {
  const entries: Record<string, LedgerEntry[]> = {}
  const usedIds = new Set<string>()
  const counts: Record<string, number> = {}
  let imported = 0
  let confirmedHandovers = 0
  let pendingHandovers = 0

  const moduleKeys = new Set<string>([...Object.keys(SEED_ROWS), ...Object.keys(effective)])
  for (const moduleKey of moduleKeys) {
    const rows = Array.isArray(effective[moduleKey]) ? effective[moduleKey] : []
    const migrated = rows.map((row) =>
      importEntry(moduleKey, row as Record<string, unknown>, { at, usedIds, kind: 'migration' }),
    )
    entries[moduleKey] = migrated
    counts[moduleKey] = migrated.length
    imported += migrated.length
    if (moduleKey === HANDOVER_MODULE) {
      confirmedHandovers = migrated.filter((e) => e.status === '已确认').length
      pendingHandovers = migrated.filter((e) => e.status !== '已确认' && e.status !== '已撤回').length
    }
  }

  return {
    format: LEDGER_FORMAT,
    schemaVersion: LEDGER_SCHEMA_VERSION,
    createdAt: at,
    updatedAt: at,
    entries,
    eventKeys: [],
    migration: { at, legacyPresent, counts, imported, confirmedHandovers, pendingHandovers },
  }
}

// ---------------------------------------------------------------------------
// 版本变更（所有动作的唯一落版入口）
// ---------------------------------------------------------------------------

export interface TransitionInput {
  action: string
  target: string
  at: string
  source: RevisionSource
  key: string
  fromStatus?: string
  pending?: boolean
  abnormal?: boolean
  actor?: string
  note?: string
}

/**
 * 对一条登记执行一次状态流转并追加独立版本。
 * 若事件键已存在（重复合并/重复点击），返回 false 且不追加任何版本——
 * 这是「并发时只能恢复一次有效签收」的最后一道幂等闸。
 */
export function applyTransition(entry: LedgerEntry, input: TransitionInput): boolean {
  if (entry.revisions.some((rev) => rev.key === input.key)) return false
  const fromStatus = input.fromStatus ?? entry.status
  entry.status = input.target
  entry.pending =
    typeof input.pending === 'boolean' ? input.pending : defaultPendingForStatus(entry.module, input.target)
  entry.abnormal = typeof input.abnormal === 'boolean' ? input.abnormal : false
  entry.version += 1
  // 每次落版都让「生效版本」呈现该登记自己的新版本号。
  entry['生效版本'] = `V${entry.version}`
  entry.revisions.push({
    key: input.key,
    version: entry.version,
    action: input.action,
    fromStatus,
    toStatus: input.target,
    at: input.at,
    source: input.source,
    actor: input.actor,
    note: input.note,
  })
  return true
}

/** 根据目标状态反推旧台账里发生的动作名（用于辨认旧页面实际办到了哪一步）。 */
export function inferLegacyAction(moduleKey: string, targetStatus: string): string {
  const meta = MODULE_BY_KEY.get(moduleKey)
  if (meta) {
    const matched = meta.actions.find((action) => meta.actionTargets[action] === targetStatus)
    if (matched) return matched
  }
  if (targetStatus === '已确认') return HANDOVER_CONFIRM_ACTION
  if (targetStatus === '待确认') return '提交确认'
  if (targetStatus === '已撤回') return '撤回记录'
  return '台账状态更新'
}

// ---------------------------------------------------------------------------
// 交接 → 巡线安排（plan）联动
// ---------------------------------------------------------------------------

function pickPlanTarget(plans: LedgerEntry[], handover: LedgerEntry, strictPersonnel = false): LedgerEntry | undefined {
  const segment = businessField(handover, '交接区段')
  const receiver = businessField(handover, '接手人员')
  const giver = businessField(handover, '交出人员')
  const matched = plans.filter((plan) => segmentMatches(plan['区段编号'], segment))
  if (matched.length === 0) return undefined

  const personnelHit = (plan: LedgerEntry): boolean => {
    const people = businessField(plan, '巡线人员')
    return Boolean(
      (receiver && people.includes(receiver)) ||
        (giver && people.includes(giver)) ||
        (receiver && receiver.includes(people) && people) ||
        (people && people.includes(receiver)),
    )
  }
  const personnelMatched = matched.filter(personnelHit)
  if (strictPersonnel && personnelMatched.length === 0) return undefined

  // 优先经办人一致的计划；其次未确认的待办；最后退化为区段匹配的第一条。
  const pool = personnelMatched.length > 0 ? personnelMatched : matched
  const pending = pool.filter((plan) => plan.status === '待确认' || plan.pending)
  return pending[0] ?? pool[0]
}

/**
 * 把一笔已生效的交接签收同步到「实际巡线安排」待办：
 * 按交接区段（必要时叠加经办人）找到对应 plan，推进为已确认并留下联动版本。
 * 同一交接只同步一次（事件键 + planLinks 双重去重）。
 */
export function syncHandoverToPlan(
  doc: LedgerDocument,
  handover: LedgerEntry,
  at: string = nowIso(),
  options: { strictPersonnel?: boolean } = {},
): PlanSyncLink | null {
  if (handover.module !== HANDOVER_MODULE || handover.status !== '已确认') return null
  const plans = doc.entries[PLAN_MODULE] ?? []
  const existing = handover.planLinks?.find((link) => link.handoverKey === handover.ledgerId)
  if (existing) return existing

  const target = pickPlanTarget(plans, handover, options.strictPersonnel === true)
  if (!target) return null

  const eventKey = `plan-sync:${handover.ledgerId}:${target.id}`
  if (doc.eventKeys.includes(eventKey) || target.revisions.some((r) => r.key === eventKey)) {
    const link: PlanSyncLink = {
      planId: Number(target.id),
      planSegment: businessField(target, '区段编号'),
      handoverKey: handover.ledgerId,
      at,
      note: '巡线安排已随交接签收同步（幂等命中）',
      advanced: false,
    }
    handover.planLinks = [...(handover.planLinks ?? []), link]
    return link
  }

  const receiver = businessField(handover, '接手人员')
  const segment = businessField(handover, '交接区段')
  const regNo = businessField(handover, '登记编号') || String(handover.id)
  const alreadyConfirmed = target.status === '已确认'
  const advanced = !alreadyConfirmed

  if (advanced) {
    applyTransition(target, {
      action: '交接联动确认',
      target: '已确认',
      at,
      source: 'sync',
      key: eventKey,
      pending: false,
      abnormal: false,
      actor: receiver,
      note: `巡线交接 ${regNo}（${segment}）由 ${receiver || '接手人'} 签收，联动完成巡线安排`,
    })
  }
  doc.eventKeys.push(eventKey)

  const syncNote = `【交接同步 ${at.slice(0, 10)}】${segment}交接已由 ${receiver || '接手人'} 签收（交接登记 ${regNo}）`
  const previousNote = businessField(target, '附注')
  if (!previousNote.includes('【交接同步')) {
    target['附注'] = previousNote ? `${previousNote}\n${syncNote}` : syncNote
  }

  const link: PlanSyncLink = {
    planId: Number(target.id),
    planSegment: businessField(target, '区段编号'),
    handoverKey: handover.ledgerId,
    at,
    note: advanced
      ? `巡线安排 #${target.id}（${businessField(target, '区段编号')}）已随 ${regNo} 签收同步为已确认`
      : `巡线安排 #${target.id} 已是已确认，保留交接同步记录`,
    advanced,
  }
  handover.planLinks = [...(handover.planLinks ?? []), link]
  target.planLinks = [...(target.planLinks ?? []), { ...link, handoverKey: handover.ledgerId }]
  return link
}

/**
 * 引导期补同步：迁移时若旧页面的确认已经先写入旧台账（并发的另一种顺序），
 * 迁移导入的已确认交接也要把结果落到匹配的巡线安排待办。
 * 只对「区段匹配且经办人一致」的计划做严格联动，避免把更早的历史接收
 * 误当成当前待办的完成动作；全程幂等。
 */
export function catchUpConfirmedHandoverPlans(doc: LedgerDocument, at: string = nowIso()): PlanSyncLink[] {
  const handovers = doc.entries[HANDOVER_MODULE] ?? []
  const links: PlanSyncLink[] = []
  for (const handover of [...handovers].sort((a, b) => Number(a.id) - Number(b.id))) {
    if (handover.status !== '已确认') continue
    const link = syncHandoverToPlan(doc, handover, at, { strictPersonnel: true })
    if (link) links.push(link)
  }
  return links
}

// ---------------------------------------------------------------------------
// 旧台账增量对账（上线后旧页面仍可能提交确认）
// ---------------------------------------------------------------------------

function indexEntries(doc: LedgerDocument): {
  byModuleId: Map<string, LedgerEntry>
  byRegNo: Map<string, LedgerEntry>
} {
  const byModuleId = new Map<string, LedgerEntry>()
  const byRegNo = new Map<string, LedgerEntry>()
  for (const [moduleKey, entries] of Object.entries(doc.entries)) {
    for (const entry of entries) {
      byModuleId.set(`${moduleKey}#${Number(entry.id)}`, entry)
      if (entry.legacyRegNo) byRegNo.set(`${moduleKey}#${entry.legacyRegNo}`, entry)
      if (businessField(entry, '登记编号')) {
        byRegNo.set(`${moduleKey}#${businessField(entry, '登记编号')}`, entry)
      }
    }
  }
  return { byModuleId, byRegNo }
}

/**
 * 用旧台账的最新内容对账版本台账：
 * - 旧行状态领先（典型：旧页面把同一笔交接确认成「已确认」）→ 补一条幂等版本；
 * - 旧台账出现台账里没有的行 → 作为旧页面新登记并入；
 * - 状态一致 → 不动（迁移时已导入的历史签收不会被重复恢复）。
 *
 * 边界：上线后的增量对账只从旧台账恢复「巡线交接」的签收动作。
 * 其他模块以版本台账为准——交接签收联动推进的巡线安排(plan)不得被旧页面
 * 缓存的整文档旧副本（plan 仍是待确认）反向回滚；全量 1:1 迁移只发生在引导期。
 * 无论迁移先跑还是旧确认先写，同一笔签收最多产生一条有效签收版本。
 */
export function reconcileLegacy(
  doc: LedgerDocument,
  rawLegacy: string | Record<string, unknown> | null | undefined,
  at: string = nowIso(),
): ReconcileOutcome {
  const legacy =
    typeof rawLegacy === 'string' ? parseLegacyRaw(rawLegacy) : (rawLegacy as Record<string, EntryRow[]> | null)
  const outcome: ReconcileOutcome = { changes: [], changedModules: [], handoverSigned: [] }
  if (!legacy || typeof legacy !== 'object') return outcome

  const markChanged = (moduleKey: string): void => {
    if (!outcome.changedModules.includes(moduleKey)) outcome.changedModules.push(moduleKey)
  }

  const indexes = indexEntries(doc)
  const usedIds = new Set<string>(
    Object.values(doc.entries)
      .flat()
      .map((e) => e.ledgerId),
  )

  for (const [moduleKey, rows] of Object.entries(legacy)) {
    if (!Array.isArray(rows)) continue
    if (!Array.isArray(doc.entries[moduleKey])) doc.entries[moduleKey] = []

    for (const sourceRow of rows as Record<string, unknown>[]) {
      if (!sourceRow || typeof sourceRow !== 'object') continue
      const legacyId = Number(sourceRow.id)
      const regNo = businessField(sourceRow, '登记编号')
      let entry: LedgerEntry | undefined =
        Number.isFinite(legacyId) && legacyId > 0 ? indexes.byModuleId.get(`${moduleKey}#${legacyId}`) : undefined
      if (!entry && regNo) entry = indexes.byRegNo.get(`${moduleKey}#${regNo}`)

      if (!entry) {
        const imported = importEntry(moduleKey, sourceRow, { at, usedIds, kind: 'legacy-import' })
        doc.entries[moduleKey].push(imported)
        indexes.byModuleId.set(`${moduleKey}#${Number(imported.id)}`, imported)
        outcome.changes.push({
          type: 'import',
          module: moduleKey,
          id: Number(imported.id),
          ledgerId: imported.ledgerId,
          toStatus: imported.status,
          key: imported.revisions[imported.revisions.length - 1]?.key ?? `legacy-import:${imported.ledgerId}`,
        })
        markChanged(moduleKey)
        if (moduleKey === HANDOVER_MODULE && imported.status === '已确认') {
          const link = syncHandoverToPlan(doc, imported, at)
          const change = outcome.changes[outcome.changes.length - 1]
          change.planSync = link
          outcome.handoverSigned.push(change)
        }
        continue
      }

      const rowStatus = String(sourceRow.status ?? entry.status)
      if (rowStatus === entry.status) continue
      // 非交接模块的状态差异不由旧台账增量覆盖（避免旧页面整文档缓存回滚联动结果）。
      if (moduleKey !== HANDOVER_MODULE) continue
      // 只接受沿状态机向前的恢复（草稿→待确认→已确认/撤回）；
      // 旧键被更早的快照覆盖时，不得把台账里已恢复的签收回退成未办。
      const statusOrder = MODULE_BY_KEY.get(moduleKey)?.statuses ?? []
      const fromRank = statusOrder.indexOf(entry.status)
      const toRank = statusOrder.indexOf(rowStatus)
      if (fromRank >= 0 && toRank >= 0 && toRank < fromRank) continue

      // 同一旧行内容的哈希决定事件键：重复对账/重开命中同一键，不会二次落版。
      const eventKey = `legacy-transition:${moduleKey}:${entry.id}:${stableHash(sourceRow)}`
      if (doc.eventKeys.includes(eventKey) || entry.revisions.some((rev) => rev.key === eventKey)) {
        continue
      }

      const action = inferLegacyAction(moduleKey, rowStatus)
      const fromStatus = entry.status
      const applied = applyTransition(entry, {
        action,
        target: rowStatus,
        at,
        source: 'legacy',
        key: eventKey,
        fromStatus,
        pending: typeof sourceRow.pending === 'boolean' ? (sourceRow.pending as boolean) : undefined,
        abnormal: typeof sourceRow.abnormal === 'boolean' ? (sourceRow.abnormal as boolean) : undefined,
        actor: businessField(sourceRow, '接手人员') || businessField(sourceRow, '负责人'),
        note: '旧版台账提交的确认，重新打开后对账恢复',
      })
      if (!applied) continue
      doc.eventKeys.push(eventKey)
      markChanged(moduleKey)

      let planSync: PlanSyncLink | null = null
      if (moduleKey === HANDOVER_MODULE && rowStatus === '已确认') {
        if (!entry.signoff) {
          entry.signoff = {
            by: businessField(sourceRow, '接手人员') || businessField(entry, '接手人员'),
            at,
            source: 'legacy-ledger',
            key: `signoff-legacy:${entry.ledgerId}`,
          }
        }
        planSync = syncHandoverToPlan(doc, entry, at)
      }

      const change: ReconcileChange = {
        type: 'transition',
        module: moduleKey,
        id: Number(entry.id),
        ledgerId: entry.ledgerId,
        fromStatus,
        toStatus: rowStatus,
        key: eventKey,
        action,
        planSync,
      }
      outcome.changes.push(change)
      if (moduleKey === HANDOVER_MODULE && rowStatus === '已确认') outcome.handoverSigned.push(change)
    }
  }

  if (outcome.changes.length > 0) doc.updatedAt = at
  return outcome
}

/** 统计一笔交接当前的有效签收次数（版本链中到达「已确认」的确认事件数）。 */
export function countEffectiveSignoffs(entry: LedgerEntry): number {
  if (entry.module !== HANDOVER_MODULE) return 0
  return entry.revisions.filter(
    (rev) => rev.toStatus === '已确认' && (rev.action === HANDOVER_CONFIRM_ACTION || rev.source === 'migration' || rev.source === 'legacy'),
  ).length
}
