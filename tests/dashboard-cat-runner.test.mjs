// tests/dashboard-cat-runner.test.mjs —— WorkBuddy 小猫跑酷小游戏与看板集成验证（零依赖、零网络）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  GAME_CFG,
  CAT_SPRITES,
  OBSTACLE_SPRITES,
  DECOR_SPRITES,
  createGameState,
  resetRun,
  triggerJump,
  releaseJump,
  setDuck,
  catHitbox,
  stepGame,
  checkCollision,
  readHighScore,
  writeHighScore,
} from "../dashboard/cat-runner.js";

const APP_SRC = readFileSync(new URL("../dashboard/app.js", import.meta.url), "utf8");
const CAT_SRC = readFileSync(new URL("../dashboard/cat-runner.js", import.meta.url), "utf8");
const CSS_SRC = readFileSync(new URL("../dashboard/style.css", import.meta.url), "utf8");

test("像素精灵矩阵均为矩形且仅含合法像素字符（Gemini 风格方块小猫尺寸与像素正确）", () => {
  assert.equal(CAT_SPRITES.idle.length, 11);
  assert.equal(CAT_SPRITES.idle[0].length, 14);
  assert.equal(CAT_SPRITES.duck1.length, 7);
  assert.equal(CAT_SPRITES.duck1[0].length, 16);
  assert.ok(CAT_SPRITES.idle.join("").includes("E"), "站立小猫应包含深色竖眼像素 E");
  assert.ok(CAT_SPRITES.duck1.join("").includes("E"), "下蹲小猫应包含深色竖眼像素 E");
  const allGroups = [
    ["CAT_SPRITES", CAT_SPRITES],
    ["OBSTACLE_SPRITES", OBSTACLE_SPRITES],
    ["DECOR_SPRITES", DECOR_SPRITES],
  ];
  for (const [groupName, sprites] of allGroups) {
    for (const [name, grid] of Object.entries(sprites)) {
      assert.ok(Array.isArray(grid) && grid.length > 0, `${groupName}.${name} 必须是非空数组`);
      const w = grid[0].length;
      assert.ok(w > 0, `${groupName}.${name} 首行宽度必须 > 0`);
      let inkCount = 0;
      for (const row of grid) {
        assert.equal(row.length, w, `${groupName}.${name} 存在不等长行`);
        assert.match(row, /^[.#WHE]+$/, `${groupName}.${name} 含非法像素字符`);
        inkCount += (row.match(/#/g) || []).length;
      }
      assert.ok(inkCount > 0, `${groupName}.${name} 至少包含前景像素 #`);
    }
  }
});

test("初始待机态 → 跳跃起飞 → 可变跳高 → 回落地面且积分递增", () => {
  const g = createGameState({ worldW: 640 });
  assert.equal(g.status, "idle");
  assert.equal(g.catY, 0);

  const jumped = triggerJump(g, 100);
  assert.equal(jumped, true);
  assert.equal(g.status, "running");
  assert.equal(g.catVy, GAME_CFG.JUMP_VELOCITY);
  assert.ok(g.events.includes("jump"));

  // 提前松键触发短跳限速
  releaseJump(g);
  assert.equal(g.jumpHeld, false);
  assert.equal(g.catVy, GAME_CFG.JUMP_RELEASE_VY);

  // 推进足够多帧回到地面（无障碍干扰）
  for (let i = 0; i < 40; i++) {
    g.obstacles = [];
    g.nextObstacleDist = 999;
    stepGame(g, 0.03, () => 0.5, 200 + i * 30);
  }
  assert.equal(g.catY, 0);
  assert.equal(g.catVy, 0);
  assert.ok(g.score > 0, "奔跑距离必须累积分数");
});

test("下蹲缩小碰撞箱且可从空中快速下落；低/中翼龙判定符合 Chrome Dino 规则", () => {
  const g = createGameState();
  g.status = "running";
  const standBox = catHitbox(g);

  setDuck(g, true);
  const duckBox = catHitbox(g);
  assert.ok(duckBox.h < standBox.h, "下蹲时碰撞箱高度必须减小");
  assert.ok(duckBox.y > standBox.y, "下蹲时碰撞箱顶部必须下移");

  // 中空翼龙（y = groundY - PTERO_OFFSETS[1]）应撞到站立小猫，但下蹲小猫可安全钻过
  g.obstacles = [
    {
      kind: "ptero",
      sprite: "ptero1",
      x: g.catX + 12,
      y: g.groundY - GAME_CFG.PTERO_OFFSETS[1],
      w: 40,
      h: 28,
      speedBias: 0,
    },
  ];
  assert.equal(checkCollision(g), false, "下蹲应躲过中空翼龙");
  setDuck(g, false);
  assert.equal(checkCollision(g), true, "站立应撞到中空翼龙");

  // 空中按 ↓ 快速下落
  const gAir = createGameState();
  triggerJump(gAir, 0);
  stepGame(gAir, 0.03, () => 0.5, 30);
  const vyNormal = gAir.catVy;
  const gFast = createGameState();
  triggerJump(gFast, 0);
  setDuck(gFast, true);
  stepGame(gFast, 0.03, () => 0.5, 30);
  assert.ok(gFast.catVy > vyNormal, "空中按 ↓ 下落速度应更快");
});

test("障碍物生成、翼龙解锁阈值、碰撞结束、冷却重开与昼夜反转", () => {
  const g = createGameState();
  g.status = "running";

  // 分数 < 250 时不刷翼龙
  g.score = 100;
  g.nextObstacleDist = 0;
  stepGame(g, 0.016, () => 0.0, 100);
  assert.equal(g.obstacles[0]?.kind, "cactus");

  // 分数 >= 250 且随机数命中时刷翼龙
  g.obstacles = [];
  g.distance = 300 / GAME_CFG.SCORE_RATE;
  g.score = 300;
  g.nextObstacleDist = 0;
  stepGame(g, 0.016, () => 0.1, 200);
  assert.equal(g.obstacles[0]?.kind, "ptero");

  // 碰撞触发 game over 并更新最高分
  g.obstacles = [
    { kind: "cactus", sprite: "cactusSmall1", x: g.catX + 12, y: g.groundY - 36, w: 20, h: 36, speedBias: 0 },
  ];
  stepGame(g, 0.016, () => 0.5, 1000);
  assert.equal(g.status, "over");
  assert.ok(g.highScore >= 300);
  assert.ok(g.events.includes("crash"));

  // 冷却期内误触不立即重开，冷却后可重开且保留最高分
  assert.equal(triggerJump(g, 1100), false);
  assert.equal(g.status, "over");
  assert.equal(triggerJump(g, 1400), true);
  assert.equal(g.status, "running");
  assert.equal(g.score, 0);
  assert.ok(g.highScore >= 300);

  // 700 分进入黑夜、920 分后回到白天
  resetRun(g, { start: true });
  g.distance = 705 / GAME_CFG.SCORE_RATE;
  g.nextObstacleDist = 999;
  stepGame(g, 0.016, () => 0.5, 2000);
  assert.equal(g.night, true);

  g.distance = 930 / GAME_CFG.SCORE_RATE;
  g.nextObstacleDist = 999;
  stepGame(g, 0.016, () => 0.5, 2050);
  assert.equal(g.night, false);
});

test("最高分持久化读写安全容错", () => {
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
  };
  assert.equal(readHighScore(null), 0);
  assert.equal(readHighScore(fakeStorage), 0);

  writeHighScore(456.9, fakeStorage);
  assert.equal(readHighScore(fakeStorage), 456);

  mem.set(GAME_CFG.HIGH_SCORE_KEY, "not-a-number");
  assert.equal(readHighScore(fakeStorage), 0);

  mem.set(GAME_CFG.HIGH_SCORE_KEY, "-12");
  assert.equal(readHighScore(fakeStorage), 0);
});

test("dashboard/app.js 正确接入小猫跑酷并保留轮询复用与主题同步", () => {
  assert.ok(APP_SRC.includes('import { createCatRunner } from "./cat-runner.js";'));
  assert.ok(APP_SRC.includes("if (catRunner && catRunner.el && box.contains(catRunner.el))"));
  assert.ok(APP_SRC.includes("catRunner.destroy();"));
  assert.ok(APP_SRC.includes("catRunner?.refreshTheme();"));
  assert.ok(!APP_SRC.includes("WorkBuddy 小猫"));
  assert.ok(!CAT_SRC.includes("WorkBuddy 小猫"));
});

test("dashboard/style.css 移除游戏画布框线与蓝色聚焦框，日间透明融入面板背景", () => {
  assert.ok(CSS_SRC.includes(".cat-runner-stage") && CSS_SRC.includes("background: transparent;"));
  assert.ok(CSS_SRC.includes(".cat-runner-stage:focus-visible") && CSS_SRC.includes("outline: none;"));
});
