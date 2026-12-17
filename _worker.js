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
  if (path === "/api/me" && request.method === "GET") { const user=await currentUser(request,env); return user?json({user}):json({error:"Not signed in"},401); }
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


async function handleTMDB(request, env) {
  const url = new URL(request.url);

  // Only allow GET requests
  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }

  // Read the TMDB endpoint from the URL
  const endpoint = url.searchParams.get("path");

  if (!endpoint || !/^\/(movie|tv|search|discover|person|genre)\//.test(endpoint)) {
    return Response.json({ error: "Invalid TMDB endpoint" }, { status: 400 });
  }

  if (!env.TMDB_API_KEY) {
    return Response.json({ error: "TMDB API key is not configured" }, { status: 500 });
  }

  const tmdbUrl = new URL("https://api.themoviedb.org/3" + endpoint);

  // Forward all query parameters except the internal path parameter
  for (const [key, value] of url.searchParams) {
    if (key !== "path") {
      tmdbUrl.searchParams.set(key, value);
    }
  }

  tmdbUrl.searchParams.set("api_key", env.TMDB_API_KEY);

  const response = await fetch(tmdbUrl.toString(), {
    headers: { "Accept": "application/json" }
  });

  return new Response(response.body, {
    status: response.status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=3600"
    }
  });
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/tmdb") {
      try {
        return await handleTMDB(request, env);
      } catch (e) {
        return json({ error: "TMDB proxy error." }, 502);
      }
    }

    if (url.pathname.startsWith("/api/")) {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: { "Allow": "GET, POST, PUT, OPTIONS" }
        });
      }

      try {
        return await api(request, env, url.pathname);
      } catch (e) {
        return json({ error: "Internal server error." }, 500);
      }
    }

    const response = await env.ASSETS.fetch(request);
    const h = new Headers(response.headers);

    h.set("X-Content-Type-Options", "nosniff");
    h.set("Referrer-Policy", "strict-origin-when-cross-origin");
    h.set("X-Frame-Options", "DENY");

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: h
    });
  }
};
