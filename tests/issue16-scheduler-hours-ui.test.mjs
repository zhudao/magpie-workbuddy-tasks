// issue16-scheduler-hours-ui.test.mjs —— Issue #16 回归：
//   1. 排程窗口面板暴露全部 7 条腿（growth/mp/campaign/streak/buddy/travel/night），
//      避免历史/API 配置的 hours.night 或 hours.campaign 出现在「下一次运行」却无处修改或清空；
//   2. saveHours() 显式提交全部 7 键（留空即 [] 可清空旧配置），并对夜猫子白天时段给出提示。

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, "..")

test("Issue #16：dashboard/index.html 与 app.js 覆盖全部 7 条排程小时窗口（含 campaign / night）", () => {
  const html = readFileSync(join(ROOT, "dashboard", "index.html"), "utf8")
  const app = readFileSync(join(ROOT, "dashboard", "app.js"), "utf8")

  const ids = [
    "hoursGrowth",
    "hoursMp",
    "hoursCampaign",
    "hoursStreak",
    "hoursBuddy",
    "hoursTravel",
    "hoursNight",
  ]
  for (const id of ids) {
    assert.ok(html.includes(`id="${id}"`), `dashboard/index.html 缺少 #${id} 输入框`)
    assert.ok(app.includes(`#${id}`), `dashboard/app.js 未绑定 #${id}`)
  }

  assert.ok(html.includes('id="hoursExtra"'), "按需排程 3 项应放在可折叠的 #hoursExtra 区域")
  assert.match(app, /#hoursExtra/, "renderScheduler() 应控制 #hoursExtra 自动展开逻辑")
  assert.match(app, /campaign:\s*parseHoursInput\(/, "saveHours() 必须提交 hours.campaign")
  assert.match(app, /night:\s*nightHours/, "saveHours() 必须提交 hours.night，使留空保存可清空旧值")
  assert.match(app, /nightHours\.some\(\(h\)\s*=>\s*h\s*>=\s*8\s*&&\s*h\s*<\s*23\)/, "夜猫子配置在 08:00–22:59 时应提示有效窗口为 23:00–08:00")
})
