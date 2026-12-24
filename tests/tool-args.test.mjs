// tests/tool-args.test.mjs —— 原生 JSON Schema 的工具参数（非 zod 宿主）回归。
//
// 为什么要有它：magpie 的插件宿主直接收 JSON Schema 作工具参数，不需要
// @opencode-ai/plugin；只有 OpenCode 系宿主才要求它的 zod 构造器。参数声明共用一份
// 代码，所以这里钉住 JSON Schema 一侧的语义：describe → description、
// optional → 不进 required、array 的元素照样展开。

import { test } from "node:test";
import assert from "node:assert/strict";

import * as pluginMod from "../index.mjs";
import { _internal } from "../index.mjs";

const { plainSchema, plainArgs, checkOptArrayArgs, writeControl } = _internal;

test("JSON Schema 参数：required 只收没标 optional 的字段，describe 落到 description", () => {
  const s = plainSchema();
  const args = plainArgs({
    jobId: s.string().describe("job id"),
    maxSeconds: s.number().optional().describe("最长等待秒数"),
    uids: s.array(s.string()).optional(),
  });
  assert.deepEqual(args, {
    type: "object",
    properties: {
      jobId: { type: "string", description: "job id" },
      maxSeconds: { type: "number", description: "最长等待秒数" },
      uids: { type: "array", items: { type: "string" } },
    },
    required: ["jobId"],
  });
});

test("JSON Schema 参数：describe().optional() 与 optional().describe() 语义一致", () => {
  const s = plainSchema();
  assert.deepEqual(
    plainArgs({ a: s.string().describe("说明").optional() }),
    plainArgs({ a: s.string().optional().describe("说明") }),
  );
  assert.deepEqual(plainArgs({ a: s.string().describe("说明").optional() }), {
    type: "object",
    properties: { a: { type: "string", description: "说明" } },
  });
});

test("JSON Schema 参数：全部可选时不出 required；空参数是空对象", () => {
  const s = plainSchema();
  assert.deepEqual(plainArgs({ claim: s.boolean().optional() }), {
    type: "object",
    properties: { claim: { type: "boolean" } },
  });
  assert.deepEqual(plainArgs({}), { type: "object", properties: {} });
});

test("入口契约：模块顶层只导出 WorkBuddyTasksPlugin 一个函数（避免 magpie servers(mod) 误调用辅助函数）", () => {
  const exportedFns = Object.entries(pluginMod)
    .filter(([, v]) => typeof v === "function")
    .map(([k]) => k);
  assert.deepEqual(exportedFns, ["WorkBuddyTasksPlugin"]);
});

test("非 zod 宿主数组参数校验：undefined 或数组放行，非数组显式报错", () => {
  assert.equal(checkOptArrayArgs({}, ["uids", "legs", "codes"]), null);
  assert.equal(checkOptArrayArgs({ uids: ["u1"], codes: [] }, ["uids", "legs", "codes"]), null);
  assert.match(checkOptArrayArgs({ uids: "u1" }, ["uids"]), /uids 必须是字符串数组/);
  assert.match(checkOptArrayArgs({ legs: "growth" }, ["uids", "legs"]), /legs 必须是字符串数组/);
  assert.match(checkOptArrayArgs({ codes: 123 }, ["codes"]), /codes 必须是字符串数组/);
});

test("无 SDK 时插件工厂仍注册全部 8 个工具，日志不自相矛盾，非数组 uids 会被拦截", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const tmpDir = mkdtempSync(join(tmpdir(), "wb-tool-args-"));
  const logs = [];
  try {
    // 置为 off 避免测试里真的拉起守护进程
    writeControl(join(tmpDir, "workbuddy-tasks", "state"), { desired: "off" });
    const hooks = await pluginMod.WorkBuddyTasksPlugin(
      { directory: tmpDir, client: { app: { log: (x) => logs.push(String(x?.message ?? "")) } } },
      {},
    );
    const tools = hooks.tool;
    assert.equal(Object.keys(tools).length, 8);
    assert.deepEqual(tools.workbuddy_tasks_wait.args.required, ["jobId"]);
    assert.deepEqual(tools.workbuddy_tasks_claim.args.required, ["uid", "code"]);
    for (const def of Object.values(tools)) {
      assert.equal(def.args.type, "object");
      assert.equal(typeof def.args.properties, "object");
      assert.equal(typeof def.execute, "function");
    }
    const joined = logs.join("\n");
    assert.match(joined, /改用原生 JSON Schema 注册工具/);
    assert.doesNotMatch(joined, /工具未注册|跳过工具注册/);
    // 非 zod 宿主下，误传字符串 uids 必须被显式拒绝，不会静默当成「全部账号」
    for (const name of ["workbuddy_tasks_run", "workbuddy_tasks_streak", "workbuddy_tasks_campaign", "workbuddy_tasks_unfreeze"]) {
      const msg = await tools[name].execute({ uids: "u1" }, {});
      assert.match(msg, /uids 必须是字符串数组/, `${name} 应拒绝非数组 uids`);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
