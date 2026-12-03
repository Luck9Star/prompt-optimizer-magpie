// Token-normalized output guard (.omp-guard-brief.md): length bounds are
// countUnits-based (CJK char = 1, word run = 1), split reasons, tolerant
// token compare. Guard trips are always pass-through (fail-safe).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { onRequest } from "../hooks.mjs";
import { reasonGroup } from "../lib/stats-page.mjs";
import { readEvents } from "../lib/stats.mjs";
import { rewriteCacheKey, writeRewrite } from "../lib/rewrite-cache.mjs";
import { mockGateway } from "./helpers.gateway.mjs";

const dir = mkdtempSync(join(tmpdir(), "pom-guard-"));
const ctx = (url, opts) => ({ protocol: "chat", agent: "t", kind: "", query: "", options: { gatewayUrl: url, deciderGroup: "", dryRun: false, statsDir: dir, ...opts } });
const singleUser = (text) => ({ tools: [{}], messages: [{ role: "user", content: text }] });

test("guard: 0.3x units → output-guard-short, original passes through", async () => {
  const orig = "词".repeat(100);
  const gw = await mockGateway({ optimize: "词".repeat(30) });
  try {
    assert.equal(await onRequest(singleUser(orig), ctx(gw.url)), undefined);
    const ev = readEvents(dir).filter((e) => e.reason === "output-guard-short").at(-1);
    assert.ok(ev, "guard event recorded");
    assert.equal(ev.reason, "output-guard-short");
  } finally { gw.close(); }
});

test("guard: 6x units on a long orig → output-guard-long", async () => {
  const orig = "词".repeat(400); // 400 units → ceiling clamp(2000, 60, 2000) = 2000
  const gw = await mockGateway({ optimize: "词".repeat(2400) });
  try {
    assert.equal(await onRequest(singleUser(orig), ctx(gw.url)), undefined);
    assert.equal(readEvents(dir).at(-1).reason, "output-guard-long");
  } finally { gw.close(); }
});

test("guard: 3x units inside the window → rewrite applied", async () => {
  const out = "词".repeat(300); // 100-unit orig, 300 units < clamp(500, 60, 2000)
  const gw = await mockGateway({ optimize: out });
  try {
    const res = await onRequest(singleUser("词".repeat(100)), ctx(gw.url));
    assert.equal(res.messages[0].content, out);
    assert.equal(readEvents(dir).at(-1).reason, "optimized");
  } finally { gw.close(); }
});

test("guard: token loss inside the length window → output-guard-tokens", async () => {
  const orig = "请保留字段 {{name}} 并详细说明它的用途"; // 20 units
  const out = "请保留占位符并详细说明它的用途，同时补充更多关于用法与边界的细节说明。"; // no {{name}}
  const gw = await mockGateway({ optimize: out });
  try {
    assert.equal(await onRequest(singleUser(orig), ctx(gw.url)), undefined);
    const ev = readEvents(dir).at(-1);
    assert.equal(ev.reason, "output-guard-tokens");
  } finally { gw.close(); }
});

test("guard: stats-page maps the split reasons and output-format to red, legacy output-guard stays red", () => {
  for (const r of ["output-guard", "output-guard-short", "output-guard-long", "output-guard-tokens", "output-format"]) {
    assert.equal(reasonGroup(r), "red", r);
  }
});

// Output-format guard: model-template echo must never reach the request body,
// neither fresh nor from cache. Each case pins the pass reason and that the
// original passes through untouched (no replacement body).
const REWRITE = "这是按照专业模板改写后的完整中文提示词内容，长度足够通过护栏检查要求。";
const ORIG = "帮我把这个模糊的需求改写成具体的中文提示词描述";
const fmtCtx = (url, cacheFile, opts) => ctx(url, { cacheFile, dryRun: false, deciderGroup: "", ...opts });
const lastReason = () => readEvents(dir).at(-1)?.reason;
const rejected = async (gw, out, opts) => {
  const res = await onRequest(singleUser(ORIG), fmtCtx(gw.url, join(dir, `cache-${randomUUID()}.json`), opts));
  assert.equal(res, undefined, JSON.stringify(out));
  assert.equal(lastReason(), "output-format", JSON.stringify(out));
};

const ECHO = JSON.stringify({ originalPrompt: ORIG }, null, 2);

test("output-format: standalone single-field originalPrompt JSON (multiline, CRLF) → output-format, no application", async () => {
  const gw = await mockGateway({ optimize: ECHO });
  try { await rejected(gw, "direct JSON"); } finally { gw.close(); }
  const gw2 = await mockGateway({ optimize: ECHO.replace(/\n/g, "\r\n") + "\r\n" });
  try { await rejected(gw2, "direct JSON, CRLF"); } finally { gw2.close(); }
});

test("output-format: fenced single-field JSON → output-format, no application", async () => {
  const gw = await mockGateway({ optimize: "```json\n" + ECHO + "\n```" });
  try { await rejected(gw, "fenced JSON"); } finally { gw.close(); }
});

test("output-format: single-field originalPrompt JSON with escapes after a preamble → output-format", async () => {
  const escaped = JSON.stringify({ originalPrompt: '帮我把 "这个" 模糊的需求\n改写成 \\ 具体的中文提示词描述，含 [tpl:basic] 与 {braces}，长度足够通过护栏检查要求。' }, null, 2);
  assert.match(escaped, /\\n/);
  const gw = await mockGateway({ optimize: "好的，以下是改写结果：\n" + escaped });
  try { await rejected(gw, "preamble + JSON with escapes"); } finally { gw.close(); }
});

test("output-format: leaked control lines and truncated [tpl: → output-format", async () => {
  const gw = await mockGateway({ optimize: "[tpl:basic]\n[tpl:professional]\n" + REWRITE });
  try { await rejected(gw, "double [tpl:] header"); } finally { gw.close(); }
  const gw2 = await mockGateway({ optimize: "[tpl:basic]\n" + REWRITE + "\n[passthrough]" });
  try { await rejected(gw2, "trailing [passthrough]"); } finally { gw2.close(); }
  const gw3 = await mockGateway({ optimize: "[tpl:basic]\n" + REWRITE + "\n[tpl:" });
  try { await rejected(gw3, "truncated [tpl:"); } finally { gw3.close(); }
});

test("output-format: normal placeholder and inline marker → rewrite applied", async () => {
  const gw = await mockGateway({ optimize: "[tpl:basic]\n使用 {{name}} 占位符，正文中可以提到 [tpl:basic]。" + REWRITE });
  const orig = ORIG + " 保留 {{name}}。";
  try {
    const res = await onRequest(singleUser(orig), fmtCtx(gw.url, join(dir, `cache-${randomUUID()}.json`), { optimizerMode: "merged" }));
    assert.ok(res, "rewrite applied");
    assert.match(res.messages[0].content, /\{\{name\}\}/);
    assert.equal(lastReason(), "merged-optimized");
  } finally { gw.close(); }
});

test("output-format: merged valid header with single-field JSON payload → output-format", async () => {
  const gw = await mockGateway({ optimize: "[tpl:professional]\n" + ECHO });
  try { await rejected(gw, "valid [tpl:professional] header + JSON body", { optimizerMode: "merged" }); } finally { gw.close(); }
});

test("output-format: previously cached bad output → output-format, no application", async () => {
  const cacheFile = join(dir, `cache-${randomUUID()}.json`);
  const gw = await mockGateway({ optimize: REWRITE });
  try {
    const c = fmtCtx(gw.url, cacheFile, { optimizerMode: "auto", cacheTtlMs: 60_000, optimizeGroup: "group/prompt-optimize" });
    const key = rewriteCacheKey("t", ORIG, c.options, "rule", "professional");
    writeRewrite(c.options, key, ECHO);
    const res = await onRequest(singleUser(ORIG), c);
    assert.equal(res, undefined, "cached bad output not applied");
    assert.equal(lastReason(), "output-format");
    assert.equal(gw.seen.length, 0, "served from cache — no model call");
  } finally { gw.close(); }
});

test("output-format: ordinary JSON and inline [tpl:] prose on the rule tier → rewrite applied", async () => {
  const out = '{"task": "整理项目需求"}\n[tpl:basic] 表示基础档位，这里是正文说明。' + REWRITE;
  const gw = await mockGateway({ optimize: out });
  try {
    const res = await onRequest(singleUser(ORIG), fmtCtx(gw.url, join(dir, `cache-${randomUUID()}.json`)));
    assert.ok(res, "rewrite applied");
    assert.equal(res.messages[0].content, out);
    assert.equal(lastReason(), "optimized");
  } finally { gw.close(); }
});

test("output-format: standalone multi-field JSON with originalPrompt → rewrite applied", async () => {
  const out = JSON.stringify({ originalPrompt: ORIG, rewritten: "改写后的内容" }, null, 2);
  const gw = await mockGateway({ optimize: out });
  try {
    const res = await onRequest(singleUser(ORIG), fmtCtx(gw.url, join(dir, `cache-${randomUUID()}.json`)));
    assert.ok(res, "rewrite applied");
    assert.equal(res.messages[0].content, out);
    assert.equal(lastReason(), "optimized");
  } finally { gw.close(); }
});
test("output-format: standalone JSON containing nested originalPrompt echo → rewrite applied verbatim", async () => {
  const fixtures = [
    JSON.stringify([{ originalPrompt: ORIG, rewritten: "改写后的内容" }, { note: "第二项" }], null, 2),
    JSON.stringify({ title: "示例", payload: { originalPrompt: ORIG }, rewritten: "改写后的内容" }, null, 2),
  ];
  for (const out of fixtures) {
    const gw = await mockGateway({ optimize: out });
    try {
      const res = await onRequest(singleUser(ORIG), fmtCtx(gw.url, join(dir, `cache-${randomUUID()}.json`)));
      assert.ok(res, JSON.stringify(out));
      assert.equal(res.messages[0].content, out);
      assert.equal(lastReason(), "optimized", JSON.stringify(out));
    } finally { gw.close(); }
  }
});

test("output-format: same-line prose quoting originalPrompt JSON (including single-field) → rewrite applied", async () => {
  const out = '模板输入形如 {"originalPrompt":"…","rewritten":"…"}，正文示例：' + JSON.stringify({ originalPrompt: "示例文本" }) + ' 是最小形式。' + REWRITE;
  const gw = await mockGateway({ optimize: out });
  try {
    const res = await onRequest(singleUser(ORIG), fmtCtx(gw.url, join(dir, `cache-${randomUUID()}.json`)));
    assert.ok(res, "rewrite applied");
    assert.equal(res.messages[0].content, out);
    assert.equal(lastReason(), "optimized");
  } finally { gw.close(); }
});

test("teardown", () => rmSync(dir, { recursive: true, force: true }));
