// Netlify Function — comments.js (بدون أي مكتبات خارجية)
// يجلب تعليقات يوتيوب المباشر ويحفظها في Supabase

const VIDEO_ID = "6_9ZiuONXt0";
const SUPA_URL = process.env.SUPABASE_URL || "https://amuopyagznrsyojqxaqp.supabase.co";
const SUPA_KEY = process.env.SUPABASE_KEY || "sb_publishable_VEEiRh3zLWxhzIwgJBcvLw_f0hABb0u";

// ─── مساعد: fetch مع timeout ─────────────────────────────────
async function go(url, opts = {}, ms = 8000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ac.signal }); }
  finally { clearTimeout(t); }
}

// ─── Supabase: حفظ ───────────────────────────────────────────
async function saveToSupabase(rows) {
  if (!rows.length) return "no rows";
  const r = await go(`${SUPA_URL}/rest/v1/comments`, {
    method: "POST",
    headers: {
      apikey: SUPA_KEY,
      Authorization: `Bearer ${SUPA_KEY}`,
      "Content-Type": "application/json",
      Prefer: "resolution=ignore-duplicates,return=minimal",
    },
    body: JSON.stringify(rows),
  });
  return `HTTP ${r.status}${r.ok || r.status === 409 ? " OK" : ": " + await r.text()}`;
}

// ─── Supabase: قراءة ─────────────────────────────────────────
async function readFromSupabase() {
  const r = await go(
    `${SUPA_URL}/rest/v1/comments?select=id,author,message,created_at&order=created_at.asc&limit=50000`,
    { headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}` } }
  );
  if (!r.ok) return { rows: [], err: `HTTP ${r.status}: ${await r.text()}` };
  return { rows: await r.json(), err: null };
}

// ─── YouTube: جلب التعليقات ───────────────────────────────────
async function getYouTubeChat() {
  const D = { pageOk: false, keyFound: false, contFound: false, chatStatus: null, count: 0 };

  // 1. تحميل صفحة يوتيوب
  const page = await go(`https://www.youtube.com/watch?v=${VIDEO_ID}`, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9",
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
  });
  if (!page.ok) return { msgs: [], diag: { ...D, pageOk: false, pageStatus: page.status } };

  const html = await page.text();
  D.pageOk = true;

  // 2. استخراج المفتاح والـ visitorData
  const ytKey = (html.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/) || [])[1] || "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";
  const clientVer = (html.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/) || [])[1] || "2.20240201.00.00";
  const visitorId = (html.match(/"visitorData"\s*:\s*"([^"]+)"/) || [])[1] || "";
  D.keyFound = !!ytKey;

  // 3. البحث عن continuation token
  const patterns = [
    /"reloadContinuationData"\s*:\s*\{"continuation"\s*:\s*"([^"]+)"/,
    /"invalidationContinuationData"\s*:\s*\{[^}]{0,100}"continuation"\s*:\s*"([^"]+)"/,
    /"timedContinuationData"\s*:\s*\{[^}]{0,100}"continuation"\s*:\s*"([^"]+)"/,
    /liveChatRenderer[\s\S]{0,2000}?"continuation"\s*:\s*"([^"]{20,})"/,
    /"continuation"\s*:\s*"([^"]{50,})"/,
  ];

  let cont = null;
  for (const p of patterns) {
    const m = html.match(p);
    if (m?.[1]?.length > 20) { cont = m[1]; break; }
  }
  D.contFound = !!cont;

  if (!cont) return { msgs: [], diag: { ...D, reason: "البث غير نشط أو لا دردشة مباشرة" } };

  // 4. جلب التعليقات
  const chatRes = await go(
    `https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=${ytKey}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Origin": "https://www.youtube.com",
        "Referer": `https://www.youtube.com/watch?v=${VIDEO_ID}`,
        "X-YouTube-Client-Name": "1",
        "X-YouTube-Client-Version": clientVer,
        "X-Goog-Visitor-Id": visitorId,
      },
      body: JSON.stringify({
        context: {
          client: { clientName: "WEB", clientVersion: clientVer, visitorData: visitorId },
        },
        continuation: cont,
      }),
    }
  );
  D.chatStatus = chatRes.status;

  const chatData = await chatRes.json();
  const actions = chatData?.continuationContents?.liveChatContinuation?.actions || [];
  const iraqNow = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();

  const msgs = [];
  for (const a of actions) {
    const r = a?.addChatItemAction?.item?.liveChatTextMessageRenderer;
    if (!r) continue;
    const text = (r.message?.runs || []).map(x => x.text || "").join("").trim();
    if (!text) continue;
    msgs.push({
      youtube_id: r.id || `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      author: r.authorName?.simpleText?.trim() || "مجهول",
      message: text,
      created_at: iraqNow,
    });
  }

  D.count = msgs.length;
  return { msgs, diag: D };
}

// ─── Handler ─────────────────────────────────────────────────
exports.handler = async function () {
  const result = { messages: [], new_count: 0, total: 0, diag: {} };

  // يوتيوب
  let ytMsgs = [];
  try {
    const { msgs, diag } = await getYouTubeChat();
    ytMsgs = msgs;
    result.diag = diag;
    result.new_count = msgs.length;
  } catch (e) {
    result.diag = { error: e.message };
  }

  // Supabase: حفظ
  if (ytMsgs.length > 0) {
    result.diag.saveResult = await saveToSupabase(ytMsgs);
  }

  // Supabase: قراءة
  const { rows, err } = await readFromSupabase();
  if (err) {
    result.diag.readError = err;
  }

  // عرض
  result.messages = rows.length > 0 ? rows : ytMsgs.map((m, i) => ({ id: i + 1, ...m }));
  result.total = result.messages.length;

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
    body: JSON.stringify(result),
  };
};
