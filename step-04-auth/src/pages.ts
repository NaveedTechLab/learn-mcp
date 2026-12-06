// ---------------------------------------------------------------------------
// The three small pages of the sign-in flow, served by this Worker.
//
//   /login           sign in or create an account (email + password)
//   /choose-company  only for users in more than one company
//   /consent         "Allow <app> to use your Stockroom notes?"
//
// The authorize endpoint sends the browser here with a SIGNED copy of the
// original OAuth request in the query string (it ends in &sig=...). Each page
// passes that string back to Better Auth as `oauth_query`, unchanged; Better
// Auth checks the signature, so a page can't change what the app asked for.
// Better Auth then answers with JSON { redirect: true, url } and the page goes
// to `url`: the next page, or back to the AI app with an authorization code.
//
// Plain HTML and a few lines of browser JavaScript, no framework. All text the
// user or an app controls is written with textContent, never innerHTML.
// ---------------------------------------------------------------------------

const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 26rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin-top: .8rem; font-weight: 600; }
  input { width: 100%; padding: .5rem; box-sizing: border-box; font: inherit; }
  button { margin-top: 1rem; padding: .55rem 1.1rem; font: inherit; cursor: pointer; }
  .row { display: flex; gap: .6rem; }
  .muted { opacity: .75; font-size: .9rem; }
  .error { color: #c0392b; min-height: 1.5em; }
  fieldset { border: 1px solid #8884; border-radius: 6px; margin-top: 1rem; }
`;

// Shared browser helpers: read the signed query, POST JSON to Better Auth,
// follow the { url } it returns, and show errors as text.
const HELPERS = `
  const oauthQuery = location.search.slice(1);
  const show = (msg) => { document.getElementById("error").textContent = msg; };
  async function post(path, body) {
    const res = await fetch("/api/auth" + path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error_description || data.error || ("Request failed (" + res.status + ")"));
    return data;
  }
  function follow(data) {
    if (data && data.url) { location.href = data.url; return true; }
    return false;
  }
  if (!oauthQuery.includes("sig=")) {
    show("This page is part of connecting an AI app. Start by adding the connector in Claude or ChatGPT.");
  }
`;

function page(title: string, body: string, script: string): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>${STYLE}</style></head>
<body>${body}
<p id="error" class="error" role="alert"></p>
<script>${HELPERS}${script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // No other site may frame these pages (clickjacking), and nothing loads
      // from elsewhere. The inline script and style are our own.
      "content-security-policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

export function loginPage(): Response {
  return page(
    "Sign in · Stockroom notes",
    `<h1>Sign in to Stockroom notes</h1>
<p class="muted">An AI app wants to connect to your notes. Sign in, or create an account: a new account gets its own company, with you as its admin.</p>
<form id="signin">
  <label for="email">Email</label><input id="email" type="email" autocomplete="email" required>
  <label for="password">Password (10+ characters)</label><input id="password" type="password" autocomplete="current-password" minlength="10" required>
  <div class="row"><button type="submit">Sign in</button></div>
</form>
<fieldset><legend>New here?</legend>
<form id="signup">
  <label for="name">Your name</label><input id="name" autocomplete="name" maxlength="60" required>
  <p class="muted">Uses the email and password above.</p>
  <button type="submit">Create account</button>
</form></fieldset>`,
    `
  const creds = () => ({ email: document.getElementById("email").value.trim(), password: document.getElementById("password").value });
  async function run(path, body) {
    show("");
    try {
      const data = await post(path, body);
      if (!follow(data)) show("Signed in, but there is no app waiting. Go back to Claude or ChatGPT and connect again.");
    } catch (e) { show(e.message); }
  }
  document.getElementById("signin").addEventListener("submit", (e) => { e.preventDefault(); run("/sign-in/email", creds()); });
  document.getElementById("signup").addEventListener("submit", (e) => {
    e.preventDefault();
    const c = creds();
    if (!c.email || c.password.length < 10) { show("Fill in the email and a password of 10+ characters above first."); return; }
    run("/sign-up/email", { ...c, name: document.getElementById("name").value.trim() });
  });`,
  );
}

export function chooseCompanyPage(): Response {
  return page(
    "Choose a company · Stockroom notes",
    `<h1>Which company is this connection for?</h1>
<p class="muted">You belong to more than one company. The AI app will only see this company's data.</p>
<form id="pick"><div id="list">Loading…</div><button type="submit">Continue</button></form>`,
    `
  (async () => {
    const res = await fetch("/api/auth/organization/list", { credentials: "same-origin", headers: { accept: "application/json" } });
    const orgs = res.ok ? await res.json() : [];
    const list = document.getElementById("list");
    list.textContent = "";
    orgs.forEach((org, i) => {
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = "radio"; input.name = "org"; input.value = org.id; input.style.width = "auto"; input.checked = i === 0;
      label.append(input, " ", org.name);
      list.append(label);
    });
    if (orgs.length === 0) show("Could not load your companies. Sign in again from the AI app.");
  })();
  document.getElementById("pick").addEventListener("submit", async (e) => {
    e.preventDefault(); show("");
    const picked = document.querySelector("input[name=org]:checked");
    if (!picked) { show("Choose a company first."); return; }
    try {
      await post("/organization/set-active", { organizationId: picked.value });
      if (!follow(await post("/oauth2/continue", { postLogin: true }))) show("Something went wrong. Connect again from the AI app.");
    } catch (err) { show(err.message); }
  });`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access · Stockroom notes",
    `<h1>Allow <span id="app">an AI app</span> to use your notes?</h1>
<p class="muted" id="appid"></p>
<p>It will be able to <strong>list, read, create and delete your customer notes</strong> in the company you chose, and see your name and email. It can't see other people's notes.</p>
<p class="muted">Requested access: <span id="scopes"></span></p>
<div class="row"><button id="allow">Allow</button><button id="deny">Deny</button></div>
<p class="muted">Signed in as <strong id="who">…</strong>. Not you? <button id="switch" type="button">Use another account</button></p>`,
    `
  fetch("/api/auth/get-session", { credentials: "same-origin", headers: { accept: "application/json" } })
    .then((r) => (r.ok ? r.json() : null))
    .then((s) => { document.getElementById("who").textContent = s && s.user ? s.user.email : "(unknown)"; })
    .catch(() => {});
  // Sign out, then go back to /login with the SAME signed request, so the
  // app's connection continues with the other account.
  document.getElementById("switch").addEventListener("click", async () => {
    show("");
    const res = await fetch("/api/auth/sign-out", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: "{}" });
    if (!res.ok) { show("Could not sign out. Try again."); return; }
    location.href = "/login?" + oauthQuery;
  });
  const params = new URLSearchParams(oauthQuery);
  const clientId = params.get("client_id") || "";
  document.getElementById("scopes").textContent = params.get("scope") || "(default)";
  document.getElementById("appid").textContent = "App id: " + clientId;
  fetch("/api/auth/oauth2/public-client?client_id=" + encodeURIComponent(clientId), { credentials: "same-origin", headers: { accept: "application/json" } })
    .then((r) => (r.ok ? r.json() : null))
    .then((c) => { if (c && c.client_name) document.getElementById("app").textContent = c.client_name; })
    .catch(() => {});
  async function answer(accept) {
    show("");
    try {
      if (!follow(await post("/oauth2/consent", { accept }))) show("Something went wrong. Connect again from the AI app.");
    } catch (e) { show(e.message); }
  }
  document.getElementById("allow").addEventListener("click", () => answer(true));
  document.getElementById("deny").addEventListener("click", () => answer(false));`,
  );
}
