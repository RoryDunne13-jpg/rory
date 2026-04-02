/**
 * Tracking Backend Server
 * Receives events from tracker.js and syncs them to your Notion CRM.
 */

require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { Client } = require("@notionhq/client");

const app = express();
const notion = new Client({ auth: process.env.NOTION_API_KEY });
const DATABASE_ID = process.env.NOTION_DATABASE_ID;
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

const SCORE_WEIGHTS = { page_view: 1, scroll_depth: 0.5, click: 3, form_submit: 10, download: 8, time_on_page: 0 };
const sessionBuffer = {};

function getOrCreateSession(trackingId) {
  if (!sessionBuffer[trackingId]) {
    sessionBuffer[trackingId] = { pages: new Set(), events: [], scoreIncrement: 0, lastAction: null, lastSeen: new Date().toISOString() };
  }
  return sessionBuffer[trackingId];
}

app.post("/track", async (req, res) => {
  try {
    const { trackingId, eventType, page, pageTitle, timestamp, ...extra } = req.body;
    if (!trackingId || !eventType) return res.status(400).json({ error: "Missing trackingId or eventType" });
    const session = getOrCreateSession(trackingId);
    session.lastSeen = timestamp || new Date().toISOString();
    if (page) session.pages.add(pageTitle || page);
    let score = SCORE_WEIGHTS[eventType] || 0;
    if (["/pricing","/contact","/book","/checkout","/demo"].some(p => page?.includes(p))) score += 5;
    if (eventType === "scroll_depth" && extra.depth) score = Math.floor(extra.depth / 25) * 0.5;
    if (eventType === "time_on_page" && extra.seconds) score = Math.min(5, Math.floor(extra.seconds / 30));
    session.scoreIncrement += score;
    session.events.push({ eventType, page, ...extra });
    if (["click","form_submit","download"].includes(eventType)) {
      session.lastAction = eventType==="click" ? "Clicked: "+(extra.label||page) : eventType==="form_submit" ? "Submitted form on "+page : "Downloaded: "+extra.file;
    } else if (eventType === "page_view" && !session.lastAction) {
      session.lastAction = "Viewed: "+(pageTitle||page);
    }
    res.status(200).json({ ok: true });
  } catch (err) { res.status(500).json({ error: "Internal error" }); }
});

app.post("/generate-link", (req, res) => {
  const { customerId, baseUrl } = req.body;
  if (!customerId || !baseUrl) return res.status(400).json({ error: "Need customerId and baseUrl" });
  const url = new URL(baseUrl);
  url.searchParams.set("ref", customerId);
  res.json({ trackingUrl: url.toString() });
});

async function flushToNotion() {
  for (const trackingId of Object.keys(sessionBuffer)) {
    const session = sessionBuffer[trackingId];
    try {
      const r = await notion.databases.query({ database_id: DATABASE_ID, filter: { property: "Tracking ID", rich_text: { equals: trackingId } } });
      if (!r.results.length) continue;
      const pageId = r.results[0].id;
      const ex = r.results[0].properties;
      const curScore = ex["Lead Score"]?.number || 0;
      const existingPages = ex["Pages Visited"]?.rich_text?.[0]?.plain_text || "";
      const pageSet = existingPages ? new Set(existingPages.split(", ").map(p=>p.trim())) : new Set();
      session.pages.forEach(p => pageSet.add(p));
      const curVisits = ex["Total Visits"]?.number || 0;
      const pvCount = session.events.filter(e=>e.eventType==="page_view").length;
      await notion.pages.update({ page_id: pageId, properties: {
        "Last Site Visit": { date: { start: session.lastSeen.split("T")[0] } },
        "Pages Visited": { rich_text: [{ text: { content: [...pageSet].join(", ").substring(0,2000) } }] },
        "Total Visits": { number: curVisits + pvCount },
        "Lead Score": { number: Math.round(curScore + session.scoreIncrement) },
        ...(session.lastAction && { "Last Action": { rich_text: [{ text: { content: session.lastAction.substring(0,2000) } }] } }),
      }});
      delete sessionBuffer[trackingId];
    } catch(err) { console.error("[FLUSH ERROR]", trackingId, err.message); }
  }
}

setInterval(flushToNotion, 30_000);
app.listen(PORT, () => console.log("Tracking server running on port "+PORT));
