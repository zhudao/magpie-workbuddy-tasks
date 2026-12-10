// tests-shell/password-auth.test.mjs —— 可选访问密码鉴权（Issue #18）单元测试 + HTTP 闭环回归。
// 覆盖：
//   1. 纯函数：scrypt 密码哈希/校验、Cookie 解析、HMAC 会话令牌签发/验签/过期/版本失效
//   2. 默认无密码口径不变：/api/hello authRequired=false，所有接口照常可用
//   3. 首次开启密码鉴权：校验长度、落盘 state/auth.json（无明文）、自动签发 HttpOnly Cookie
//   4. 鉴权闸门：未登录访问 /api/state / /api/history / /api/events(SSE) / /api/accounts/export /
//      /api/settings / /api/auth/config 一律 401；静态页 / 与 /api/hello、/api/auth/status 放行；
//      携带本机有效 daemon.key 的 Magpie 工具客户端继续放行
//   5. 登录 / 防暴力破解限流（连续错 5 次锁定 60s）/ 退出登录即时作废旧 Cookie
//   6. 修改密码校验当前密码、轮换密钥作废其他设备会话、并向当前端签发新 Cookie
//   7. 重启守护进程持久化保持 + 关闭密码鉴权与复用历史密码重新开启
//   8. 看板 UI 结构断言：顶栏设置按钮替代主题按钮、设置弹窗含昼夜显示与密码设置、锁屏层完备

import { test, describe, after } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  startDaemon,
  AUTH_COOKIE_NAME,
  hashPassword,
  verifyPasswordHash,
  parseCookies,
  signSessionToken,
  verifySessionToken,
  buildSessionCookie,
} from "../daemon.mjs"
import { eligibleAccounts, loadAccounts } from "../engine/store.mjs"
import { nineEntryAuth } from "../tests/accountio-fixture.mjs"
import { cleanupAllSandboxes, makeSandbox } from "../tests/helpers.mjs"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const KEY = "auth-test-daemon-key-0123456789abcdef"

after(() => {
  cleanupAllSandboxes()
})

function reqRaw(port, { method = "GET", path = "/", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers }
    let payload = null
    if (body !== null && body !== undefined) {
      payload = typeof body === "string" ? body : JSON.stringify(body)
      if (!("content-type" in Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v])))) {
        h["Content-Type"] = "application/json"
      }
      h["Content-Length"] = Buffer.byteLength(payload)
    }
    if (method !== "GET" && method !== "HEAD" && !h["X-WorkBuddy-Requested-With"]) {
      h["X-WorkBuddy-Requested-With"] = "1"
    }
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: h }, (res) => {
      const chunks = []
      res.on("data", (c) => chunks.push(c))
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8")
        let json = null
        try {
          json = JSON.parse(text)
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on("error", reject)
    if (payload !== null) req.write(payload)
    req.end()
  })
}

function extractCookiePair(setCookieHeader) {
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : []
  for (const line of arr) {
    const first = String(line).split(";")[0].trim()
    if (first.startsWith(`${AUTH_COOKIE_NAME}=`)) return first
  }
  return ""
}

async function bootDaemon({ stateDir = null, cfgDir = null, clock = null } = {}) {
  const cfg = cfgDir ? { dir: cfgDir, cleanup: () => {} } : makeSandbox("wb-auth-cfg-")
  const state = stateDir ? { dir: stateDir, cleanup: () => {} } : makeSandbox("wb-auth-state-")
  const nowFn = clock ?? (() => Date.UTC(2026, 11, 9, 12, 0, 0))
  if (!existsSync(join(cfg.dir, "plugin-auth.json"))) {
    writeFileSync(join(cfg.dir, "plugin-auth.json"), JSON.stringify(nineEntryAuth({ nowMs: nowFn() }), null, 2) + "\n")
  }
  const h = await startDaemon({
    key: KEY,
    host: "127.0.0.1",
    port: 0,
    cfgDir: cfg.dir,
    stateDir: state.dir,
    engine: {
      store: { loadAccounts: (d) => loadAccounts(d), eligibleAccounts },
      runner: null,
      tasks: null,
      upstream: null,
      errors: [],
      ok: true,
    },
    now: nowFn,
    noTimers: true,
    skipExistingCheck: true,
  })
  return {
    h,
    cfg: cfg.dir,
    state: state.dir,
    stop: async (clean = true) => {
      await h.stop()
      if (clean) {
        cfg.cleanup()
        state.cleanup()
      }
    },
  }
}

describe("密码鉴权纯函数：scrypt 哈希 / Cookie 解析 / 会话签名", () => {
  test("hashPassword 与 verifyPasswordHash：随机加盐、正确通过、错误/篡改拒绝", () => {
    const h1 = hashPassword("my-secret-pass")
    const h2 = hashPassword("my-secret-pass")
    assert.equal(h1.algo, "scrypt")
    assert.notEqual(h1.salt, h2.salt, "每次生成不同随机盐")
    assert.notEqual(h1.hash, h2.hash)
    assert.equal(verifyPasswordHash("my-secret-pass", h1), true)
    assert.equal(verifyPasswordHash("wrong-pass", h1), false)
    assert.equal(verifyPasswordHash("", h1), false)
    assert.equal(verifyPasswordHash("my-secret-pass", { salt: h1.salt, hash: "0".repeat(64) }), false)
  })

  test("parseCookies 与 buildSessionCookie：属性安全完整", () => {
    const map = parseCookies("foo=1; wbt_session=v1.abc.def; bar=hello=world")
    assert.equal(map.foo, "1")
    assert.equal(map.wbt_session, "v1.abc.def")
    assert.equal(map.bar, "hello=world")

    const cHttp = buildSessionCookie("tok123", { maxAgeSec: 3600, secure: false })
    assert.match(cHttp, /^wbt_session=tok123;/)
    assert.match(cHttp, /HttpOnly/)
    assert.match(cHttp, /SameSite=Strict/)
    assert.match(cHttp, /Path=\//)
    assert.doesNotMatch(cHttp, /;\s*Secure\b/)

    const cDefault = buildSessionCookie("tok123")
    assert.match(cDefault, /Max-Age=86400\b/, "默认会话有效期为 24 小时（86400 秒）")

    const cHttps = buildSessionCookie("tok123", { maxAgeSec: 3600, secure: true })
    assert.match(cHttps, /;\s*Secure\b/)
  })

  test("signSessionToken 与 verifySessionToken：过期、版本不符、密钥轮换或篡改均拒绝", () => {
    const secret = "a".repeat(64)
    const nowMs = 1_700_000_000_000
    const tok = signSessionToken({ secret, version: 2, expMs: nowMs + 60_000, nonce: "n12345" })
    assert.deepEqual(
      verifySessionToken(tok, { secret, version: 2, nowMs }),
      { ok: true, nonce: "n12345", expMs: nowMs + 60_000, version: 2 },
    )
    assert.equal(verifySessionToken(tok, { secret, version: 2, nowMs: nowMs + 60_001 }).ok, false, "过期拒绝")
    assert.equal(verifySessionToken(tok, { secret, version: 3, nowMs }).ok, false, "版本变更拒绝")
    assert.equal(verifySessionToken(tok, { secret: "b".repeat(64), version: 2, nowMs }).ok, false, "密钥轮换拒绝")
    assert.equal(verifySessionToken(tok + "x", { secret, version: 2, nowMs }).ok, false, "篡改签名拒绝")
  })
})

describe("密码鉴权 HTTP 闭环", () => {
  test("默认无密码：全路由开放，/api/hello 与 /api/state 返回未开启态", async () => {
    const env = await bootDaemon()
    try {
      const hello = await reqRaw(env.h.port, { path: "/api/hello" })
      assert.equal(hello.status, 200)
      assert.equal(hello.json.authRequired, false)
      assert.equal(hello.json.authenticated, true)

      const st = await reqRaw(env.h.port, { path: "/api/auth/status" })
      assert.equal(st.status, 200)
      assert.deepEqual(st.json, { enabled: false, hasPassword: false, authenticated: true })

      const stateRes = await reqRaw(env.h.port, { path: "/api/state" })
      assert.equal(stateRes.status, 200)
      assert.deepEqual(stateRes.json.auth, { enabled: false, hasPassword: false })
      assert.equal(existsSync(join(env.state, "auth.json")), false, "默认无密码不生成 auth.json")
    } finally {
      await env.stop()
    }
  })

  test("开启密码 → 全 API 受保护 → 静态页/hello/daemon.key 放行 → Cookie 鉴权生效", async () => {
    const env = await bootDaemon()
    try {
      // 首次开启不填密码 → 400
      const noPwd = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/auth/config",
        body: { enabled: true },
      })
      assert.equal(noPwd.status, 400)

      // 密码过短 → 400
      const shortPwd = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/auth/config",
        body: { enabled: true, newPassword: "123" },
      })
      assert.equal(shortPwd.status, 400)

      // 合法开启密码
      const enable = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/auth/config",
        body: { enabled: true, newPassword: "CloudPass!2026" },
      })
      assert.equal(enable.status, 200)
      assert.deepEqual(enable.json, { ok: true, enabled: true, hasPassword: true, authenticated: true })
      const cookieA = extractCookiePair(enable.headers["set-cookie"])
      assert.ok(cookieA.startsWith(`${AUTH_COOKIE_NAME}=`), "开启密码时自动向当前端签发会话 Cookie")

      // 磁盘 state/auth.json 绝不含明文密码
      const diskRaw = readFileSync(join(env.state, "auth.json"), "utf8")
      assert.doesNotMatch(diskRaw, /CloudPass!2026/, "auth.json 绝不存明文密码")
      const diskObj = JSON.parse(diskRaw)
      assert.equal(diskObj.enabled, true)
      assert.equal(diskObj.algo, "scrypt")

      // 静态页面仍可访问（供展示锁屏登录页）
      const page = await reqRaw(env.h.port, { path: "/" })
      assert.equal(page.status, 200)

      // 未登录 /api/hello 与 /api/auth/status 返回 authRequired=true, authenticated=false
      const helloAnon = await reqRaw(env.h.port, { path: "/api/hello" })
      assert.equal(helloAnon.status, 200)
      assert.equal(helloAnon.json.authRequired, true)
      assert.equal(helloAnon.json.authenticated, false)

      // 未登录访问所有数据/写接口/SSE 均 401
      for (const reqSpec of [
        { method: "GET", path: "/api/state" },
        { method: "GET", path: "/api/history" },
        { method: "GET", path: "/api/events" },
        { method: "GET", path: "/api/accounts/export" },
        { method: "POST", path: "/api/accounts/export", body: { secrets: true } },
        { method: "POST", path: "/api/settings", body: { claim: false } },
        { method: "POST", path: "/api/auth/config", body: { enabled: false } },
      ]) {
        const r = await reqRaw(env.h.port, reqSpec)
        assert.equal(r.status, 401, `${reqSpec.method} ${reqSpec.path} 未登录必须 401`)
        assert.equal(r.json?.authRequired, true)
      }

      // 携带本机受信任 daemon.key（index.mjs / lifecycle.mjs）继续放行
      const trustedState = await reqRaw(env.h.port, {
        path: "/api/state",
        headers: { Authorization: `Bearer ${KEY}` },
      })
      assert.equal(trustedState.status, 200)
      assert.deepEqual(trustedState.json.auth, { enabled: true, hasPassword: true })

      // 携带开启时下发的 Cookie 放行 /api/state 与 /api/settings
      const authedState = await reqRaw(env.h.port, {
        path: "/api/state",
        headers: { Cookie: cookieA },
      })
      assert.equal(authedState.status, 200)
      const authedSettings = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/settings",
        headers: { Cookie: cookieA },
        body: { claim: false },
      })
      assert.equal(authedSettings.status, 200)
      assert.equal(authedSettings.json.claim, false)
    } finally {
      await env.stop()
    }
  })

  test("登录防暴力破解限流 + 退出登录即时作废 Cookie + 修改密码轮换会话 + 重启持久化 + 关闭鉴权", async () => {
    let nowMs = Date.UTC(2026, 11, 9, 12, 0, 0)
    const clock = () => nowMs
    const env = await bootDaemon({ clock })
    try {
      const en = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/auth/config",
        body: { enabled: true, newPassword: "InitPass#1" },
      })
      assert.equal(en.status, 200)
      const cookie1 = extractCookiePair(en.headers["set-cookie"])

      // 连续 5 次错密码触发 429
      for (let i = 0; i < 5; i++) {
        const bad = await reqRaw(env.h.port, {
          method: "POST",
          path: "/api/auth/login",
          body: { password: `wrong-${i}` },
        })
        assert.equal(bad.status, 401)
      }
      const locked = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/auth/login",
        body: { password: "InitPass#1" },
      })
      assert.equal(locked.status, 429, "连续失败 5 次应触发限流锁定")

      // 推进时钟 61 秒后恢复正常登录
      nowMs += 61_000
      const okLogin = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/auth/login",
        body: { password: "InitPass#1" },
      })
      assert.equal(okLogin.status, 200)
      const cookie2 = extractCookiePair(okLogin.headers["set-cookie"])
      assert.ok(cookie2)

      // 退出登录：清除 Cookie 且该会话立刻失效
      const out = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/auth/logout",
        headers: { Cookie: cookie2 },
      })
      assert.equal(out.status, 200)
      assert.match(String(out.headers["set-cookie"] ?? ""), /Max-Age=0/)
      const replayAfterLogout = await reqRaw(env.h.port, {
        path: "/api/state",
        headers: { Cookie: cookie2 },
      })
      assert.equal(replayAfterLogout.status, 401, "退出登录后重放旧 Cookie 必须被拒")

      // 另一个已登录端（cookie1）修改密码：缺少/错误当前密码均被拒
      const badCur = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/auth/config",
        headers: { Cookie: cookie1 },
        body: { enabled: true, currentPassword: "nope", newPassword: "NewPass#2" },
      })
      assert.equal(badCur.status, 401)
      assert.notEqual(badCur.json?.authRequired, true, "当前密码错误不应把用户踢出锁屏")

      // 正确当前密码修改新密码：cookie1 失效，下发 cookie3
      const changed = await reqRaw(env.h.port, {
        method: "POST",
        path: "/api/auth/config",
        headers: { Cookie: cookie1 },
        body: { enabled: true, currentPassword: "InitPass#1", newPassword: "NewPass#2" },
      })
      assert.equal(changed.status, 200)
      const cookie3 = extractCookiePair(changed.headers["set-cookie"])
      assert.ok(cookie3)
      assert.equal(
        (await reqRaw(env.h.port, { path: "/api/state", headers: { Cookie: cookie1 } })).status,
        401,
        "修改密码后旧 Cookie 立刻作废",
      )
      assert.equal(
        (await reqRaw(env.h.port, { path: "/api/state", headers: { Cookie: cookie3 } })).status,
        200,
        "修改密码后新下发 Cookie 立即生效",
      )

      // 重启守护进程（复用同一 stateDir），鉴权配置与有效会话应持久化保留
      const savedCfg = env.cfg
      const savedState = env.state
      await env.stop(false)

      const env2 = await bootDaemon({ cfgDir: savedCfg, stateDir: savedState, clock })
      try {
        assert.equal((await reqRaw(env2.h.port, { path: "/api/state" })).status, 401, "重启后仍受密码保护")
        assert.equal(
          (await reqRaw(env2.h.port, { path: "/api/state", headers: { Cookie: cookie3 } })).status,
          200,
          "重启后未过期会话 Cookie 仍有效",
        )

        // 关闭密码鉴权必须校验当前密码
        const disableBad = await reqRaw(env2.h.port, {
          method: "POST",
          path: "/api/auth/config",
          headers: { Cookie: cookie3 },
          body: { enabled: false, currentPassword: "wrong" },
        })
        assert.equal(disableBad.status, 401)

        const disableOk = await reqRaw(env2.h.port, {
          method: "POST",
          path: "/api/auth/config",
          headers: { Cookie: cookie3 },
          body: { enabled: false, currentPassword: "NewPass#2" },
        })
        assert.equal(disableOk.status, 200)
        assert.deepEqual(disableOk.json, { ok: true, enabled: false, hasPassword: true, authenticated: true })

        // 关闭后无 Cookie 恢复可访问
        assert.equal((await reqRaw(env2.h.port, { path: "/api/state" })).status, 200)

        // 重新开启（不传 newPassword）可复用历史密码
        const reEnable = await reqRaw(env2.h.port, {
          method: "POST",
          path: "/api/auth/config",
          body: { enabled: true },
        })
        assert.equal(reEnable.status, 200)
        const relogin = await reqRaw(env2.h.port, {
          method: "POST",
          path: "/api/auth/login",
          body: { password: "NewPass#2" },
        })
        assert.equal(relogin.status, 200)
      } finally {
        await env2.stop(true)
      }
    } finally {
      // env 已在上面 stop(false) 或由 finally 兜底清理
      try { await env.stop(false) } catch {}
    }
  })
})

describe("看板 UI 结构：设置按钮 / 设置弹窗（昼夜显示 + 密码鉴权）/ 锁屏验证层", () => {
  test("dashboard/index.html 与 app.js 包含设置按钮、弹窗控件与锁屏层，移除顶栏独立主题按钮", () => {
    const html = readFileSync(join(ROOT, "dashboard", "index.html"), "utf8")
    const js = readFileSync(join(ROOT, "dashboard", "app.js"), "utf8")

    assert.doesNotMatch(html, /id="themeBtn"/, "顶栏原昼夜切换按钮已替换为设置按钮")
    assert.match(html, /id="settingsBtn"/, "顶栏存在设置按钮")
    assert.match(html, /id="settingsDialog"/, "存在设置弹窗")
    assert.match(html, /id="themeSegments"/, "设置弹窗内包含昼夜显示切换")
    assert.match(html, /name="themeMode" value="auto"/)
    assert.match(html, /name="themeMode" value="light"/)
    assert.match(html, /name="themeMode" value="dark"/)
    assert.match(html, /id="authEnabledToggle"/, "设置弹窗内包含密码开关")
    assert.match(html, /id="authCurrentPwd"/)
    assert.match(html, /id="authNewPwd"/)
    assert.match(html, /id="authConfirmPwd"/)
    assert.match(html, /id="authSaveBtn"[^>]*>保存设置</)
    assert.match(html, /id="authLogoutBtn"/)
    assert.match(html, /id="authGate"/, "存在访问密码锁屏层")
    assert.match(html, /id="authLoginForm"/)
    assert.match(html, /id="authLoginPwd"/)
    assert.doesNotMatch(html, /忘记密码/, "登录页与看板弹窗不暴露忘记密码重置提示")

    const pageHtml = readFileSync(join(ROOT, "page", "index.html"), "utf8")
    assert.match(pageHtml, /忘记密码时，删除状态目录中的 <code>auth\.json<\/code> 并重启守护进程即可恢复无密码状态。/, "忘记密码说明放在 magpie 插件入口页")

    assert.match(js, /api\/auth\/status/)
    assert.match(js, /api\/auth\/login/)
    assert.match(js, /api\/auth\/logout/)
    assert.match(js, /api\/auth\/config/)
  })
})
