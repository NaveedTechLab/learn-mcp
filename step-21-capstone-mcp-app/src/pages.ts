// ---------------------------------------------------------------------------
// The three small pages of the sign-in flow, served by this Worker.
//
//   /login           sign in or create an account (email + password)
//   /choose-company  only for users in more than one company
//   /consent         "Allow <app> to use your Stockroom Inventory?"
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
  if (OAUTH_PAGE && !oauthQuery.includes("sig=")) {
    show("This page is part of connecting an AI app. Start by adding the connector in Claude or ChatGPT.");
  }
`;

function page(title: string, body: string, script: string, oauthPage = true): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>${STYLE}</style></head>
<body>${body}
<p id="error" class="error" role="alert"></p>
<script>const OAUTH_PAGE = ${oauthPage};${HELPERS}${script}</script></body></html>`;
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
    "Sign in · Stockroom Inventory",
    `<h1>Sign in to Stockroom Inventory</h1>
<p class="muted">An AI app wants to connect to your stockroom. Sign in, or create an account: a new account gets its own company, with you as its admin.</p>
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
    "Choose a company · Stockroom Inventory",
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

/**
 * /accept-invitation?id=<invitation id>: the invitee's page (step 7).
 *
 * An admin's invite_member tool returns this link. The invitee opens it in a
 * browser, signs in (or creates an account) with the invited email address,
 * and accepts. Better Auth's own accept endpoint then checks, with the
 * browser session, that the invitation is open, not expired, and addressed
 * to THIS signed-in email, and adds the membership. The page itself decides
 * nothing; it only calls that endpoint.
 */
export function acceptInvitationPage(): Response {
  return page(
    "Join a company · Stockroom",
    `<h1>Join a company on Stockroom</h1>
<p class="muted">You were invited to a company. Sign in with the <strong>same email address</strong> the invitation was sent to, then accept.</p>
<div id="signedin" hidden>
  <p>Signed in as <strong id="who"></strong>.</p>
  <div class="row"><button id="accept">Accept the invitation</button><button id="switch" type="button">Use another account</button></div>
</div>
<form id="signin" hidden>
  <label for="email">Email</label><input id="email" type="email" autocomplete="email" required>
  <label for="password">Password (10+ characters)</label><input id="password" type="password" autocomplete="current-password" minlength="10" required>
  <label for="name">Your name (only for a new account)</label><input id="name" autocomplete="name" maxlength="60">
  <div class="row"><button type="submit" id="in">Sign in</button><button type="button" id="up">Create account</button></div>
</form>
<p id="done" hidden></p>`,
    `
  const invitationId = new URLSearchParams(location.search).get("id") || "";
  // Plain JSON calls to Better Auth with the browser session (no oauth_query:
  // this page is not part of an AI app's sign-in).
  async function call(path, body) {
    const res = await fetch("/api/auth" + path, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", accept: "application/json" },
      credentials: "same-origin",
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || ("Request failed (" + res.status + ")"));
    return data;
  }
  async function refresh() {
    const s = await call("/get-session").catch(() => null);
    const signedIn = !!(s && s.user);
    document.getElementById("signedin").hidden = !signedIn;
    document.getElementById("signin").hidden = signedIn;
    if (signedIn) document.getElementById("who").textContent = s.user.email;
  }
  if (!invitationId) show("This link has no invitation in it. Ask the admin who invited you for the full link.");
  refresh();
  const creds = () => ({ email: document.getElementById("email").value.trim(), password: document.getElementById("password").value });
  document.getElementById("signin").addEventListener("submit", async (e) => {
    e.preventDefault(); show("");
    try { await call("/sign-in/email", creds()); await refresh(); } catch (err) { show(err.message); }
  });
  document.getElementById("up").addEventListener("click", async () => {
    show("");
    const c = creds();
    if (!c.email || c.password.length < 10) { show("Fill in the email and a password of 10+ characters first."); return; }
    try { await call("/sign-up/email", { ...c, name: document.getElementById("name").value.trim() || c.email.split("@")[0] }); await refresh(); }
    catch (err) { show(err.message); }
  });
  document.getElementById("switch").addEventListener("click", async () => {
    show("");
    await call("/sign-out", {}).catch(() => {});
    await refresh();
  });
  document.getElementById("accept").addEventListener("click", async () => {
    show("");
    try {
      await call("/organization/accept-invitation", { invitationId });
      document.getElementById("signedin").hidden = true;
      const done = document.getElementById("done");
      done.hidden = false;
      done.textContent = "You joined the company. In Claude or ChatGPT, disconnect and connect the Stockroom connector again, and choose this company when asked.";
    } catch (err) {
      show(err.message + " (Is this the email address the invitation was sent to? Is the invitation still open?)");
    }
  });`,
    false,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access · Stockroom Inventory",
    `<h1>Allow <span id="app">an AI app</span> to use your Stockroom Inventory?</h1>
<p class="muted" id="appid"></p>
<p>It will be able to <strong>read your stock, suppliers and purchase orders, and create, approve (managers only) and receive purchase orders</strong> in the company you chose, and see your name and email. It can't see any other company's data.</p>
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

/**
 * Step 20: where Stripe Checkout sends the user back (success or cancel).
 * It changes nothing and shows no company data: the plan changes only when
 * Stripe's signed webhook arrives, never because this page was opened.
 */
export function billingDonePage(cancelled: boolean): Response {
  const body = cancelled
    ? "<h1>Checkout cancelled</h1><p>Nothing was charged and your plan is unchanged. You can close this tab and go back to your chat.</p>"
    : "<h1>Thank you</h1><p>Stripe is confirming your payment. Your plan changes as soon as it does, usually within seconds. Close this tab, go back to your chat and ask to see your plan (get_my_plan).</p>";
  return page(cancelled ? "Checkout cancelled" : "Payment received", body, "", false);
}
