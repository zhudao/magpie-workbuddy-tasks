// tests/issue20-no-refresh-double-spend.test.mjs —— Issue #20 回归测试：
// 单一刷新者策略 —— tasks 守护进程绝不调用 WorkBuddy refresh token 端点，
// 绝不构造 X-Refresh-Token 头，绝不因刷新回写 plugin-auth.json；
// 同时支持多账号长任务途中只读重读磁盘上的最新 access/expires，衔接 workbuddy-auth 续期。

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import * as identity from "../engine/identity.mjs";
import { refreshAccount } from "../engine/upstream.mjs";
import { JobRunner } from "../engine/runner.mjs";
import { fakeClock, makeAcct } from "./helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DAY = 1_700_000_000_000;

describe("Issue #20 静态防线：生产代码零 refresh 路径与零 X-Refresh-Token 构造", () => {
  test("全生产 .mjs 代码不包含 refreshHeaders 导出/调用，且不在代码里构造 X-Refresh-Token", () => {
    const prodFiles = [
      join(ROOT, "index.mjs"),
      join(ROOT, "daemon.mjs"),
      join(ROOT, "lifecycle.mjs"),
      ...readdirSync(join(ROOT, "engine"))
        .filter((f) => f.endsWith(".mjs"))
        .map((f) => join(ROOT, "engine", f)),
    ];

    for (const file of prodFiles) {
      const text = readFileSync(file, "utf8");
      // 去掉行注释，避免注释里解释历史背景时误报
      const codeOnly = text
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith("//"))
        .join("\n");
      assert.equal(
        /X-Refresh-Token|X-Auth-Refresh-Source/i.test(codeOnly),
        false,
        `${file} 生产代码不应构造 refresh 请求头`,
      );
      assert.equal(
        /\brefreshHeaders\b/.test(codeOnly),
        false,
        `${file} 生产代码不应定义或引用 refreshHeaders`,
      );
    }

    assert.equal("refreshHeaders" in identity, false, "engine/identity.mjs 不应导出 refreshHeaders");

    // daemon.mjs 与 engine/runner.mjs 生产代码绝不调用 saveAccountRefresh
    for (const rel of ["daemon.mjs", "engine/runner.mjs", "engine/upstream.mjs"]) {
      const codeOnly = readFileSync(join(ROOT, rel), "utf8")
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith("//"))
        .join("\n");
      assert.equal(
        /\bsaveAccountRefresh\b/.test(codeOnly),
        false,
        `${rel} 生产代码不应调用 saveAccountRefresh`,
      );
    }
  });
});

describe("Issue #20 运行时防线：refreshAccount 硬闸门与 _accessState 四用例", () => {
  test("refreshAccount 硬闸门：注入的 fetch 调用 0 次，返回 disabled:true 并记 fail 日志", async () => {
    let fetchCalls = 0;
    const logs = [];
    const res = await refreshAccount(makeAcct({ refresh: "rt-live", expires: DAY - 1000 }), {
      fetch: async () => {
        fetchCalls += 1;
        throw new Error("should never fetch");
      },
      log: (ev) => logs.push(ev),
    });
    assert.equal(fetchCalls, 0);
    assert.equal(res.ok, false);
    assert.equal(res.disabled, true);
    assert.match(res.reason, /refresh disabled by policy/i);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].state, "fail");
  });

  test("_accessState 四用例：正常 / 已过期 / 无 access / 无 expires 字段", () => {
    const clock = fakeClock(DAY);
    const runner = new JobRunner({ now: clock.now, sleep: clock.sleep });

    // 1. 正常（未过期）
    assert.deepEqual(
      runner._accessState(makeAcct({ access: "at-ok", expires: DAY + 60_000 })),
      { ok: true, reason: "" },
    );

    // 2. 已过期（含恰好到边界 <= 0）
    const exp1 = runner._accessState(makeAcct({ access: "at-exp", expires: DAY - 1 }));
    assert.equal(exp1.ok, false);
    assert.match(exp1.reason, /access token 已过期/);
    const expBoundary = runner._accessState(makeAcct({ access: "at-exp", expires: DAY }));
    assert.equal(expBoundary.ok, false);

    // 3. 无 access（空串 / 空白 / undefined）
    for (const badAccess of ["", "   ", null, undefined]) {
      const empty = runner._accessState(makeAcct({ access: badAccess, expires: DAY + 3600_000 }));
      assert.equal(empty.ok, false);
      assert.match(empty.reason, /无 access token/);
    }

    // 4. 无 expires 字段（0 / undefined）：允许尝试（兼容手工导入无过期时间戳场景）
    assert.deepEqual(
      runner._accessState(makeAcct({ access: "at-no-exp", expires: 0 })),
      { ok: true, reason: "" },
    );
  });

  test("多账号长任务途中只读重读磁盘凭据：账号 2 起步过期、宿主途中续期后自动恢复执行", async () => {
    const clock = fakeClock(DAY);
    const calls = [];

    // 模拟 plugin-auth.json 当前磁盘态：起步时 u-2 已过期
    let diskAccounts = [
      makeAcct({ uid: "u-1", key: "workbuddy#1", access: "at-1-init", expires: DAY + 3600_000 }),
      makeAcct({ uid: "u-2", key: "workbuddy#2", access: "at-2-stale", expires: DAY - 5000 }),
    ];

    // 拦截 fetch：当账号 1 发起上游请求时，模拟 magpie 宿主的 workbuddy-auth 在磁盘上完成 u-2 续期
    let hostRenewed = false;
    const wrappedFetch = async (url, init = {}) => {
      const u = new URL(url);
      const headers = init.headers ?? {};
      calls.push({ path: u.pathname, headers });
      if (!hostRenewed && headers["X-User-Id"] === "u-1") {
        hostRenewed = true;
        diskAccounts = [
          makeAcct({ uid: "u-1", key: "workbuddy#1", access: "at-1-init", expires: DAY + 3600_000 }),
          makeAcct({ uid: "u-2", key: "workbuddy#2", access: "at-2-FRESH-FROM-HOST", expires: DAY + 7200_000 }),
        ];
      }
      if (u.pathname.endsWith("/travel/status")) {
        return { status: 200, text: async () => JSON.stringify({ code: 0, data: { state: "traveling" } }) };
      }
      return { status: 200, text: async () => JSON.stringify({ code: 0, data: {} }) };
    };

    const runner = new JobRunner({
      loadAccounts: async () => diskAccounts.map((a) => ({ ...a })),
      now: clock.now,
      sleep: clock.sleep,
      fetch: wrappedFetch,
      saveRefresh: () => {
        throw new Error("saveRefresh must never be called");
      },
    });

    const job = runner.start({ legs: ["travel"] });
    const done = await runner.wait(job.id);

    assert.equal(done.state, "done");
    assert.equal(hostRenewed, true);
    assert.deepEqual(
      done.steps.map((s) => `${s.uid}:${s.state}`),
      ["u-1:ok", "u-2:ok"],
      "u-2 应在进入前重读最新磁盘凭据并成功执行，而非被启动时的旧 expires 误跳过",
    );
    const u2Calls = calls.filter((c) => c.headers["X-User-Id"] === "u-2");
    assert.ok(u2Calls.length > 0, "u-2 应发出正常业务请求");
    assert.ok(
      u2Calls.every((c) => c.headers.Authorization === "Bearer at-2-FRESH-FROM-HOST"),
      "u-2 必须使用宿主续期后的新 access token",
    );
    assert.equal(
      calls.some((c) => c.path.includes("/refresh") || c.headers["X-Refresh-Token"]),
      false,
      "全程零 refresh 请求",
    );
  });
});
