import { createApp } from 'vue'

import App from './App.vue'
import router from './router'
import { bootstrapLedger, initLedgerBridge } from './data/ledger-store'
import './styles/global.css'

// 打开页面即完成旧台账 → 独立登记版本台账的迁移/引导（同步读 localStorage）。
bootstrapLedger()
// 安装旧台账 ↔ 版本台账的跨页面对账桥（storage / 聚焦时合并旧页面确认）。
initLedgerBridge()

const app = createApp(App)
app.use(router)
app.mount('#app')
