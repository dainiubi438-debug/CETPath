// 工具调用历史适配层单测：node --test src/lib/toolCalls.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCalls, buildTurns, hasSig, looksLikeSignatureError, pickExt, providerKey } from "./toolCallsCore.ts";

const FROM = providerKey("https://api.example.com/v1", "model-a");
const other = { strict: false, from: FROM };

test("providerKey：接口地址尾部的斜杠不算区别", () => {
  assert.equal(providerKey("https://api.example.com/v1/", "model-a"), FROM);
  assert.equal(providerKey(" https://api.example.com/v1 ", " model-a "), FROM);
  assert.notEqual(providerKey("https://api.example.com/v1", "model-b"), FROM);
});

test("pickExt：标准字段之外的整条留好，标准字段和 index 不留", () => {
  assert.deepEqual(pickExt({ index: null, id: "c1", type: "function", function: { name: "f", arguments: "{}" }, extra_content: { google: { thought_signature: "S" } } }), {
    extra_content: { google: { thought_signature: "S" } },
  });
  assert.deepEqual(pickExt({ id: "c1", thought_signature: "S2", vendor_flag: true }), { thought_signature: "S2", vendor_flag: true });
  assert.deepEqual(pickExt({ id: "c1" }), {});
  assert.deepEqual(pickExt(null), {});
  assert.deepEqual(pickExt("nope"), {});
});

test("hasSig：按字段名找签名，嵌套几层都认；没有就是 false", () => {
  assert.equal(hasSig({ extra_content: { google: { thought_signature: "S" } } }), true);
  assert.equal(hasSig({ thoughtSignature: "S" }), true);
  assert.equal(hasSig({ signature: "S" }), true);
  assert.equal(hasSig({ vendor_flag: true }), false);
  assert.equal(hasSig(undefined), false);
  assert.equal(hasSig(null), false);
});

test("looksLikeSignatureError：认得出接口因为缺签名给的拒绝", () => {
  assert.equal(looksLikeSignatureError("Function call is missing a thought_signature in functionCall parts."), true);
  assert.equal(looksLikeSignatureError("模型接口出错（400）：API key not valid"), false);
});

test("buildCalls：扩展字段原样回放给同一个接口，标准字段不会被盖掉", () => {
  const stored = [{ id: "a", name: "get_paper", args: '{"id":"p1"}', ext: { from: FROM, fields: { extra_content: { google: { thought_signature: "SIG" } }, id: "evil", type: "evil" } } }];
  assert.deepEqual(buildCalls(stored, other), [
    {
      extra_content: { google: { thought_signature: "SIG" } },
      id: "a",
      type: "function",
      function: { name: "get_paper", arguments: '{"id":"p1"}' },
    },
  ]);
});

test("buildCalls：换了接口就不回放别的接口给的扩展字段", () => {
  const stored = [{ id: "a", name: "f", args: "{}", ext: { from: "https://other.example.com|model-b", fields: { extra_content: { x: 1 } } } }];
  assert.deepEqual(buildCalls(stored, other), [{ id: "a", type: "function", function: { name: "f", arguments: "{}" } }]);
});

test("buildCalls：strict 时没签名的不发（接口会拒），不 strict 时照发", () => {
  const stored = [
    { id: "a", name: "f", args: "{}", ext: { from: FROM, fields: { extra_content: { google: { thought_signature: "SIG" } } } } },
    { id: "b", name: "g", args: "{}" }, // 旧对话里存的：没有扩展字段
    { id: 3, name: "bad" }, // 形状不对的跳过
  ];
  assert.deepEqual(
    buildCalls(stored, { strict: true, from: FROM }).map((c) => c.id),
    ["a"],
  );
  assert.deepEqual(
    buildCalls(stored, other).map((c) => c.id),
    ["a", "b"],
  );
  assert.equal("extra_content" in buildCalls(stored, other)[1], false);
});

test("buildTurns：带扩展字段的工具轮原样回放，字段不丢", () => {
  const msgs = [
    { role: "user", content: "第46题为什么选C" },
    { role: "assistant", content: "", tool_calls: [{ id: "n1", name: "get_paper_text", args: "{}", ext: { from: FROM, fields: { extra_content: { google: { thought_signature: "SIG_N" } } } } }] },
    { role: "tool", tool_call_id: "n1", content: "（整卷原文）" },
  ];
  const turns = buildTurns(msgs, other);
  assert.deepEqual(
    turns.map((t) => t.role),
    ["user", "assistant", "tool"],
  );
  assert.deepEqual(turns[1].tool_calls?.[0].extra_content, { google: { thought_signature: "SIG_N" } });
  assert.equal(turns[2].tool_call_id, "n1");
});

test("buildTurns：strict 时旧对话里没签名的工具轮整轮不发，只留文字回答", () => {
  const msgs = [
    { role: "user", content: "第46题为什么选C" },
    { role: "assistant", content: "我先读一下原文", tool_calls: [{ id: "old1", name: "get_paper_text", args: "{}" }] },
    { role: "tool", tool_call_id: "old1", content: "（整卷原文，很长）" },
    { role: "assistant", content: "因为第二段转折后才是作者态度" },
    { role: "user", content: "那第47题呢" },
  ];
  const turns = buildTurns(msgs, { strict: true, from: FROM });
  assert.deepEqual(
    turns.map((t) => t.role),
    ["user", "assistant", "assistant", "user"],
  );
  assert.equal(turns[1].content, "我先读一下原文");
  assert.equal(turns[1].tool_calls, undefined);
  assert.equal(turns.some((t) => t.role === "tool"), false);
  // 不 strict：行为不变，工具调用和工具结果都保留
  const plain = buildTurns(msgs, other);
  assert.deepEqual(
    plain.map((t) => t.role),
    ["user", "assistant", "tool", "assistant", "user"],
  );
  assert.equal(plain[1].tool_calls?.length, 1);
});

test("buildTurns：工具结果成了孤儿（前面的助手消息被截掉）就不发", () => {
  const msgs = [
    { role: "assistant", content: "", tool_calls: [{ id: "x1", name: "f", args: "{}" }] },
    { role: "tool", tool_call_id: "x1", content: "孤儿结果" },
    { role: "user", content: "继续" },
  ];
  assert.deepEqual(
    buildTurns(msgs, other).map((t) => t.role),
    ["user"],
  );
});

test("buildTurns：没人应答的 tool_calls（中途停了）不发，接口不会拒", () => {
  const msgs = [
    { role: "user", content: "帮我看看" },
    { role: "assistant", content: "好的", tool_calls: [{ id: "y1", name: "f", args: "{}", ext: { from: FROM, fields: { thought_signature: "S" } } }] },
  ];
  const turns = buildTurns(msgs, other);
  assert.deepEqual(
    turns.map((t) => t.role),
    ["user", "assistant"],
  );
  assert.equal(turns[1].tool_calls, undefined);
  assert.equal(turns[1].content, "好的");
});

test("buildTurns：末尾的工具结果被丢、最后停在提问上：接口照收，模型会重新调一次工具", () => {
  const msgs = [
    { role: "user", content: "第46题为什么选C" },
    { role: "assistant", content: "", tool_calls: [{ id: "z1", name: "get_paper_text", args: "{}" }] },
    { role: "tool", tool_call_id: "z1", content: "（整卷原文）" },
  ];
  const turns = buildTurns(msgs, { strict: true, from: FROM });
  assert.deepEqual(
    turns.map((t) => t.role),
    ["user"],
  );
  assert.equal(turns[0].content, "第46题为什么选C");
});

test("buildTurns：助手已经答过、后面跟的工具结果被丢时，改成一条普通提问，模型还能接着答", () => {
  const msgs = [
    { role: "user", content: "第46题为什么选C" },
    { role: "assistant", content: "我先读一下原文" },
    { role: "assistant", content: "", tool_calls: [{ id: "z2", name: "get_paper_text", args: "{}" }] },
    { role: "tool", tool_call_id: "z2", content: "（整卷原文）" },
  ];
  const turns = buildTurns(msgs, { strict: true, from: FROM });
  assert.equal(turns[turns.length - 1].role, "user");
  assert.match(turns[turns.length - 1].content, /整卷原文/);
  assert.equal(turns.some((t) => t.role === "tool"), false);
});

test("buildTurns：空输入、非数组、没有 content 的消息都安全", () => {
  assert.deepEqual(buildTurns(null, other), []);
  assert.deepEqual(buildTurns("x", other), []);
  assert.deepEqual(buildTurns([{ role: "user" }], other), []);
});
