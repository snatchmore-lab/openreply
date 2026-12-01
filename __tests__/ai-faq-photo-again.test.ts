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

import { applyReplyRules, decideFaqReply, preReplyRule, sentPhoto } from "@/lib/ai/faq";

const nl = String.fromCharCode(10);
const kb = [
  "[固定回覆:線上評估] 好的😊",
  "[固定回覆:線上評估] 方便傳幾張浴室照片給師傅看看嗎",
  "[固定回覆:線上評估] 另外請問是在哪個縣市/哪一區呢",
  "[固定回覆:整修問項目] 好的~",
  "[固定回覆:整修問項目] 請問想做哪些項目呢?",
  "[固定回覆:整修問地區] 好的~",
  "[固定回覆:整修問地區] 請問是住在哪個縣市/哪一區呢😊",
  "[固定回覆:整修請傳照片] {地區}可以～",
  "[固定回覆:整修請傳照片]",
  "[固定回覆:整修請傳照片] 可以先傳幾張現場照片",
  "[固定回覆:整修請傳照片] 幫你做初步評估😊",
  "[固定回覆:整修請傳照片]",
  "[固定回覆:整修請傳照片] 或是要直接請師傅到現場討論呢",
  "[服務地區] 台中 彰化 苗栗",
].join(nl);
const settings = { handoffMessage: "轉給本人", knowledgeBase: kb, maxReplyChars: 300, maxLineWidth: 17 };
const handoff = { kind: "handoff", text: "轉給本人" };
const fixedReply = (name: string) => decideFaqReply({ answer: "", confident: true, fixedReply: name }, settings);
const IN = (text: string) => ({ direction: "IN", text });
const BOT = (text: string) => ({ direction: "OUT_AI", text });

describe("photos are never asked for again once they came", () => {
  it("sees a photo that arrived together with the button", () => {
    expect(sentPhoto(["傳浴室照片給師傅看看" + nl + "(客人傳了照片)"])).toBe(true);
    expect(sentPhoto(["傳浴室照片給師傅看看"])).toBe(false);
  });

  it("asks only the area when the button and the photo came together (林國, 11/21)", () => {
    const question = "傳浴室照片給師傅看看" + nl + "(客人傳了照片)";
    expect(applyReplyRules(fixedReply("線上評估"), { question, earlier: [], settings })).toEqual({
      kind: "answered",
      text: "好的😊" + nl + "請問是在哪個縣市/哪一區呢",
    });
  });

  it("hands off when the area is known too (Huang Pei Ching, 11/23)", () => {
    const earlier = [IN("整間翻新"), IN("(客人傳了照片)"), IN("不要浴缸"), BOT("好的~" + nl + "請問是住在哪個縣市/哪一區呢😊")];
    expect(preReplyRule("彰化縣鹿港", kb, earlier, false)).toMatchObject({ result: { model: "rule:area-after-photo" } });
    const template = fixedReply("整修請傳照片");
    expect(applyReplyRules(template, { question: "彰化縣鹿港", earlier, settings })).toEqual(handoff);
  });

  it("remembers a photo from the day before (Ji Mei Lin, 11/30)", () => {
    const earlier = [IN("傳浴室照片給師傅看看"), IN("(客人傳了照片)"), IN("幫我估價"), BOT("好的~我一起請師傅回覆您唷"), IN("整間"), BOT("好的~" + nl + "請問是住在哪個縣市/哪一區呢😊")];
    expect(preReplyRule("台中", kb, earlier, false)).toMatchObject({ result: { model: "rule:area-after-photo" } });
  });

  it("strips a photo request the model wrote itself", () => {
    const reply = { kind: "answered" as const, text: "拆浴缸可以處理唷" + nl + "方便再傳幾張浴室照片給師傅看看嗎😊" };
    expect(applyReplyRules(reply, { question: "拆浴缸多少", earlier: [IN("台中"), IN("(客人傳了照片)")], settings })).toEqual({ kind: "answered", text: "拆浴缸可以處理唷" });
  });

  it("still asks for photos when none came", () => {
    const full = "好的😊" + nl + "方便傳幾張浴室照片給師傅看看嗎" + nl + "另外請問是在哪個縣市/哪一區呢";
    expect(applyReplyRules(fixedReply("線上評估"), { question: "傳浴室照片給師傅看看", earlier: [], settings })).toEqual({ kind: "answered", text: full });
  });
});
