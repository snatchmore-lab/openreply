import { describe, it, expect, vi } from "vitest";

// faq.ts imports the Prisma client and the Instagram provider at module load;
// neither is exercised by the pure helpers under test here.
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

import { applyReplyRules, decideFaqReply, isAcknowledgement, isAskingForReply, isNorthThread, isRenovationPriceQuestion, isStylePriceThread, leftPhoneNumber, placeLabel, preReplyRule, sanitizeAnswer, wantsCallback, DEFAULT_HANDOFF_MESSAGE, CRISIS_MESSAGE } from "@/lib/ai/faq";
import { buildFaqUserPrompt, buildFaqContextBlock, FAQ_SYSTEM_PROMPT } from "@/lib/ai/prompts";

const settings = { handoffMessage: "我幫你轉給本人，稍等 🙏", maxReplyChars: 300 };

describe("crisis replies", () => {
  it("sends the fixed hotline message, never the model's text or the handoff", () => {
    const out = decideFaqReply({ answer: "電子書 NT$490", confident: true, crisis: true }, settings);
    expect(out).toEqual({ kind: "crisis", text: CRISIS_MESSAGE });
    expect(CRISIS_MESSAGE).toContain("1925");
  });

  it("wins even when the model was not confident", () => {
    expect(decideFaqReply({ answer: "", confident: false, crisis: true }, settings).kind).toBe("crisis");
  });

  it("is spelled out in the system prompt", () => {
    expect(FAQ_SYSTEM_PROMPT).toContain("crisis=true");
  });
});

describe("decideFaqReply", () => {
  it("sends the owner's handoff message when the model is not confident", () => {
    expect(decideFaqReply({ answer: "也許是…", confident: false }, settings)).toEqual({
      kind: "handoff",
      text: "我幫你轉給本人，稍等 🙏",
    });
  });

  it("counts the model repeating the handoff line as a handoff", () => {
    expect(decideFaqReply({ answer: "我幫你轉給本人" + String.fromCharCode(10) + "稍等🙏", confident: true }, settings)).toEqual({
      kind: "handoff",
      text: "我幫你轉給本人，稍等 🙏",
    });
  });

  it("falls back to the handoff when the model returned nothing usable", () => {
    expect(decideFaqReply(null, settings).kind).toBe("handoff");
    expect(decideFaqReply({ answer: "   ", confident: true }, settings).kind).toBe("handoff");
  });

  it("uses the default handoff text when the owner left it blank", () => {
    const out = decideFaqReply({ answer: "", confident: false }, { ...settings, handoffMessage: "  " });
    expect(out).toEqual({ kind: "handoff", text: DEFAULT_HANDOFF_MESSAGE });
  });

  it("returns the sanitized answer when confident", () => {
    const out = decideFaqReply(
      { answer: "「檔案會在留言後 5 分鐘內私訊給你」", confident: true },
      settings
    );
    expect(out).toEqual({ kind: "answered", text: "檔案會在留言後\n5 分鐘內私訊給你" });
  });

  it("caps the answer length", () => {
    const long = "字".repeat(400);
    const out = decideFaqReply({ answer: long, confident: true }, settings);
    expect(out.kind).toBe("answered");
    expect([...out.text].length).toBeLessThanOrEqual(300);
    expect(out.text.split("\n").every((line) => [...line].length <= 10)).toBe(true);
  });
});

describe("sanitizeAnswer", () => {
  it("keeps URLs (the knowledge base may contain them) but strips template tokens", () => {
    expect(sanitizeAnswer("下載：https://rbancase.com/x {link}", 100)).toBe(
      "下載：\nhttps://rbancase.com/x"
    );
  });
});

describe("FAQ prompts", () => {
  it("puts the knowledge base in its own block and the history in order", () => {
    expect(buildFaqContextBlock("  Q: 多少錢\nA: 免費  ")).toBe(
      "KNOWLEDGE BASE (the only source you may use):\n\nQ: 多少錢\nA: 免費"
    );
    const user = buildFaqUserPrompt({
      question: "怎麼拿到檔案？",
      history: [
        { role: "user", text: "嗨" },
        { role: "assistant", text: "你好！" },
      ],
      tone: "friendly",
      maxChars: 200,
    });
    expect(user).toContain("User: 嗨\nYou: 你好！");
    expect(user.endsWith("New message from the user:\n怎麼拿到檔案？")).toBe(true);
    expect(user).toContain("Character limit: 200");
  });
});

describe("trackSent", () => {
  it("records the message id after a successful send and passes the result through", async () => {
    vi.resetModules();
    process.env.REDIS_URL = "redis://test";
    const set = vi.fn().mockResolvedValue("OK");
    const exists = vi.fn().mockResolvedValue(1);
    vi.doMock("@/lib/queue/client", () => ({ getRedisConnection: () => ({ set, exists }) }));
    const { trackSent, wasSentByUs } = await import("@/lib/instagram/sent-mids");

    const result = await trackSent(Promise.resolve({ message_id: "mid_1", recipient_id: "u" }));
    expect(result).toEqual({ message_id: "mid_1", recipient_id: "u" });
    await Promise.resolve();
    expect(set).toHaveBeenCalledWith("openreply:sent-mid:mid_1", "1", "EX", 900);
    expect(await wasSentByUs("mid_1")).toBe(true);
  });

  it("treats a Redis failure as 'not ours' so the bot only gets quieter", async () => {
    vi.resetModules();
    process.env.REDIS_URL = "redis://test";
    vi.doMock("@/lib/queue/client", () => ({
      getRedisConnection: () => ({
        set: vi.fn().mockRejectedValue(new Error("down")),
        exists: vi.fn().mockRejectedValue(new Error("down")),
      }),
    }));
    const { trackSent, wasSentByUs } = await import("@/lib/instagram/sent-mids");
    await expect(trackSent(Promise.resolve({ message_id: "mid_2" }))).resolves.toEqual({ message_id: "mid_2" });
    expect(await wasSentByUs("mid_2")).toBe(false);
  });
});

describe("per-account line width", () => {
  it("keeps a 12-character line whole when the account allows 16", () => {
    expect(sanitizeAnswer("營業時間不特別公告唷～", 300, 16)).toBe("營業時間不特別公告唷～");
    expect(sanitizeAnswer("營業時間不特別公告唷～", 300)).toContain("\n");
  });

  it("tells the model the width", () => {
    const user = buildFaqUserPrompt({ question: "q", history: [], tone: "friendly", maxChars: 300, lineWidth: 16 });
    expect(user).toContain("Line width: 16");
  });
});

describe("knowledge-base photos", () => {
  const kb = [
    "【樣式照片】",
    "[圖片] 白框PS板一字三橫拉：https://example.test/a.jpg",
    "[圖片] 無框內推門：https://example.test/b.jpg",
    "官網 https://example.test/not-a-photo",
  ].join("\n");

  it("only sends URLs listed on [圖片] lines", async () => {
    const { pickImages } = await import("@/lib/ai/faq");
    expect(
      pickImages(["https://example.test/b.jpg", "https://evil.test/x.jpg", "https://example.test/not-a-photo"], kb)
    ).toEqual(["https://example.test/b.jpg"]);
  });

  it("caps at three and drops duplicates", async () => {
    const { pickImages } = await import("@/lib/ai/faq");
    const many = Array.from({ length: 5 }, (_, i) => `[圖片] p${i}：https://example.test/${i}.jpg`).join("\n");
    const urls = Array.from({ length: 5 }, (_, i) => `https://example.test/${i}.jpg`);
    expect(pickImages([urls[0], urls[0], ...urls], many)).toEqual(urls.slice(0, 3));
  });
});

describe("messages sent in a row", () => {
  const now = new Date("2026-10-28T10:00:00Z");
  const at = (s: number) => new Date(now.getTime() - s * 1000);

  it("answers the person's trailing unanswered messages together", async () => {
    const { splitPendingMessages } = await import("@/lib/ai/faq");
    const { pending, history } = splitPendingMessages(
      [
        { direction: "IN", text: "你好", createdAt: at(300) },
        { direction: "OUT_AI", text: "您好😊", createdAt: at(290) },
        { direction: "IN", text: "淋浴拉門", createdAt: at(8) },
      ],
      now
    );
    expect(pending).toEqual(["淋浴拉門"]);
    expect(history).toEqual([
      { role: "user", text: "你好" },
      { role: "assistant", text: "您好😊" },
    ]);
  });

  it("leaves old unanswered messages in history", async () => {
    const { splitPendingMessages } = await import("@/lib/ai/faq");
    const { pending, history } = splitPendingMessages(
      [{ direction: "IN", text: "昨天的問題", createdAt: at(86_400) }],
      now
    );
    expect(pending).toEqual([]);
    expect(history).toEqual([{ role: "user", text: "昨天的問題" }]);
  });
});

describe("punctuation at a line start", () => {
  it("moves a leading 、 back onto the line before", async () => {
    const { formatAiText } = await import("@/lib/ai/text");
    expect(formatAiText("請問工地是在哪一縣市\n、哪一區呢😊", 16)).not.toMatch(/\n、/);
  });
});

describe("fixed replies", () => {
  const kb = [
    "[固定回覆:預約] 好的~幫您預約師傅免費到府丈量討論~",
    "[固定回覆:預約] 請問是在哪個縣市/哪一區呢?",
  ].join("\n");
  const s = { handoffMessage: "轉給師傅", maxReplyChars: 300, maxLineWidth: 10, knowledgeBase: kb };

  it("sends the owner's exact text, line breaks kept, even past the line width", () => {
    expect(decideFaqReply({ answer: "{{預約}}", confident: true }, s)).toEqual({
      kind: "answered",
      text: "好的~幫您預約師傅免費到府丈量討論~\n請問是在哪個縣市/哪一區呢?",
    });
  });

  it("hands off when the model names a fixed reply that does not exist", () => {
    expect(decideFaqReply({ answer: "{{不存在}}", confident: true }, s).kind).toBe("handoff");
  });
});

describe("fixed replies with spacing", () => {
  it("keeps a blank line the owner put inside the reply", async () => {
    const { knowledgeBaseFixedReplies } = await import("@/lib/ai/faq");
    const kb = ["[固定回覆:門市] 目前門市在雲林斗六~", "[固定回覆:門市]", "[固定回覆:門市] 想看樣式的話"].join("\n");
    expect(knowledgeBaseFixedReplies(kb).get("門市")).toBe("目前門市在雲林斗六~\n\n想看樣式的話");
  });
});

describe("fixedReply field", () => {
  const kb = "[固定回覆:線上報價] 目前沒有提供線上報價~";
  const s = { handoffMessage: "轉給師傅", maxReplyChars: 300, maxLineWidth: 17, knowledgeBase: kb };
  it("sends the named fixed reply even when the answer text is empty", () => {
    expect(decideFaqReply({ answer: "", confident: true, fixedReply: "線上報價" }, s)).toEqual({ kind: "answered", text: "目前沒有提供線上報價~" });
    expect(decideFaqReply({ answer: "", confident: false, fixedReply: "線上報價" }, s).kind).toBe("answered");
    // Option B: one extra line for the second thing asked in the same message.
    expect(decideFaqReply({ answer: "", confident: true, fixedReply: "線上報價", extraLine: "鹿港有服務唷" }, s)).toEqual({ kind: "answered", text: "目前沒有提供線上報價~\n鹿港有服務唷" });
    expect(decideFaqReply({ answer: "", confident: true, fixedReply: "線上報價", extraLine: "  " }, s)).toEqual({ kind: "answered", text: "目前沒有提供線上報價~" });
    expect(decideFaqReply({ answer: "", confident: true, fixedReply: "線上報價", extraLine: "目前沒有提供線上報價" }, s)).toEqual({ kind: "answered", text: "目前沒有提供線上報價~" });
  });
  it("hands off when the name is unknown and the model was unsure", () => {
    expect(decideFaqReply({ answer: "", confident: false, fixedReply: "不存在" }, s).kind).toBe("handoff");
  });
});

describe("owner replies in a thread the bot has not seen", () => {
  it("starts the thread as the owner's", async () => {
    const { prisma } = (await import("@/lib/db/client")) as unknown as { prisma: Record<string, unknown> };
    const upserts: Array<{ create: { status: string }; update: { status: string } }> = [];
    const messages: Array<{ data: { direction: string; text: string } }> = [];
    Object.assign(prisma, {
      instagramAccount: {
        findUnique: async () => ({ id: "acc", workspaceId: "ws", provider: "INSTAGRAM", aiSettings: null, workspace: { aiSettings: null } }),
      },
      conversation: {
        findFirst: async () => null,
        upsert: async (args: (typeof upserts)[number]) => {
          upserts.push(args);
          return { id: "conv", senderName: null };
        },
      },
      conversationMessage: { create: async (args: (typeof messages)[number]) => { messages.push(args); return {}; } },
    });
    const { handleHumanEcho } = await import("@/lib/ai/faq");
    const outcome = await handleHumanEcho({
      instagramAccountId: "ig_1",
      recipientId: "user_1",
      messageId: "m_1",
      messageText: "待會見～",
    });
    expect(outcome).toBe("taken-over");
    expect(upserts[0].create.status).toBe("HUMAN");
    expect(upserts[0].update.status).toBe("HUMAN");
    expect(messages[0].data).toMatchObject({ direction: "OUT_HUMAN", text: "待會見～" });
  });
});

describe("Meta's own follow-up echoes", () => {
  it("recognises the default template follow-up and owner-listed phrases", async () => {
    const { isMetaAutomationText } = await import("@/lib/ai/faq");
    expect(isMetaAutomationText("王道明，你好！來向你打聲招呼，你有任何問題想問嗎？", "")).toBe(true);
    expect(isMetaAutomationText("Hello~ 想幫你家浴室做哪些改變呢", "[Meta自動訊息] 想幫你家浴室做哪些改變呢")).toBe(true);
    expect(isMetaAutomationText("明天下午兩點方便過去嗎", "")).toBe(false);
  });
});

describe("isAskingForReply", () => {
  it("recognises a person waiting on the owner", () => {
    for (const t of ["師傅多久會回", "還沒回嗎", "有人在嗎", "怎麼沒人理我", "什麼時候會回覆", "在嗎?", "已讀不回喔", "要等多久"]) {
      expect(isAskingForReply(t), t).toBe(true);
    }
  });
  it("leaves ordinary questions alone", () => {
    for (const t of ["工期多久", "可以現在嗎", "多少錢", "我在台中", "門檻多久會裝好", "拉門多久能裝", "麻煩師傅有空再回我一下", "好 那我等師傅回"]) {
      expect(isAskingForReply(t), t).toBe(false);
    }
  });
  it("hears someone pressing for a reply", () => {
    for (const t of ["麻煩快一點回我", "趕快回一下喔"]) expect(isAskingForReply(t), t).toBe(true);
  });
});

describe("isRenovationPriceQuestion", () => {
  it("spots a price question about renovation work", () => {
    for (const t of ["拆浴缸改乾濕分離大概多少", "整間浴室翻新預算要多少", "換馬桶跟臉盆大概多少錢", "防水重做費用怎麼算"]) {
      expect(isRenovationPriceQuestion(t), t).toBe(true);
    }
  });
  it("leaves shower-door prices, bookings and haggling alone", () => {
    for (const t of ["無框拉門多少錢", "明天可以來看浴缸嗎", "整修可以算便宜一點嗎", "整修可以分期嗎", "我在台中", "師傅什麼時候可以來看 整修大概多少", "溪湖有到嗎 整間翻新多少"]) {
      expect(isRenovationPriceQuestion(t), t).toBe(false);
    }
  });
  it("reads the work from earlier messages when the question only asks for a range", () => {
    expect(isRenovationPriceQuestion("能不能先給我大概的價格範圍", ["我想整間浴室翻新"])).toBe(true);
    expect(isRenovationPriceQuestion("能不能先給我大概的價格範圍", ["我想做無框拉門"])).toBe(false);
    expect(isRenovationPriceQuestion("浴室照片之後再說 先講馬桶大概多少", [])).toBe(true);
  });
});

describe("isAcknowledgement", () => {
  it("hears a nod", () => {
    for (const t of ["好", "好的~", "謝謝您😊", "ok", "👍", "🙏🙏", "了解", "收到 謝謝", "好吧 謝謝", "好啦 掰掰"]) expect(isAcknowledgement(t), t).toBe(true);
  });
  it("hears a question", () => {
    for (const t of ["好 那多少錢", "謝謝 那你們有到彰化嗎", "可以推薦別家嗎", "(客人傳了照片)"]) expect(isAcknowledgement(t), t).toBe(false);
  });
});

describe("applyReplyRules: the same ad button twice", () => {
  const kb = [
    "[固定回覆:線上評估] 好的😊",
    "[固定回覆:線上評估] 方便傳幾張浴室照片給師傅看看嗎",
    "[固定回覆:線上報價] 都是請師傅免費到府丈量後現場報價唷",
    "[廣告按鈕] 傳浴室照片給師傅看看",
    "[追蹤訊息:1] 哈囉~ 剛剛的訊息有看到嗎",
  ].join(String.fromCharCode(10));
  const settings = { handoffMessage: "轉給本人", knowledgeBase: kb };
  const canned = "好的😊" + String.fromCharCode(10) + "方便傳幾張浴室照片給師傅看看嗎";

  it("answers the second tap with the same canned reply", () => {
    const earlier = [
      { direction: "IN", text: "傳浴室照片給師傅看看" },
      { direction: "OUT_AI", text: canned },
    ];
    const out = applyReplyRules({ kind: "answered", text: canned }, { question: "傳浴室照片給師傅看看", earlier, settings });
    expect(out).toEqual({ kind: "answered", text: canned });
  });

  it("still hands off a repeated answer to a typed question", () => {
    const earlier = [
      { direction: "IN", text: "無框的多少" },
      { direction: "OUT_AI", text: "都是請師傅免費到府丈量後現場報價唷" },
    ];
    const out = applyReplyRules({ kind: "answered", text: "都是請師傅免費到府丈量後現場報價唷" }, { question: "無框的多少", earlier, settings });
    expect(out).toEqual({ kind: "handoff", text: "轉給本人" });
  });
});

describe("preReplyRule: booking flow, work named", () => {
  const nl = String.fromCharCode(10);
  const kb = [
    "[固定回覆:預約] 好的~幫您預約師傅免費到府丈量討論~",
    "[固定回覆:預約] 請問是在哪個縣市/哪一區呢?",
    "[固定回覆:預約問項目] 好的~請問浴室想做哪些項目呢?",
    "[固定回覆:預約問項目] 例如加裝淋浴拉門、拆浴缸改淋浴",
    "[服務地區] 彰化",
  ].join(nl);
  const booking = "好的~幫您預約師傅免費到府丈量討論~" + nl + "請問是在哪個縣市/哪一區呢?";
  const askItems = "好的~請問浴室想做哪些項目呢?" + nl + "例如加裝淋浴拉門、拆浴缸改淋浴";
  const thread = [
    { direction: "IN", text: "預約免費到府丈量" },
    { direction: "OUT_AI", text: booking },
    { direction: "IN", text: "彰化伸港" },
    { direction: "OUT_AI", text: askItems },
  ];

  it("hands the named work to the owner", () => {
    const out = preReplyRule("想拆浴缸改淋浴", kb, thread, false);
    expect(out).toMatchObject({ kind: "result", result: { model: "rule:booking-items", result: { confident: false } } });
  });

  it("leaves a question in the answer to the model", () => {
    expect(preReplyRule("拉門大概多少", kb, thread, false)).toBeNull();
    expect(preReplyRule("淋浴拉門 這週六可以嗎", kb, thread, false)).toBeNull();
  });

  it("does nothing outside a booking thread", () => {
    const notBooking = [
      { direction: "IN", text: "我有浴室整修需求" },
      { direction: "OUT_AI", text: askItems },
    ];
    expect(preReplyRule("想換浴櫃", kb, notBooking, false)).toBeNull();
  });
});

describe("wantsCallback", () => {
  it("hears a request to be called", () => {
    for (const t of ["師傅打給我", "可以打電話給我嗎", "我留電話 0912345678", "我的電話0988123456 麻煩回電", "有空聯絡我", "電話給你 0933-222-111", "請師傅回撥"]) expect(wantsCallback(t), t).toBe(true);
  });
  it("ignores asking whether they may call the owner", () => {
    const kb = "[固定回覆:回覆時間] 或打 0988-084170 給師傅😊";
    for (const t of ["可以打給師傅嗎", "我直接打0988-084170可以嗎", "師傅電話幾號", "無框拉門多少錢", "我在台中"]) expect(wantsCallback(t, kb), t).toBe(false);
  });
});

describe("applyReplyRules: callback and after 沒服務", () => {
  const nl = String.fromCharCode(10);
  const kb = [
    "[固定回覆:沒服務] 哇…目前還沒有服務到那邊🥹",
    "[固定回覆:開放] 是阿~目前還沒規劃到那裏服務~",
    "[固定回覆:開放] 之後如果有開放",
    "[沒服務地區] 台北 新北",
    "[服務地區] 台中 彰化",
  ].join(nl);
  const settings = { handoffMessage: "轉給本人", knowledgeBase: kb };
  const open = "是阿~目前還沒規劃到那裏服務~" + nl + "之後如果有開放";

  it("hands a callback request to the owner even when the model answered", () => {
    const out = applyReplyRules({ kind: "answered", text: "可以直接打 0988-084170 給師傅😊" }, { question: "師傅有空打給我 0912345678", earlier: [], settings });
    expect(out).toEqual({ kind: "handoff", text: "轉給本人" });
  });

  it("answers a follow-up after 沒服務 with 開放 once, then leaves it", () => {
    const earlier = [
      { direction: "IN", text: "台北 四間浴室" },
      { direction: "OUT_AI", text: "哇…目前還沒有服務到那邊🥹" },
    ];
    expect(applyReplyRules({ kind: "handoff", text: "轉給本人" }, { question: "可以視訊評估嗎", earlier, settings })).toEqual({ kind: "answered", text: open });
    const later = [...earlier, { direction: "IN", text: "可以視訊評估嗎" }, { direction: "OUT_AI", text: open }];
    expect(applyReplyRules({ kind: "handoff", text: "轉給本人" }, { question: "那我自己去店裡拿呢", earlier: later, settings })).toEqual({ kind: "handoff", text: "轉給本人" });
  });

  it("lets a change to a served place through", () => {
    const earlier = [
      { direction: "IN", text: "台北" },
      { direction: "OUT_AI", text: "哇…目前還沒有服務到那邊🥹" },
    ];
    expect(applyReplyRules({ kind: "handoff", text: "轉給本人" }, { question: "那我台中的房子呢 可以約嗎", earlier, settings })).toEqual({ kind: "handoff", text: "轉給本人" });
  });
});

describe("台北 / 新北 flow", () => {
  const nl = String.fromCharCode(10);
  const kb = [
    "[固定回覆:沒服務] 哇…目前還沒有服務到那邊🥹",
    "[沒服務地區] 桃園 台南",
    "[服務地區] 台中 台北 新北",
    "[北部地區] 台北 新北 板橋 淡水 信義區 大安區 中正區",
    "[固定回覆:北部先傳照片] 台北、新北也有做唷~",
    "[固定回覆:北部先傳照片] 麻煩先傳幾張浴室照片",
    "[固定回覆:北部留電話] 收到照片了~",
    "[固定回覆:北部留電話] 麻煩留一下您的電話",
    "[固定回覆:回覆時間] 或打 0988-084170 給師傅😊",
  ].join(nl);
  const askPhotos = "台北、新北也有做唷~" + nl + "麻煩先傳幾張浴室照片";
  const askPhone = "收到照片了~" + nl + "麻煩留一下您的電話";

  it("knows the place, and that 南投信義鄉 is not 台北", () => {
    expect(isNorthThread(["我住淡水"], kb)).toBe(true);
    expect(isNorthThread(["臺北市松山"], kb)).toBe(true);
    expect(isNorthThread(["南投信義鄉"], kb)).toBe(false);
    expect(isNorthThread(["台中市大安區，就在大安火車站附近"], kb)).toBe(false);
    expect(isNorthThread(["基隆中正區"], kb + nl + "[沒服務地區] 基隆")).toBe(false);
    expect(isNorthThread(["台北大安區"], kb)).toBe(true);
  });

  it("asks for photos when the place is named", () => {
    const out = preReplyRule("我在新北板橋", kb, [{ direction: "IN", text: "我有浴室整修需求" }], false);
    expect(out).toMatchObject({ kind: "result", result: { model: "rule:north-photos", result: { fixedReply: "北部先傳照片" } } });
  });

  it("leaves a question in the same message to the model", () => {
    expect(preReplyRule("台北 無框拉門大概多少", kb, [], false)).toBeNull();
  });

  it("asks for a phone number after a photo, once", () => {
    const earlier = [
      { direction: "IN", text: "台北" },
      { direction: "OUT_AI", text: askPhotos },
    ];
    expect(preReplyRule("(客人傳了照片)", kb, earlier, false)).toMatchObject({ kind: "result", result: { model: "rule:north-phone" } });
    const later = [...earlier, { direction: "IN", text: "(客人傳了照片)" }, { direction: "OUT_AI", text: askPhone }];
    expect(preReplyRule("(客人傳了照片)", kb, later, false)).toBeNull();
  });

  it("does not touch photos from elsewhere", () => {
    expect(preReplyRule("(客人傳了照片)", kb, [{ direction: "IN", text: "台中北屯" }], false)).toBeNull();
  });

  it("is no longer 沒服務", () => {
    expect(preReplyRule("台北四間浴室 可以施作嗎", kb, [], false)?.kind).not.toBe("silent");
    expect(preReplyRule("台北四間浴室 可以施作嗎", kb, [], false)).not.toMatchObject({ result: { result: { fixedReply: "沒服務" } } });
  });

  it("hands a number left to the owner", () => {
    const out = applyReplyRules({ kind: "answered", text: "好的~" }, { question: "02-2345-6789 王小姐", earlier: [{ direction: "IN", text: "台北" }], settings: { handoffMessage: "轉給本人", knowledgeBase: kb } });
    expect(out).toEqual({ kind: "handoff", text: "轉給本人" });
  });
});

describe("leftPhoneNumber", () => {
  const kb = "[固定回覆:回覆時間] 或打 0988-084170 給師傅😊";
  it("finds mobiles and landlines", () => {
    for (const t of ["0912345678", "0912-345-678", "02-2345-6789", "(02)23456789", "電話 04 2234 5678"]) expect(leftPhoneNumber(t, kb), t).toBe(true);
  });
  it("ignores the owner's number, sizes and prices", () => {
    for (const t of ["我直接打0988-084170可以嗎", "寬度 190 高 200", "預算 30000", "12/25 可以嗎"]) expect(leftPhoneNumber(t, kb), t).toBe(false);
  });
});

describe("renovation price: area first, then photos", () => {
  const nl = String.fromCharCode(10);
  const kb = [
    "[固定回覆:整修報價] 整修的部分要看現場範圍",
    "[固定回覆:整修報價] 請問是在哪個縣市/哪一區呢😊",
    "[固定回覆:整修報價-已知地區] 整修的部分要看現場範圍",
    "[固定回覆:整修報價-已知地區] 方便先傳幾張浴室照片給師傅看看嗎😊",
    "[固定回覆:整修請傳照片] 好的~",
    "[固定回覆:整修請傳照片] 方便先傳幾張浴室照片",
    "[服務地區] 台中 彰化",
  ].join(nl);
  const askArea = "整修的部分要看現場範圍" + nl + "請問是在哪個縣市/哪一區呢😊";
  const askPhotosKnown = "整修的部分要看現場範圍" + nl + "方便先傳幾張浴室照片給師傅看看嗎😊";
  const settings = { handoffMessage: "轉給本人", knowledgeBase: kb };

  it("asks the area when the model jumped to photos", () => {
    const earlier = [{ direction: "IN", text: "我有浴室整修需求" }, { direction: "OUT_AI", text: "好的~" }];
    expect(applyReplyRules({ kind: "answered", text: askPhotosKnown }, { question: "整間翻新加防水大概多少錢?", earlier, settings })).toEqual({ kind: "answered", text: askArea });
  });

  it("keeps the photo version once the area is known", () => {
    const earlier = [{ direction: "IN", text: "我在台中" }];
    expect(applyReplyRules({ kind: "answered", text: askArea }, { question: "整間翻新多少", earlier, settings })).toEqual({ kind: "answered", text: askPhotosKnown });
  });

  it("asks for photos when the area comes back", () => {
    const earlier = [{ direction: "IN", text: "整間翻新加防水大概多少錢?" }, { direction: "OUT_AI", text: askArea }];
    expect(preReplyRule("彰化員林", kb, earlier, false)).toMatchObject({ kind: "result", result: { model: "rule:reno-photos", result: { fixedReply: "整修請傳照片" } } });
    expect(preReplyRule("彰化員林 那大概要多久", kb, earlier, false)).toBeNull();
  });
});

describe("renovation button: items, then area, then photos", () => {
  const nl = String.fromCharCode(10);
  const kb = [
    "[固定回覆:整修問項目] 好的~",
    "[固定回覆:整修問項目] 請問想做哪些項目呢?",
    "[固定回覆:整修問地區] 好的~",
    "[固定回覆:整修問地區] 請問是住在哪個縣市/哪一區呢😊",
    "[固定回覆:整修請傳照片] 好的~",
    "[固定回覆:整修請傳照片] 方便先傳幾張浴室照片",
    "[服務地區] 台中 彰化",
  ].join(nl);
  const askItems = "好的~" + nl + "請問想做哪些項目呢?";
  const askArea = "好的~" + nl + "請問是住在哪個縣市/哪一區呢😊";
  const thread = [{ direction: "IN", text: "我有浴室整修需求" }, { direction: "OUT_AI", text: askItems }];

  it("asks the area after any answer, even 對", () => {
    for (const t of ["對", "想拆浴缸改乾濕分離", "整間翻新"]) {
      expect(preReplyRule(t, kb, thread, false), t).toMatchObject({ kind: "result", result: { model: "rule:reno-area" } });
    }
  });

  it("goes straight to photos when the place came with it", () => {
    expect(preReplyRule("整間翻新 台中北屯", kb, thread, false)).toMatchObject({ result: { model: "rule:reno-photos" } });
  });

  it("asks for photos once the area is answered", () => {
    const later = [...thread, { direction: "IN", text: "對" }, { direction: "OUT_AI", text: askArea }];
    expect(preReplyRule("彰化員林", kb, later, false)).toMatchObject({ result: { model: "rule:reno-photos" } });
  });

  it("leaves questions to the model", () => {
    expect(preReplyRule("整間翻新大概多少錢?", kb, thread, false)).toBeNull();
  });
});

describe("photo request names the place; a bare 整間 asks the area", () => {
  const nl = String.fromCharCode(10);
  const kb = [
    "[固定回覆:整修問地區] 好的~",
    "[固定回覆:整修問地區] 請問是住在哪個縣市/哪一區呢😊",
    "[固定回覆:整修請傳照片] {地區}可以～",
    "[固定回覆:整修請傳照片]",
    "[固定回覆:整修請傳照片] 可以先傳幾張現場照片",
    "[固定回覆:整修請傳照片] 幫你做初步評估😊",
    "[固定回覆:整修請傳照片]",
    "[固定回覆:整修請傳照片] 或是要直接請師傅到現場討論呢",
    "[服務地區] 台中 彰化 嘉義",
    "[沒服務地區] 台南",
  ].join(nl);
  const settings = { handoffMessage: "轉給本人", knowledgeBase: kb };
  const photo = (place: string) => [place + "可以～", "", "可以先傳幾張現場照片", "幫你做初步評估😊", "", "或是要直接請師傅到現場討論呢"].join(nl);

  it("writes the place back the way the owner does", () => {
    expect(placeLabel(["嘉義市" + nl + "西區"], kb)).toBe("嘉義西區");
    expect(placeLabel(["台中市北屯區"], kb)).toBe("台中北屯區");
    expect(placeLabel(["我住彰化員林"], kb)).toBe("彰化員林");
    expect(placeLabel(["整間翻新 台中北屯"], kb)).toBe("台中北屯");
    expect(placeLabel(["西區"], kb)).toBeNull();
    expect(placeLabel(["金門縣"], kb)).toBeNull();
  });

  it("fills the reply, or says 好的~ when the place is unclear", () => {
    const earlier = [{ direction: "IN", text: "嘉義市" }];
    const filled = applyReplyRules({ kind: "answered", text: photo("{地區}") }, { question: "嘉義市" + nl + "西區", earlier, settings });
    expect(filled).toEqual({ kind: "answered", text: photo("嘉義西區") });
    const unclear = applyReplyRules({ kind: "answered", text: photo("{地區}") }, { question: "西區", earlier: [], settings });
    expect(unclear).toEqual({ kind: "answered", text: ["好的~", "", "可以先傳幾張現場照片", "幫你做初步評估😊", "", "或是要直接請師傅到現場討論呢"].join(nl) });
  });

  it("asks the area when the first message is just 整間", () => {
    for (const t of ["整間", "整間整修", "整修", "整間翻新～"]) {
      expect(preReplyRule(t, kb, [], false), t).toMatchObject({ kind: "result", result: { model: "rule:reno-start", result: { fixedReply: "整修問地區" } } });
    }
    expect(preReplyRule("整間大概多少", kb, [], false)).toBeNull();
    expect(preReplyRule("淋浴拉門", kb, [], false)).toMatchObject({ result: { model: "rule:reno-start" } });
    expect(preReplyRule("想做拉門", kb, [], false)).toMatchObject({ result: { model: "rule:reno-start" } });
    expect(preReplyRule("拉門大概多少", kb, [], false)).toBeNull();
    expect(preReplyRule("整間", kb, [{ direction: "OUT_AI", text: "好的~" }], false)).toBeNull();
  });
});

describe("renovation thread: area, then photos, before the owner", () => {
  const nl = String.fromCharCode(10);
  const kb = [
    "[固定回覆:整修問項目] 好的~",
    "[固定回覆:整修問項目] 請問想做哪些項目呢?",
    "[固定回覆:整修問地區] 好的~",
    "[固定回覆:整修問地區] 請問是住在哪個縣市/哪一區呢😊",
    "[固定回覆:整修請傳照片] {地區}可以～",
    "[固定回覆:整修請傳照片] 可以先傳幾張現場照片",
    "[服務地區] 台中 彰化 台北",
    "[北部地區] 台北",
    "[偏遠鄉鎮] 和平",
  ].join(nl);
  const settings = { handoffMessage: "轉給本人", knowledgeBase: kb };
  const handoff = { kind: "handoff" as const, text: "轉給本人" };
  const askItems = "好的~" + nl + "請問想做哪些項目呢?";
  const askArea = "好的~" + nl + "請問是住在哪個縣市/哪一區呢😊";
  const start = [{ direction: "IN", text: "我有浴室整修需求" }, { direction: "OUT_AI", text: askItems }];
  const q = "如果磁磚看起來沒有問題 會如何改造呢";

  it("asks the area instead of handing off", () => {
    expect(applyReplyRules(handoff, { question: q, earlier: start, settings })).toEqual({ kind: "answered", text: askArea });
  });

  it("asks for photos once the area is known", () => {
    const earlier = [...start, { direction: "IN", text: q }, { direction: "OUT_AI", text: askArea }];
    expect(applyReplyRules(handoff, { question: "台中大里 那浴櫃可以換嗎", earlier, settings })).toEqual({
      kind: "answered",
      text: "台中大里可以～" + nl + "可以先傳幾張現場照片",
    });
  });

  it("hands off once the photo request was sent, or a photo came", () => {
    const asked = [...start, { direction: "IN", text: "台中大里" }, { direction: "OUT_AI", text: "台中大里可以～" + nl + "可以先傳幾張現場照片" }];
    expect(applyReplyRules(handoff, { question: "直接請師傅來", earlier: asked, settings })).toEqual(handoff);
    // A photo with the area known goes to the owner; with no area yet the
    // bot asks where first (owner's call, 11/18).
    const photo = [...start, { direction: "IN", text: "台中大里" }, { direction: "IN", text: "(客人傳了照片)" }];
    expect(applyReplyRules(handoff, { question: q, earlier: photo, settings })).toEqual(handoff);
    const photoNoArea = [...start, { direction: "IN", text: "(客人傳了照片)" }];
    expect(applyReplyRules(handoff, { question: q, earlier: photoNoArea, settings })).toEqual({ kind: "answered", text: askArea });
  });

  it("leaves callbacks, remote towns, the north and other threads alone", () => {
    expect(applyReplyRules(handoff, { question: "請師傅打給我 0912345678", earlier: start, settings })).toEqual(handoff);
    expect(applyReplyRules(handoff, { question: "台中和平", earlier: start, settings })).toEqual(handoff);
    expect(applyReplyRules(handoff, { question: "台北 磁磚沒問題怎麼改", earlier: start, settings })).toEqual(handoff);
    expect(applyReplyRules(handoff, { question: q, earlier: [{ direction: "IN", text: "你們門市在哪" }], settings })).toEqual(handoff);
  });
});

describe("style price: area asked, then 線上報價 instead of photos", () => {
  const nl = String.fromCharCode(10);
  const kb = [
    "[固定回覆:整修問地區] 好的~",
    "[固定回覆:整修問地區] 請問是住在哪個縣市/哪一區呢😊",
    "[固定回覆:整修請傳照片] {地區}可以～",
    "[固定回覆:線上報價] 目前沒有提供線上報價唷",
    "[固定回覆:線上報價] 都是請師傅免費到府丈量後",
    "[服務地區] 台中 彰化",
  ].join(nl);
  const askArea = "好的~" + nl + "請問是住在哪個縣市/哪一區呢😊";

  it("answers the area with the on-site quote line", () => {
    const earlier = [{ direction: "IN", text: "這種的大概多少錢" }, { direction: "OUT_AI", text: askArea }];
    expect(preReplyRule("台中西屯", kb, earlier, false)).toMatchObject({ result: { model: "rule:style-quote", result: { fixedReply: "線上報價" } } });
  });

  it("keeps the photo request for renovation prices", () => {
    const earlier = [{ direction: "IN", text: "整間翻新大概多少錢" }, { direction: "OUT_AI", text: askArea }];
    expect(preReplyRule("台中西屯", kb, earlier, false)).toMatchObject({ result: { model: "rule:reno-photos" } });
    expect(isStylePriceThread(["拆浴缸多少"])).toBe(false);
    expect(isStylePriceThread(["請問此款大概多少錢", "這種的大概多少錢"])).toBe(true);
  });
});

describe("shower door: a site question asks the area, then photos, before the owner", () => {
  const nl = String.fromCharCode(10);
  const kb = [
    "[固定回覆:整修問地區] 好的~",
    "[固定回覆:整修問地區] 請問是住在哪個縣市/哪一區呢😊",
    "[固定回覆:現場評估問地區] 好的~",
    "[固定回覆:現場評估問地區] 這部分要請師傅看現場評估",
    "[固定回覆:現場評估問地區] 請問是住在哪個縣市/哪一區呢😊",
    "[固定回覆:整修請傳照片] {地區}可以～",
    "[固定回覆:整修請傳照片] 可以先傳幾張現場照片",
    "[服務地區] 台中 彰化",
  ].join(nl);
  const settings = { handoffMessage: "轉給本人", knowledgeBase: kb };
  const handoff = { kind: "handoff" as const, text: "轉給本人" };
  const siteAsk = "好的~" + nl + "這部分要請師傅看現場評估" + nl + "請問是住在哪個縣市/哪一區呢😊";
  const wall = "推門" + nl + "寬160公分" + nl + "深90公分" + nl + nl + "我的牆是組合屋鋼朔板";
  const start = [{ direction: "IN", text: "淋浴門" }, { direction: "OUT_AI", text: "好的~想了解淋浴門的哪方面呢" }];

  it("explains and asks the area instead of handing off", () => {
    expect(applyReplyRules(handoff, { question: wall, earlier: start, settings })).toEqual({ kind: "answered", text: siteAsk });
  });

  it("asks for photos when the area comes back", () => {
    const earlier = [...start, { direction: "IN", text: wall }, { direction: "OUT_AI", text: siteAsk }];
    expect(preReplyRule("台中北屯", kb, earlier, false)).toMatchObject({ result: { model: "rule:reno-photos" } });
  });

  it("still hands builders, bookings and photos straight to the owner", () => {
    const builder = "現在建造下來，預計開工中，想了解150 cm強化安全玻璃淋浴拉門費用預計會有四間";
    expect(applyReplyRules(handoff, { question: builder, earlier: [], settings })).toEqual(handoff);
    expect(applyReplyRules(handoff, { question: "拉門 想約師傅來量", earlier: [], settings })).toEqual(handoff);
    expect(applyReplyRules(handoff, { question: "(客人傳了照片)", earlier: [{ direction: "IN", text: "台中 淋浴門 牆是鋼板" }], settings })).toEqual(handoff);
  });
});

describe("builders and several bathrooms go to the owner", () => {
  const settings = { handoffMessage: "轉給本人", knowledgeBase: ["[固定回覆:線上報價] 目前沒有提供線上報價唷", "[固定回覆:沒服務] 哇…目前還沒有服務到那邊🥹"].join(String.fromCharCode(10)) };
  const quote = { kind: "answered" as const, text: "目前沒有提供線上報價唷" };

  it("hands off a four-bathroom build even when the model answered", () => {
    const q = "現在建造下來，預計開工中，想了解150 cm強化安全玻璃淋浴拉門費用預計會有四間";
    expect(applyReplyRules(quote, { question: q, earlier: [], settings })).toEqual({ kind: "handoff", text: "轉給本人" });
    expect(applyReplyRules(quote, { question: "我是建商 想問拉門", earlier: [], settings })).toEqual({ kind: "handoff", text: "轉給本人" });
  });

  it("leaves one bathroom and out-of-area answers alone", () => {
    expect(applyReplyRules(quote, { question: "一間浴室 無框多少", earlier: [], settings })).toEqual(quote);
    const noService = { kind: "answered" as const, text: "哇…目前還沒有服務到那邊🥹" };
    expect(applyReplyRules(noService, { question: "台南建案四間", earlier: [], settings })).toEqual(noService);
  });
});
