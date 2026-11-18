// Read-only: one Instagram thread as Meta has it (message types, who sent them).
// Usage: npx tsx scripts/ops/ig-thread.ts <username> <conversationId>
import "dotenv/config";
import { Client } from "pg";
import { decryptToken } from "@/lib/meta/oauth";
(async () => {
  const [username, conversationId] = process.argv.slice(2);
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const a = (await c.query(`select "accessToken","instagramId" from "InstagramAccount" where username=$1`, [username])).rows[0];
  const v = (await c.query(`select "senderId" from "Conversation" where id=$1`, [conversationId])).rows[0];
  await c.end();
  const tok = decryptToken(a.accessToken);
  const url = `https://graph.instagram.com/v21.0/me/conversations?platform=instagram&user_id=${v.senderId}&fields=${encodeURIComponent("messages.limit(10){id,created_time,from,message,is_unsupported,attachments,shares,story}")}&access_token=${encodeURIComponent(tok)}`;
  const r = await fetch(url);
  const j: any = await r.json();
  if (j.error) return console.log("error", JSON.stringify({ code: j.error.code, message: j.error.message }));
  for (const t of j.data ?? []) for (const m of (t.messages?.data ?? []).reverse()) {
    const kinds = [m.attachments?.data?.map((x: any) => Object.keys(x).filter((k) => k !== "id").join("+")).join(","), m.shares ? "share" : "", m.story ? "story" : ""].filter(Boolean).join(" ");
    console.log(m.created_time, m.from?.username ?? m.from?.id, JSON.stringify(m.message ?? ""), m.is_unsupported ? "UNSUPPORTED" : "", kinds, JSON.stringify(m.attachments?.data ?? m.shares ?? "").slice(0, 300));
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
