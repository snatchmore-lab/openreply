// Upload the knowledge base file to one or more accounts (only the knowledge base changes).
// Usage: npx tsx scripts/ops/set-kb.ts <kb.txt> <accountId> [accountId...]
import "dotenv/config";
import { readFileSync } from "fs";
import { Client } from "pg";

(async () => {
  const [file, ...accounts] = process.argv.slice(2);
  if (!file || accounts.length === 0) throw new Error("usage: set-kb.ts <kb.txt> <accountId>...");
  const kb = readFileSync(file, "utf-8").replace(/\r\n/g, "\n").trim();
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  for (const id of accounts) {
    const r = await c.query(
      `update "InstagramAccountAiSettings" set "knowledgeBase"=$2, "updatedAt"=now() where "instagramAccountId"=$1 returning "faqEnabled", length("knowledgeBase") kb`,
      [id, kb]
    );
    const name = (await c.query(`select username from "InstagramAccount" where id=$1`, [id])).rows[0]?.username;
    console.log(name ?? id, r.rowCount ? r.rows[0] : "NO SETTINGS ROW");
  }
  await c.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
