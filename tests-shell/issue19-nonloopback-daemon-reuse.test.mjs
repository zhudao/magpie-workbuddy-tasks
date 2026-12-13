// tests-shell/issue19-nonloopback-daemon-reuse.test.mjs —— issue #19 回归：
//
// 生产症状（issue #19）：用户把守护进程绑定到非 127.0.0.1 地址（如 Docker 网桥
// 172.18.0.1）时，probeDaemon / shutdownDaemon / makeDaemonClient 全程硬编码
// 127.0.0.1，导致：
//   1. ensureDaemon 首次拉起超时报错，但子进程实际活着；
//   2. 宿主每 30s watchdog 探活失败再次拉起新 daemon，旧进程不退场；
//   3. 新老 daemon 的 foreignLiveDaemonInDaemonJson() 同样探 127.0.0.1 失败，
//      既不拒双开也不让位，10 轮耗尽 4390–4399 后全部掉到随机端口，最终 OOM。
//
// 本文件钉住四条不变量：
//   1. probeHostFor / probeHostsFor / formatHttpHost / daemonUrl / watchdogDelayMs 口径；
//   2. 非 127.0.0.1 具体地址（127.0.0.2，与 172.18.0.1 同属非回环白名单 IP）下，
//      ensureDaemon 复用已有健康进程、makeDaemonClient 可通、bind 后写前复查
//      能拦截双开、shutdownDaemon 能按真实 host 关停；
//   3. IPv6 地址（::1）下探测/复用/关停全链路方括号格式正确；
//   4. 独立 daemon.mjs 进程在存在 HTTP keep-alive 连接时收到 shutdown 也能真正退出，
//      且 staleSpawnPid 能回收上次卡死的自拉起进程。

import { test, describe, after } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import http from "node:http"
import net from "node:net"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { startDaemon } from "../daemon.mjs"
import { _internal } from "../index.mjs"
import {
  PLUGIN_NAME,
  daemonUrl,
  ensureDaemon,
  formatHttpHost,
  pidAlive,
  probeDaemon,
  probeHostFor,
  probeHostsFor,
  shutdownDaemon,
  stateDirFor,
} from "../lifecycle.mjs"
import { cleanupAllSandboxes, makeSandbox } from "../tests/helpers.mjs"

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url))
const DAEMON_PATH = fileURLToPath(new URL("../daemon.mjs", import.meta.url))

after(() => {
  cleanupAllSandboxes()
})

const tick = (ms = 100) => new Promise((r) => setTimeout(r, ms))

async function waitFor(pred, deadlineMs, what) {
  const deadline = Date.now() + deadlineMs
  while (Date.now() < deadline) {
    const v = await pred()
    if (v) return v
    await tick(150)
  }
  throw new Error(`等待超时：${what}`)
}

async function freePortOn(host) {
  return new Promise((ok) => {
    const s = net.createServer()
    s.listen(0, host, () => {
      const port = s.address().port
      s.close(() => ok(port))
    })
  })
}

describe("issue #19：probeHostFor / daemonUrl / watchdogDelayMs 纯函数口径", () => {
  test("probeHostFor / probeHostsFor / formatHttpHost / daemonUrl 映射正确", () => {
    assert.equal(probeHostFor(undefined), "127.0.0.1")
    assert.equal(probeHostFor(""), "127.0.0.1")
    assert.equal(probeHostFor("0.0.0.0"), "127.0.0.1")
    assert.equal(probeHostFor("127.0.0.1"), "127.0.0.1")
    assert.equal(probeHostFor("172.18.0.1"), "172.18.0.1")
    assert.equal(probeHostFor("::"), "::1")
    assert.equal(probeHostFor("[::1]"), "::1")

    assert.deepEqual(probeHostsFor("0.0.0.0"), ["127.0.0.1"])
    assert.deepEqual(probeHostsFor("::"), ["::1", "127.0.0.1"])
    assert.deepEqual(probeHostsFor("172.18.0.1"), ["172.18.0.1"])

    assert.equal(formatHttpHost("172.18.0.1"), "172.18.0.1")
    assert.equal(formatHttpHost("::1"), "[::1]")
    assert.equal(formatHttpHost("[::1]"), "[::1]")

    assert.equal(daemonUrl({ host: "172.18.0.1", port: 4390 }, "/api/state"), "http://172.18.0.1:4390/api/state")
    assert.equal(daemonUrl({ host: "0.0.0.0", port: 4390 }, "/api/hello"), "http://127.0.0.1:4390/api/hello")
    assert.equal(daemonUrl({ host: "::1", port: 4390 }, "/api/hello"), "http://[::1]:4390/api/hello")
  })

  test("watchdog 连续失败指数退避：30s → 60s → 120s → 240s → 300s 上限", () => {
    const { WATCHDOG_BASE_MS, WATCHDOG_MAX_MS, watchdogDelayMs } = _internal
    assert.equal(WATCHDOG_BASE_MS, 30_000)
    assert.equal(WATCHDOG_MAX_MS, 300_000)
    assert.equal(watchdogDelayMs(0), 30_000)
    assert.equal(watchdogDelayMs(1), 60_000)
    assert.equal(watchdogDelayMs(2), 120_000)
    assert.equal(watchdogDelayMs(3), 240_000)
    assert.equal(watchdogDelayMs(4), 300_000)
    assert.equal(watchdogDelayMs(10), 300_000)
  })
})

describe("issue #19：非 127.0.0.1 地址下守护进程复用、客户端直连与双开拦截", () => {
  test("addr=127.0.0.2：连续 ensureDaemon 复用同一进程（不重复 spawn）、makeDaemonClient 可通、双开被拒、shutdown 可退", async () => {
    const cfgDir = makeSandbox("wb-i19-127002-").dir
    const stateDir = stateDirFor(cfgDir)
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(cfgDir, "plugins.json"), JSON.stringify({ plugins: [{ spec: "github:me/magpie-workbuddy-tasks" }] }))
    const port = await freePortOn("127.0.0.2")

    const r1 = await ensureDaemon({ cfgDir, pluginDir: PLUGIN_ROOT, addr: "127.0.0.2", port, budgetMs: 20000 })
    try {
      assert.equal(r1.error, undefined, `首次拉起不应超时报错：${r1.error ?? ""}`)
      assert.equal(r1.spawned, true)
      assert.equal(r1.info?.host, "127.0.0.2")
      assert.equal(r1.info?.port, port)

      // 127.0.0.1 上必须确实不通（证明确实只绑在 127.0.0.2，没有 127.0.0.1 兜底）
      assert.equal(await probeDaemon(port, r1.info.key, 400, "127.0.0.1"), null)
      const hello = await probeDaemon(port, r1.info.key, 1500, "127.0.0.2")
      assert.equal(hello?.name, PLUGIN_NAME)
      assert.equal(hello?.pid, r1.info.pid)

      // 模拟 30s watchdog 再次调用 ensureDaemon：必须复用，绝不能再 spawn 新进程
      const r2 = await ensureDaemon({ cfgDir, pluginDir: PLUGIN_ROOT, addr: "127.0.0.2", port, budgetMs: 20000 })
      assert.equal(r2.error, undefined)
      assert.equal(r2.spawned, false, "非 127.0.0.1 地址的健康守护进程必须被复用")
      assert.equal(r2.info?.pid, r1.info.pid)
      assert.equal(r2.info?.port, port)

      // makeDaemonClient 也要能打通 127.0.0.2
      const client = _internal.makeDaemonClient(async () => r2.info)
      const st = await client.call("GET", "/api/hello")
      assert.equal(st.ok, true)
      assert.equal(st.data?.pid, r1.info.pid)

      // bind 后写前复查（foreignLiveDaemonInDaemonJson）也必须按 prev.host 探测到赢家并拒绝双开
      await assert.rejects(
        () =>
          startDaemon({
            stateDir,
            cfgDir,
            host: "127.0.0.2",
            port: 0,
            engine: { store: { loadAccounts: () => [], eligibleAccounts: () => [] }, runner: null, tasks: null, upstream: null, errors: [], ok: false },
            noTimers: true,
            skipExistingCheck: true,
          }),
        (e) => e.code === "WB_DAEMON_ALREADY_RUNNING",
      )

      // shutdownDaemon 也必须走 127.0.0.2 关停
      const shut = await shutdownDaemon(r1.info)
      assert.equal(shut, true)
      await waitFor(() => !pidAlive(r1.info.pid), 10000, "127.0.0.2 守护进程退出")
    } finally {
      if (r1?.info && pidAlive(r1.info.pid)) {
        await shutdownDaemon(r1.info).catch(() => {})
      }
    }
  })

  test("addr=::1（IPv6）：probeDaemon / ensureDaemon 复用 / shutdownDaemon 全链路正常", async () => {
    const cfgDir = makeSandbox("wb-i19-ipv6-").dir
    const stateDir = stateDirFor(cfgDir)
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(cfgDir, "plugins.json"), JSON.stringify({ plugins: [{ spec: "github:me/magpie-workbuddy-tasks" }] }))
    const port = await freePortOn("::1")

    const r1 = await ensureDaemon({ cfgDir, pluginDir: PLUGIN_ROOT, addr: "::1", port, budgetMs: 20000 })
    try {
      assert.equal(r1.error, undefined, `::1 拉起不应报错：${r1.error ?? ""}`)
      assert.equal(r1.spawned, true)
      assert.equal(r1.info?.host, "::1")
      assert.equal(r1.info?.port, port)

      const r2 = await ensureDaemon({ cfgDir, pluginDir: PLUGIN_ROOT, addr: "::1", port, budgetMs: 20000 })
      assert.equal(r2.error, undefined)
      assert.equal(r2.spawned, false, "::1 守护进程必须被复用")
      assert.equal(r2.info?.pid, r1.info.pid)

      const shut = await shutdownDaemon(r1.info)
      assert.equal(shut, true)
      await waitFor(() => !pidAlive(r1.info.pid), 10000, "::1 守护进程退出")
    } finally {
      if (r1?.info && pidAlive(r1.info.pid)) {
        await shutdownDaemon(r1.info).catch(() => {})
      }
    }
  })
})

describe("issue #19：退场彻底性与超时子进程回收", () => {
  test("独立 daemon.mjs 存在 keep-alive 连接时收到 /api/shutdown 仍能迅速退出", async () => {
    const cfgDir = makeSandbox("wb-i19-keepalive-").dir
    const stateDir = stateDirFor(cfgDir)
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(cfgDir, "plugins.json"), JSON.stringify({ plugins: [{ spec: "github:me/magpie-workbuddy-tasks" }] }))
    const port = await freePortOn("127.0.0.1")

    const child = spawn(process.execPath, [DAEMON_PATH, "--cfg", cfgDir, "--state", stateDir, "--port", String(port)], {
      stdio: "ignore",
      env: { ...process.env },
    })
    let exited = false
    child.once("exit", () => {
      exited = true
    })

    const agent = new http.Agent({ keepAlive: true })
    try {
      await waitFor(async () => (await probeDaemon(port, null).catch(() => null))?.pid === child.pid, 20000, "独立 daemon 就绪")
      // 建立一条空闲 HTTP keep-alive 连接并故意不主动销毁，模拟浏览器/fetch 池挂着连接
      await new Promise((ok, bad) => {
        const req = http.get({ host: "127.0.0.1", port, path: "/api/hello", agent }, (res) => {
          res.resume()
          res.on("end", ok)
        })
        req.on("error", bad)
      })

      const shut = await shutdownDaemon({ pid: child.pid, port, host: "127.0.0.1" })
      assert.equal(shut, true)
      await waitFor(() => exited, 5000, "存在 keep-alive 连接的 daemon 必须退出")
    } finally {
      agent.destroy()
      if (!exited && child.exitCode === null) child.kill("SIGKILL")
    }
  })

  test("staleSpawnPid：上次未就绪的子进程在下次 ensureDaemon 时被清理后再拉新进程", async () => {
    const cfgDir = makeSandbox("wb-i19-stale-spawn-").dir
    const stateDir = stateDirFor(cfgDir)
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(cfgDir, "plugins.json"), JSON.stringify({ plugins: [{ spec: "github:me/magpie-workbuddy-tasks" }] }))

    // 模拟一个名字含 daemon.mjs 的卡死假子进程（Linux /proc/<pid>/cmdline 校验也能通过）
    const hung = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "daemon.mjs"], { stdio: "ignore" })
    let hungExited = false
    hung.once("exit", () => {
      hungExited = true
    })
    const port = await freePortOn("127.0.0.1")
    let r = null
    try {
      assert.ok(pidAlive(hung.pid))
      r = await ensureDaemon({
        cfgDir,
        pluginDir: PLUGIN_ROOT,
        port,
        budgetMs: 20000,
        staleSpawnPid: hung.pid,
      })
      assert.equal(r.error, undefined)
      assert.equal(r.spawned, true)
      await waitFor(() => hungExited || !pidAlive(hung.pid), 5000, "旧超时子进程被清理")
    } finally {
      if (!hungExited && hung.exitCode === null) hung.kill("SIGKILL")
      if (r?.info && pidAlive(r.info.pid)) {
        await shutdownDaemon(r.info).catch(() => {})
      }
    }
  })
})
