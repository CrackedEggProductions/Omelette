// Legacy deployment snapshot. Canonical source: ../worker/src/index.js.
// Do not deploy this file for hosted first-comment delivery.
const HANDOFF_TTL_SECONDS = 10 * 60;
const GRAPH_VERSION = "v22.0";
const LOCAL_HANDOFF_URL = "http://localhost:45120/omelette-auth-complete";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/omelette/auth/health") {
      return new Response("Omelette auth worker is running.", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" }
      });
    }

    if (url.pathname === "/omelette/auth/config") {
      assertEnv(env);
      return json({
        appId: env.META_APP_ID,
        redirectUri: env.META_REDIRECT_URI,
        scopes: [
          "pages_show_list",
          "pages_read_engagement",
          "pages_manage_posts",
          "pages_manage_engagement",
          "business_management"
        ]
      });
    }

    if (url.pathname === "/omelette/auth/callback") {
      return handleMetaCallback(request, env);
    }

    if (url.pathname === "/omelette/auth/handoff") {
      return handleHandoffRedeem(request, env);
    }

    return new Response("Not found.", { status: 404 });
  }
};

async function handleMetaCallback(request, env) {
  assertEnv(env);

  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const error = url.searchParams.get("error");
  const errorDescription = url.searchParams.get("error_description");

  if (error) {
    return html(`Meta login failed: ${escapeHtml(errorDescription || error)}`, 400);
  }

  if (!code || !state) {
    return html("Missing Meta OAuth code or state.", 400);
  }

  const shortToken = await exchangeCodeForToken(env, code);
  const longToken = await exchangeLongLivedToken(env, shortToken.access_token).catch(() => null);
  const userAccessToken = longToken?.access_token || shortToken.access_token;
  const expiresIn = longToken?.expires_in || shortToken.expires_in || null;
  const pageResult = await fetchPages(userAccessToken);
  const businessResult = await fetchBusinessPages(userAccessToken);
  const pages = mergePages(pageResult.pages, businessResult.pages);

  if (!pages.length) {
    return html(`
      <h1>No Facebook Pages were returned with usable Page tokens</h1>
      <p>Meta login succeeded, but Omelette could not get Page access tokens.</p>
      <p>Confirm this Facebook account has full control/admin access to at least one Page and that the app has the Page permissions approved.</p>
      <pre>${escapeHtml(JSON.stringify({
        rawPageCount: pageResult.rawPageCount,
        pagesWithAccessToken: pageResult.pagesWithAccessToken,
        businessCount: businessResult.businessCount,
        businessPageCount: businessResult.pages.length,
        pageNames: pageResult.pageNames,
        businessPageNames: businessResult.pageNames,
        grantedScopes: normalizeScopes(shortToken.scope || longToken?.scope || "")
      }, null, 2))}</pre>
    `, 400);
  }

  const handoff = crypto.randomUUID();
  const payload = {
    state,
    userAccessToken,
    longLivedUserAccessToken: userAccessToken,
    userTokenIsLongLived: Boolean(longToken?.access_token),
    expiresIn,
    grantedScopes: normalizeScopes(shortToken.scope || longToken?.scope || ""),
    pages,
    defaultPageId: pages[0]?.id || "",
    createdAt: new Date().toISOString()
  };

  await env.OMELETTE_AUTH_HANDOFF.put(handoff, JSON.stringify(payload), {
    expirationTtl: HANDOFF_TTL_SECONDS
  });

  const localUrl = new URL(LOCAL_HANDOFF_URL);
  localUrl.searchParams.set("handoff", handoff);
  localUrl.searchParams.set("state", state);

  return Response.redirect(localUrl.toString(), 302);
}

async function fetchBusinessPages(userAccessToken) {
  const businessesUrl = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/me/businesses`);
  businessesUrl.searchParams.set("access_token", userAccessToken);
  businessesUrl.searchParams.set("fields", "id,name");
  businessesUrl.searchParams.set("limit", "100");
  const businessPayload = await fetchGraphJson(businessesUrl).catch(() => ({ data: [] }));
  const businesses = Array.isArray(businessPayload.data) ? businessPayload.data : [];
  const pages = [];
  const pageNames = [];

  for (const business of businesses) {
    const businessId = String(business.id || "").trim();
    if (!businessId) {
      continue;
    }
    const pagesUrl = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${businessId}/owned_pages`);
    pagesUrl.searchParams.set("access_token", userAccessToken);
    pagesUrl.searchParams.set("fields", "id,name,access_token");
    pagesUrl.searchParams.set("limit", "100");
    const payload = await fetchGraphJson(pagesUrl).catch(() => ({ data: [] }));
    const rawPages = Array.isArray(payload.data) ? payload.data : [];
    for (const page of rawPages) {
      const normalized = {
        id: String(page.id || "").trim(),
        name: String(page.name || "").trim() || "Untitled Page",
        access_token: String(page.access_token || "").trim(),
        perms: [],
        source: "business-owned-page",
        businessId,
        businessName: String(business.name || "").trim()
      };
      pageNames.push({
        id: normalized.id,
        name: normalized.name,
        businessId,
        businessName: normalized.businessName,
        hasAccessToken: Boolean(normalized.access_token)
      });
      if (normalized.id && normalized.access_token) {
        pages.push(normalized);
      }
    }
  }

  return {
    businessCount: businesses.length,
    pages,
    pageNames
  };
}

function mergePages(...pageLists) {
  const byId = new Map();
  for (const list of pageLists) {
    for (const page of Array.isArray(list) ? list : []) {
      if (page?.id && page?.access_token) {
        byId.set(page.id, page);
      }
    }
  }
  return [...byId.values()];
}

async function handleHandoffRedeem(request, env) {
  assertEnv(env);

  const body = await readRequestBody(request);
  const handoff = String(body.handoff || "").trim();
  const state = String(body.state || "").trim();
  if (!handoff || !state) {
    return json({ ok: false, message: "Missing handoff or state." }, 400);
  }

  const raw = await env.OMELETTE_AUTH_HANDOFF.get(handoff);
  if (!raw) {
    return json({ ok: false, message: "Handoff expired or was already redeemed." }, 404);
  }

  const payload = JSON.parse(raw);
  if (payload.state !== state) {
    return json({ ok: false, message: "Handoff state mismatch." }, 403);
  }

  await env.OMELETTE_AUTH_HANDOFF.delete(handoff);
  return json({
    ok: true,
    userAccessToken: payload.userAccessToken,
    longLivedUserAccessToken: payload.longLivedUserAccessToken,
    userTokenIsLongLived: payload.userTokenIsLongLived,
    expiresIn: payload.expiresIn,
    grantedScopes: payload.grantedScopes,
    pages: payload.pages,
    defaultPageId: payload.defaultPageId
  });
}

async function exchangeCodeForToken(env, code) {
  const tokenUrl = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token`);
  tokenUrl.searchParams.set("client_id", env.META_APP_ID);
  tokenUrl.searchParams.set("client_secret", env.META_APP_SECRET);
  tokenUrl.searchParams.set("redirect_uri", env.META_REDIRECT_URI);
  tokenUrl.searchParams.set("code", code);
  return fetchGraphJson(tokenUrl);
}

async function exchangeLongLivedToken(env, accessToken) {
  const tokenUrl = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token`);
  tokenUrl.searchParams.set("grant_type", "fb_exchange_token");
  tokenUrl.searchParams.set("client_id", env.META_APP_ID);
  tokenUrl.searchParams.set("client_secret", env.META_APP_SECRET);
  tokenUrl.searchParams.set("fb_exchange_token", accessToken);
  return fetchGraphJson(tokenUrl);
}

async function fetchPages(userAccessToken) {
  const pageUrl = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/me/accounts`);
  pageUrl.searchParams.set("access_token", userAccessToken);
  pageUrl.searchParams.set("fields", "name,id,access_token,perms");
  pageUrl.searchParams.set("limit", "100");
  const payload = await fetchGraphJson(pageUrl).catch(() => ({ data: [] }));
  const rawPages = Array.isArray(payload.data) ? payload.data : [];
  const mapped = rawPages
    .map((page) => ({
          id: String(page.id || "").trim(),
          name: String(page.name || "").trim() || "Untitled Page",
          access_token: String(page.access_token || "").trim(),
          perms: Array.isArray(page.perms) ? page.perms : [],
          source: "meta"
        }))
    .filter((page) => page.id);
  const pages = mapped.filter((page) => page.access_token);
  return {
    pages,
    rawPageCount: rawPages.length,
    pagesWithAccessToken: pages.length,
    pageNames: mapped.map((page) => ({
      id: page.id,
      name: page.name,
      hasAccessToken: Boolean(page.access_token),
      perms: page.perms
    }))
  };
}

async function fetchGraphJson(url) {
  const response = await fetch(url.toString());
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.error) {
    throw new Error(payload.error?.message || `Meta request failed with HTTP ${response.status}`);
  }
  return payload;
}

async function readRequestBody(request) {
  const contentType = request.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return request.json();
  }
  const raw = await request.text();
  return Object.fromEntries(new URLSearchParams(raw).entries());
}

function normalizeScopes(scopeText) {
  return String(scopeText || "")
    .split(",")
    .map((scope) => scope.trim())
    .filter(Boolean);
}

function assertEnv(env) {
  if (!env.META_APP_ID || !env.META_APP_SECRET || !env.META_REDIRECT_URI || !env.OMELETTE_AUTH_HANDOFF) {
    throw new Error("Worker is missing required Meta variables or OMELETTE_AUTH_HANDOFF KV binding.");
  }
}

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

function html(body, status = 200) {
  return new Response(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Omelette Auth</title>
    <style>
      body { font-family: system-ui, sans-serif; max-width: 720px; margin: 48px auto; padding: 0 20px; }
    </style>
  </head>
  <body>${body}</body>
</html>`, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" }
  });
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
