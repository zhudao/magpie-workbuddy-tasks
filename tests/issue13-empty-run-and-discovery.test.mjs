// tests/issue13-empty-run-and-discovery.test.mjs —— Issue #13 回归：
//   1. mp / night / buddy / growth 等腿在「无可做任务 / 未下发 / 能量不足 / 无新收益」
//      空跑时不虚报 state="ok"（「完成」），而是落 state="skip"；真正点亮/领奖/夜猫+1 仍落 "ok"；
//   2. fetchTasks / fetchMPTasks 兼容上游返回 `code` 替代 `task_code` 的字段兜底；
//   3. 未收录新任务码在日志标明元信息（type/reward），不伪造上报，已完成时仍可只领奖兜底。

import { test } from "node:test";
import assert from "node:assert/strict";

import { JobRunner } from "../engine/runner.mjs";
import { fetchTasks } from "../engine/tasks.mjs";
import { fetchMPTasks } from "../engine/miniprogram.mjs";
import { fakeClock, localTime, makeAcct, task, wbBackend } from "./helpers.mjs";

const DAY = localTime(2026, 11, 30, 10, 0);

test("runner：mp 无小程序任务 / night 白天未下发 / buddy 零能量 / growth 无可执行项 → 全部标 skip（不虚报 ok）", async () => {
  const clock = fakeClock(DAY);
  const backend = wbBackend({
    clock,
    energy: 0,
    travel: { state: "idle", daily_limit_reached: false },
    tasks: [
      // 只有已完成且已领奖的任务，以及需要手动操作的任务
      task("RichMeow_Chat", { status: "claimed", current: 1, target: 1, reward: 50 }),
      task("wb_wechat_oa_subscribe_task", { status: "accepted", current: 0, target: 1, reward: 50 }),
    ],
    litRules: {},
  });

  // 补充 buddy/quota 返回 affordable=0
  const baseFetch = backend.fetchImpl;
  const fetch = async (url, init) => {
    const p = new URL(url).pathname;
    if (p === "/v2/activity/growth/buddy/quota") {
      return {
        status: 200,
        text: async () => JSON.stringify({ code: 0, msg: "ok", data: { affordable: 0, max_open_count: 1 } }),
      };
    }
    return baseFetch(url, init);
  };

  const runner = new JobRunner({
    accounts: [makeAcct({ uid: "uid-i13", nickname: "I13" })],
    now: clock.now,
    sleep: clock.sleep,
    fetch,
  });

  const job = runner.start({ legs: ["growth", "mp", "buddy", "night"] });
  const done = await runner.wait(job.id);
  assert.equal(done.state, "done");
  assert.equal(done.totals.credit, 0);

  for (const leg of ["growth", "mp", "buddy", "night"]) {
    const step = done.steps.find((s) => s.leg === leg);
    assert.ok(step, `${leg} 应有 step`);
    assert.equal(step.state, "skip", `${leg} 空跑时 step.state 必须是 skip，实际: ${step.state} (${step.detail})`);
    assert.notEqual(step.detail, "完成", `${leg} 不得虚报「完成」`);
  }
});

test("runner：真实领到奖励或完成操作时，step.state 仍为 ok", async () => {
  const clock = fakeClock(DAY);
  const backend = wbBackend({
    clock,
    tasks: [task("create_canvas", { status: "accepted", current: 0, target: 1, reward: 300 })],
    litRules: { wbx_design_canvas_task_create: "create_canvas" },
  });
  const runner = new JobRunner({
    accounts: [makeAcct({ uid: "uid-ok", nickname: "OK" })],
    now: clock.now,
    sleep: clock.sleep,
    fetch: backend.fetchImpl,
  });

  const job = runner.start({ legs: ["growth", "mp"] });
  const done = await runner.wait(job.id);
  assert.equal(done.steps.find((s) => s.leg === "growth")?.state, "ok");
  assert.equal(done.steps.find((s) => s.leg === "mp")?.state, "skip");
  assert.equal(done.totals.credit, 300);
});

test("fetchTasks / fetchMPTasks：兼容上游仅返回 code（无 task_code）的字段兜底", async () => {
  const clock = fakeClock(DAY);
  const fetch = async (url, init) => {
    const p = new URL(url).pathname;
    const isMp = init?.headers?.["X-Client-Platform"] === "miniprogram";
    if (p === "/v2/activity/growth/tasks") {
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            code: 0,
            msg: "ok",
            data: {
              tasks: [
                isMp
                  ? { code: "Sequential_Tasks_1", title: "小程序对话", accept_status: "accepted", progress: { current: 0, target: 1 } }
                  : { code: "RichMeow_Chat", title: "桌面端对话1次", accept_status: "claimed", progress: { current: 1, target: 1 }, reward_credit: 50 },
              ],
            },
          }),
      };
    }
    return { status: 404, text: async () => "{}" };
  };

  const webList = await fetchTasks(makeAcct(), { now: clock.now, sleep: clock.sleep, fetch });
  assert.equal(webList.length, 1);
  assert.equal(webList[0].code, "RichMeow_Chat");

  const mpList = await fetchMPTasks(makeAcct(), { now: clock.now, sleep: clock.sleep, fetch });
  assert.equal(mpList.length, 1);
  assert.equal(mpList[0].code, "Sequential_Tasks_1");
});
