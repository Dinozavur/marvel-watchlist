const COOKIE = "__Host-marvel_session";
const SESSION_DAYS = 30;
const encoder = new TextEncoder();

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
}
function cookieValue(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) { const i = part.indexOf("="); if (i > -1 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim(); }
  return null;
}
function hex(bytes) { return [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, "0")).join(""); }
function randomHex(n = 32) { const b = crypto.getRandomValues(new Uint8Array(n)); return [...b].map(x => x.toString(16).padStart(2, "0")).join(""); }
async function sha256(value) { return hex(await crypto.subtle.digest("SHA-256", encoder.encode(value))); }
async function passwordHash(password, salt) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: encoder.encode(salt), iterations: 310000, hash: "SHA-256" }, key, 256);
  return hex(bits);
}
function cookie(token, maxAge) { return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`; }
async function bodyJson(request) { try { const text = await request.text(); if (text.length > 1_100_000) return null; return JSON.parse(text); } catch { return null; } }
async function currentUser(request, env) {
  const token = cookieValue(request, COOKIE); if (!token) return null;
  const tokenHash = await sha256(token);
  const row = await env.DB.prepare("SELECT users.id, users.username FROM sessions JOIN users ON users.id=sessions.user_id WHERE sessions.token_hash=? AND sessions.expires_at>? LIMIT 1").bind(tokenHash, Math.floor(Date.now()/1000)).first();
  return row || null;
}
async function createSession(userId, env) {
  const token = randomHex(32), expires = Math.floor(Date.now()/1000) + SESSION_DAYS*86400;
  await env.DB.prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)").bind(await sha256(token), userId, expires).run();
  return token;
}
async function api(request, env, path) {
  if (!env.DB) return json({ error: "Database is not configured." }, 503);
  if (path === "/api/register" && request.method === "POST") {
    const b = await bodyJson(request); if (!b) return json({error:"Invalid data."},400);
    const username = String(b.username || "").trim(); const password = String(b.password || "");
    if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) return json({error:"Username must be 3–24 characters and contain only letters, numbers, or underscores."},400);
    if (password.length < 8 || password.length > 128) return json({error:"Password must be between 8 and 128 characters."},400);
    const salt = randomHex(16), hash = await passwordHash(password, salt), id = randomHex(16);
    try { await env.DB.prepare("INSERT INTO users(id,username,password_hash,salt,created_at) VALUES(?,?,?,?,?)").bind(id,username,hash,salt,Math.floor(Date.now()/1000)).run(); }
    catch { return json({error:"That username is already taken."},409); }
    const token = await createSession(id, env);
    return json({user:{id,username}},201,{"set-cookie":cookie(token,SESSION_DAYS*86400)});
  }
  if (path === "/api/login" && request.method === "POST") {
    const b = await bodyJson(request); if (!b) return json({error:"Invalid data."},400);
    const username = String(b.username || "").trim(), password = String(b.password || "");
    const row = await env.DB.prepare("SELECT id,username,password_hash,salt FROM users WHERE username=? COLLATE NOCASE LIMIT 1").bind(username).first();
    if (!row || !password || await passwordHash(password,row.salt) !== row.password_hash) return json({error:"Incorrect username or password."},401);
    const token = await createSession(row.id,env);
    return json({user:{id:row.id,username:row.username}},200,{"set-cookie":cookie(token,SESSION_DAYS*86400)});
  }
  if (path === "/api/logout" && request.method === "POST") {
    const token = cookieValue(request,COOKIE); if(token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(await sha256(token)).run();
    return json({ok:true},200,{"set-cookie":cookie("",0)});
  }
  if (path === "/api/me" && request.method === "GET") { const user=await currentUser(request,env); return json({user:user||null}); }
  if (path === "/api/data" && (request.method === "GET" || request.method === "PUT")) {
    const user=await currentUser(request,env); if(!user)return json({error:"Please log in."},401);
    if(request.method === "GET") { const row=await env.DB.prepare("SELECT data_json FROM user_data WHERE user_id=?").bind(user.id).first(); const d=row?JSON.parse(row.data_json):{}; return json(d); }
    const b=await bodyJson(request); if(!b || typeof b!=="object")return json({error:"Invalid data."},400);
    const safe={progress:b.progress&&typeof b.progress==="object"?b.progress:{},custom:Array.isArray(b.custom)?b.custom:[],settings:{theme:b.settings?.theme==="light"?"light":"dark",accent:typeof b.settings?.accent==="string"&&/^#[0-9a-fA-F]{6}$/.test(b.settings.accent)?b.settings.accent:"#B5121B"}};
    const data=JSON.stringify(safe); if(data.length>1_000_000)return json({error:"Your archive is too large."},413);
    await env.DB.prepare("INSERT INTO user_data(user_id,data_json,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET data_json=excluded.data_json,updated_at=excluded.updated_at").bind(user.id,data,Math.floor(Date.now()/1000)).run();
    return json({ok:true});
  }
  return json({error:"Not found"},404);
}
// Accepts a v3 API key (32 hex chars) or a v4 Read Access Token (JWT); strips whitespace/quotes pasted by mistake.
function tmdbSecret(env) { return typeof env.TMDB_API_KEY === "string" ? env.TMDB_API_KEY.trim().replace(/^["']|["']$/g, "").trim() : ""; }
function isV4Token(v) { return /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(v); }
// Public diagnostics: reports whether things are configured. Never returns the key itself.
async function health(env) {
  const secret = tmdbSecret(env);
  const out = { worker: "marvel-watchlist/2", d1Bound: !!env.DB, tmdbSecretPresent: !!secret, tmdbSecretType: !secret ? null : isV4Token(secret) ? "v4-token" : /^[a-f0-9]{32}$/i.test(secret) ? "v3-key" : "unrecognised-format", tmdbUpstreamStatus: null };
  if (secret) {
    try {
      const u = new URL("https://api.themoviedb.org/3/configuration"), h = { Accept: "application/json" };
      if (isV4Token(secret)) h.Authorization = "Bearer " + secret; else u.searchParams.set("api_key", secret);
      out.tmdbUpstreamStatus = (await fetch(u.toString(), { headers: h, redirect: "error" })).status;
    } catch (_) { out.tmdbUpstreamStatus = "unreachable"; }
  }
  out.ok = out.d1Bound && out.tmdbUpstreamStatus === 200;
  return json(out, 200);
}
const PRIVATE_FILES = new Set(["/wrangler.toml", "/schema.sql", "/readme_en.txt", "/_worker.js"]);
// Public, read-only TMDB proxy. The v3 key is never sent to the browser.
async function handleTMDB(request, env, ctx) {
  if (request.method !== "GET") return json({error:"Method not allowed."},405,{Allow:"GET"});
  const url = new URL(request.url);
  const site = request.headers.get("Sec-Fetch-Site"), origin = request.headers.get("Origin");
  if (site === "cross-site" || (origin && origin !== url.origin)) return json({error:"Cross-site use of this proxy is not allowed."},403);
  const path = url.searchParams.get("path") || "";
  let allowed;
  if (/^\/search\/(movie|tv|person)$/.test(path)) {
    allowed = new Set(["query","year","first_air_date_year"]);
    const query = url.searchParams.get("query") || "";
    if (!query.trim() || query.length > 200) return json({error:"Invalid search query."},400);
  } else if (/^\/(movie|tv)\/[1-9]\d{0,11}$/.test(path)) {
    allowed = new Set(["append_to_response"]);
    if (url.searchParams.has("append_to_response") && url.searchParams.get("append_to_response") !== "credits") return json({error:"Unsupported TMDB expansion."},400);
  } else if (/^\/(movie|tv|person)\/[1-9]\d{0,11}\/images$/.test(path)) {
    allowed = new Set(["include_image_language"]);
    if (url.searchParams.has("include_image_language") && url.searchParams.get("include_image_language") !== "en,null") return json({error:"Unsupported image language."},400);
  } else if (/^\/tv\/[1-9]\d{0,11}\/season\/\d{1,4}$/.test(path)) {
    allowed = new Set();
  } else {
    return json({error:"Invalid TMDB endpoint."},400);
  }
  const params = new URLSearchParams();
  for (const [key,value] of url.searchParams) {
    if (key === "path") continue;
    if (!allowed.has(key) || params.has(key)) return json({error:"Unsupported TMDB parameter."},400);
    if ((key === "year" || key === "first_air_date_year") && !/^\d{4}$/.test(value)) return json({error:"Invalid year."},400);
    params.set(key,value);
  }
  const secret = tmdbSecret(env);
  if (!secret) return json({error:"TMDB_API_KEY is not configured in Cloudflare."},503);
  params.sort();
  // The cache key contains only public parameters, never the secret or cookies.
  const cacheUrl = new URL("/api/tmdb",url.origin);
  cacheUrl.search = params.toString();
  cacheUrl.searchParams.set("path",path);
  const cacheKey = new Request(cacheUrl.toString());
  const cache = globalThis.caches?.default;
  if (cache) {
    try { const hit = await cache.match(cacheKey); if (hit) return hit; } catch (_) {}
  }
  const upstream = new URL("https://api.themoviedb.org/3"+path);
  upstream.search = params.toString();
  const headers = {Accept:"application/json"};
  if (isV4Token(secret)) headers.Authorization = "Bearer " + secret; else upstream.searchParams.set("api_key",secret);
  let response;
  try { response = await fetch(upstream.toString(),{headers,redirect:"error",cf:{cacheTtl:43200,cacheEverything:true}}); }
  catch (_) { return json({error:"Could not reach TMDB."},502); }
  if (!response.ok) {
    const headers = {};
    const retry = response.headers.get("Retry-After");
    if (retry) headers["Retry-After"] = retry;
    const message = response.status === 401 ? "TMDB authentication failed." : response.status === 429 ? "TMDB rate limit reached." : "TMDB request failed.";
    return json({error:message},response.status,headers);
  }
  const result = new Response(response.body,{status:response.status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"public, max-age=43200","X-Content-Type-Options":"nosniff"}});
  if (cache && ctx?.waitUntil) ctx.waitUntil(cache.put(cacheKey,result.clone()).catch(()=>{}));
  return result;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") { try { return await health(env); } catch (_) { return json({error:"Health check failed."},500); } }
    if (PRIVATE_FILES.has(url.pathname.toLowerCase())) return new Response("Not found",{status:404});
    if (url.pathname === "/api/tmdb") {
      try { return await handleTMDB(request,env,ctx); } catch (_) { return json({error:"TMDB proxy error."},502); }
    }
    if (url.pathname.startsWith("/api/")) {
      if (request.method === "OPTIONS") return new Response(null,{status:204,headers:{"Allow":"GET, POST, PUT, OPTIONS"}});
      try { return await api(request,env,url.pathname); } catch(e) { return json({error:"Internal server error."},500); }
    }
    const response = await env.ASSETS.fetch(request);
    const h = new Headers(response.headers); h.set("X-Content-Type-Options","nosniff"); h.set("Referrer-Policy","strict-origin-when-cross-origin"); h.set("X-Frame-Options","DENY");
    return new Response(response.body,{status:response.status,statusText:response.statusText,headers:h});
  }
};
