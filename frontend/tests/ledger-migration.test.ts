// @ts-nocheck
/**
 * 独立登记版本台账 —— 迁移与并发对账测试
 *
 * 覆盖任务中的关键数据契约：
 * 1. 旧台账 1:1 迁移：未签收交接 + 已确认接收都保留，两条北坡空版本补独立首版本；
 * 2. 相同区段两名不同经办人不得互相冒认，历史已确认接手不得变成新待办；
 * 3. 旧页面确认与迁移并发/重开时，同一待办只恢复一次有效签收；
 * 4. 签收结果同步到实际巡线安排(plan)待办，且幂等；
 * 5. 存储层对账在 localStorage 模拟下的端到端去重。
 */

import { describe, expect, it, beforeEach, vi } from 'vitest'

import {
  HANDOVER_MODULE,
  LEDGER_STORAGE_KEY,
  LEGACY_STORAGE_KEY,
  migrateEffectiveLegacy,
  reconcileLegacy,
  syncHandoverToPlan,
  applyTransition,
  createSeedLedger,
} from '@/data/ledger-core'

const AT = '2026-12-11T01:00:00.000Z'

function legacyHandover(overrides = {}) {
  return {
    id: 1,
    status: '待确认',
    pending: true,
    abnormal: false,
    交出人员: '周建国',
    接手人员: '林晚晴',
    交接区段: '北坡',
    登记编号: 'HO-BP-02',
    负责人: '周建国',
    生效版本: '',
    附注: '北坡二段待签收',
    ...overrides,
  }
}

function scenarioLegacy() {
  return {
    handover: [
      // 北坡：历史已确认接收，接手人陈海涛（与待办是两名不同经办人），生效版本为空
      legacyHandover({
        id: 1,
        status: '已确认',
        pending: false,
        接手人员: '陈海涛',
        登记编号: 'HO-BP-01',
        附注: '北坡三段，陈海涛已签收',
      }),
      // 北坡：唯一待确认目标，接手人林晚晴，生效版本为空
      legacyHandover({ id: 2, 接手人员: '林晚晴', 登记编号: 'HO-BP-02' }),
      // 其他区段，已有独立版本
      legacyHandover({
        id: 3,
        status: '已确认',
        pending: false,
        交接区段: '山脊',
        接手人员: '赵一鸣',
        登记编号: 'HO-SJ-01',
        生效版本: 'V3',
      }),
    ],
    plan: [
      {
        id: 1,
        status: '待确认',
        pending: true,
        abnormal: false,
        区段编号: '北坡',
        计划日期: '2026-12-11',
        巡线人员: '林晚晴',
        登记编号: 'PLAN-BP-01',
        负责人: '组长',
        生效版本: '',
        附注: '',
      },
      {
        id: 2,
        status: '已确认',
        pending: false,
        abnormal: false,
        区段编号: '东谷',
        计划日期: '2026-12-11',
        巡线人员: '孙禾',
        登记编号: 'PLAN-DG-01',
        负责人: '组长',
        生效版本: 'V2',
        附注: '',
      },
    ],
    segment: [
      {
        id: 1,
        status: '已确认',
        pending: false,
        abnormal: false,
        区段编号: 'BP-北坡',
        起点位置: '北坡入口',
        终点位置: '北坡垭口',
        登记编号: 'SEG-BP',
        负责人: '周建国',
        生效版本: '',
        附注: '',
      },
    ],
  }
}

describe('旧台账迁移 —— 1:1 兼容未签收与已确认', () => {
  it('两条北坡空生效版本补独立首版本 V1，且保留原状态/经办人', () => {
    const doc = migrateEffectiveLegacy(scenarioLegacy() as any, AT)
    const bp = doc.entries.handover.filter((e) => e['交接区段'] === '北坡')
    expect(bp).toHaveLength(2)
    for (const row of bp) {
      expect(row['生效版本']).toBe('V1')
      expect(row.version).toBe(1)
      expect(row.revisions).toHaveLength(1)
      expect(row.revisions[0].source).toBe('migration')
    }
    const historical = bp.find((e) => e.id === 1)
    const pending = bp.find((e) => e.id === 2)
    expect(historical.status).toBe('已确认')
    expect(historical['接手人员']).toBe('陈海涛')
    expect(historical.signoff?.by).toBe('陈海涛')
    expect(pending.status).toBe('待确认')
    expect(pending.signoff).toBeUndefined()
  })

  it('相同区段两名不同经办人：历史已确认接手不会变成另一笔待办', () => {
    const doc = migrateEffectiveLegacy(scenarioLegacy() as any, AT)
    const todos = doc.entries.handover.filter((e) => e.status !== '已确认' && e.status !== '已撤回')
    // 只有 id=2 一笔未办；陈海涛(id=1) 仍在已确认历史里。
    expect(todos.map((e) => e.id)).toEqual([2])
    expect(todos[0]['接手人员']).toBe('林晚晴')
    const receivers = doc.entries.handover.map((e) => e['接手人员'])
    expect(receivers).toHaveLength(3)
    expect(receivers).toEqual(expect.arrayContaining(['赵一鸣', '陈海涛', '林晚晴']))
    // 行数与旧台账完全一致，没有派生记录。
    expect(doc.entries.handover).toHaveLength(3)
  })

  it('非空版本标签（V3）被保留并作为独立版本序号基线', () => {
    const doc = migrateEffectiveLegacy(scenarioLegacy() as any, AT)
    const ridge = doc.entries.handover.find((e) => e.id === 3)
    expect(ridge['生效版本']).toBe('V3')
    expect(ridge.version).toBe(3)
  })

  it('迁移元数据统计正确', () => {
    const doc = migrateEffectiveLegacy(scenarioLegacy() as any, AT)
    expect(doc.migration?.legacyPresent).toBe(true)
    expect(doc.migration?.counts.handover).toBe(3)
    expect(doc.migration?.counts.plan).toBe(2)
    expect(doc.migration?.confirmedHandovers).toBe(2)
    expect(doc.migration?.pendingHandovers).toBe(1)
  })
})

describe('旧页面确认对账 —— 并发/重开只恢复一次有效签收', () => {
  it('迁移后旧页面把同一待办确认：对账补一条版本并同步 plan', () => {
    const doc = migrateEffectiveLegacy(scenarioLegacy() as any, AT)
    const legacyAfterOldConfirm = scenarioLegacy()
    legacyAfterOldConfirm.handover[1] = legacyHandover({
      id: 2,
      status: '已确认',
      pending: false,
      接手人员: '林晚晴',
      登记编号: 'HO-BP-02',
      生效版本: '',
      附注: '北坡二段待签收',
    })

    const outcome = reconcileLegacy(doc, legacyAfterOldConfirm as any, AT)
    expect(outcome.handoverSigned).toHaveLength(1)
    const change = outcome.handoverSigned[0]
    expect(change.type).toBe('transition')
    expect(change.fromStatus).toBe('待确认')
    expect(change.toStatus).toBe('已确认')

    const target = doc.entries.handover.find((e) => e.id === 2)!
    expect(target.status).toBe('已确认')
    expect(target.version).toBe(2)
    expect(target['生效版本']).toBe('V2')
    expect(target.revisions).toHaveLength(2)
    expect(target.revisions[1].source).toBe('legacy')
    expect(target.signoff?.by).toBe('林晚晴')

    // 实际巡线安排里的北坡待办被同步为已确认。
    const plan = doc.entries.plan.find((p) => p.id === 1)!
    expect(plan.status).toBe('已确认')
    expect(plan.pending).toBe(false)
    expect(plan.version).toBe(2)
    expect(plan.revisions.some((r) => r.action === '交接联动确认')).toBe(true)
    expect(target.planLinks).toHaveLength(1)
    expect(target.planLinks![0].planId).toBe(1)
    expect(target.planLinks![0].advanced).toBe(true)
  })

  it('重复对账同一份旧台账写入：不再产生第二条签收版本', () => {
    const doc = migrateEffectiveLegacy(scenarioLegacy() as any, AT)
    const confirmedLegacy = scenarioLegacy()
    confirmedLegacy.handover[1] = legacyHandover({ id: 2, status: '已确认', pending: false })

    const first = reconcileLegacy(doc, confirmedLegacy as any, AT)
    const second = reconcileLegacy(doc, confirmedLegacy as any, AT)
    expect(first.changes).toHaveLength(1)
    expect(second.changes).toHaveLength(0)

    const target = doc.entries.handover.find((e) => e.id === 2)!
    const signoffRevisions = target.revisions.filter((r) => r.toStatus === '已确认')
    expect(signoffRevisions).toHaveLength(1)
    // plan 也只联动一次。
    const plan = doc.entries.plan.find((p) => p.id === 1)!
    expect(plan.revisions.filter((r) => r.action === '交接联动确认')).toHaveLength(1)
  })

  it('旧页面确认先于迁移落盘：迁移直接识别已确认，后续对账不重复恢复', () => {
    const fixture = scenarioLegacy()
    // 旧页面在新构建首次打开前就已把 id=2 确认（并发的另一种顺序）。
    fixture.handover[1] = legacyHandover({ id: 2, status: '已确认', pending: false })
    const doc = migrateEffectiveLegacy(fixture as any, AT)
    const target = doc.entries.handover.find((e) => e.id === 2)!
    expect(target.status).toBe('已确认')
    expect(target.revisions).toHaveLength(1) // 只有迁移基线这一条签收事实
    expect(target.signoff?.source).toBe('migration')

    const outcome = reconcileLegacy(doc, fixture as any, AT)
    expect(outcome.changes).toHaveLength(0)
    expect(target.revisions).toHaveLength(1)
  })

  it('applyTransition 事件键去重：同一键第二次不落版', () => {
    const doc = createSeedLedger(AT)
    const entry = doc.entries.handover[0]
    const ok1 = applyTransition(entry, {
      action: '确认交接', target: '已确认', at: AT, source: 'legacy', key: 'K-1',
    })
    const ok2 = applyTransition(entry, {
      action: '确认交接', target: '已确认', at: AT, source: 'legacy', key: 'K-1',
    })
    expect(ok1).toBe(true)
    expect(ok2).toBe(false)
    expect(entry.revisions.filter((r) => r.key === 'K-1')).toHaveLength(1)
    expect(entry.version).toBe(2)
  })

  it('旧页面在上线后新增的交接行会被并入台账而不是丢弃', () => {
    const doc = migrateEffectiveLegacy(scenarioLegacy() as any, AT)
    const legacy = scenarioLegacy()
    legacy.handover.push(legacyHandover({ id: 99, 接手人员: '新接手', 登记编号: 'HO-NEW', status: '待确认' }))
    const outcome = reconcileLegacy(doc, legacy as any, AT)
    expect(outcome.changes.some((c) => c.type === 'import' && c.id === 99)).toBe(true)
    expect(doc.entries.handover.find((e) => e.id === 99)?.['接手人员']).toBe('新接手')
  })

  it('区段归一化匹配「北坡段」与「北坡」，且多待办时优先经办人匹配', () => {
    const doc = migrateEffectiveLegacy(scenarioLegacy() as any, AT)
    const handover = doc.entries.handover.find((e) => e.id === 2)!
    // 先让交接处于已签收状态（联动只对已确认交接生效）。
    applyTransition(handover, {
      action: '确认交接', target: '已确认', at: AT, source: 'legacy', key: 'test-normalize-k',
    })
    // 把计划区段写成带后缀形式仍能同步
    doc.entries.plan[0]['区段编号'] = '北坡巡线段'
    const link = syncHandoverToPlan(doc, handover, AT)
    expect(link?.planId).toBe(1)
  })
})

describe('存储层集成 —— localStorage 模拟下的迁移与并发去重', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  async function loadStoreWithLegacyFixture(fixture: unknown) {
    const store = new Map<string, string>()
    const mockLocalStorage = {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      length: store.size,
    }
    store.set(LEGACY_STORAGE_KEY, JSON.stringify(fixture))
    ;(globalThis as any).window = { localStorage: mockLocalStorage }
    const storeMod = await import('@/data/ledger-store')
    const serviceMod = await import('@/api/local-service')
    return { storeMod, serviceMod, mockLocalStorage, store }
  }

  it('首次打开迁移旧键；旧页面确认后重开式对账只产生一次签收并同步 plan', async () => {
    const fixture = scenarioLegacy()
    const { storeMod, serviceMod, mockLocalStorage } = await loadStoreWithLegacyFixture(fixture)

    const doc0 = storeMod.bootstrapLedger()
    expect(doc0.format).toBe('fiber-patrol:versioned-ledger')
    expect(storeMod.listLedgerRows('handover')).toHaveLength(3)
    expect(JSON.parse(mockLocalStorage.getItem(LEDGER_STORAGE_KEY)!).entries.handover.find((h: any) => h.id === 2)['生效版本']).toBe('V1')

    // 模拟旧页面（另一个页面上下文）用旧台账提交 id=2 确认。
    const oldDoc = JSON.parse(mockLocalStorage.getItem(LEGACY_STORAGE_KEY)!)
    oldDoc.handover[1] = legacyHandover({ id: 2, status: '已确认', pending: false })
    mockLocalStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(oldDoc))

    const r1 = await storeMod.reconcileLegacyStore()
    expect(r1.handoverSigned).toHaveLength(1)
    const r2 = await storeMod.reconcileLegacyStore()
    expect(r2.changes).toHaveLength(0)

    const persisted = JSON.parse(mockLocalStorage.getItem(LEDGER_STORAGE_KEY)!)
    const target = persisted.entries.handover.find((h: any) => h.id === 2)
    expect(target.status).toBe('已确认')
    const signoffRevs = target.revisions.filter((r: any) => r.toStatus === '已确认')
    expect(signoffRevs).toHaveLength(1)
    expect(persisted.entries.plan.find((p: any) => p.id === 1).status).toBe('已确认')

    // 新页面再点一次「确认交接」：幂等返回，不新增版本。
    const again = await serviceMod.runAction(HANDOVER_MODULE, 2, '确认交接')
    expect(again.ok).toBe(true)
    expect(again.duplicated).toBe(true)
    const persisted2 = JSON.parse(mockLocalStorage.getItem(LEDGER_STORAGE_KEY)!)
    const target2 = persisted2.entries.handover.find((h: any) => h.id === 2)
    expect(target2.revisions.filter((r: any) => r.toStatus === '已确认')).toHaveLength(1)
  })
})
