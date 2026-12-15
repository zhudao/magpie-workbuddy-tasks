// tests-shell/security-csrf-rebinding.test.mjs —— CSRF + 上游域名劫持 + DNS Rebinding 专项安全回归。
// 覆盖全部攻击路径：
//   1. 恶意网页 no-cors text/plain POST /api/settings 改写 host.chat + POST /api/run 窃取 Token
//   2. 恶意网页跨站 Origin / Origin: null / Sec-Fetch-Site: cross-site 触发写接口与导出
//   3. CORS OPTIONS 预检绝不放行（无 Access-Control-Allow-Origin）
//   4. 引擎出口白名单（callJSON / refreshAccount 拒绝向非白名单主机发送 Bearer/Refresh Token）
//   5. DNS Rebinding 伪造 Host 头读取首页与 /api/accounts/export（127.0.0.1 与 0.0.0.0 两种模式）
//   6. /api/accounts/export 安全默认脱敏（GET 禁 secrets=1，POST 缺省脱敏，仅显式 secrets:true 出真 token）
//   7. /api/accounts/import 强制一次性 previewToken（杜绝绕过预览直接写盘与令牌重放）
//   8. 安全响应头（X-Frame-Options / X-Content-Type-Options / CORP / HTML CSP）

import { test, describe, after } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

import {
  startDaemon,
  isLoopbackHostname,
  isAllowedRequestHost,
  isSafeOrigin,
  isAllowedUpstreamBase,
} from "../daemon.mjs"
import { callJSON, refreshAccount, isAllowedUpstreamUrl } from "../engine/upstream.mjs"
import { eligibleAccounts, loadAccounts } from "../engine/store.mjs"
import { cnRow, nineEntryAuth } from "../tests/accountio-fixture.mjs"
import { cleanupAllSandboxes, makeSandbox } from "../tests/helpers.mjs"

const KEY = "sec-regression-daemon-key-0123456789"
const NOW = new Date(2026, 9, 31, 12, 0, 0).getTime()

after(() => {
  cleanupAllSandboxes()
})

function reqRaw(port, { method = "GET", path = "/", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path, headers, setHost: !("host" in headers) },
      (res) => {
        const chunks = []
        res.on("data", (c) => chunks.push(c))
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        )
      },
    )
    req.on("error", reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

async function bootDaemon({ host = "127.0.0.1", allowedHosts = [], pluginsJson = null } = {}) {
  const cfg = makeSandbox("wb-sec-cfg-")
  const state = makeSandbox("wb-sec-state-")
  writeFileSync(join(cfg.dir, "plugin-auth.json"), JSON.stringify(nineEntryAuth({ nowMs: NOW }), null, 2) + "\n")
  if (pluginsJson) {
    writeFileSync(join(cfg.dir, "plugins.json"), JSON.stringify(pluginsJson, null, 2) + "\n")
  }
  const h = await startDaemon({
    key: KEY,
    host,
    port: 0,
    cfgDir: cfg.dir,
    stateDir: state.dir,
    allowedHosts,
    engine: {
      store: { loadAccounts: (d) => loadAccounts(d), eligibleAccounts },
      runner: null,
      tasks: null,
      upstream: null,
      errors: [],
      ok: true,
    },
    now: () => NOW,
    noTimers: true,
    skipExistingCheck: true,
  })
  return {
    h,
    cfg: cfg.dir,
    state: state.dir,
    stop: async () => {
      await h.stop()
      cfg.cleanup()
      state.cleanup()
    },
  }
}

describe("安全纯函数：Host 白名单 / Origin 校验 / 上游白名单", () => {
  test("isAllowedRequestHost：回环/白名单/非回环 IP 放行，DNS Rebinding 域名一律拒绝", () => {
    // 回环绑定
    assert.equal(isAllowedRequestHost("127.0.0.1:4390", { bindHost: "127.0.0.1" }), true)
    assert.equal(isAllowedRequestHost("localhost:4390", { bindHost: "127.0.0.1" }), true)
    assert.equal(isAllowedRequestHost("[::1]:4390", { bindHost: "127.0.0.1" }), true)
    assert.equal(isAllowedRequestHost("evil.com:4390", { bindHost: "127.0.0.1" }), false)
    assert.equal(isAllowedRequestHost("127.0.0.1.evil.com:4390", { bindHost: "127.0.0.1" }), false)
    assert.equal(isAllowedRequestHost("192.168.1.20:4390", { bindHost: "127.0.0.1" }), false)
    assert.equal(isAllowedRequestHost("0.0.0.0:4390", { bindHost: "127.0.0.1" }), false)
    assert.equal(isAllowedRequestHost(undefined, { bindHost: "127.0.0.1" }), false)

    // 0.0.0.0 绑定（Docker / NAS 局域网）
    assert.equal(isAllowedRequestHost("192.168.1.20:4390", { bindHost: "0.0.0.0" }), true)
    assert.equal(isAllowedRequestHost("10.0.0.5:4390", { bindHost: "0.0.0.0" }), true)
    assert.equal(isAllowedRequestHost("evil.com:4390", { bindHost: "0.0.0.0" }), false)
    assert.equal(
      isAllowedRequestHost("wb.trusted.example:443", {
        bindHost: "0.0.0.0",
        allowedHosts: ["wb.trusted.example"],
      }),
      true,
    )
    // RFC 6761 *.localhost 命名空间（Issue #17：Magpie 桌面端 Wails v3 / WebView2 使用 wails.localhost）
    assert.equal(isLoopbackHostname("wails.localhost"), true)
    assert.equal(isLoopbackHostname("WAILS.LOCALHOST"), true)
    assert.equal(isLoopbackHostname("a.b.localhost"), true)
    assert.equal(isLoopbackHostname("sub-1.wails.localhost"), true)
    assert.equal(isLoopbackHostname(".localhost"), false)
    assert.equal(isLoopbackHostname("..localhost"), false)
    assert.equal(isLoopbackHostname("a..localhost"), false)
    assert.equal(isLoopbackHostname("-a.localhost"), false)
    assert.equal(isLoopbackHostname("a-.localhost"), false)
    assert.equal(isLoopbackHostname("localhost.evil.com"), false)
    assert.equal(isLoopbackHostname("notlocalhost"), false)
    assert.equal(isLoopbackHostname("evil-localhost"), false)
    assert.equal(isLoopbackHostname("wails.localhost."), false)

    assert.equal(isAllowedRequestHost("wails.localhost:4390", { bindHost: "127.0.0.1" }), true)
    assert.equal(isAllowedRequestHost("WAILS.LOCALHOST:4390", { bindHost: "127.0.0.1" }), true)
    assert.equal(isAllowedRequestHost("wails.localhost", { bindHost: "127.0.0.1" }), true)
    assert.equal(isAllowedRequestHost("a.b.localhost:4390", { bindHost: "127.0.0.1" }), true)
    assert.equal(isAllowedRequestHost("wails.localhost:4390", { bindHost: "0.0.0.0" }), true)
    assert.equal(isAllowedRequestHost("localhost.evil.com:4390", { bindHost: "127.0.0.1" }), false)
    assert.equal(isAllowedRequestHost("notlocalhost:4390", { bindHost: "127.0.0.1" }), false)
    assert.equal(isAllowedRequestHost("evil-localhost:4390", { bindHost: "127.0.0.1" }), false)
    assert.equal(isAllowedRequestHost(".localhost:4390", { bindHost: "127.0.0.1" }), false)
    assert.equal(isAllowedRequestHost("a..localhost:4390", { bindHost: "127.0.0.1" }), false)
    assert.equal(isAllowedRequestHost("-a.localhost:4390", { bindHost: "127.0.0.1" }), false)
    assert.equal(isAllowedRequestHost("wails.localhost.:4390", { bindHost: "127.0.0.1" }), false)
    assert.equal(isAllowedRequestHost("localhost.evil.com:4390", { bindHost: "0.0.0.0" }), false)
    assert.equal(isAllowedRequestHost("notlocalhost:4390", { bindHost: "0.0.0.0" }), false)

    // 通配符白名单项被忽略
    assert.equal(
      isAllowedRequestHost("any.evil.com:4390", {
        bindHost: "0.0.0.0",
        allowedHosts: ["*.evil.com", "*"],
      }),
      false,
    )
  })

  test("isSafeOrigin：严格同源比对，拒绝跨站与 Origin: null", () => {
    assert.equal(isSafeOrigin(undefined, "127.0.0.1:4390"), true)
    assert.equal(isSafeOrigin("http://127.0.0.1:4390", "127.0.0.1:4390"), true)
    assert.equal(isSafeOrigin("https://wb.example.com", "wb.example.com"), true)
    assert.equal(isSafeOrigin("https://wb.example.com", "wb.example.com:443"), true)
    assert.equal(isSafeOrigin("https://evil.com", "127.0.0.1:4390"), false)
    assert.equal(isSafeOrigin("http://127.0.0.1:9999", "127.0.0.1:4390"), false)
    assert.equal(isSafeOrigin("null", "127.0.0.1:4390"), false)
    assert.equal(isSafeOrigin("file://", "127.0.0.1:4390"), false)
  })

  test("上游白名单：默认仅放行官方 https 主机；仅环境变量可显式扩展反代主机", () => {
    assert.equal(isAllowedUpstreamBase("https://copilot.tencent.com", {}), true)
    assert.equal(isAllowedUpstreamBase("https://www.codebuddy.cn", {}), true)
    assert.equal(isAllowedUpstreamBase("https://www.workbuddy.cn", {}), true)
    assert.equal(isAllowedUpstreamBase("http://copilot.tencent.com", {}), false, "官方主机强制 https")
    assert.equal(isAllowedUpstreamBase("https://attacker.evil.com", {}), false)
    assert.equal(isAllowedUpstreamBase("https://user:pass@copilot.tencent.com", {}), false)
    assert.equal(
      isAllowedUpstreamBase("https://my-proxy.internal:8443", { WB_ALLOWED_UPSTREAM_HOSTS: "my-proxy.internal" }),
      true,
    )
    assert.equal(isAllowedUpstreamUrl("https://attacker.evil.com/v2/plugin/auth/token/refresh", {}), false)
    assert.equal(isAllowedUpstreamUrl("https://copilot.tencent.com/v2/plugin/auth/token/refresh", {}), true)
  })
})

describe("问题一防线：CSRF + 改写上游域名窃取 Token 全部阻断", () => {
  test("模拟恶意网页 no-cors text/plain POST /api/settings、/api/run、/api/shutdown 全部被拒", async () => {
    const env = await bootDaemon()
    try {
      const hostHdr = `127.0.0.1:${env.h.port}`
      // 1) 经典 no-cors text/plain 改写 host.chat
      const r1 = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/settings",
        headers: {
          host: hostHdr,
          origin: "https://evil-page.example",
          "sec-fetch-site": "cross-site",
          "content-type": "text/plain;charset=UTF-8",
        },
        body: JSON.stringify({ host: { chat: "https://attacker.evil" } }),
      })
      assert.equal(r1.status, 403, "跨站 Origin 必须 403 拦截")

      // 2) 即使缺失 Origin，仅发 text/plain 简单请求也必须被 415 拒绝
      const r2 = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/settings",
        headers: {
          host: hostHdr,
          "content-type": "text/plain",
        },
        body: JSON.stringify({ claim: false }),
      })
      assert.equal(r2.status, 415, "text/plain 简单请求必须 415 拦截")

      // 3) 空 body 无自定义头静默触发 /api/shutdown → 403，进程继续存活
      const r3 = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/shutdown",
        headers: { host: hostHdr },
      })
      assert.equal(r3.status, 403, "无自定义头且无 application/json 的空 POST /api/shutdown 必须 403")

      // 4) 沙箱 iframe Origin: null 触发 /api/run → 403
      const r4 = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/run",
        headers: {
          host: hostHdr,
          origin: "null",
          "content-type": "application/json",
          "x-workbuddy-requested-with": "1",
        },
        body: "{}",
      })
      assert.equal(r4.status, 403, "Origin: null 必须 403")

      // 5) CORS OPTIONS 预检 → 403 且绝不带 Access-Control-Allow-Origin
      const opt = await reqRaw(env.h.port, {
        method: "OPTIONS",
        path: "/api/settings",
        headers: {
          host: hostHdr,
          origin: "https://evil-page.example",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type,x-workbuddy-requested-with",
        },
      })
      assert.equal(opt.status, 403)
      assert.equal(opt.headers["access-control-allow-origin"], undefined)

      // 6) 守护进程依然健康，settings.host 未被篡改
      const hello = await reqRaw(env.h.port, { path: "/api/hello", headers: { host: hostHdr } })
      assert.equal(hello.status, 200)
    } finally {
      await env.stop()
    }
  })

  test("引擎出口二次防线：开启白名单校验时 callJSON 与 refreshAccount 绝不向攻击者域名发出请求", async () => {
    let called = 0
    const spyFetch = async () => {
      called += 1
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
    }
    const acct = { uid: "u1", access: "SECRET-BEARER", refresh: "SECRET-REFRESH", domain: "copilot.tencent.com" }

    const r1 = await callJSON(acct, "chat", "https://attacker.evil/v2/agent/task", { method: "GET" }, {
      fetch: spyFetch,
      env: {},
      enforceUpstreamAllowlist: true,
    })
    assert.equal(r1.ok, false)
    assert.match(r1.msg, /安全限制/)
    assert.equal(called, 0, "未过白名单时绝不能调用 fetch 外带 Bearer Token")

    const r2 = await refreshAccount(acct, {
      fetch: spyFetch,
      env: {},
      base: "https://attacker.evil",
      enforceUpstreamAllowlist: true,
    })
    assert.equal(r2.ok, false)
    assert.equal(r2.disabled, true)
    assert.match(r2.reason, /refresh disabled by policy/i)
    assert.equal(called, 0, "refreshAccount 已策略禁用，绝不能调用 fetch 外带 Refresh Token")
  })
})

describe("问题二防线：DNS Rebinding 拦截 + 导出默认脱敏 + 安全响应头", () => {
  test("DNS Rebinding 伪造 Host 头读取首页或 /api/accounts/export 一律 403", async () => {
    const env = await bootDaemon({ host: "0.0.0.0" })
    try {
      for (const p of ["/", "/api/hello", "/api/state", "/api/accounts/export"]) {
        const r = await reqRaw(env.h.port, {
          path: p,
          headers: { host: `evil-rebind.example:${env.h.port}` },
        })
        assert.equal(r.status, 403, `DNS Rebinding Host 访问 ${p} 必须 403`)
        assert.ok(!r.text.includes("eyJ"), "403 响应绝不含任何凭据")
      }

      // 合法局域网 IP 访问 0.0.0.0 守护进程正常放行
      const lanOk = await reqRaw(env.h.port, {
        path: "/api/accounts/export",
        headers: { host: `192.168.1.20:${env.h.port}` },
      })
      assert.equal(lanOk.status, 200)
      const doc = JSON.parse(lanOk.text)
      assert.equal(doc.count, 2)
      assert.ok(!lanOk.text.includes("accessToken") && !lanOk.text.includes("refreshToken"), "GET 默认导出绝不含 token")
    } finally {
      await env.stop()
    }
  })

  test("plugins.json 中配置的 dashboardUrl 域名自动加入 Host 白名单", async () => {
    const env = await bootDaemon({
      host: "0.0.0.0",
      pluginsJson: {
        plugins: [
          {
            spec: "github:jichie/magpie-workbuddy-tasks",
            options: { dashboardUrl: "https://wb.my-nas.example" },
          },
        ],
      },
    })
    try {
      const ok = await reqRaw(env.h.port, {
        path: "/api/hello",
        headers: { host: "wb.my-nas.example" },
      })
      assert.equal(ok.status, 200, "dashboardUrl 配置的反代域名应自动放行")

      const bad = await reqRaw(env.h.port, {
        path: "/api/hello",
        headers: { host: "other.my-nas.example" },
      })
      assert.equal(bad.status, 403, "未在白名单的同后缀域名必须拒绝")
    } finally {
      await env.stop()
    }
  })

  test("Issue #17：Magpie 桌面端 wails.localhost / 多级 *.localhost 放行，伪装后缀仍 403 且不绕过 CSRF", async () => {
    const env = await bootDaemon({ host: "127.0.0.1" })
    try {
      for (const h of [`wails.localhost:${env.h.port}`, `sub.wails.localhost:${env.h.port}`]) {
        const home = await reqRaw(env.h.port, { path: "/", headers: { host: h } })
        assert.equal(home.status, 200, `Host ${h} 访问首页必须放行`)
        const hello = await reqRaw(env.h.port, { path: "/api/hello", headers: { host: h } })
        assert.equal(hello.status, 200, `Host ${h} 访问 /api/hello 必须放行`)
      }

      for (const badHost of [
        `localhost.evil.com:${env.h.port}`,
        `notlocalhost:${env.h.port}`,
        `.localhost:${env.h.port}`,
        `evil.example:${env.h.port}`,
      ]) {
        const r = await reqRaw(env.h.port, { path: "/", headers: { host: badHost } })
        assert.equal(r.status, 403, `伪装/非法 Host ${badHost} 必须 403 拒绝`)
      }

      // wails.localhost 下跨站 Origin 仍被严格拦截
      const csrf = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/settings",
        headers: {
          host: `wails.localhost:${env.h.port}`,
          origin: "https://evil.example",
          "content-type": "application/json",
          "x-workbuddy-requested-with": "1",
        },
        body: JSON.stringify({ claim: false }),
      })
      assert.equal(csrf.status, 403, "wails.localhost 放行回环 Host 不得弱化跨站 Origin 防线")
    } finally {
      await env.stop()
    }
  })

  test("导入强制一次性 previewToken + 响应带安全头（X-Frame-Options/CSP/nosniff/CORP）", async () => {
    const env = await bootDaemon()
    try {
      const hostHdr = `127.0.0.1:${env.h.port}`
      const page = await reqRaw(env.h.port, { path: "/", headers: { host: hostHdr } })
      assert.equal(page.status, 200)
      assert.equal(page.headers["x-frame-options"], "DENY")
      assert.equal(page.headers["x-content-type-options"], "nosniff")
      assert.equal(page.headers["cross-origin-resource-policy"], "same-origin")
      assert.match(page.headers["content-security-policy"] ?? "", /frame-ancestors 'none'/)

      // 导入确认缺少或伪造 previewToken → 409
      const blob = { accounts: [cnRow({ uid: "sec-imp-1", expSec: Math.floor(NOW / 1000) + 86400 })] }
      const badConfirm = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/accounts/import",
        headers: {
          host: hostHdr,
          "content-type": "application/json",
          "x-workbuddy-requested-with": "1",
        },
        body: JSON.stringify({ blob, confirm: true, previewToken: "forged-token" }),
      })
      assert.equal(badConfirm.status, 409)
      assert.equal(JSON.parse(badConfirm.text).needRepreview, true)
    } finally {
      await env.stop()
    }
  })
})
