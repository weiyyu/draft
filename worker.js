/**
 * @version 1.0.0
 * @lastModified 2026-01-22
 *
 * Cloudflare Worker - Shopline 批次下架 Proxy
 * 重要：Shopline API token 必須放在 Worker 的 Secret，不能放在 GitHub Pages。
 *
 * Env Vars / Secrets：
 * - APP_KEY: 例如 "123"（前端會帶 X-APP-KEY）
 * - SHOPLINE_TOKEN: 你的 open.shopline.io token（Secret）
 * - SHOPLINE_BASE: 預設 "https://open.shopline.io/v1"
 */

function jsonResponse(data, status = 200, extraHeaders = {}) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, X-APP-KEY",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    ...extraHeaders,
  };
  return new Response(JSON.stringify(data), { status, headers });
}

function isValidHexId(s) {
  // 你的 product_id 是 24 碼 hex（Mongo ObjectId 格式）
  return /^[a-f0-9]{24}$/i.test(s);
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function fetchWithRetry(url, init, maxAttempts = 6) {
  // 針對 429 與 5xx 做退避重試
  let backoff = 400;
  let lastResp = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const resp = await fetch(url, init);
    lastResp = resp;

    if (resp.status !== 429 && resp.status < 500) {
      return resp;
    }

    const retryAfter = resp.headers.get("Retry-After");
    const raMs = retryAfter && /^[0-9]+$/.test(retryAfter) ? Number(retryAfter) * 1000 : null;

    const waitMs = raMs ? Math.max(raMs, backoff) : backoff;
    await sleep(waitMs + attempt * 50);
    backoff = Math.min(backoff * 2, 8000);
  }

  return lastResp;
}

async function setProductStatus(env, productId, status) {
  const base = (env.SHOPLINE_BASE || "https://open.shopline.io/v1").replace(/\/+$/, "");
  const url = `${base}/products/${productId}`;

  const headers = {
    "Accept": "application/json",
    "Content-Type": "application/json",
    "Authorization": `Bearer ${env.SHOPLINE_TOKEN}`,
    "User-Agent": "shopline-web-unpublish/1.0",
  };

  const init = {
    method: "PUT",
    headers,
    body: JSON.stringify({ status }),
  };

  const resp = await fetchWithRetry(url, init, 6);
  const text = await resp.text();

  let parsed = null;
  try { parsed = JSON.parse(text); } catch (_) {}

  return {
    ok: resp.ok,
    httpStatus: resp.status,
    response: parsed ?? (text ? text.slice(0, 400) : ""),
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return jsonResponse({ ok: true }, 200);
    }
    if (request.method !== "POST") {
      return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
    }

    // 1) 簡單驗證（你要的 key=123）
    const appKey = request.headers.get("X-APP-KEY") || "";
    if (!env.APP_KEY || appKey !== env.APP_KEY) {
      return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
    }

    // 2) 解析 body
    let payload;
    try {
      payload = await request.json();
    } catch (e) {
      return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
    }

    const ids = Array.isArray(payload.ids) ? payload.ids : [];
    const status = String(payload.status || "draft").trim();

    const allowed = new Set(["draft", "hidden", "active"]);
    if (!allowed.has(status)) {
      return jsonResponse({ ok: false, error: "Invalid status" }, 400);
    }
    if (!ids.length) {
      return jsonResponse({ ok: false, error: "ids is empty" }, 400);
    }
    if (!env.SHOPLINE_TOKEN) {
      return jsonResponse({ ok: false, error: "Server misconfigured: missing SHOPLINE_TOKEN" }, 500);
    }

    // 3) 清洗 + 去重
    const cleaned = [];
    const seen = new Set();
    for (const raw of ids) {
      const id = String(raw).trim();
      if (!id) continue;
      if (!isValidHexId(id)) continue;
      const k = id.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      cleaned.push(id);
    }
    if (!cleaned.length) {
      return jsonResponse({ ok: false, error: "No valid product ids" }, 400);
    }

    // 4) 逐筆處理（最穩）
    const startedAt = Date.now();
    const results = [];

    for (let i = 0; i < cleaned.length; i++) {
      const productId = cleaned[i];
      try {
        const r = await setProductStatus(env, productId, status);
        results.push({
          index: i + 1,
          productId,
          status,
          ok: r.ok,
          httpStatus: r.httpStatus,
          response: r.response,
        });
      } catch (e) {
        results.push({
          index: i + 1,
          productId,
          status,
          ok: false,
          httpStatus: 0,
          error: String(e),
        });
      }
    }

    const okCount = results.filter(r => r.ok).length;
    const costMs = Date.now() - startedAt;

    return jsonResponse({
      ok: true,
      requested: ids.length,
      processed: cleaned.length,
      okCount,
      failCount: cleaned.length - okCount,
      status,
      costMs,
      results,
    }, 200);
  },
};
