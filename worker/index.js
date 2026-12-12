const API_VERSION = "2022-11-28";
const USERS_PATH = "data/users.json";
const SESSION_SECONDS = 8 * 60 * 60;
const GOOGLE_CLIENT_ID = "954871908507-5c8bsu3utp8hi3kr15lr8hk9spgdjp3f.apps.googleusercontent.com";
const PRIMARY_ADMIN_EMAIL = "jguardian@nrdev.ph";
const SHEETS_API_PATH = "/api/sheets";
const ALLOWED_ROLES = ["Admin", "Fleet manager", "Service coordinator", "Viewer"];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request) });
    try {
      const response = await routeApi(request, env, url);
      return withCors(response, request);
    } catch (error) {
      console.error("Fleet PMS API error:", error?.message || error);
      return withCors(json({ ok: false, error: error?.publicMessage || "The request could not be completed." }, error?.status || 500), request);
    }
  }
};

async function routeApi(request, env, url) {
  const path = url.pathname;
  if (path === SHEETS_API_PATH && (request.method === "GET" || request.method === "POST")) return proxySheetsRequest(request, env, url);
  if (request.method === "POST" && path === "/api/auth/google") return googleLogin(request, env);
  if (request.method === "POST" && path === "/api/auth/login") return passwordLogin(request, env);
  if (path === "/api/auth/logout" && request.method === "POST") return json({ ok: true });
  if (path === "/api/auth/me" && request.method === "GET") {
    const user = await requireUser(request, env);
    return json({ ok: true, user: publicUser(user) });
  }
  if (path === "/api/users" && request.method === "GET") {
    await requireAdmin(request, env);
    const registry = await readRegistry(env);
    const users = registry.users.filter(u => u.active).map(publicUser);
    if (!users.some(u => u.email === PRIMARY_ADMIN_EMAIL)) {
      users.unshift({ email: PRIMARY_ADMIN_EMAIL, name: "Primary Admin", role: "Admin", isPrimary: true, addedAt: "" });
    }
    return json({ ok: true, users });
  }
  if (path === "/api/users" && request.method === "POST") return addUser(request, env);
  if (path === "/api/users" && request.method === "DELETE") return removeUser(request, env);
  if (path === "/api/users/password" && request.method === "POST") return changePassword(request, env);
  if (path === "/api/admin/migrate-users" && request.method === "POST") return migrateUsers(request, env);
  return json({ ok: false, error: "Not found." }, 404);
}

async function proxySheetsRequest(request, env, url) {
  const user = await requireUser(request, env);
  if (!env.SHEETS_API_URL || !env.WORKER_SHARED_SECRET) throw httpError(503, "The secure Sheets connection is not configured yet.");
  const target = new URL(env.SHEETS_API_URL);
  if (request.method === "GET") {
    const params = Object.fromEntries(url.searchParams.entries());
    delete params.sessionToken;
    params.workerKey = env.WORKER_SHARED_SECRET;
    params.actorEmail = user.email;
    params.actorRole = user.role || "Viewer";
    const upstream = await fetch(target.toString(), { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(params), redirect: "follow" });
    return relaySheetsResponse(upstream);
  }
  const body = await readBody(request);
  delete body.sessionToken;
  body.workerKey = env.WORKER_SHARED_SECRET;
  body.actorEmail = user.email;
  body.actorRole = user.role || "Viewer";
  const upstream = await fetch(target.toString(), { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(body), redirect: "follow" });
  return relaySheetsResponse(upstream);
}

async function relaySheetsResponse(upstream) {
  const textBody = await upstream.text();
  let payload;
  try { payload = JSON.parse(textBody); } catch { throw httpError(502, "The Sheets service returned an invalid response."); }
  return json(payload, upstream.ok ? 200 : upstream.status);
}

async function googleLogin(request, env) {
  const body = await readBody(request);
  if (!body.credential) return json({ ok: false, error: "Google credential is missing." }, 400);
  const verifyUrl = new URL("https://oauth2.googleapis.com/tokeninfo");
  verifyUrl.searchParams.set("id_token", body.credential);
  const verifyResponse = await fetch(verifyUrl);
  if (!verifyResponse.ok) return json({ ok: false, error: "Google sign-in could not be verified." }, 401);
  const claims = await verifyResponse.json();
  const email = String(claims.email || "").trim().toLowerCase();
  if (claims.aud !== GOOGLE_CLIENT_ID || claims.email_verified !== "true" || !email) {
    return json({ ok: false, error: "Google account verification failed." }, 401);
  }
  let account;
  if (email === PRIMARY_ADMIN_EMAIL) {
    account = { email, name: claims.name || "Primary Admin", role: "Admin", active: true, isPrimary: true, addedAt: "" };
  } else {
    const registry = await readRegistry(env);
    account = registry.users.find(u => u.email === email && u.active);
  }
  if (!account) return json({ ok: false, error: "This Google account is not approved for Fleet PMS. Contact an administrator." }, 403);
  return issueSession(account, env);
}

async function passwordLogin(request, env) {
  const body = await readBody(request);
  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  if (!email || !password) return json({ ok: false, error: "Enter your email and password." }, 400);
  const registry = await readRegistry(env);
  const account = registry.users.find(u => u.email === email && u.active);
  if (!account || !account.passwordHash || !(await verifyPassword(password, account.passwordHash))) {
    return json({ ok: false, error: "Incorrect email or password." }, 401);
  }
  // Upgrade legacy Apps Script SHA-256 hashes to PBKDF2 after a successful login.
  if (String(account.passwordHash).startsWith("sha256$")) {
    account.passwordHash = await hashPassword(password);
    account.updatedAt = new Date().toISOString();
    await writeRegistry(env, registry);
  }
  return issueSession(account, env);
}

async function issueSession(account, env) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { sub: account.email, email: account.email, role: account.role || "Viewer", name: account.name || "", iat: now, exp: now + SESSION_SECONDS };
  const token = await signToken(payload, env.SESSION_SECRET);
  return json({ ok: true, sessionToken: token, user: publicUser({ ...account, email: account.email }) });
}

async function requireUser(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) throw httpError(401, "Please sign in again.");
  const claims = await verifyToken(token, env.SESSION_SECRET);
  if (!claims?.email || claims.exp < Math.floor(Date.now() / 1000)) throw httpError(401, "Your session has expired. Please sign in again.");
  if (claims.email === PRIMARY_ADMIN_EMAIL) return { email: claims.email, name: claims.name || "Primary Admin", role: "Admin", active: true, isPrimary: true };
  const registry = await readRegistry(env);
  const account = registry.users.find(u => u.email === claims.email && u.active);
  if (!account) throw httpError(401, "Your account is no longer active. Please contact an administrator.");
  return account;
}

async function requireAdmin(request, env) {
  const user = await requireUser(request, env);
  if (user.role !== "Admin" && user.email !== PRIMARY_ADMIN_EMAIL) throw httpError(403, "Admin role required.");
  return user;
}

async function addUser(request, env) {
  await requireAdmin(request, env);
  const body = await readBody(request);
  const email = String(body.email || "").trim().toLowerCase();
  const name = String(body.name || "").trim();
  const role = String(body.role || "Viewer");
  const password = String(body.password || "");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ ok: false, error: "Enter a valid email address." }, 400);
  if (email === PRIMARY_ADMIN_EMAIL) return json({ ok: false, error: "The primary admin already exists." }, 400);
  if (!ALLOWED_ROLES.includes(role)) return json({ ok: false, error: "Invalid role." }, 400);
  if (password.length < 6) return json({ ok: false, error: "Password must be at least 6 characters." }, 400);
  const registry = await readRegistry(env);
  if (registry.users.some(u => u.email === email)) return json({ ok: false, error: "This email is already registered." }, 409);
  const now = new Date().toISOString();
  registry.users.push({ email, name, role, active: true, isPrimary: false, addedAt: now.slice(0, 10), updatedAt: now, passwordHash: await hashPassword(password) });
  await writeRegistry(env, registry);
  return json({ ok: true });
}

async function removeUser(request, env) {
  await requireAdmin(request, env);
  const body = await readBody(request);
  const email = String(body.email || "").trim().toLowerCase();
  if (!email) return json({ ok: false, error: "Missing email." }, 400);
  if (email === PRIMARY_ADMIN_EMAIL) return json({ ok: false, error: "The primary admin cannot be removed." }, 400);
  const registry = await readRegistry(env);
  const next = registry.users.filter(u => u.email !== email);
  if (next.length === registry.users.length) return json({ ok: false, error: "User not found." }, 404);
  registry.users = next;
  await writeRegistry(env, registry);
  return json({ ok: true });
}

async function migrateUsers(request, env) {
  const actor = await requireAdmin(request, env);
  if (String(env.ALLOW_USER_MIGRATION || "").toLowerCase() !== "true") {
    return json({ ok: false, error: "User migration is disabled. Make the GitHub repository private before enabling it." }, 403);
  }
  if (!env.SHEETS_API_URL || !env.WORKER_SHARED_SECRET) {
    throw httpError(503, "The secure Sheets connection is not configured.");
  }
  const target = new URL(env.SHEETS_API_URL);
  const upstream = await fetch(target.toString(), {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({
      action: "workerExportUsers",
      workerKey: env.WORKER_SHARED_SECRET,
      actorEmail: actor.email,
      actorRole: actor.role || "Admin"
    }),
    redirect: "follow"
  });
  let result;
  try { result = await upstream.json(); }
  catch { throw httpError(502, "The legacy user service returned an invalid response."); }
  if (!upstream.ok || !result.ok || !Array.isArray(result.users)) {
    throw httpError(502, result.error || "Could not export approved users from the legacy system.");
  }

  const registry = await readRegistry(env);
  const existing = new Map(registry.users.map(user => [user.email, user]));
  const imported = [];
  for (const source of result.users) {
    const email = String(source.email || "").trim().toLowerCase();
    if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) continue;
    const old = existing.get(email) || {};
    const role = ALLOWED_ROLES.includes(source.role) ? source.role : "Viewer";
    imported.push({
      email,
      name: String(source.name || old.name || ""),
      role: old.active === false ? old.role : role,
      active: old.active === false ? false : true,
      isPrimary: email === PRIMARY_ADMIN_EMAIL || source.isPrimary === true,
      addedAt: String(source.addedAt || old.addedAt || ""),
      updatedAt: new Date().toISOString(),
      passwordHash: String(source.passwordHash || old.passwordHash || "")
    });
  }
  const importedEmails = new Set(imported.map(user => user.email));
  registry.users = [
    ...registry.users.filter(user => !importedEmails.has(user.email)),
    ...imported
  ];
  await writeRegistry(env, registry);
  return json({ ok: true, imported: imported.length, message: "Approved users were migrated to the Worker registry." });
}

async function changePassword(request, env) {
  const actor = await requireUser(request, env);
  const body = await readBody(request);
  const email = String(body.email || actor.email).trim().toLowerCase();
  const isAdmin = actor.role === "Admin" || actor.email === PRIMARY_ADMIN_EMAIL;
  if (email !== actor.email && !isAdmin) throw httpError(403, "Not allowed.");
  const password = String(body.password || "");
  if (password.length < 6) return json({ ok: false, error: "Password must be at least 6 characters." }, 400);
  const registry = await readRegistry(env);
  const account = registry.users.find(u => u.email === email && u.active);
  if (!account) return json({ ok: false, error: "User not found in the GitHub registry." }, 404);
  account.passwordHash = await hashPassword(password);
  account.updatedAt = new Date().toISOString();
  await writeRegistry(env, registry);
  return json({ ok: true });
}

async function readRegistry(env) {
  requireConfig(env);
  const url = githubContentsUrl(env);
  const response = await fetch(url, { headers: githubHeaders(env) });
  if (!response.ok) throw httpError(502, "Unable to read the GitHub user registry.");
  const file = await response.json();
  const binary = atob(String(file.content || "").replace(/\s/g, ""));
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  const parsed = JSON.parse(new TextDecoder().decode(bytes));
  if (!Array.isArray(parsed.users)) throw httpError(500, "The GitHub user registry has an invalid format.");
  return { users: parsed.users.map(normalizeUser), sha: file.sha };
}

async function writeRegistry(env, registry) {
  const content = JSON.stringify({ users: registry.users }, null, 2);
  const bytes = new TextEncoder().encode(content);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const response = await fetch(githubContentsUrl(env), {
    method: "PUT",
    headers: { ...githubHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({ message: "Update Fleet PMS user registry", content: btoa(binary), sha: registry.sha, branch: "main" })
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error("GitHub registry write failed:", response.status, detail.slice(0, 300));
    throw httpError(502, "Unable to save changes to the GitHub user registry.");
  }
}

function normalizeUser(user) {
  return {
    email: String(user.email || "").trim().toLowerCase(),
    name: String(user.name || ""),
    role: ALLOWED_ROLES.includes(user.role) ? user.role : "Viewer",
    active: user.active === true,
    isPrimary: user.isPrimary === true,
    addedAt: String(user.addedAt || ""),
    updatedAt: String(user.updatedAt || ""),
    passwordHash: String(user.passwordHash || "")
  };
}

function publicUser(user) {
  return { email: user.email, name: user.name || "", role: user.role || "Viewer", isPrimary: user.isPrimary === true, addedAt: user.addedAt || "" };
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 310000, hash: "SHA-256" }, key, 256);
  return "pbkdf2_sha256$310000$" + toBase64Url(salt) + "$" + toBase64Url(new Uint8Array(bits));
}

async function verifyPassword(password, stored) {
  try {
    const value = String(stored);
    // Legacy Apps Script format: sha256$<UUID salt>$<hex digest of salt + password>.
    if (value.startsWith("sha256$")) {
      const legacy = value.split("$");
      if (legacy.length !== 3 || !legacy[1] || !/^[a-f0-9]{64}$/i.test(legacy[2])) return false;
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(legacy[1] + String(password))));
      const hex = Array.from(digest, b => b.toString(16).padStart(2, "0")).join("");
      return constantTimeEqual(new TextEncoder().encode(hex.toLowerCase()), new TextEncoder().encode(legacy[2].toLowerCase()));
    }
    const parts = value.split("$");
    if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
    const iterations = Number(parts[1]);
    if (!Number.isInteger(iterations) || iterations < 100000 || iterations > 1000000) return false;
    const salt = fromBase64Url(parts[2]);
    const expected = fromBase64Url(parts[3]);
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, expected.length * 8));
    return constantTimeEqual(bits, expected);
  } catch { return false; }
}

async function signToken(payload, secret) {
  if (!secret) throw httpError(500, "The session signing secret is not configured.");
  const data = toBase64Url(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" }))) + "." + toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  return data + "." + toBase64Url(signature);
}

async function verifyToken(token, secret) {
  try {
    if (!secret) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify("HMAC", key, fromBase64Url(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
    if (!valid) return null;
    return JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1])));
  } catch { return null; }
}

function toBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function fromBase64Url(value) {
  const base64 = String(value).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64 + "=".repeat((4 - base64.length % 4) % 4)), c => c.charCodeAt(0));
}
function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) result |= a[i] ^ b[i];
  return result === 0;
}
function githubContentsUrl(env) {
  return "https://api.github.com/repos/" + encodeURIComponent(env.GITHUB_REPO_OWNER) + "/" + encodeURIComponent(env.GITHUB_REPO_NAME) + "/contents/" + USERS_PATH;
}
function githubHeaders(env) {
  return { Authorization: "Bearer " + env.GITHUB_TOKEN, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": API_VERSION, "User-Agent": "Fleet-PMS-Cloudflare-Worker" };
}
function requireConfig(env) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO_OWNER || !env.GITHUB_REPO_NAME) throw httpError(500, "GitHub registry configuration is incomplete.");
}
async function readBody(request) {
  try { return await request.json(); } catch { throw httpError(400, "Invalid JSON request."); }
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  error.publicMessage = message;
  return error;
}
function corsHeaders(request) {
  const origin = request.headers.get("Origin");
  const headers = new Headers({ "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS", "Access-Control-Allow-Headers": "Authorization,Content-Type", "Access-Control-Max-Age": "86400", "Vary": "Origin" });
  if (origin && origin === new URL(request.url).origin) headers.set("Access-Control-Allow-Origin", origin);
  return headers;
}
function withCors(response, request) {
  const headers = new Headers(response.headers);
  for (const [key, value] of corsHeaders(request)) headers.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
