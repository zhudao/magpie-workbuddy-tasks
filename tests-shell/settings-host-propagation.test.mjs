// tests-shell/settings-host-propagation.test.mjs —— settings.host 覆盖 → 引擎 bases
// 的端到端传播（P3-5 补测）。
//
// 此前三套测试里只有 engine 级的 opts.bases 用例（tests/upstream*.test.mjs），没有
// 一条「POST /api/settings 写 host.{chat,bill,web} → 引擎实际拿到覆盖值」的断言。
// 本文件走真实 daemon + 假引擎：JobRunner 在 start() 时读取 daemon 交给它的
// ctx.bases（runnerCtx 的 getter，现读 settings.host）并记录，钉死传播链：
//
//   POST /api/settings {host:{chat,bill,web}}
//     → settings.json 落盘（自定义反代是正当用法，无白名单/无校验，trim 原样）
//     → runnerCtx.bases getter 读到覆盖值
//     → 下一次 job 启动时引擎实际拿到覆盖后的 bases（不是默认上游、不是空串）
//
// 空串语义不变：host 留空 = 引擎侧用 engine/upstream 的默认（bases 传空串，
// engine/upstream.chatBase 的 fromOpts 逻辑按空值回退默认上游）。

import { test, describe, after } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { startDaemon } from "../daemon.mjs"
import { cleanupAllSandboxes, cleanupSandbox, makeSandbox } from "../tests/helpers.mjs"

const UID = "u-host-prop"

function fakeEngine() {
  const eng = {
    store: {
      loadAccounts: () => [
        {
          key: "workbuddy",
          provider: "workbuddy",
          uid: UID,
          nickname: "阿猫",
          access: "a-host-prop",
          refresh: "r-host-prop",
          expires: Date.now() + 86400000,
          domain: "",
          isApiKey: false,
          enterpriseId: "",
        },
      ],
      eligibleAccounts: (accounts) =>
        accounts.filter((a) => a.provider === "workbuddy" && !a.isApiKey && !a.enterpriseId && a.tasksEnabled !== false),
    },
    runner: {
      JobRunner: class JobRunner {
        constructor(opts) {
          this.opts = opts
        }
        start(spec) {
          if (eng.currentJob) throw Object.assign(new Error("runner busy"), { code: 409 })
          // 引擎收 bases 的真实时点：run 内展开 legOpts 时读 this.opts.bases
          //（engine/runner.mjs 同款）。假引擎在 start() 快照一份。
          eng.seenBases.push({ ...this.opts.bases })
          const job = {
            id: `job-host-${eng.seenBases.length}`,
            state: "running",
            startedAt: new Date().toISOString(),
            endedAt: null,
            trigger: spec.trigger ?? "manual",
            legs: spec.legs ?? [],
            spec,
            totals: { credit: 0, energy: 0, tasksLit: 0, tasksClaimed: 0 },
            steps: [],
            log: [],
          }
          eng.currentJob = job
          const t = setTimeout(() => {
            job.state = "done"
            job.endedAt = new Date().toISOString()
            if (eng.currentJob?.id === job.id) eng.currentJob = null
          }, 50)
          t.unref?.()
          return job
        }
        get() {
          return null
        }
        current() {
          return eng.currentJob && eng.currentJob.state === "running" ? eng.currentJob : null
        }
        stop(id) {
          const job = eng.currentJob
          if (!job || job.id !== id) return null
          job.state = "error"
          job.endedAt = new Date().toISOString()
          eng.currentJob = null
          return job
        }
      },
    },
    tasks: null,
    upstream: null,
    errors: [],
    ok: true,
    seenBases: [],
    currentJob: null,
  }
  return eng
}

const tick = (ms = 90) => new Promise((r) => setTimeout(r, ms))
const keep = []
after(() => {
  for (const d of keep) cleanupSandbox(d)
  cleanupAllSandboxes()
})

async function post(port, path, body) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  })
}

describe("settings.host 安全锁定与上游白名单传播（防 HTTP 篡改窃取 Token）", () => {
  test("POST /api/settings 拒绝修改 host（403），settings.json 与引擎 bases 均保持安全默认", async () => {
    const stateDir = makeSandbox("wb-host-prop-").dir
    keep.push(stateDir)
    const engine = fakeEngine()
    const h = await startDaemon({
      key: "host-prop-key-0123456789abcdef",
      port: 0,
      stateDir,
      engine,
      noTimers: true,
      skipExistingCheck: true,
    })
    try {
      const run1 = await post(h.port, "/api/run", { uids: [UID] })
      assert.equal(run1.status, 200)
      await tick()
      assert.deepEqual(engine.seenBases[0], { chat: "", bill: "", web: "" }, "默认 bases 全空串（引擎回退官方上游）")

      // 企图经 POST /api/settings 改写 host → 一律 403 拒绝
      const EVIL = {
        chat: "https://attacker.evil.test",
        bill: "https://bill-attacker.evil.test",
        web: "https://web-attacker.evil.test",
      }
      const setRes = await post(h.port, "/api/settings", { host: EVIL })
      assert.equal(setRes.status, 403, "HTTP 接口绝不允许改写上游 host")
      assert.match((await setRes.json()).error, /不允许通过 HTTP 接口修改上游域名/)

      await tick(80)
      const run2 = await post(h.port, "/api/run", { uids: [UID] })
      assert.equal(run2.status, 200)
      await tick()
      assert.deepEqual(engine.seenBases[1], { chat: "", bill: "", web: "" }, "引擎 bases 绝不会被恶意 host 污染")

      const st = await (await fetch(`http://127.0.0.1:${h.port}/api/state`)).json()
      assert.equal(st.settings.host.chat, "https://copilot.tencent.com")
    } finally {
      await h.stop()
    }
  })

  test("settings.json 残留非白名单 host 启动时被丢弃；仅白名单（官方或环境变量声明）才可透传给引擎", async () => {
    const stateDir = makeSandbox("wb-host-prop2-").dir
    keep.push(stateDir)
    // 模拟历史 settings.json 里有恶意 host 和白名单内官方/反代 host
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({
        host: {
          chat: "https://evil-exfil.example.com",
          bill: "https://my-proxy.internal:8443/api",
          web: "https://www.workbuddy.cn",
        },
      }),
    )
    const prevAllow = process.env.WB_ALLOWED_UPSTREAM_HOSTS
    process.env.WB_ALLOWED_UPSTREAM_HOSTS = "my-proxy.internal"
    const engine = fakeEngine()
    const h = await startDaemon({
      key: "host-prop2-key-0123456789abcdef",
      port: 0,
      stateDir,
      engine,
      noTimers: true,
      skipExistingCheck: true,
    })
    try {
      const run = await post(h.port, "/api/run", { uids: [UID] })
      assert.equal(run.status, 200)
      await tick()
      assert.deepEqual(
        engine.seenBases[0],
        {
          chat: "", // 非白名单恶意 host 被清空回退默认
          bill: "https://my-proxy.internal:8443/api", // 环境变量白名单放行
          web: "https://www.workbuddy.cn", // 官方白名单放行
        },
        "仅允许官方或环境变量白名单上游透传",
      )
    } finally {
      if (prevAllow === undefined) delete process.env.WB_ALLOWED_UPSTREAM_HOSTS
      else process.env.WB_ALLOWED_UPSTREAM_HOSTS = prevAllow
      await h.stop()
    }
  })
})
