// 短语语境释义层单测：node --test src/lib/contextPhrases.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { findContextPhrase, normalizePhraseKey } from "./contextPhraseCore.ts";
import { sentenceKey } from "./trans.ts";

test("normalizePhraseKey：统一大小写、弯撇号和隔开动词短语的省略号", () => {
  assert.equal(normalizePhraseKey("cut … down to"), "cut down to");
  assert.equal(normalizePhraseKey("Make Up One’s Mind"), "make up one's mind");
  assert.equal(normalizePhraseKey("  run   on "), "run on");
});

test("findContextPhrase：按句子键和规范短语键精准匹配，兼容隔开短语和占位词", () => {
  const sent = "But phones run on batteries, and batteries can die faster than we realize.";
  const file = {
    id: "kaoyan1-2019",
    by: "ai",
    version: 1,
    phrases: {
      [sentenceKey(sent)]: {
        "run on": "靠……运转",
        "cut down": "削减",
      },
    },
  };
  assert.equal(findContextPhrase(file, sent, "run on"), "靠……运转");
  assert.equal(findContextPhrase(file, sent.toUpperCase(), "Run   On"), "靠……运转");
  assert.equal(findContextPhrase(file, sent, "cut … down"), "削减");
  assert.equal(findContextPhrase(file, sent, "put on"), null);
  assert.equal(findContextPhrase(null, sent, "run on"), null);
});
