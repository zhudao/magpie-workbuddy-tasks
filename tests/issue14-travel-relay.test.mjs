// tests/issue14-travel-relay.test.mjs —— Issue #14 猫猫旅行自动接力回归：
//   1. travelRelay=false（默认）：arrived 只领奖不续派（向后兼容旧契约）；
//   2. travelRelay=true：arrived 领奖后若今日未达上限，同一轮立即续派下一趟并回传 arriveAt；
//      若已达 daily_limit_reached 则停在 claim 不再派；
//   3. daemon + checkScheduler：接力开关默认 false；启用后根据 arrive_at + 随机风控
//      抖动到点触发 travel 腿，达上限后当天停止。

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { runCatTravel } from "../engine/travel.mjs";
import { startDaemon } from "../daemon.mjs";
import { cleanupAllSandboxes, cleanupSandbox, fakeClock, makeAcct, makeSandbox, wbBackend } from "./helpers.mjs";

const DAY_MS = Date.UTC(2026, 10, 30, 1, 0, 0); // 北京 09:00

test("runCatTravel：travelRelay=false（默认）时 arrived 只领奖不续派", async () => {
  const clock = fakeClock(DAY_MS);
  const backend = wbBackend({ clock, tasks: [], travel: { state: "arrived" } });
  const res = await runCatTravel(makeAcct(), {
    now: clock.now,
    sleep: clock.sleep,
    fetch: backend.fetchImpl,
  });
  assert.equal(res.ok, true);
  assert.equal(res.action, "claim");
  assert.equal(res.credit, 20);
  assert.equal(backend.calls.filter((c) => c.path.endsWith("/travel/depart")).length, 0);
});

test("runCatTravel：travelRelay=true 时 arrived 领奖后同轮续派，并回传 arriveAt", async () => {
  const clock = fakeClock(DAY_MS);
  let travelState = { state: "arrived" };
  let dailyLimit = false;
  const arrivedSec = Math.floor(DAY_MS / 1000) + 7200;
  const calls = [];
  const fetch = async (url, init) => {
    const p = new URL(url).pathname;
    calls.push(p);
    if (p === "/activity/growth/buddy/travel/status") {
      return {
        status: 200,
        text: async () => JSON.stringify({ code: 0, msg: "ok", data: { ...travelState, daily_limit_reached: dailyLimit } }),
      };
    }
    if (p === "/activity/growth/buddy/travel/claim") {
      travelState = { state: "idle" };
      return {
        status: 200,
        text: async () => JSON.stringify({ code: 0, msg: "ok", data: { reward_credit: 20 } }),
      };
    }
    if (p === "/activity/growth/buddy/travel/config") {
      return {
        status: 200,
        text: async () => JSON.stringify({ code: 0, msg: "ok", data: { locations: [{ id: 2, name: "西湖" }] } }),
      };
    }
    if (p === "/activity/growth/buddy/travel/depart") {
      travelState = {
        state: "traveling",
        arrive_at: arrivedSec,
        server_now: Math.floor(clock.now() / 1000),
      };
      return {
        status: 200,
        text: async () => JSON.stringify({ code: 0, msg: "ok", data: { location: { id: 2, name: "西湖" }, duration_hours: 2 } }),
      };
    }
    return { status: 404, text: async () => "{}" };
  };

  const events = [];
  const res = await runCatTravel(makeAcct({ uid: "u-relay-1" }), {
    now: clock.now,
    sleep: clock.sleep,
    fetch,
    travelRelay: true,
    onTravelStatus: (uid, info) => events.push({ uid, info }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.action, "claim");
  assert.equal(res.departed, true);
  assert.equal(res.credit, 20);
  assert.equal(res.arriveAt, arrivedSec);
  assert.match(res.msg, /领奖成功/);
  assert.match(res.msg, /西湖/);
  assert.ok(calls.includes("/activity/growth/buddy/travel/depart"));
  assert.equal(events.at(-1)?.info.arriveAt, arrivedSec);

  // 达每日上限后不再续派
  travelState = { state: "arrived" };
  dailyLimit = true;
  calls.length = 0;
  const res2 = await runCatTravel(makeAcct({ uid: "u-relay-1" }), {
    now: clock.now,
    sleep: clock.sleep,
    fetch,
    travelRelay: true,
    onTravelStatus: (uid, info) => events.push({ uid, info }),
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.action, "claim");
  assert.equal(res2.dailyLimitReached, true);
  assert.ok(!calls.includes("/activity/growth/buddy/travel/depart"), "达上限时绝不续派");
  assert.equal(events.at(-1)?.info.dailyLimitReached, true);
});

test("daemon：travelRelay 默认 false；启用后按 arriveAt + 随机延迟接力触发并达上限停止", async () => {
  const keep = [];
  const cfgSb = makeSandbox("wb-relay-cfg-");
  const stSb = makeSandbox("wb-relay-st-");
  keep.push(cfgSb.dir, stSb.dir);

  const UID = "u-relay-daemon";
  writeFileSync(
    join(cfgSb.dir, "plugin-auth.json"),
    JSON.stringify({
      workbuddy: {
        type: "oauth",
        accountId: UID,
        uid: UID,
        access: "acc-relay",
        refresh: "ref-relay",
        expires: DAY_MS + 86400_000,
        nickname: "接力猫",
      },
    }),
  );

  let curMs = DAY_MS;
  let tripPhase = "arrived"; // arrived -> claim -> depart(traveling 2h) -> arrived -> daily_limit
  let dailyLimit = false;
  let arriveAtSec = Math.floor(curMs / 1000) + 7200;
  let tripClaims = 0;
  let tripDeparts = 0;

  const fetch = async (url, init) => {
    const p = new URL(url).pathname;
    if (p === "/v2/report") {
      return { status: 200, text: async () => JSON.stringify({ code: 0, msg: "ok", data: {} }) };
    }
    if (p === "/activity/growth/buddy/travel/status") {
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            code: 0,
            msg: "ok",
            data: {
              state: tripPhase,
              arrive_at: tripPhase === "traveling" ? arriveAtSec : 0,
              server_now: Math.floor(curMs / 1000),
              daily_limit_reached: dailyLimit,
            },
          }),
      };
    }
    if (p === "/activity/growth/buddy/travel/claim") {
      tripClaims += 1;
      tripPhase = "idle";
      if (tripClaims >= 2) dailyLimit = true;
      return {
        status: 200,
        text: async () => JSON.stringify({ code: 0, msg: "ok", data: { reward_credit: 20 } }),
      };
    }
    if (p === "/activity/growth/buddy/travel/config") {
      return {
        status: 200,
        text: async () => JSON.stringify({ code: 0, msg: "ok", data: { locations: [{ id: 1, name: "外滩" }] } }),
      };
    }
    if (p === "/activity/growth/buddy/travel/depart") {
      tripDeparts += 1;
      arriveAtSec = Math.floor(curMs / 1000) + 7200;
      tripPhase = "traveling";
      return {
        status: 200,
        text: async () => JSON.stringify({ code: 0, msg: "ok", data: { location: { id: 1, name: "外滩" } } }),
      };
    }
    if (p === "/v2/activity/growth/tasks" || p === "/activity/growth/streak" || p === "/v2/activity/growth/energy") {
      return { status: 200, text: async () => JSON.stringify({ code: 0, msg: "ok", data: { tasks: [], balance: 0 } }) };
    }
    return { status: 404, text: async () => "{}" };
  };

  const h = await startDaemon({
    port: 0,
    cfgDir: cfgSb.dir,
    stateDir: stSb.dir,
    noTimers: true,
    skipExistingCheck: true,
    now: () => curMs,
    sleep: async (ms) => { curMs += ms; },
    travelRelayJitterMs: 120_000, // 固定 2 分钟风控抖动便于断言
    fetch,
  });

  try {
    const base = `http://127.0.0.1:${h.port}`;
    const s0 = await (await fetchNode(`${base}/api/state`)).json();
    assert.equal(s0.settings.travelRelay, false, "travelRelay 默认关闭");
    assert.equal(s0.scheduler.travelRelay.enabled, false);

    // 打开排程与旅行自动接力（hours 全空）
    const ps = await (
      await fetchNode(`${base}/api/settings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scheduler: true, travelRelay: true }),
      })
    ).json();
    assert.equal(ps.travelRelay, true);

    // 手动触发第一轮 travel：领第 1 次奖 + 自动续派第 2 趟（预计 +7200s 到达）
    const r1 = await (
      await fetchNode(`${base}/api/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ uids: [UID], legs: ["travel"] }),
      })
    ).json();
    assert.ok(r1.job, JSON.stringify(r1));
    const j1 = await h.runner.wait(r1.job.id);
    assert.equal(j1.state, "done");
    assert.equal(tripClaims, 1);
    assert.equal(tripDeparts, 1);

    const s1 = await (await fetchNode(`${base}/api/state`)).json();
    assert.equal(s1.scheduler.travelRelay.pending.length, 1);
    const relayAtMs = s1.scheduler.travelRelay.pending[0].relayAtMs;
    assert.ok(relayAtMs >= curMs + 7000_000, "已加上达后随机延迟");

    // 到达但尚未过 120s 随机延迟 → 不提前触发
    assert.equal(h.ticks.checkScheduler(arriveAtSec * 1000 + 30_000), null);

    // 拨到 relayAtMs 之后，模拟旅行已到达（arrived）→ 自动触发第 2 轮并达上限收尾
    curMs = relayAtMs + 1000;
    tripPhase = "arrived";
    const relayJob = h.ticks.checkScheduler(curMs);
    assert.ok(relayJob, "到点+延迟后自动触发猫猫旅行接力");
    assert.deepEqual(relayJob.spec.legs, ["travel"]);
    const j2 = await h.runner.wait(relayJob.id);
    assert.equal(j2.state, "done");
    assert.equal(tripClaims, 2);
    assert.equal(tripDeparts, 1, "已达每日上限后不再第 2 次派出");

    const s2 = await (await fetchNode(`${base}/api/state`)).json();
    assert.equal(s2.scheduler.travelRelay.pending.length, 0, "达上限后清空当日待接力队列");
    assert.equal(h.ticks.checkScheduler(curMs + 3600_000), null, "当日达上限后不再触发");
  } finally {
    await h.stop();
    for (const d of keep) cleanupSandbox(d);
    cleanupAllSandboxes();
  }
});

test("daemon：中途启用 travelRelay 时补探在途/待领猫猫，且跨北京日零点不误清在途接力", async () => {
  const keep = [];
  const cfgSb = makeSandbox("wb-relay-sync-cfg-");
  const stSb = makeSandbox("wb-relay-sync-st-");
  keep.push(cfgSb.dir, stSb.dir);

  const UID_TRAVEL = "u-sync-travel";
  const UID_ARRIVED = "u-sync-arrived";
  writeFileSync(
    join(cfgSb.dir, "plugin-auth.json"),
    JSON.stringify({
      workbuddy: {
        type: "oauth",
        accountId: UID_TRAVEL,
        uid: UID_TRAVEL,
        access: "acc-1",
        refresh: "ref-1",
        expires: DAY_MS + 86400_000,
        nickname: "晚班猫",
      },
      "workbuddy#second": {
        type: "oauth",
        accountId: UID_ARRIVED,
        uid: UID_ARRIVED,
        access: "acc-2",
        refresh: "ref-2",
        expires: DAY_MS + 86400_000,
        nickname: "已到猫",
      },
    }),
  );

  // 北京时间 22:00（UTC 14:00）
  let curMs = Date.UTC(2026, 10, 30, 14, 0, 0);
  // 晚班猫次日凌晨 02:00 到达（跨零点 4 小时）
  const overnightArriveSec = Math.floor((curMs + 4 * 3600_000) / 1000);
  let arrivedClaimed = false;
  let overnightClaimed = false;

  const fetch = async (url) => {
    const p = new URL(url).pathname;
    if (p === "/v2/report") {
      return { status: 200, text: async () => JSON.stringify({ code: 0, msg: "ok", data: {} }) };
    }
    if (p === "/activity/growth/buddy/travel/status") {
      // 按测试阶段区分两只猫的状态：第一轮 syncTravelRelay 时用 arrivedClaimed 控制
      if (!arrivedClaimed) {
        // 首次调用返回 traveling（晚班猫），第二次返回 arrived（已到猫）
        fetch._idx = (fetch._idx || 0) + 1;
        if (fetch._idx === 1) {
          return {
            status: 200,
            text: async () =>
              JSON.stringify({
                code: 0,
                msg: "ok",
                data: { state: "traveling", arrive_at: overnightArriveSec, server_now: Math.floor(curMs / 1000), daily_limit_reached: false },
              }),
          };
        }
        return {
          status: 200,
          text: async () =>
            JSON.stringify({
              code: 0,
              msg: "ok",
              data: { state: "arrived", arrive_at: 0, server_now: Math.floor(curMs / 1000), daily_limit_reached: false },
            }),
        };
      }
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            code: 0,
            msg: "ok",
            data: { state: "arrived", arrive_at: 0, server_now: Math.floor(curMs / 1000), daily_limit_reached: true },
          }),
      };
    }
    if (p === "/activity/growth/buddy/travel/claim") {
      if (curMs < overnightArriveSec * 1000) arrivedClaimed = true;
      else overnightClaimed = true;
      return { status: 200, text: async () => JSON.stringify({ code: 0, msg: "ok", data: { reward_credit: 15 } }) };
    }
    if (p === "/v2/activity/growth/tasks" || p === "/activity/growth/streak" || p === "/v2/activity/growth/energy") {
      return { status: 200, text: async () => JSON.stringify({ code: 0, msg: "ok", data: { tasks: [], balance: 0 } }) };
    }
    return { status: 404, text: async () => "{}" };
  };

  const h = await startDaemon({
    port: 0,
    cfgDir: cfgSb.dir,
    stateDir: stSb.dir,
    noTimers: true,
    skipExistingCheck: true,
    now: () => curMs,
    sleep: async (ms) => { curMs += ms; },
    travelRelayJitterMs: 60_000,
    fetch,
  });

  try {
    const base = `http://127.0.0.1:${h.port}`;
    await fetchNode(`${base}/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scheduler: true, travelRelay: true }),
    });

    // 模拟未手动跑过 travel 腿，直接同步已有在途/待领状态
    const synced = await h.ticks.syncTravelRelay();
    assert.equal(synced, 2, "应同时登记在途猫和已归来待领猫");

    const s1 = await (await fetchNode(`${base}/api/state`)).json();
    assert.equal(s1.scheduler.travelRelay.pending.length, 2);

    // 2 分钟后已到猫应先触发
    curMs += 120_000;
    const j1 = h.ticks.checkScheduler(curMs);
    assert.ok(j1);
    await h.runner.wait(j1.id);
    assert.equal(arrivedClaimed, true);

    // 跨过北京零点（来到 2026-12-01 00:30）—— 晚班猫仍在途，不得被零点清理抹掉！
    curMs = Date.UTC(2026, 10, 30, 16, 30, 0);
    assert.equal(h.ticks.checkScheduler(curMs), null);
    const sMid = await (await fetchNode(`${base}/api/state`)).json();
    assert.equal(sMid.scheduler.travelRelay.pending.length, 1);
    assert.equal(sMid.scheduler.travelRelay.pending[0].uid, UID_TRAVEL);

    // 到次日凌晨 02:02（到达 + 60s 抖动后），晚班猫顺利接力领奖
    curMs = overnightArriveSec * 1000 + 90_000;
    const j2 = h.ticks.checkScheduler(curMs);
    assert.ok(j2, "跨天行程到达后必须照常触发接力");
    await h.runner.wait(j2.id);
    assert.equal(overnightClaimed, true);
  } finally {
    await h.stop();
    for (const d of keep) cleanupSandbox(d);
    cleanupAllSandboxes();
  }
});

const fetchNode = globalThis.fetch;
