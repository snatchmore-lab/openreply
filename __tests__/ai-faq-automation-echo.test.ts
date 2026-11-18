import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db/client", () => ({ prisma: {} }));
vi.mock("@/lib/utils/rate-limiter", () => ({
  reserveDMSlot: vi.fn().mockResolvedValue({ allowed: true, reserved: true }),
  releaseDMSlot: vi.fn(),
}));
vi.mock("@/lib/instagram/provider", () => ({
  createInstagramContext: vi.fn(),
  hasInstagramCredentials: vi.fn(),
  sendDirectMessage: vi.fn(),
}));

import { applyReplyRules, isAutomatedAnswerText, preReplyRule } from "@/lib/ai/faq";

const nl = String.fromCharCode(10);

describe("an automated card with no text is not an answer", () => {
  it("counts only automated replies that say something", () => {
    expect(isAutomatedAnswerText("")).toBe(false);
    expect(isAutomatedAnswerText(null)).toBe(false);
    expect(isAutomatedAnswerText("[附件]")).toBe(false);
    expect(isAutomatedAnswerText("預約麻煩提供以下資訊")).toBe(true);
  });
});

describe("a price question without 嗎 or 多少 (Vivian, 11/18)", () => {
  const kb = [
    "[固定回覆:整修問地區] 好的~",
    "[固定回覆:整修問地區] 請問是住在哪個縣市/哪一區呢😊",
    "[固定回覆:整修請傳照片] {地區}可以～",
    "[固定回覆:整修請傳照片] 可以先傳幾張現場照片",
    "[固定回覆:整修報價] 整修的部分要看現場範圍",
    "[固定回覆:整修報價] 請問是在哪個縣市/哪一區呢😊",
    "[固定回覆:整修報價-已知地區] 整修的部分要看現場範圍",
    "[固定回覆:整修報價-已知地區] 方便先傳幾張浴室照片給師傅看看嗎😊",
    "[服務地區] 台中 彰化",
  ].join(nl);
  const settings = { handoffMessage: "轉給本人", knowledgeBase: kb };
  const askArea = "好的~" + nl + "請問是住在哪個縣市/哪一區呢😊";
  const earlier = [{ direction: "IN", text: "1坪多浴室翻修" }, { direction: "OUT_AI", text: askArea }];

  it("leaves 請問大約費用 to the model instead of only asking for photos", () => {
    expect(preReplyRule("台中 請問大約費用", kb, earlier, false)).toBeNull();
    expect(preReplyRule("台中 預算大概要抓多少", kb, earlier, false)).toBeNull();
    expect(preReplyRule("台中北屯", kb, earlier, false)).toMatchObject({ result: { model: "rule:reno-photos" } });
  });

  it("answers with the price line for a known area when the model would hand off", () => {
    const out = applyReplyRules({ kind: "handoff", text: "轉給本人" }, { question: "台中 請問大約費用", earlier, settings });
    expect(out).toEqual({ kind: "answered", text: "整修的部分要看現場範圍" + nl + "方便先傳幾張浴室照片給師傅看看嗎😊" });
  });
});

describe("photos without an area: ask where, then the owner (林靖程, 11/18)", () => {
  const kb = [
    "[固定回覆:整修問地區] 好的~",
    "[固定回覆:整修問地區] 請問是住在哪個縣市/哪一區呢😊",
    "[固定回覆:整修請傳照片] {地區}可以～",
    "[固定回覆:整修請傳照片] 可以先傳幾張現場照片",
    "[服務地區] 台中 彰化",
    "[偏遠鄉鎮] 魚池",
  ].join(nl);
  const settings = { handoffMessage: "轉給本人", knowledgeBase: kb };
  const handoff = { kind: "handoff" as const, text: "轉給本人" };
  const askArea = "好的~" + nl + "請問是住在哪個縣市/哪一區呢😊";
  const photo = { direction: "IN", text: "(客人傳了照片)" };

  it("asks the area instead of handing off", () => {
    const earlier = [photo, { direction: "IN", text: "一字" }];
    expect(applyReplyRules(handoff, { question: "10mm清波強化", earlier, settings })).toEqual({ kind: "answered", text: askArea });
    expect(applyReplyRules(handoff, { question: "(客人傳了照片)", earlier: [], settings })).toEqual({ kind: "answered", text: askArea });
  });

  it("hands off when the area is already known, was already asked, or a call is wanted", () => {
    expect(applyReplyRules(handoff, { question: "(客人傳了照片)", earlier: [{ direction: "IN", text: "我在台中北屯" }], settings })).toEqual(handoff);
    const asked = [photo, { direction: "OUT_AI", text: askArea }];
    expect(applyReplyRules(handoff, { question: "這樣可以做嗎", earlier: asked, settings })).toEqual(handoff);
    expect(applyReplyRules(handoff, { question: "請師傅打給我 0912345678", earlier: [photo], settings })).toEqual(handoff);
  });

  it("gives the thread to the owner once the area comes back", () => {
    const earlier = [photo, { direction: "IN", text: "一字" }, { direction: "OUT_AI", text: askArea }];
    expect(preReplyRule("台中西屯", kb, earlier, false)).toMatchObject({ kind: "result", result: { model: "rule:area-after-photo", result: { confident: false } } });
  });
});
