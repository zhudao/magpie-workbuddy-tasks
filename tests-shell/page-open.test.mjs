// tests-shell/page-open.test.mjs —— magpie 沙箱入口卡（page/app.js）「打开看板」行为。
// node --test；零网络。
//
// 迁移目标：主路径从 window.open 改成宿主页面桥接 API magpie.open(url)
// （Magpie ≥ v0.1.6983；宿主校验外部 http(s) / 页面可见 / 焦点 + 用户激活 / 500ms
// 冷却，成功 resolve {ok:true}、拒绝 reject）。任何不可用或失败都回落复制地址。
//
// page/app.js 是经典 IIFE，不能被 import；这里用 node:vm + 最小 DOM 桩把它加载起来，
// 通过真实的事件绑定（#dashLink 的 click）驱动 openDashboard，断言调用时序与 Toast。

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import vm from "node:vm"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "page", "app.js"), "utf8")

// 等所有微任务/宿主 ready 链落定（沙箱里的 setTimeout 是桩，所以这里用外层真计时器）。
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

class FakeElement {
  constructor(tag = "div") {
    this.tagName = String(tag).toUpperCase()
    this.attrs = {}
    this.children = []
    this.parentNode = null
    this.textContent = ""
    this.className = ""
    this.value = ""
    this.hidden = false
    this.listeners = new Map()
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v)
    if (k === "id") this.id = String(v)
  }
  getAttribute(k) {
    return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(fn)
  }
  appendChild(child) {
    child.parentNode = this
    this.children.push(child)
    return child
  }
  remove() {
    if (!this.parentNode) return
    const i = this.parentNode.children.indexOf(this)
    if (i >= 0) this.parentNode.children.splice(i, 1)
    this.parentNode = null
  }
  select() {}
  querySelector(sel) {
    if (sel.startsWith(".")) {
      const cls = sel.slice(1)
      return this.children.find((c) => String(c.className || "").split(/\s+/).includes(cls)) || null
    }
    return null
  }
  querySelectorAll() {
    return []
  }
  dispatch(type, ev) {
    let ret
    for (const fn of this.listeners.get(type) || []) ret = fn(ev)
    return ret
  }
}

function makeMagpie({ open, options = { dashboardUrl: "", port: "" } } = {}) {
  const mp = {
    ready: Promise.resolve({ dark: false, lang: "zh", tokens: {} }),
    theme: { dark: false },
    onTheme() {},
    onAction() {},
    options: { get: () => Promise.resolve(options) },
  }
  if (open !== undefined) mp.open = open
  return mp
}

function clickEvent() {
  return {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true
    },
  }
}

// 加载 page/app.js 到隔离 vm 上下文。
//   magpie:         undefined = 旧宿主没有 window.magpie；对象则挂到 window.magpie
//   clipboardWrite: (text) => Promise；省略时 navigator.clipboard 不存在（走 execCommand 兜底）
//   execCommandOk:  document.execCommand("copy") 的返回值
async function loadPage({
  hostname = "127.0.0.1",
  magpie,
  clipboardWrite,
  execCommandOk = false,
} = {}) {
  const elements = {
    "#dashUrl": new FakeElement("code"),
    "#dashLink": new FakeElement("a"),
    "#copyBtn": new FakeElement("button"),
    "#tunnelHint": new FakeElement("p"),
    "#tunnelUrl": new FakeElement("code"),
    ".wb-dash": new FakeElement("section"),
  }
  elements["#dashUrl"].textContent = "http://127.0.0.1:4390"
  elements["#dashLink"].setAttribute("href", "http://127.0.0.1:4390")

  const calls = { clipboard: [], execCommand: [], windowOpen: [], created: [] }
  const document = {
    readyState: "complete",
    documentElement: {
      attrs: {},
      setAttribute(k, v) {
        this.attrs[k] = v
      },
      removeAttribute(k) {
        delete this.attrs[k]
      },
    },
    body: new FakeElement("body"),
    addEventListener() {},
    querySelector(sel) {
      return elements[sel] || null
    },
    querySelectorAll: () => [],
    createElement(tag) {
      const n = new FakeElement(tag)
      calls.created.push(n)
      return n
    },
    execCommand(cmd) {
      calls.execCommand.push(cmd)
      return execCommandOk
    },
  }

  const navigator = {}
  if (clipboardWrite) {
    navigator.clipboard = {
      writeText(text) {
        calls.clipboard.push(text)
        return clipboardWrite(text)
      },
    }
  }

  const window = {
    open(...args) {
      calls.windowOpen.push(args)
      return {}
    },
  }
  if (magpie !== undefined) window.magpie = magpie

  let nowMs = 1_700_000_000_000
  class FakeDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [nowMs]))
    }
    static now() {
      return nowMs
    }
  }

  const sandbox = {
    window,
    document,
    location: { hostname, protocol: "http:", href: `http://${hostname}/_magpie/plugin/tok/` },
    navigator,
    URL,
    Date: FakeDate,
    clearTimeout() {},
    setTimeout() {},
    console,
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(SRC, sandbox, { filename: "page/app.js" })
  await flush() // 等 magpie.ready / options.get 链把地址设置好

  return {
    window,
    document,
    elements,
    calls,
    link: elements["#dashLink"],
    copyBtn: elements["#copyBtn"],
    advance(ms) {
      nowMs += ms
    },
    toast() {
      return elements[".wb-dash"].querySelector(".wb-toast")
    },
  }
}

async function click(el) {
  const ev = clickEvent()
  const pending = el.dispatch("click", ev)
  if (pending && typeof pending.then === "function") await pending
  await flush()
  return ev
}

describe("openDashboard：优先 magpie.open(url)，失败回落复制", () => {
  test("magpie.open 成功：点击处理器内同步发起调用、成功提示、不复制", async () => {
    const opened = []
    const magpie = makeMagpie({
      open(url) {
        opened.push(url)
        return Promise.resolve({ ok: true })
      },
      options: { dashboardUrl: "", port: "8761" },
    })
    const page = await loadPage({ hostname: "192.0.2.10", magpie })
    const ev = clickEvent()
    // 关键时序：dispatch 返回时（还在点击处理器里）就必须已经调用 magpie.open，
    // 不能先 await 任何异步操作（否则宿主侧用户激活校验会拒绝）。
    const pending = page.link.dispatch("click", ev)
    assert.equal(opened.length, 1, "必须在点击处理器内同步调用 magpie.open")
    await pending
    await flush()

    assert.equal(ev.defaultPrevented, true, "应阻止链接默认导航")
    assert.deepEqual(opened, ["http://192.0.2.10:8761"])
    assert.equal(page.calls.clipboard.length, 0, "成功打开后不得再复制链接")
    assert.equal(page.calls.execCommand.length, 0)
    assert.equal(page.calls.windowOpen.length, 0, "window.open 不再是打开路径")
    const toast = page.toast()
    assert.ok(toast, "必须有成功提示")
    assert.equal(toast.textContent, "已在浏览器中打开看板。")
    assert.equal(toast.className, "wb-toast wb-toast-ok")
  })

  test("magpie 不存在（旧宿主 / 桥未注入）：降级复制，显示已复制提示", async () => {
    const page = await loadPage({
      hostname: "127.0.0.1",
      magpie: undefined,
      clipboardWrite: () => Promise.resolve(),
    })
    await click(page.link)
    assert.deepEqual(page.calls.clipboard, ["http://127.0.0.1:4390"])
    assert.equal(page.calls.windowOpen.length, 0)
    const toast = page.toast()
    assert.equal(toast.textContent, "无法自动打开浏览器，地址已复制。")
    assert.equal(toast.className, "wb-toast wb-toast-ok")
  })

  test("magpie 存在但 magpie.open 不存在（旧版 Magpie）：降级复制", async () => {
    const page = await loadPage({
      hostname: "127.0.0.1",
      magpie: makeMagpie({ options: { dashboardUrl: "http://127.0.0.1:5000/", port: "8761" } }),
      clipboardWrite: () => Promise.resolve(),
    })
    await click(page.link)
    assert.deepEqual(page.calls.clipboard, ["http://127.0.0.1:5000/"])
    assert.equal(page.toast().textContent, "无法自动打开浏览器，地址已复制。")
    assert.equal(page.toast().className, "wb-toast wb-toast-ok")
  })

  test("magpie.open 同步抛异常：不崩溃，降级复制", async () => {
    const page = await loadPage({
      hostname: "127.0.0.1",
      magpie: makeMagpie({
        open() {
          throw new Error("boom")
        },
      }),
      clipboardWrite: () => Promise.resolve(),
    })
    const ev = await click(page.link)
    assert.equal(ev.defaultPrevented, true)
    assert.deepEqual(page.calls.clipboard, ["http://127.0.0.1:4390"])
    assert.equal(page.toast().textContent, "无法自动打开浏览器，地址已复制。")
  })

  test("magpie.open 返回 rejected Promise（宿主拒绝）：降级复制，且不进入冷却可立即重试", async () => {
    let calls = 0
    const page = await loadPage({
      hostname: "127.0.0.1",
      magpie: makeMagpie({
        open() {
          calls += 1
          if (calls === 1) return Promise.reject(new Error("magpie.open: only while seen"))
          return Promise.resolve({ ok: true })
        },
      }),
      clipboardWrite: () => Promise.resolve(),
    })
    await click(page.link)
    assert.deepEqual(page.calls.clipboard, ["http://127.0.0.1:4390"])
    assert.equal(page.toast().textContent, "无法自动打开浏览器，地址已复制。")
    assert.equal(page.toast().className, "wb-toast wb-toast-ok")

    // 上次打开失败时不应进入冷却，立即重试应再次调用 magpie.open
    await click(page.link)
    assert.equal(calls, 2, "失败后应允许立即重试 magpie.open")
    assert.equal(page.toast().textContent, "已在浏览器中打开看板。")
  })

  test("magpie.open 解析为 { ok: false }：视为失败并降级复制", async () => {
    const page = await loadPage({
      hostname: "127.0.0.1",
      magpie: makeMagpie({
        open() {
          return Promise.resolve({ ok: false })
        },
      }),
      clipboardWrite: () => Promise.resolve(),
    })
    await click(page.link)
    assert.deepEqual(page.calls.clipboard, ["http://127.0.0.1:4390"])
    assert.equal(page.toast().textContent, "无法自动打开浏览器，地址已复制。")
    assert.equal(page.toast().className, "wb-toast wb-toast-ok")
  })

  test("防双击冷却：成功后 500ms 内重复点击静默忽略（不覆写剪贴板和成功提示），满 500ms 可再次打开", async () => {
    const opened = []
    const page = await loadPage({
      hostname: "127.0.0.1",
      magpie: makeMagpie({
        open(url) {
          opened.push(url)
          return Promise.resolve({ ok: true })
        },
      }),
      clipboardWrite: () => Promise.resolve(),
    })
    await click(page.link)
    assert.equal(opened.length, 1)
    assert.equal(page.toast().textContent, "已在浏览器中打开看板。")

    // 100ms 后模拟双击：应静默忽略，避免命中宿主 500ms 冷却并误触发复制降级
    page.advance(100)
    const ev2 = await click(page.link)
    assert.equal(ev2.defaultPrevented, true, "冷却期内仍应阻止链接默认导航")
    assert.equal(opened.length, 1, "500ms 冷却期内不应重复调用 magpie.open")
    assert.equal(page.calls.clipboard.length, 0, "500ms 冷却期内不应误写剪贴板")
    assert.equal(page.toast().textContent, "已在浏览器中打开看板。")

    // 累计满 500ms 后再次点击应放行
    page.advance(400)
    await click(page.link)
    assert.equal(opened.length, 2, "满 500ms 后应允许再次调用 magpie.open")
  })

  test("并发点击防重入：前一次 magpie.open 未完成时忽略重复点击", async () => {
    const opened = []
    let resolveFirst
    const page = await loadPage({
      hostname: "127.0.0.1",
      magpie: makeMagpie({
        open(url) {
          opened.push(url)
          return new Promise((resolve) => {
            resolveFirst = resolve
          })
        },
      }),
      clipboardWrite: () => Promise.resolve(),
    })
    const ev1 = clickEvent()
    const p1 = page.link.dispatch("click", ev1)
    const ev2 = clickEvent()
    const p2 = page.link.dispatch("click", ev2)
    await p2
    assert.equal(ev2.defaultPrevented, true)
    assert.equal(opened.length, 1, "进行中不得并发触发第二次 magpie.open")
    assert.equal(page.calls.clipboard.length, 0, "进行中重复点击不得落入复制降级")

    resolveFirst({ ok: true })
    await p1
    await flush()
    assert.equal(page.toast().textContent, "已在浏览器中打开看板。")
  })
})

describe("复制降级与链接地址", () => {
  test("复制失败（clipboard 不可用且 execCommand 失败）：显示手动复制提示", async () => {
    const page = await loadPage({
      hostname: "127.0.0.1",
      magpie: undefined,
      execCommandOk: false,
    })
    await click(page.link)
    assert.equal(page.calls.clipboard.length, 0)
    assert.deepEqual(page.calls.execCommand, ["copy"], "应尝试 execCommand 兜底")
    const toast = page.toast()
    assert.equal(toast.textContent, "无法自动打开浏览器，请手动复制地址。")
    assert.equal(toast.className, "wb-toast")
  })

  test("clipboard API reject 时回退 execCommand 成功：仍显示已复制", async () => {
    const page = await loadPage({
      hostname: "127.0.0.1",
      magpie: undefined,
      clipboardWrite: () => Promise.reject(new Error("denied")),
      execCommandOk: true,
    })
    await click(page.link)
    assert.deepEqual(page.calls.clipboard, ["http://127.0.0.1:4390"])
    assert.deepEqual(page.calls.execCommand, ["copy"])
    assert.equal(page.toast().textContent, "无法自动打开浏览器，地址已复制。")
    assert.equal(page.toast().className, "wb-toast wb-toast-ok")
  })

  test("看板地址获取沿用原有 ①②③④ 逻辑并传给 magpie.open", async () => {
    const cases = [
      // ① dashboardUrl 显式非回环：整条覆盖
      { hostname: "192.0.2.10", options: { dashboardUrl: "https://wb.example.com/", port: "8761" }, want: "https://wb.example.com/" },
      // ② 无回环 dashboardUrl 时按访问主机 + 解析端口推导
      { hostname: "192.0.2.10", options: { dashboardUrl: "", port: "8761" }, want: "http://192.0.2.10:8761" },
      // ③ 回环主机 + 显式回环 dashboardUrl：用它（端口不被 port 覆盖）
      { hostname: "127.0.0.1", options: { dashboardUrl: "http://127.0.0.1:5000/", port: "8761" }, want: "http://127.0.0.1:5000/" },
      // ④ 回环主机 + 无 dashboardUrl：兜底 127.0.0.1:<port>
      { hostname: "127.0.0.1", options: { dashboardUrl: "", port: "8761" }, want: "http://127.0.0.1:8761" },
    ]
    for (const c of cases) {
      const opened = []
      const page = await loadPage({
        hostname: c.hostname,
        magpie: makeMagpie({
          open(url) {
            opened.push(url)
            return Promise.resolve({ ok: true })
          },
          options: c.options,
        }),
      })
      assert.equal(page.elements["#dashUrl"].textContent, c.want)
      await click(page.link)
      assert.deepEqual(opened, [c.want], "magpie.open 应收到与卡片一致的看板地址")
    }
  })

  test("事件处理器只注册一次：冷却后连续点击按次触发，不重复绑定", async () => {
    const opened = []
    const page = await loadPage({
      hostname: "127.0.0.1",
      magpie: makeMagpie({
        open(url) {
          opened.push(url)
          return Promise.resolve({ ok: true })
        },
      }),
    })
    assert.equal(page.link.listeners.get("click").length, 1, "click 处理器只能注册一次")
    await click(page.link)
    page.advance(500)
    await click(page.link)
    assert.deepEqual(opened, ["http://127.0.0.1:4390", "http://127.0.0.1:4390"])
  })

  test("复制地址按钮行为保持不变", async () => {
    const page = await loadPage({
      hostname: "127.0.0.1",
      magpie: undefined,
      clipboardWrite: () => Promise.resolve(),
    })
    await click(page.copyBtn)
    assert.deepEqual(page.calls.clipboard, ["http://127.0.0.1:4390"])
    assert.equal(page.toast().textContent, "已复制：http://127.0.0.1:4390")
    assert.equal(page.toast().className, "wb-toast wb-toast-ok")
  })

  test("静态约束：page/app.js 不再以 window.open 打开看板", () => {
    assert.ok(!/window\.open\s*\(/.test(SRC), "window.open( 不应再出现在 page/app.js")
  })
})
