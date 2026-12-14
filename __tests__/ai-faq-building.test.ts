import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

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

import { applyReplyRules, isNorthThread, isOutOfAreaRequest, preReplyRule } from "@/lib/ai/faq";

const nl = String.fromCharCode(10);
const kb = [
  "[固定回覆:整修問項目] 好的~",
  "[固定回覆:整修問項目] 請問想做哪些項目呢?",
  "[固定回覆:整修問地區] 好的~",
  "[固定回覆:整修問地區] 請問是住在哪個縣市/哪一區呢😊",
  "[固定回覆:整修請傳照片] {地區}可以～",
  "[固定回覆:整修請傳照片] 可以先傳幾張現場照片",
  "[固定回覆:整修報價] 整修的部分要看現場範圍",
  "[固定回覆:整修報價] 請問是在哪個縣市/哪一區呢😊",
  "[固定回覆:整修報價-已知地區] 整修的部分要看現場範圍",
  "[固定回覆:整修報價-已知地區] 方便先傳幾張浴室照片給師傅看看嗎😊",
  "[固定回覆:線上報價] 目前沒有提供線上報價唷",
  "[固定回覆:整修問屋況] 好的~",
  "[固定回覆:整修問屋況] 請問是大樓還是透天呢",
  "[固定回覆:整修問屋況] 是在幾樓、有電梯嗎",
  "[固定回覆:整修問屋況] 社區有要求要做保護嗎😊",
  "[服務地區] 台中 彰化 苗栗 新北 桃園",
  "[北部地區] 新北 永和 桃園 中壢",
].join(nl);
const settings = { handoffMessage: "轉給本人", knowledgeBase: kb };
const askBuilding = ["好的~", "請問是大樓還是透天呢", "是在幾樓、有電梯嗎", "社區有要求要做保護嗎😊"].join(nl);
const askArea = "好的~" + nl + "請問是住在哪個縣市/哪一區呢😊";
const IN = (text: string) => ({ direction: "IN", text });
const BOT = (text: string) => ({ direction: "OUT_AI", text });

describe("renovation: the building is asked before the owner (12/01)", () => {
  const start = [IN("我有浴室整修需求"), BOT("好的~" + nl + "請問想做哪些項目呢?"), IN("整間翻新"), BOT(askArea), IN("台中西屯")];

  it("asks the building when the photo comes", () => {
    expect(preReplyRule("(客人傳了照片)", kb, start, false)).toMatchObject({ kind: "result", result: { model: "rule:reno-building", result: { fixedReply: "整修問屋況" } } });
  });

  it("hands off once the building is answered", () => {
    const asked = [...start, IN("(客人傳了照片)"), BOT(askBuilding)];
    expect(preReplyRule("大樓 3樓 有電梯", kb, asked, false)).toMatchObject({ result: { model: "rule:building-answered", result: { confident: false } } });
  });

  it("asks it when the area comes after the photo, too", () => {
    const earlier = [IN("整間翻新"), IN("(客人傳了照片)"), BOT(askArea)];
    expect(preReplyRule("彰化鹿港", kb, earlier, false)).toMatchObject({ result: { model: "rule:reno-building" } });
  });

  it("turns a model handoff after photos into the building question", () => {
    const earlier = [...start, IN("(客人傳了照片)")];
    expect(applyReplyRules({ kind: "handoff", text: "轉給本人" }, { question: "不要浴缸", earlier, settings })).toEqual({ kind: "answered", text: askBuilding });
  });

  it("skips it when told already, for shower doors, the north, bookings and builders", () => {
    expect(preReplyRule("(客人傳了照片)", kb, [...start, IN("透天三樓")], false)).toBeNull();
    expect(preReplyRule("(客人傳了照片)", kb, [IN("想裝淋浴拉門"), IN("台中")], false)).toBeNull();
    expect(preReplyRule("(客人傳了照片)", kb, [IN("整間翻新"), IN("新北永和")], false)).not.toMatchObject({ result: { model: "rule:reno-building" } });
    expect(preReplyRule("(客人傳了照片)", kb, [IN("預約免費到府丈量"), IN("整間翻新 台中")], false)).toBeNull();
    expect(preReplyRule("(客人傳了照片)", kb, [IN("建案四間浴室整修"), IN("台中")], false)).toBeNull();
  });
});

describe("no prices in any message (12/01)", () => {
  it("replaces the shower-door range sent to a renovation customer (林國, 11/21)", () => {
    const range = { kind: "answered" as const, text: "淋浴拉門大約" + nl + "NT$8,500～22,000（含安裝）" };
    const earlier = [IN("拆掉浴缸，浴缸位置的牆和地做防水"), IN("台中 西屯")];
    expect(applyReplyRules(range, { question: "費用", earlier, settings })).toEqual({
      kind: "answered",
      text: "整修的部分要看現場範圍" + nl + "方便先傳幾張浴室照片給師傅看看嗎😊",
    });
  });

  it("uses the on-site quote line for a shower door, and leaves sizes and floors alone", () => {
    expect(applyReplyRules({ kind: "answered", text: "無框內推大約 13500 元唷" }, { question: "無框多少", earlier: [IN("想裝拉門")], settings })).toEqual({ kind: "answered", text: "目前沒有提供線上報價唷" });
    const sizes = { kind: "answered" as const, text: "拉門標準高度做 190 公分唷" };
    expect(applyReplyRules(sizes, { question: "高度多少", earlier: [], settings })).toEqual(sizes);
  });
});

describe("桃園 is served, the north way", () => {
  const live = readFileSync(path.join(__dirname, "..", "..", "知識庫_御本衛浴_v1.txt"), "utf-8");
  it("is no longer 沒服務 and follows the north flow", () => {
    expect(isOutOfAreaRequest("桃園中壢", live, [])).toBe(false);
    expect(isNorthThread(["桃園中壢"], live)).toBe(true);
    expect(isNorthThread(["我買新屋"], live)).toBe(false);
  });
  it("has no amounts left in the knowledge base", () => {
    expect(/NT\$|\$\d|\d{1,3},\d{3}|8500/.test(live)).toBe(false);
  });
});

describe("north: a phone number gets the owner's own line (12/14)", () => {
  const northKb = kb + nl + "[固定回覆:北部收到電話] 收到" + nl + "[固定回覆:北部收到電話] 會請師傅打電話給您~";
  const s = { handoffMessage: "轉給本人", knowledgeBase: northKb };
  const ack = "收到" + nl + "會請師傅打電話給您~";

  it("hands off with 收到 / 會請師傅打電話給您~", () => {
    const earlier = [IN("新北永和"), IN("(客人傳了照片)"), BOT("收到照片了~")];
    expect(applyReplyRules({ kind: "handoff", text: "轉給本人" }, { question: "0912345678 林先生", earlier, settings: s })).toEqual({ kind: "handoff", text: ack });
    expect(applyReplyRules({ kind: "answered", text: "好的~" }, { question: "02-2345-6789", earlier, settings: s })).toEqual({ kind: "handoff", text: ack });
  });

  it("leaves other areas and messages without a number alone", () => {
    expect(applyReplyRules({ kind: "handoff", text: "轉給本人" }, { question: "0912345678", earlier: [IN("台中西屯")], settings: s })).toEqual({ kind: "handoff", text: "轉給本人" });
    expect(applyReplyRules({ kind: "handoff", text: "轉給本人" }, { question: "可以晚上打嗎", earlier: [IN("新北永和")], settings: s })).toEqual({ kind: "handoff", text: "轉給本人" });
  });
});
