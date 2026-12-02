// 本句义匹配的单测：node --test src/lib/senseMatch.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { pickSense } from "./senseMatch.ts";

const SUPPRESS = ["vt. 压制, 镇压, 抑制, 忍住, 隐瞒"];

test("译文里出现的义项排到前面", () => {
  assert.deepEqual(pickSense(SUPPRESS, "政府镇压了这次起义。"), { pos: "vt.", text: "镇压" });
  assert.deepEqual(pickSense(SUPPRESS, "她忍住了眼泪。"), { pos: "vt.", text: "忍住" });
});

test("多个词性：取对上的那一行", () => {
  assert.deepEqual(pickSense(["n. 银行, 堤, 岸, 一排", "vt. 存入银行"], "他把钱存入银行。"), { pos: "vt.", text: "存入银行" });
});

test("对上两个不相干的义项：不猜", () => {
  assert.equal(pickSense(["n. 银行, 河岸, 一排"], "他在银行工作，周末去河岸散步。"), null);
});

test("对不上、单字义项不算", () => {
  assert.equal(pickSense(["n. 银行, 堤, 岸, 一排"], "他们坐在河边。"), null);
  assert.equal(pickSense(SUPPRESS, ""), null);
});
