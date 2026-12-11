# 光缆巡检记录

登记光缆区段与杆塔信息，管理光时域测试与故障定位，生成巡线报告与统计。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 光缆区段 | `segment` | 光缆区段 | 区段编号、起点位置、终点位置 |
| 杆塔记录 | `pole` | 杆塔记录 | 杆塔编号、杆塔类型、经纬坐标 |
| 光时域测试 | `ot` | 光时域测试 | 区段编号、测试波长、衰减值 |
| 接头记录 | `splice` | 接头记录 | 接头编号、接头位置、熔接损耗 |
| 路径变更 | `route` | 路径变更 | 原路径、新路径、变更原因 |
| 故障定位 | `fault` | 故障定位 | 区段编号、断点距离、发现时间 |
| 抢修记录 | `recover` | 抢修记录 | 故障编号、抢修方案、恢复时间 |
| 余量记录 | `margin` | 余量记录 | 区段编号、备缆长度、盘留位置 |
| 仪器台账 | `device` | 仪器台账 | 仪器编号、仪器型号、校准日期 |
| 现场照片 | `photo` | 现场照片 | 照片编号、拍摄对象、杆塔编号 |
| 鸟害记录 | `colony` | 鸟害记录 | 区段编号、鸟粪等级、防护措施 |
| 标识标记 | `posted` | 标识标记 | 标桩编号、标桩类型、位置描述 |
| 巡线合同 | `contract` | 巡线合同 | 合同文档号、巡线范围、服务商名 |
| 巡线安排 | `plan` | 巡线安排 | 区段编号、计划日期、巡线人员 |
| 巡线报告 | `report` | 巡线报告 | 巡线日期、区段编号、发现问题 |
| 资料归档 | `archive` | 资料归档 | 档案编号、归档日期、档案类型 |
| 统计数据 | `stats` | 统计数据 | 统计月份、巡线里程、故障次数 |
| 巡线交接 | `handover` | 巡线交接 | 交出人员、接手人员、交接区段 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `fiber-patrol-desk:entries` 与
  `fiber-patrol-desk:ledger:v2` 两项，或调用 `resetModule(模块)`。

## 巡线交接：独立登记版本台账与旧数据迁移

巡线交接（`handover`）的数据层已从旧版扁平台账升级为**每条登记拥有独立版本**的台账：

| 存储键 | 格式 | 使用者 |
| --- | --- | --- |
| `fiber-patrol-desk:entries` | 旧版 `Record<模块, EntryRow[]>`（行内只有「生效版本」文本） | 迁移来源；上线后仍可能打开的旧页面 `legacy.html` 继续读写 |
| `fiber-patrol-desk:ledger:v2` | 版本台账文档（`format: fiber-patrol:versioned-ledger`），每条登记含 `version` 与 `revisions` 版本链、签收事实与计划联动记录 | 新版工作台唯一主数据源 |

迁移与并发规则（核心逻辑在 `src/data/ledger-core.ts`，持久化/对账在
`src/data/ledger-store.ts`）：

1. 首次打开新构建时，旧键数据按旧应用的「示例合并」语义 **1:1 迁入**版本台账，
   保留未签收交接（草稿/待确认）与已确认接收记录的原状态、原交出/接手人；
   旧记录里为空的「生效版本」补为该登记的独立首版本 `V1`。
2. 同一区段可以存在两名不同经办人（例如一笔历史已确认的陈海涛、一笔待确认的
   林晚晴）。迁移只逐行搬运，**不会**把历史已确认的接手派生为新的未办记录；
   历史接收人仍可在交接页用「接手人员」筛选查到。
3. 交接页顶部的「旧台账待办恢复」列出所有未签收旧待办；点「恢复办理」（或
   打开 `/handover/recover/<id>`、`/handover?recover=<id>`）进入聚焦恢复面，
   核对原待办后点「确认交接」。390×844 视口下确认动作位于页首 810px 以内。
4. 上线后旧页面（构建产物 `legacy.html`，源码 `src/legacy/legacy-app.ts`）仍可能
   用旧键提交确认。新页面在挂载、窗口聚焦、收到跨标签 `storage` 事件以及每次动作前
   都会对账旧键：按稳定事件键幂等合并，重开后能辨认实际办到的步骤；旧页面确认与
   迁移并发时，同一笔交接**最多恢复一次有效签收**（重复确认返回幂等结果，不追加版本）。
5. 交接确认后，按「交接区段 + 巡线人员」匹配实际的 `plan`（巡线安排）待办并推进为
   已确认、追加联动版本与备注；其他区段与其他计划不受影响。新版动作会把受影响模块
   按旧扁平行回写旧键，供旧页面核对。

核验：`npm test`（含 `tests/ledger-migration.test.ts` 的迁移/并发断言）；
端到端可用 Playwright + 系统 Chromium（390×844）按场景注入旧键数据后走查
`/handover` 与 `/legacy.html`。

## 路线图册（多页构建）

`desk.html`（`desk.js` + `profile.js`）是独立的「现场路线图册」静态页，
与主工作台共用同一 Vite 构建（`rollupOptions.input` 含 `app / desk / legacy`），
主页面顶部导航可返回该图册。
