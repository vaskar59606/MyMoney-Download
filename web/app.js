/* MyMoney Web — Full-Featured Personal Finance Companion
 * Tabs: Records, Analysis, Goals, Accounts, Categories, Split, Settings (dedicated sub-pages!)
 * Auth: WhatsApp Web-style QR Link (E2E AES-256-GCM over ntfy.sh) + Google Login (GIS + Drive API v3) + Local Mode.
 */
(function () {
  const I = window.MyMoneyIcons;
  const C = window.MyMoneyCore;
  const RELAY = "https://ntfy.sh";
  const STORE_KEY = "mymoney_web_v2";
  const DEFAULT_WEB_CLIENT_ID = ""; // Optional: pre-fill Google Cloud OAuth Web Client ID

  const BUILTIN_TYPES = [
    { key: "BANK", label: "Bank", icon: "bank", color: "#476A8A" },
    { key: "CARD", label: "Credit Card", icon: "card", color: "#7B6B8D" },
    { key: "LOAN", label: "Loan", icon: "home", color: "#C44D3D" },
    { key: "CASH", label: "Cash", icon: "wallet", color: "#556B2F" },
    { key: "SAVINGS", label: "Savings", icon: "savings", color: "#2E7D4F" },
    { key: "WALLET", label: "Digital Wallet", icon: "phone", color: "#8C6239" }
  ];

  const DEFAULT_STATE = () => ({
    started: false,
    mode: "unlinked", // "unlinked" | "qr" | "local" | "google"
    sessionId: C.crypto.randHex(6),
    syncKey: C.crypto.genKey(),
    relayUrl: RELAY,
    deviceName: "RupeeQuill Android",
    google: { clientId: DEFAULT_WEB_CLIENT_ID, email: "", name: "", picture: "", sub: "", token: "", tokenExp: 0, autoSync: true, lastSyncedFile: "", tokenExpired: false },
    localUpdatedAtMillis: 0,
    prefs: {
      palette: "olive_cream",
      theme: "light",
      currency: "₹",
      decimals: 2,
      displayName: "",
      upiId: "",
      customTypes: []
    },
    period: { mode: "month", anchor: new Date().toISOString().slice(0, 10) },
    accounts: [
      { id: 1, name: "Cash Wallet", type: "CASH", initialBalance: 0, iconName: "wallet", colorHex: "#556B2F" },
      { id: 2, name: "Bank Account", type: "BANK", initialBalance: 0, iconName: "bank", colorHex: "#476A8A" }
    ],
    categories: [
      { id: 1, name: "Food & Dining", type: "EXPENSE", iconName: "food", colorHex: "#D96B43", parentCategoryId: null },
      { id: 2, name: "Groceries", type: "EXPENSE", iconName: "shopping_cart", colorHex: "#2E7D4F", parentCategoryId: 1 },
      { id: 3, name: "Transport", type: "EXPENSE", iconName: "directions_car", colorHex: "#476A8A", parentCategoryId: null },
      { id: 4, name: "Bills & Utilities", type: "EXPENSE", iconName: "bolt", colorHex: "#C48B3B", parentCategoryId: null },
      { id: 5, name: "Shopping", type: "EXPENSE", iconName: "shopping_bag", colorHex: "#B85D78", parentCategoryId: null },
      { id: 6, name: "Health", type: "EXPENSE", iconName: "medical", colorHex: "#C44D3D", parentCategoryId: null },
      { id: 7, name: "Entertainment", type: "EXPENSE", iconName: "movie", colorHex: "#7B6B8D", parentCategoryId: null },
      { id: 8, name: "Salary", type: "INCOME", iconName: "work", colorHex: "#2E7D4F", parentCategoryId: null },
      { id: 9, name: "Business / Freelance", type: "INCOME", iconName: "laptop", colorHex: "#3E8E7E", parentCategoryId: null },
      { id: 10, name: "Cashback & Refunds", type: "INCOME", iconName: "card_giftcard", colorHex: "#556B2F", parentCategoryId: null }
    ],
    transactions: [],
    budgets: {}, // { "YYYY-MM": { catId: limit } }
    splitGroups: [], // { id, name, members: ["Me",...], expenses: [], settlements: [], syncKey? }
    friends: [], // { id, name, upiId }
    changeLog: [], // { id, ts, action, summary, entityType, snapshot }
    ignoredDuplicates: [],
    lastDriveSync: 0,
    lastLogDriveSync: 0
  });

  let state = loadState();
  let activeTab = "records"; // records | analysis | goals | accounts | categories | split | settings
  let settingsPage = "home"; // home | profile | appearance | currency | backup | changelog | sms | linked | notifications
  let txSearch = "";
  let txAccFilter = "";
  let txTypeFilter = "ALL";
  let catTypeFilter = "ALL";
  let analysisType = "EXPENSE";
  let activeSplitGroupId = null;
  let expandedCatGroups = new Set();
  let syncStatus = { ok: false, text: "Local" };
  let eventSource = null;
  let pollTimer = null;
  let drivePushTimer = null;
  let drivePollTimer = null;
  let driveSyncBusy = false;
  let drivePushPending = false;
  let lastDataFp = "";
  const seenMsgs = new Set();
  const chunkBuf = new Map();

  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
  const uid = () => Date.now() + Math.floor(Math.random() * 999);
  const fmtMoney = v => {
    const cur = state.prefs.currency || "₹";
    const dec = state.prefs.decimals != null ? state.prefs.decimals : 2;
    return cur + (Number(v) || 0).toLocaleString("en-IN", { minimumFractionDigits: dec, maximumFractionDigits: dec });
  };
  const fmtWhen = ms => new Date(ms || Date.now()).toLocaleString([], { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  const fmtAgo = ms => {
    if (!ms) return "never";
    const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (sec < 15) return "just now";
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    return hr < 24 ? `${hr}h ago` : fmtWhen(ms);
  };
  const ymKey = () => (state.period.anchor || new Date().toISOString().slice(0, 10)).slice(0, 7);
  const isQrLinked = () => state.mode === "qr" && !!state.syncKey;
  const isGoogleLinked = () => !!(state.google && state.google.email);
  const hasGoogleToken = () => !!(state.google && state.google.token && Date.now() < (state.google.tokenExp || 0) && !state.google.tokenExpired);
  function dataFingerprint() {
    try {
      return JSON.stringify({
        a: state.accounts, c: state.categories, t: state.transactions, b: state.budgets,
        sg: state.splitGroups, f: state.friends, ig: state.ignoredDuplicates,
        p: { cur: state.prefs.currency, dec: state.prefs.decimals, dn: state.prefs.displayName, upi: state.prefs.upiId, ct: state.prefs.customTypes, pal: state.prefs.palette, th: state.prefs.theme }
      });
    } catch (_) { return String(Date.now()); }
  }
  lastDataFp = dataFingerprint();

  function loadState() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return Object.assign(DEFAULT_STATE(), parsed, {
          prefs: Object.assign(DEFAULT_STATE().prefs, parsed.prefs || {}),
          google: Object.assign(DEFAULT_STATE().google, parsed.google || {}),
          period: Object.assign(DEFAULT_STATE().period, parsed.period || {})
        });
      }
      // Migrate v1 QR session smoothly if present
      const old = localStorage.getItem("mymoney_web_session_v1");
      if (old) {
        const o = JSON.parse(old);
        const s = DEFAULT_STATE();
        if (o.linked) {
          s.started = true; s.mode = "qr"; s.sessionId = o.sessionId; s.syncKey = o.key;
          s.relayUrl = o.relayUrl || RELAY; s.deviceName = o.device || "RupeeQuill Android";
          s.prefs.currency = o.currency || "₹"; s.prefs.decimals = o.decimals != null ? o.decimals : 2;
          if (Array.isArray(o.accounts) && o.accounts.length) s.accounts = o.accounts.map(normalizeAcc);
          if (Array.isArray(o.categories) && o.categories.length) s.categories = o.categories.map(normalizeCat);
          if (Array.isArray(o.transactions)) s.transactions = o.transactions;
        }
        return s;
      }
    } catch (_) {}
    return DEFAULT_STATE();
  }
  function saveState(opts) {
    const skipDrivePush = !!(opts && opts.skipDrivePush);
    const fp = dataFingerprint();
    const dataChanged = fp !== lastDataFp;
    if (dataChanged) {
      lastDataFp = fp;
      if (!skipDrivePush) state.localUpdatedAtMillis = Date.now();
    }
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (_) {}
    if (dataChanged && !skipDrivePush && isGoogleLinked() && state.google.autoSync !== false) {
      scheduleDrivePush();
    }
  }
  function normalizeAcc(a) {
    return Object.assign({ iconName: "wallet", colorHex: "#556B2F", initialBalance: 0, accountNumber: "", ifscCode: "", branchOrIssuer: "", holderName: "", creditLimitOrLoanAmount: "", dueOrEmiDate: "", upiOrNotes: "" }, a, { colorHex: I.hexFromInt(a.colorHex || "#556B2F") });
  }
  function normalizeCat(c) {
    return Object.assign({ iconName: "category", colorHex: "#556B2F", parentCategoryId: null }, c, { colorHex: I.hexFromInt(c.colorHex || "#556B2F") });
  }
  function toast(msg) {
    const el = $("toast"); el.textContent = msg; el.classList.add("show");
    clearTimeout(toast._t); toast._t = setTimeout(() => el.classList.remove("show"), 2700);
  }
  function applyTheme() {
    document.documentElement.dataset.palette = state.prefs.palette || "olive_cream";
    document.documentElement.dataset.theme = state.prefs.theme || "light";
  }
  function logChange(action, summary, entityType, snapshot) {
    state.changeLog.unshift({
      id: C.crypto.randHex(6),
      ts: Date.now(),
      action,
      summary: String(summary || "").slice(0, 160),
      entityType: entityType || "",
      snapshot: snapshot ? JSON.parse(JSON.stringify(snapshot)) : null
    });
    if (state.changeLog.length > 500) state.changeLog.length = 500;
  }

  // ===== QR & Relay Sync =====
  const pairCode = () => `MMWEB|${state.sessionId}|${state.syncKey}|${state.relayUrl || RELAY}`;
  function setSync(ok, text) {
    syncStatus = { ok, text };
    const pill = $("syncPillEl");
    if (pill) pill.innerHTML = `<span class="dot ${ok ? "ok" : "wait"}"></span><span>${esc(text)}</span>`;
  }
  async function sendPhoneCmd(obj) {
    if (!isQrLinked()) return;
    const topic = await C.crypto.deriveTopic(state.syncKey);
    const chunks = C.crypto.chunkJson(JSON.stringify(obj), C.crypto.randHex(5));
    for (const ch of chunks) {
      const env = await C.crypto.encrypt(ch, state.syncKey);
      const r = await fetch(`${state.relayUrl || RELAY}/${topic}`, {
        method: "POST", headers: { "Content-Type": "text/plain; charset=utf-8", "X-Title": "RupeeQuill Web", "X-Cache": "yes" }, body: env
      });
      if (!r.ok) throw new Error(`Relay HTTP ${r.status}`);
    }
  }
  async function handleEnvelope(raw) {
    if (!raw || !raw.startsWith(C.crypto.PREFIX)) return;
    let plain;
    try { plain = await C.crypto.decrypt(raw, state.syncKey); } catch (_) { return; }
    if (!plain) return;
    let jsonStr = null;
    if (plain.startsWith("CHUNK|")) {
      const p = plain.split("|"); if (p.length < 5) return;
      const mid = p[1], idx = parseInt(p[2], 10), tot = parseInt(p[3], 10), slice = p.slice(4).join("|");
      if (!Number.isFinite(tot) || tot <= 0 || idx < 0 || idx >= tot) return;
      let buf = chunkBuf.get(mid); if (!buf) { buf = { tot, parts: new Map() }; chunkBuf.set(mid, buf); }
      buf.parts.set(idx, slice);
      if (buf.parts.size === tot) {
        let b64 = ""; for (let i = 0; i < tot; i++) b64 += buf.parts.get(i) || "";
        chunkBuf.delete(mid);
        try { jsonStr = new TextDecoder().decode(C.crypto.b64UrlDecode(b64)); } catch (_) { return; }
      }
    } else if (plain.startsWith("{")) jsonStr = plain;
    if (!jsonStr) return;
    let msg; try { msg = JSON.parse(jsonStr); } catch (_) { return; }
    if (msg.from !== "phone") return;
    if (msg.id && seenMsgs.has(msg.id)) return;
    if (msg.id) seenMsgs.add(msg.id);

    if (msg.cmd === "SNAPSHOT") {
      state.started = true; state.mode = "qr";
      state.deviceName = msg.device || "RupeeQuill Android";
      state.prefs.currency = msg.currency || state.prefs.currency;
      state.prefs.decimals = msg.decimals != null ? msg.decimals : state.prefs.decimals;
      if (Array.isArray(msg.accounts)) state.accounts = msg.accounts.map(normalizeAcc);
      if (Array.isArray(msg.categories)) state.categories = msg.categories.map(normalizeCat);
      if (Array.isArray(msg.transactions)) state.transactions = msg.transactions;
      saveState();
      setSync(true, `Synced with ${state.deviceName}`);
      render();
      toast(`Synced ${state.transactions.length} records from phone`);
    } else if (msg.cmd === "UPSERT_TX" && msg.tx) {
      const i = state.transactions.findIndex(t => t.id === msg.tx.id && msg.tx.id > 0);
      if (i >= 0) state.transactions[i] = msg.tx; else state.transactions.unshift(msg.tx);
      state.transactions.sort((a, b) => (b.dateMillis || 0) - (a.dateMillis || 0));
      saveState(); setSync(true, "Live synced"); if (state.started && activeTab === "records") renderMain();
    } else if (msg.cmd === "DELETE_TX" && msg.txId) {
      state.transactions = state.transactions.filter(t => t.id !== msg.txId);
      saveState(); if (state.started && activeTab === "records") renderMain();
    } else if (msg.cmd === "LOGOUT") {
      toast("Phone disconnected this Web session");
      resetToLogin();
    }
  }
  function stopStreams() {
    if (eventSource) { eventSource.close(); eventSource = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }
  async function pollOnce() {
    if (!state.syncKey) return;
    try {
      const topic = await C.crypto.deriveTopic(state.syncKey);
      const r = await fetch(`${state.relayUrl || RELAY}/${topic}/json?poll=1&since=all`);
      if (!r.ok) return;
      const lines = (await r.text()).split(/\r?\n/);
      for (const ln of lines) {
        if (!ln.trim()) continue;
        try { const o = JSON.parse(ln); if (o.event === "message" && o.message) await handleEnvelope(o.message); } catch (_) {}
      }
    } catch (_) {}
  }
  async function startStreams() {
    stopStreams();
    if (!state.syncKey) return;
    const topic = await C.crypto.deriveTopic(state.syncKey);
    await pollOnce();
    try {
      eventSource = new EventSource(`${state.relayUrl || RELAY}/${topic}/sse`);
      eventSource.addEventListener("message", ev => {
        try { const o = JSON.parse(ev.data); if (o.message) handleEnvelope(o.message); } catch (_) {}
      });
    } catch (_) {}
    pollTimer = setInterval(pollOnce, 12000);
  }
  function resetToLogin() {
    stopStreams(); seenMsgs.clear(); chunkBuf.clear();
    state.started = false; state.mode = "unlinked";
    state.sessionId = C.crypto.randHex(6); state.syncKey = C.crypto.genKey();
    saveState(); render(); startStreams();
  }

  // ===== Complete Google Login (Google Identity Services + Drive REST API v3 Auto-Sync) =====
  function updateSyncPill() {
    const pill = $("syncPillEl");
    if (!pill) return;
    if (isGoogleLinked() && hasGoogleToken()) {
      const ok = !driveSyncBusy;
      const txt = driveSyncBusy
        ? "Syncing Drive…"
        : (state.lastDriveSync ? `Drive synced • ${fmtAgo(state.lastDriveSync)}` : "Google Connected");
      pill.innerHTML = `<span class="dot ${ok ? "ok" : "wait"}"></span><span>${esc(txt)}</span>`;
    } else if (isGoogleLinked()) {
      pill.innerHTML = `<span class="dot wait"></span><span>Google expired — Reconnect</span>`;
    } else if (isQrLinked()) {
      pill.innerHTML = `<span class="dot ${syncStatus.ok ? "ok" : "wait"}"></span><span>${esc(syncStatus.text)}</span>`;
    } else {
      pill.innerHTML = `<span class="dot ok"></span><span>Local Mode</span>`;
    }
  }
  function scheduleDrivePush() {
    if (!hasGoogleToken() || state.google.autoSync === false) return;
    if (drivePushTimer) clearTimeout(drivePushTimer);
    drivePushTimer = setTimeout(() => {
      drivePushTimer = null;
      pushToGoogleDrive({ silent: true });
    }, 2400);
  }
  function startDriveAutoPoll() {
    stopDriveAutoPoll();
    if (!isGoogleLinked()) return;
    drivePollTimer = setInterval(() => {
      if (document.visibilityState === "visible" && hasGoogleToken() && state.google.autoSync !== false) {
        pullFromGoogleDrive({ silent: true });
      }
    }, 60000);
  }
  function stopDriveAutoPoll() {
    if (drivePollTimer) { clearInterval(drivePollTimer); drivePollTimer = null; }
    if (drivePushTimer) { clearTimeout(drivePushTimer); drivePushTimer = null; }
  }
  function markGoogleTokenExpired(msg) {
    state.google.tokenExpired = true;
    state.google.token = "";
    state.google.tokenExp = 0;
    saveState({ skipDrivePush: true });
    updateSyncPill();
    if (msg) toast(msg);
    if (state.started) render();
  }
  function handleDriveError(err, label) {
    if (err && (err.status === 401 || /HTTP 401/i.test(err.message || ""))) {
      markGoogleTokenExpired("Google session expired — tap Reconnect to continue syncing");
      return true;
    }
    if (label) toast(`${label}: ${err?.message || err}`);
    return false;
  }

  function promptGoogleSetupAndLogin(forceSetup) {
    const cid = (state.google.clientId || "").trim();
    const origin = (typeof window !== "undefined" && window.location && window.location.origin) ? window.location.origin : "https://vaskar59606.github.io";
    if (!cid || forceSetup) {
      openModal(`
        <h2>${I.googleSvg} Setup Google Login &amp; Cloud Sync</h2>
        <p style="font-size:.86rem;color:var(--muted);margin:0">
          Connect your free <strong>Google OAuth Web Client ID</strong> once to unlock 1-click Google Sign-In and <strong>automatic full data sync</strong> (accounts, categories, records, budgets, goals, Splitwise groups, friends, settings &amp; change log) via your own Google Drive — 100% free, zero server.
        </p>
        <ol style="margin:0;padding-left:18px;font-size:.82rem;color:var(--muted);display:flex;flex-direction:column;gap:5px">
          <li>Open <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener" style="color:var(--primary);font-weight:600">Google Cloud Console → Credentials</a> and enable <strong>Google Drive API</strong>.</li>
          <li>Create <strong>OAuth client ID → Web application</strong>.</li>
          <li>Under <em>Authorized JavaScript origins</em>, add:
            <div style="display:flex;gap:6px;align-items:center;margin-top:4px">
              <code style="flex:1;padding:5px 8px;background:var(--surface-alt);border-radius:8px;font-size:.78rem">${esc(origin)}</code>
              <button class="btn btn-outline btn-sm" id="mCopyOrig" type="button">Copy</button>
            </div>
          </li>
          <li>Paste the generated Client ID below (saved in this browser).</li>
        </ol>
        <div class="field"><label>Google OAuth Web Client ID</label><input class="input" id="gClientIdIn" placeholder="123456-xxxx.apps.googleusercontent.com" value="${esc(cid)}" /></div>
        <div class="modal-actions">
          <button class="btn btn-outline" id="mCancel" type="button">Cancel</button>
          <button class="btn btn-primary" id="mSaveGid" type="button">Save &amp; Sign in with Google</button>
        </div>
      `);
      $("mCopyOrig").onclick = () => navigator.clipboard.writeText(origin).then(() => toast("Origin copied: " + origin));
      $("mCancel").onclick = closeModal;
      $("mSaveGid").onclick = () => {
        const val = $("gClientIdIn").value.trim();
        if (!val.includes(".apps.googleusercontent.com")) { toast("Enter a valid Google Web Client ID"); return; }
        state.google.clientId = val;
        saveState({ skipDrivePush: true });
        closeModal();
        launchGoogleOAuth({ prompt: "select_account" });
      };
      return;
    }
    launchGoogleOAuth({ prompt: state.google.email ? "" : "select_account" });
  }

  function launchGoogleOAuth(opts) {
    if (!window.google || !window.google.accounts || !window.google.accounts.oauth2) {
      toast("Google Sign-In script still loading — check internet and retry");
      return;
    }
    const cid = (state.google.clientId || "").trim();
    if (!cid) { promptGoogleSetupAndLogin(true); return; }
    const promptMode = (opts && opts.prompt !== undefined) ? opts.prompt : "select_account";
    const silentOnly = !!(opts && opts.silentOnly);
    const tc = window.google.accounts.oauth2.initTokenClient({
      client_id: cid,
      scope: "openid email profile https://www.googleapis.com/auth/drive.file",
      callback: async resp => {
        if (resp.error) {
          if (silentOnly) return;
          if (promptMode === "") { launchGoogleOAuth({ prompt: "consent" }); return; }
          toast("Google Login cancelled: " + resp.error);
          return;
        }
        state.google.token = resp.access_token;
        state.google.tokenExp = Date.now() + (Math.max(300, (Number(resp.expires_in) || 3500) - 60) * 1000);
        state.google.tokenExpired = false;
        try {
          const info = await (await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
            headers: { Authorization: `Bearer ${resp.access_token}` }
          })).json();
          if (info.email) state.google.email = info.email;
          if (info.name) state.google.name = info.name;
          if (info.picture) state.google.picture = info.picture;
          if (info.sub) state.google.sub = info.sub;
          if (!state.prefs.displayName && info.name) state.prefs.displayName = info.name;
        } catch (_) {}
        state.started = true;
        if (state.mode === "unlinked") state.mode = "google";
        if (state.google.autoSync === undefined) state.google.autoSync = true;
        saveState({ skipDrivePush: true });
        startDriveAutoPoll();
        render();
        if (!silentOnly) {
          toast(`Signed in as ${state.google.email || "Google User"}`);
          await syncOnGoogleLogin();
        } else {
          await syncNowWithDrive({ silent: true });
        }
      }
    });
    const reqOpts = { prompt: promptMode };
    if (state.google.email) reqOpts.hint = state.google.email;
    tc.requestAccessToken(reqOpts);
  }

  async function signOutGoogle(revoke) {
    stopDriveAutoPoll();
    const oldToken = state.google.token;
    const savedCid = state.google.clientId;
    if (revoke && oldToken) await C.drive.revokeToken(oldToken);
    state.google = Object.assign(DEFAULT_STATE().google, { clientId: savedCid });
    saveState({ skipDrivePush: true });
    render();
    toast(revoke ? "Google account disconnected & access revoked" : "Signed out of Google");
  }

  function applyExtractedData(ext, label, opts) {
    if (Array.isArray(ext.accounts) && ext.accounts.length) state.accounts = ext.accounts.map(normalizeAcc);
    if (Array.isArray(ext.categories) && ext.categories.length) state.categories = ext.categories.map(normalizeCat);
    if (Array.isArray(ext.transactions)) state.transactions = ext.transactions;
    if (ext.budgets && typeof ext.budgets === "object") state.budgets = ext.budgets;
    if (Array.isArray(ext.splitGroups)) state.splitGroups = ext.splitGroups;
    if (Array.isArray(ext.friends)) state.friends = ext.friends;
    if (ext.currencySymbol) state.prefs.currency = ext.currencySymbol;
    if (ext.decimalPlaces != null) state.prefs.decimals = ext.decimalPlaces;
    if (ext.webPrefs) {
      if (ext.webPrefs.displayName && !state.prefs.displayName) state.prefs.displayName = ext.webPrefs.displayName;
      if (ext.webPrefs.upiId && !state.prefs.upiId) state.prefs.upiId = ext.webPrefs.upiId;
      if (ext.webPrefs.palette) state.prefs.palette = ext.webPrefs.palette;
      if (ext.webPrefs.theme) state.prefs.theme = ext.webPrefs.theme;
      if (Array.isArray(ext.webPrefs.customTypes)) state.prefs.customTypes = ext.webPrefs.customTypes;
      if (Array.isArray(ext.webPrefs.ignoredDuplicates)) state.ignoredDuplicates = ext.webPrefs.ignoredDuplicates;
    }
    if (!opts || !opts.skipLog) logChange("RESTORE", `Synced ${state.transactions.length} records from ${label || "Drive"}`, "backup");
    if (ext.createdAtMillis) state.localUpdatedAtMillis = ext.createdAtMillis;
    lastDataFp = dataFingerprint();
    saveState({ skipDrivePush: true });
    render();
  }

  async function syncChangeLogWithDrive(token) {
    try {
      const raw = await C.drive.downloadByName(token, C.drive.CHANGELOG_FILE);
      if (raw) {
        const remote = JSON.parse(raw);
        if (Array.isArray(remote)) {
          const seen = new Set(state.changeLog.map(x => x.id));
          remote.forEach(r => { if (r && r.id && !seen.has(r.id)) state.changeLog.push(r); });
          state.changeLog.sort((a, b) => (b.ts || 0) - (a.ts || 0));
          if (state.changeLog.length > 500) state.changeLog.length = 500;
        }
      }
      await C.drive.uploadOrUpdateJson(token, C.drive.CHANGELOG_FILE, JSON.stringify(state.changeLog, null, 2));
      state.lastLogDriveSync = Date.now();
    } catch (_) {}
  }

  async function pushToGoogleDrive(opts) {
    const silent = !!(opts && opts.silent);
    if (!hasGoogleToken()) { if (!silent) promptGoogleSetupAndLogin(); return false; }
    if (driveSyncBusy) { drivePushPending = true; return false; }
    driveSyncBusy = true; updateSyncPill();
    try {
      const payload = makeBackupPayload();
      const json = JSON.stringify(payload, null, 2);
      const uploaded = await C.drive.uploadOrUpdateJson(state.google.token, C.drive.CLOUD_SYNC_FILE, json);
      state.lastDriveSync = Date.now();
      state.localUpdatedAtMillis = payload.createdAtMillis;
      state.google.lastSyncedFile = uploaded?.name || C.drive.CLOUD_SYNC_FILE;
      await syncChangeLogWithDrive(state.google.token);
      saveState({ skipDrivePush: true });
      if (!silent) toast("Full data synced to Google Drive!");
      return true;
    } catch (e) {
      handleDriveError(e, silent ? "" : "Drive sync failed");
      return false;
    } finally {
      driveSyncBusy = false; updateSyncPill();
      if (drivePushPending) { drivePushPending = false; scheduleDrivePush(); }
    }
  }

  async function pullFromGoogleDrive(opts) {
    const silent = !!(opts && opts.silent);
    if (!hasGoogleToken() || driveSyncBusy) return false;
    driveSyncBusy = true; updateSyncPill();
    try {
      const meta = await C.drive.getFileMetaByName(state.google.token, C.drive.CLOUD_SYNC_FILE);
      if (!meta) return false;
      const remoteMod = Date.parse(meta.modifiedTime || "") || 0;
      if (silent && remoteMod && state.lastDriveSync && remoteMod <= state.lastDriveSync + 2000) return false;
      const raw = await C.drive.downloadFile(state.google.token, meta.id);
      const ext = C.sync.extractFromPayload(raw);
      if (silent && ext.createdAtMillis && state.localUpdatedAtMillis && ext.createdAtMillis <= state.localUpdatedAtMillis + 2000) return false;
      const merged = C.sync.mergePayloads(state, raw);
      applyExtractedData(merged, meta.name, { skipLog: true });
      state.lastDriveSync = Date.now();
      state.google.lastSyncedFile = meta.name;
      await syncChangeLogWithDrive(state.google.token);
      saveState({ skipDrivePush: true });
      if (!silent) toast(`Synced ${state.transactions.length} records from Drive!`);
      else toast("Updated from Google Drive");
      return true;
    } catch (e) {
      handleDriveError(e, silent ? "" : "Drive pull failed");
      return false;
    } finally {
      driveSyncBusy = false; updateSyncPill();
    }
  }

  async function syncNowWithDrive(opts) {
    const silent = !!(opts && opts.silent);
    if (!hasGoogleToken()) { if (!silent) promptGoogleSetupAndLogin(); return; }
    if (driveSyncBusy) return;
    driveSyncBusy = true; updateSyncPill();
    try {
      let best = null;
      const syncMeta = await C.drive.getFileMetaByName(state.google.token, C.drive.CLOUD_SYNC_FILE);
      if (syncMeta) best = { meta: syncMeta, content: await C.drive.downloadFile(state.google.token, syncMeta.id) };
      if (!best) best = await C.drive.downloadLatestBackup(state.google.token);
      if (best) {
        const merged = C.sync.mergePayloads(state, best.content);
        applyExtractedData(merged, best.meta.name, { skipLog: true });
      }
      const payload = makeBackupPayload();
      await C.drive.uploadOrUpdateJson(state.google.token, C.drive.CLOUD_SYNC_FILE, JSON.stringify(payload, null, 2));
      await syncChangeLogWithDrive(state.google.token);
      state.lastDriveSync = Date.now();
      state.localUpdatedAtMillis = payload.createdAtMillis;
      state.google.lastSyncedFile = C.drive.CLOUD_SYNC_FILE;
      saveState({ skipDrivePush: true });
      if (!silent) toast(`All data synced! (${state.transactions.length} records, ${state.splitGroups.length} split groups)`);
    } catch (e) {
      handleDriveError(e, silent ? "" : "Sync failed");
    } finally {
      driveSyncBusy = false; updateSyncPill();
      if (state.started && activeTab === "settings") renderMain();
    }
  }

  async function syncOnGoogleLogin() {
    if (!hasGoogleToken()) return;
    driveSyncBusy = true; updateSyncPill();
    try {
      // Find canonical cloud sync file first, otherwise latest Android backup in 'MyMoney Backups'
      let latest = null;
      const syncMeta = await C.drive.getFileMetaByName(state.google.token, C.drive.CLOUD_SYNC_FILE);
      if (syncMeta) latest = { meta: syncMeta, content: await C.drive.downloadFile(state.google.token, syncMeta.id) };
      const androidLatest = await C.drive.downloadLatestBackup(state.google.token);
      if (!latest || (androidLatest && (Date.parse(androidLatest.meta.modifiedTime || "") || 0) > (Date.parse(latest.meta.modifiedTime || "") || 0) + 5000)) {
        if (androidLatest) latest = androidLatest;
      }

      const hasLocalData = state.transactions.length > 0 || state.splitGroups.length > 0 || state.friends.length > 0;
      if (!latest) {
        driveSyncBusy = false;
        await pushToGoogleDrive({ silent: false });
        return;
      }
      const remoteExt = C.sync.extractFromPayload(latest.content);
      const remoteCount = (remoteExt.transactions || []).length;
      if (!hasLocalData) {
        applyExtractedData(remoteExt, latest.meta.name);
        state.lastDriveSync = Date.now();
        state.google.lastSyncedFile = latest.meta.name;
        await syncChangeLogWithDrive(state.google.token);
        await C.drive.uploadOrUpdateJson(state.google.token, C.drive.CLOUD_SYNC_FILE, JSON.stringify(makeBackupPayload(), null, 2));
        saveState({ skipDrivePush: true });
        toast(`Restored ${state.transactions.length} records & ${state.splitGroups.length} split groups from Drive!`);
        return;
      }
      // Both browser and Drive have data — offer clean Smart Merge / Use Drive / Push Local
      driveSyncBusy = false; updateSyncPill();
      openModal(`
        <h2>${I.svg("cloud", 22)} Sync Your Data</h2>
        <p style="margin:0;font-size:.86rem;color:var(--muted)">Found <strong>${esc(latest.meta.name)}</strong> in Google Drive (${remoteCount} records, ${(remoteExt.splitGroups || []).length} split groups). This browser has <strong>${state.transactions.length}</strong> records.</p>
        <div class="card card-pad" style="font-size:.79rem;color:var(--muted)">
          Drive updated: ${esc((latest.meta.modifiedTime || "").slice(0, 19).replace("T", " "))} • Browser updated: ${esc(state.localUpdatedAtMillis ? fmtWhen(state.localUpdatedAtMillis) : "Just now")}
        </div>
        <div class="modal-actions" style="flex-direction:column;gap:8px">
          <button class="btn btn-primary" id="mSyncMerge" type="button" style="width:100%">${I.svg("refresh", 15)} Smart Merge Both (Recommended)</button>
          <button class="btn btn-outline" id="mSyncPull" type="button" style="width:100%">${I.svg("download", 15)} Replace Browser with Drive Data</button>
          <button class="btn btn-outline" id="mSyncPush" type="button" style="width:100%">${I.svg("upload", 15)} Overwrite Drive with Browser Data</button>
        </div>
      `);
      $("mSyncMerge").onclick = async () => {
        closeModal();
        const merged = C.sync.mergePayloads(state, latest.content);
        applyExtractedData(merged, latest.meta.name);
        await pushToGoogleDrive({ silent: false });
      };
      $("mSyncPull").onclick = async () => {
        closeModal();
        applyExtractedData(remoteExt, latest.meta.name);
        state.lastDriveSync = Date.now();
        state.google.lastSyncedFile = latest.meta.name;
        await syncChangeLogWithDrive(state.google.token);
        saveState({ skipDrivePush: true });
        toast(`Replaced with Drive data (${state.transactions.length} records)`);
      };
      $("mSyncPush").onclick = async () => {
        closeModal();
        await pushToGoogleDrive({ silent: false });
      };
    } catch (e) {
      handleDriveError(e, "Drive check failed");
    } finally {
      driveSyncBusy = false; updateSyncPill();
    }
  }

  function makeBackupPayload() {
    return C.sync.buildPayload(state);
  }
  function applyBackupJson(json, label) {
    const ext = C.sync.extractFromPayload(json);
    applyExtractedData(ext, label);
    toast(`Restored ${state.transactions.length} records, ${state.accounts.length} accounts & ${state.splitGroups.length} split groups!`);
  }

  // ===== Period & Account Helpers =====
  function getPeriodRange() {
    const d = new Date((state.period.anchor || new Date().toISOString().slice(0, 10)) + "T00:00:00");
    if (state.period.mode === "all") return { start: 0, end: Infinity, label: "All Time" };
    if (state.period.mode === "year") {
      return { start: new Date(d.getFullYear(), 0, 1).getTime(), end: new Date(d.getFullYear() + 1, 0, 1).getTime(), label: String(d.getFullYear()) };
    }
    if (state.period.mode === "quarter") {
      const q = Math.floor(d.getMonth() / 3);
      return { start: new Date(d.getFullYear(), q * 3, 1).getTime(), end: new Date(d.getFullYear(), q * 3 + 3, 1).getTime(), label: `Q${q + 1} ${d.getFullYear()}` };
    }
    return {
      start: new Date(d.getFullYear(), d.getMonth(), 1).getTime(),
      end: new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime(),
      label: d.toLocaleDateString([], { month: "long", year: "numeric" })
    };
  }
  function shiftPeriod(delta) {
    const d = new Date((state.period.anchor || new Date().toISOString().slice(0, 10)) + "T00:00:00");
    if (state.period.mode === "year") d.setFullYear(d.getFullYear() + delta);
    else if (state.period.mode === "quarter") d.setMonth(d.getMonth() + delta * 3);
    else d.setMonth(d.getMonth() + delta);
    state.period.anchor = d.toISOString().slice(0, 10);
    saveState(); renderMain();
  }
  function getBalances() {
    const bals = new Map(state.accounts.map(a => [a.id, Number(a.initialBalance) || 0]));
    state.transactions.forEach(t => {
      const amt = Number(t.amount) || 0;
      if (t.type === "INCOME") bals.set(t.accountId, (bals.get(t.accountId) || 0) + amt);
      else if (t.type === "EXPENSE") bals.set(t.accountId, (bals.get(t.accountId) || 0) - amt);
      else if (t.type === "TRANSFER") {
        bals.set(t.accountId, (bals.get(t.accountId) || 0) - amt);
        if (t.toAccountId) bals.set(t.toAccountId, (bals.get(t.toAccountId) || 0) + amt);
      }
    });
    return bals;
  }
  function typeLabel(key) {
    const b = BUILTIN_TYPES.find(x => x.key === key);
    return b ? b.label : key;
  }

  // ===== Modals =====
  function openModal(html) { $("modalBox").innerHTML = html; $("modalBg").classList.add("open"); }
  function closeModal() { $("modalBg").classList.remove("open"); }
  $("modalBg").onclick = e => { if (e.target === $("modalBg")) closeModal(); };

  function renderIconPickerHtml(selectedIcon, selectedColor) {
    return `
      <div class="field"><label>Color</label>
        <div class="swatch-row">${I.colorSwatches.map(c => `<button type="button" class="swatch-btn ${c.toLowerCase() === (selectedColor || "").toLowerCase() ? "active" : ""}" data-color="${c}" style="background:${c}"></button>`).join("")}</div>
      </div>
      <div class="field"><label>Icon (${I.pickerKeys.length} free icons)</label>
        <div class="icon-grid">${I.pickerKeys.map(k => `<button type="button" class="icon-pick ${k === selectedIcon ? "active" : ""}" data-icon="${k}" title="${k}">${I.svg(k, 19)}</button>`).join("")}</div>
      </div>`;
  }
  function bindIconColorPicker(onPick) {
    $("modalBox").querySelectorAll("[data-color]").forEach(b => b.onclick = () => {
      $("modalBox").querySelectorAll("[data-color]").forEach(x => x.classList.remove("active"));
      b.classList.add("active"); onPick("color", b.dataset.color);
    });
    $("modalBox").querySelectorAll("[data-icon]").forEach(b => b.onclick = () => {
      $("modalBox").querySelectorAll("[data-icon]").forEach(x => x.classList.remove("active"));
      b.classList.add("active"); onPick("icon", b.dataset.icon);
    });
  }

  // ===== Modal: Add/Edit Transaction (with inline math calculator) =====
  function openTxModal(existing, prefill) {
    const isEdit = !!existing;
    let type = (existing || prefill)?.type || "EXPENSE";
    const d = (existing || prefill)?.dateMillis ? new Date((existing || prefill).dateMillis) : new Date();
    const pad = n => String(n).padStart(2, "0");
    const dtVal = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const accOpts = state.accounts.map(a => `<option value="${a.id}">${esc(a.name)}</option>`).join("");
    openModal(`
      <h2>${I.svg(isEdit ? "edit" : "plus", 20)} ${isEdit ? "Edit Entry" : "New Entry"}</h2>
      <div class="type-toggle">
        <button type="button" data-t="EXPENSE">Expense</button>
        <button type="button" data-t="INCOME">Income</button>
        <button type="button" data-t="TRANSFER">Transfer</button>
      </div>
      <div class="field">
        <label>Amount (supports math like 120+45*2)</label>
        <div style="display:flex;gap:6px">
          <input class="input grow" id="txAmt" type="text" placeholder="0.00" value="${existing ? existing.amount : (prefill?.amount || "")}" required />
          <button class="btn btn-outline btn-sm" id="txCalcBtn" type="button" title="Evaluate">${I.svg("calculate", 16)} =</button>
        </div>
      </div>
      <div class="row2">
        <div class="field"><label>Account</label><select class="select" id="txAcc">${accOpts}</select></div>
        <div class="field" id="txToWrap"><label>To Account</label><select class="select" id="txToAcc">${accOpts}</select></div>
        <div class="field" id="txCatWrap"><label>Category</label><select class="select" id="txCat"></select></div>
      </div>
      <div class="row2">
        <div class="field"><label>Date &amp; Time</label><input class="input" id="txDate" type="datetime-local" value="${dtVal}" /></div>
        <div class="field"><label>Repeat</label>
          <select class="select" id="txRep">
            <option value="">None</option><option value="DAILY">Daily</option>
            <option value="WEEKLY">Weekly</option><option value="MONTHLY">Monthly</option><option value="YEARLY">Yearly</option>
          </select>
        </div>
      </div>
      <div class="field"><label>Note</label><input class="input" id="txNote" placeholder="e.g. Swiggy, Rent, Salary…" value="${esc(existing?.note || prefill?.note || "")}" /></div>
      <div class="modal-actions">
        ${isEdit ? `<button class="btn btn-danger" id="txDel" type="button" style="margin-right:auto">${I.svg("trash", 15)} Delete</button>` : ""}
        ${isEdit ? `<button class="btn btn-outline btn-sm" id="txDup" type="button">Duplicate</button>` : ""}
        <button class="btn btn-outline" id="txCancel" type="button">Cancel</button>
        <button class="btn btn-primary" id="txSave" type="button">${I.svg("check", 15)} Save</button>
      </div>
    `);
    const updateType = () => {
      $("modalBox").querySelectorAll("[data-t]").forEach(b => b.className = b.dataset.t === type ? `sel-${type}` : "");
      $("txToWrap").style.display = type === "TRANSFER" ? "flex" : "none";
      $("txCatWrap").style.display = type === "TRANSFER" ? "none" : "flex";
      const cats = state.categories.filter(c => c.type === type);
      const byId = new Map(cats.map(c => [c.id, c]));
      $("txCat").innerHTML = `<option value="">Uncategorized</option>` + cats.map(c => {
        const p = c.parentCategoryId ? byId.get(c.parentCategoryId) : null;
        return `<option value="${c.id}">${esc(p ? `${p.name} / ${c.name}` : c.name)}</option>`;
      }).join("");
      if (existing?.categoryId) $("txCat").value = String(existing.categoryId);
    };
    $("modalBox").querySelectorAll("[data-t]").forEach(b => b.onclick = () => { type = b.dataset.t; updateType(); });
    if (existing?.accountId) $("txAcc").value = String(existing.accountId);
    if (existing?.toAccountId) $("txToAcc").value = String(existing.toAccountId);
    if (existing?.repeatFrequency) $("txRep").value = existing.repeatFrequency;
    updateType();
    const evalAmt = () => {
      const expr = $("txAmt").value.replace(/[^0-9+\-*/().]/g, "");
      if (!expr) return NaN;
      try { const v = Function(`"use strict";return (${expr})`)(); return Number.isFinite(v) ? Math.round(v * 100) / 100 : NaN; } catch (_) { return NaN; }
    };
    $("txCalcBtn").onclick = () => { const v = evalAmt(); if (Number.isFinite(v) && v > 0) $("txAmt").value = String(v); else toast("Invalid math expression"); };
    $("txCancel").onclick = closeModal;
    if (isEdit) {
      $("txDel").onclick = async () => {
        const copy = Object.assign({}, existing);
        state.transactions = state.transactions.filter(t => t.id !== existing.id);
        logChange("DELETE_TX", `Deleted ${copy.type.toLowerCase()} ${fmtMoney(copy.amount)} • ${copy.note || "Entry"}`, "transaction", copy);
        saveState(); closeModal(); renderMain();
        try { await sendPhoneCmd({ id: C.crypto.randHex(6), from: "web", cmd: "DELETE_TX", sessionId: state.sessionId, txId: existing.id }); } catch (_) {}
        toast("Record deleted");
      };
      $("txDup").onclick = () => {
        const dup = Object.assign({}, existing, { id: uid(), createdAtMillis: Date.now() });
        state.transactions.unshift(dup);
        logChange("ADD_TX", `Duplicated ${fmtMoney(dup.amount)} • ${dup.note || "Entry"}`, "transaction", dup);
        saveState(); closeModal(); renderMain(); toast("Record duplicated");
      };
    }
    $("txSave").onclick = async () => {
      const amount = evalAmt();
      const accountId = Number($("txAcc").value);
      if (!Number.isFinite(amount) || amount <= 0 || !accountId) { toast("Enter a valid amount & account"); return; }
      const tx = {
        id: isEdit ? existing.id : uid(),
        type, amount, accountId,
        toAccountId: type === "TRANSFER" ? (Number($("txToAcc").value) || null) : null,
        categoryId: type !== "TRANSFER" ? (Number($("txCat").value) || null) : null,
        note: $("txNote").value.trim(),
        dateMillis: new Date($("txDate").value).getTime() || Date.now(),
        repeatFrequency: $("txRep").value || "",
        smsRefId: prefill?.smsRefId || existing?.smsRefId || ""
      };
      if (isEdit) {
        const prev = Object.assign({}, existing);
        const idx = state.transactions.findIndex(t => t.id === existing.id);
        if (idx >= 0) state.transactions[idx] = tx;
        logChange("UPDATE_TX", `Edited ${type.toLowerCase()} ${fmtMoney(amount)} • ${tx.note || "Entry"}`, "transaction", prev);
      } else {
        state.transactions.unshift(tx);
        logChange("ADD_TX", `Added ${type.toLowerCase()} ${fmtMoney(amount)} • ${tx.note || "Entry"}`, "transaction", tx);
      }
      state.transactions.sort((a, b) => (b.dateMillis || 0) - (a.dateMillis || 0));
      saveState(); closeModal(); renderMain();
      try {
        await sendPhoneCmd({ id: C.crypto.randHex(6), from: "web", cmd: "UPSERT_TX", sessionId: state.sessionId, tx: Object.assign({}, tx, { id: isEdit ? tx.id : 0 }) });
        toast(isQrLinked() ? "Saved & synced to phone!" : "Saved locally");
      } catch (e) { toast("Saved locally (phone relay offline)"); }
    };
  }

  // ===== Modal: Add/Edit Account (unified Under Type / Parent Group with Categories!) =====
  function openAccountModal(existing, presetType) {
    const isEdit = !!existing;
    let icon = existing?.iconName || "bank";
    let color = existing?.colorHex || "#476A8A";
    const catsById = new Map(state.categories.map(c => [c.id, c]));
    const typeKeys = [...BUILTIN_TYPES.map(t => t.key), ...(state.prefs.customTypes || [])];
    const typeSet = new Set(typeKeys.map(k => k.toLowerCase()));
    const catOpts = state.categories.filter(c => c.name && !typeSet.has(c.name.toLowerCase()));
    const curType = existing?.type || presetType || "BANK";
    const selectOpts = [
      `<optgroup label="Account Types">${typeKeys.map(k => `<option value="${esc(k)}" ${k.toLowerCase() === curType.toLowerCase() ? "selected" : ""}>${esc(typeLabel(k))}</option>`).join("")}</optgroup>`,
      catOpts.length ? `<optgroup label="Categories">${catOpts.map(c => {
        const p = c.parentCategoryId ? catsById.get(c.parentCategoryId) : null;
        const lbl = p ? `${p.name} / ${c.name}` : c.name;
        return `<option value="${esc(c.name)}" ${c.name.toLowerCase() === curType.toLowerCase() ? "selected" : ""}>${esc(lbl)} (${c.type})</option>`;
      }).join("")}</optgroup>` : "",
      `<option value="__NEW__">+ Create New Type / Group…</option>`
    ].join("");
    openModal(`
      <h2>${I.svg(isEdit ? "edit" : "plus", 20)} ${isEdit ? "Edit Account" : "New Account"}</h2>
      <div class="field"><label>Account Name</label><input class="input" id="acName" placeholder="e.g. HDFC Bank, SBI Card, Home Loan" value="${esc(existing?.name || "")}" /></div>
      <div class="row2">
        <div class="field"><label>Initial Balance</label><input class="input" id="acBal" type="number" step="0.01" value="${existing ? existing.initialBalance : 0}" /></div>
        <div class="field"><label>Under Type / Parent Group</label><select class="select" id="acType">${selectOpts}</select></div>
      </div>
      <div class="field" id="acNewTypeWrap" style="display:none"><label>New Type / Group Name</label><input class="input" id="acNewType" placeholder="e.g. Investments, FD / RD" /></div>
      <details style="background:var(--surface-alt);border-radius:11px;padding:10px;border:1px solid var(--border)">
        <summary style="cursor:pointer;font-weight:700;font-size:.84rem">Account Details (Optional — No., IFSC, Due Date)</summary>
        <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px">
          <div class="row2">
            <div class="field"><label>Account / Card No.</label><input class="input" id="acNum" value="${esc(existing?.accountNumber || "")}" /></div>
            <div class="field"><label>IFSC / Code</label><input class="input" id="acIfsc" value="${esc(existing?.ifscCode || "")}" /></div>
          </div>
          <div class="row2">
            <div class="field"><label>Branch / Issuer</label><input class="input" id="acBranch" value="${esc(existing?.branchOrIssuer || "")}" /></div>
            <div class="field"><label>Holder Name</label><input class="input" id="acHolder" value="${esc(existing?.holderName || "")}" /></div>
          </div>
          <div class="row2">
            <div class="field"><label>Limit / Loan Amt</label><input class="input" id="acLimit" value="${esc(existing?.creditLimitOrLoanAmount || "")}" /></div>
            <div class="field"><label>Due / EMI Date</label><input class="input" id="acDue" value="${esc(existing?.dueOrEmiDate || "")}" /></div>
          </div>
          <div class="field"><label>UPI ID / Notes</label><input class="input" id="acNotes" value="${esc(existing?.upiOrNotes || "")}" /></div>
        </div>
      </details>
      ${renderIconPickerHtml(icon, color)}
      <div class="modal-actions">
        ${isEdit && state.accounts.length > 1 ? `<button class="btn btn-danger" id="acDel" type="button" style="margin-right:auto">${I.svg("trash", 15)} Delete</button>` : ""}
        <button class="btn btn-outline" id="acCancel" type="button">Cancel</button>
        <button class="btn btn-primary" id="acSave" type="button">Save Account</button>
      </div>
    `);
    bindIconColorPicker((k, v) => { if (k === "icon") icon = v; else color = v; });
    $("acType").onchange = () => {
      const val = $("acType").value;
      $("acNewTypeWrap").style.display = val === "__NEW__" ? "flex" : "none";
      const matchCat = state.categories.find(c => c.name.toLowerCase() === val.toLowerCase());
      if (!isEdit && matchCat) { icon = matchCat.iconName; color = matchCat.colorHex; }
    };
    $("acCancel").onclick = closeModal;
    if (isEdit && state.accounts.length > 1) {
      $("acDel").onclick = () => {
        state.accounts = state.accounts.filter(a => a.id !== existing.id);
        logChange("DELETE_ACCOUNT", `Deleted account ${existing.name}`, "account");
        saveState(); closeModal(); renderMain(); toast("Account deleted");
      };
    }
    $("acSave").onclick = () => {
      const name = $("acName").value.trim(); if (!name) { toast("Enter an account name"); return; }
      let t = $("acType").value;
      if (t === "__NEW__") {
        t = $("acNewType").value.trim(); if (!t) { toast("Enter a type name"); return; }
        if (!state.prefs.customTypes.includes(t)) state.prefs.customTypes.push(t);
      }
      const acc = {
        id: isEdit ? existing.id : uid(),
        name, type: t,
        initialBalance: parseFloat($("acBal").value) || 0,
        iconName: icon, colorHex: color,
        accountNumber: $("acNum").value.trim(), ifscCode: $("acIfsc").value.trim().toUpperCase(),
        branchOrIssuer: $("acBranch").value.trim(), holderName: $("acHolder").value.trim(),
        creditLimitOrLoanAmount: $("acLimit").value.trim(), dueOrEmiDate: $("acDue").value.trim(),
        upiOrNotes: $("acNotes").value.trim()
      };
      if (isEdit) {
        const idx = state.accounts.findIndex(a => a.id === existing.id);
        if (idx >= 0) state.accounts[idx] = acc;
      } else state.accounts.push(acc);
      logChange("SAVE_ACCOUNT", `${isEdit ? "Updated" : "Created"} account ${name} (${typeLabel(t)})`, "account");
      saveState(); closeModal(); renderMain(); toast(isEdit ? "Account updated" : "Account created");
    };
  }

  // ===== Modal: Add/Edit Category =====
  function openCategoryModal(existing, defaultType, defaultParentId) {
    const isEdit = !!existing;
    let type = existing?.type || defaultType || "EXPENSE";
    let icon = existing?.iconName || "category";
    let color = existing?.colorHex || "#556B2F";
    openModal(`
      <h2>${I.svg(isEdit ? "edit" : "plus", 20)} ${isEdit ? "Edit Category" : "New Category"}</h2>
      ${isEdit ? "" : `<div class="type-toggle"><button type="button" data-ct="EXPENSE">Expense</button><button type="button" data-ct="INCOME">Income</button></div>`}
      <div class="field"><label>Category / Group Name</label><input class="input" id="catName" placeholder="e.g. Dining Out, Dividends" value="${esc(existing?.name || "")}" /></div>
      <div class="field"><label>Parent Group (Optional)</label><select class="select" id="catParent"></select></div>
      ${renderIconPickerHtml(icon, color)}
      <div class="modal-actions">
        ${isEdit ? `<button class="btn btn-danger" id="catDel" type="button" style="margin-right:auto">${I.svg("trash", 15)} Delete</button>` : ""}
        <button class="btn btn-outline" id="catCancel" type="button">Cancel</button>
        <button class="btn btn-primary" id="catSave" type="button">Save Category</button>
      </div>
    `);
    const fillParents = () => {
      const parents = state.categories.filter(c => c.type === type && !c.parentCategoryId && c.id !== existing?.id);
      $("catParent").innerHTML = `<option value="">Top-level Parent Group</option>` + parents.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join("");
      const initP = existing ? existing.parentCategoryId : defaultParentId;
      if (initP) $("catParent").value = String(initP);
    };
    const paintT = () => $("modalBox").querySelectorAll("[data-ct]").forEach(b => b.className = b.dataset.ct === type ? `sel-${type}` : "");
    $("modalBox").querySelectorAll("[data-ct]").forEach(b => b.onclick = () => { type = b.dataset.ct; paintT(); fillParents(); });
    paintT(); fillParents();
    bindIconColorPicker((k, v) => { if (k === "icon") icon = v; else color = v; });
    $("catCancel").onclick = closeModal;
    if (isEdit) {
      $("catDel").onclick = () => {
        state.categories = state.categories.filter(c => c.id !== existing.id);
        logChange("DELETE_CATEGORY", `Deleted category ${existing.name}`, "category");
        saveState(); closeModal(); renderMain(); toast("Category deleted");
      };
    }
    $("catSave").onclick = () => {
      const name = $("catName").value.trim(); if (!name) { toast("Enter a category name"); return; }
      const cat = { id: isEdit ? existing.id : uid(), name, type, iconName: icon, colorHex: color, parentCategoryId: Number($("catParent").value) || null };
      if (isEdit) {
        const idx = state.categories.findIndex(c => c.id === existing.id);
        if (idx >= 0) state.categories[idx] = cat;
      } else state.categories.push(cat);
      logChange("SAVE_CATEGORY", `${isEdit ? "Updated" : "Added"} category ${name}`, "category");
      saveState(); closeModal(); renderMain(); toast(isEdit ? "Category updated" : "Category added");
    };
  }

  // ===== Layout & Navigation =====
  const NAV = [
    { id: "records", label: "Records", icon: "receipt" },
    { id: "analysis", label: "Analysis", icon: "chart" },
    { id: "goals", label: "Goals", icon: "target" },
    { id: "accounts", label: "Accounts", icon: "wallet" },
    { id: "categories", label: "Categories", icon: "category" },
    { id: "split", label: "Split", icon: "groups" },
    { id: "settings", label: "Settings", icon: "settings" }
  ];

  function render() {
    applyTheme();
    $("brandIcon").innerHTML = I.svg("rupee", 18);
    $("e2eBadge").innerHTML = `${I.svg("lock", 14)} End-to-end encrypted (AES-256-GCM) • Zero server database`;
    $("loginGoogleBtn").innerHTML = `${I.googleSvg} Continue with Google`;

    // Top actions
    const gAvatar = state.google?.picture ? `<img class="avatar-sm" src="${esc(state.google.picture)}" alt="" />` : I.svg("user", 15);
    $("topActions").innerHTML = `
      ${state.started ? `<button class="pill-btn" id="topGoogleBtn" type="button">${state.google?.email ? gAvatar + " " + esc((state.google.name || state.google.email).split(" ")[0]) : I.googleSvg + " Google"}</button>` : ""}
      <button class="pill-btn" id="themeBtn" type="button">${I.svg("moon", 14)} ${state.prefs.theme === "dark" ? "Light" : "Dark"}</button>
      <a class="pill-btn" href="../">${I.svg("download", 14)} APK</a>
      ${state.started ? `<button class="pill-btn" id="logoutTopBtn" type="button">${I.svg("logout", 14)} Out</button>` : ""}
    `;
    $("themeBtn").onclick = () => { state.prefs.theme = state.prefs.theme === "dark" ? "light" : "dark"; saveState(); render(); };
    if ($("topGoogleBtn")) $("topGoogleBtn").onclick = () => { activeTab = "settings"; settingsPage = "profile"; render(); };
    if ($("logoutTopBtn")) $("logoutTopBtn").onclick = async () => {
      try { await sendPhoneCmd({ id: C.crypto.randHex(6), from: "web", cmd: "LOGOUT", sessionId: state.sessionId }); } catch (_) {}
      resetToLogin(); toast("Logged out");
    };

    if (!state.started) {
      $("loginView").style.display = "block";
      $("appShell").style.display = "none";
      $("bottomNav").style.display = "none";
      try { $("qrBox").innerHTML = window.MyMoneyQR.renderSvg(pairCode(), { margin: 3, fg: "#1E2414", bg: "#FFFFFF" }); }
      catch (e) { $("qrBox").textContent = "QR Error: " + e.message; }
      return;
    }

    $("loginView").style.display = "none";
    $("appShell").style.display = "flex";
    $("bottomNav").style.display = "";

    const dups = C.reconcile.findDuplicatePairs(state.transactions, new Set(state.ignoredDuplicates));
    $("sidebar").innerHTML = NAV.map(n => `
      <button class="nav-item ${activeTab === n.id ? "active" : ""}" data-nav="${n.id}" type="button">
        ${I.svg(n.icon, 18)} <span>${n.label}</span>
        ${n.id === "records" && dups.length ? `<span class="nav-badge">${dups.length}</span>` : ""}
      </button>`).join("");
    $("bottomNav").innerHTML = NAV.filter(n => n.id !== "categories").slice(0, 6).map(n => `
      <button class="bnav-btn ${activeTab === n.id ? "active" : ""}" data-nav="${n.id}" type="button">
        ${I.svg(n.icon, 18)}<span>${n.label}</span>
      </button>`).join("");
    document.querySelectorAll("[data-nav]").forEach(b => b.onclick = () => {
      activeTab = b.dataset.nav;
      if (activeTab === "settings") settingsPage = "home";
      render();
    });

    renderMain();
  }

  function renderMain() {
    const el = $("mainContent");
    if (activeTab === "records") renderRecords(el);
    else if (activeTab === "analysis") renderAnalysis(el);
    else if (activeTab === "goals") renderGoals(el);
    else if (activeTab === "accounts") renderAccounts(el);
    else if (activeTab === "categories") renderCategories(el);
    else if (activeTab === "split") renderSplit(el);
    else if (activeTab === "settings") renderSettings(el);
  }

  // ===== TAB 1: Records =====
  function renderRecords(el) {
    const accMap = new Map(state.accounts.map(a => [a.id, a]));
    const catMap = new Map(state.categories.map(c => [c.id, c]));
    const pr = getPeriodRange();
    const inPeriod = state.transactions.filter(t => {
      const ms = t.dateMillis || 0;
      return ms >= pr.start && ms < pr.end;
    });
    const visible = inPeriod.filter(t => {
      if (txAccFilter && String(t.accountId) !== txAccFilter && String(t.toAccountId) !== txAccFilter) return false;
      if (txTypeFilter !== "ALL" && t.type !== txTypeFilter) return false;
      if (txSearch.trim()) {
        const q = txSearch.toLowerCase();
        const hay = `${t.note || ""} ${accMap.get(t.accountId)?.name || ""} ${catMap.get(t.categoryId)?.name || ""} ${t.type}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    let inc = 0, exp = 0;
    visible.forEach(t => { if (t.type === "INCOME") inc += Number(t.amount) || 0; if (t.type === "EXPENSE") exp += Number(t.amount) || 0; });
    const dups = C.reconcile.findDuplicatePairs(state.transactions, new Set(state.ignoredDuplicates));

    el.innerHTML = `
      <div class="page-head">
        <h1 class="page-title">${I.svg("receipt", 22)} Records</h1>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <div class="sync-pill" id="syncPillEl"><span class="dot ok"></span><span>Sync</span></div>
          ${(isQrLinked() || isGoogleLinked()) ? `<button class="btn btn-outline btn-sm" id="recSyncBtn" type="button">${I.svg("refresh", 14)} ${hasGoogleToken() ? "Sync Drive" : (isGoogleLinked() ? "Reconnect" : "Sync")}</button>` : ""}
          <button class="btn btn-primary btn-sm" id="recAddBtn" type="button">${I.svg("plus", 15)} New Entry</button>
        </div>
      </div>

      ${isGoogleLinked() && !hasGoogleToken() ? `<div class="banner"><span>${I.googleSvg} Google session expired (${esc(state.google.email)}) — reconnect to resume auto-sync.</span><button class="btn btn-primary btn-sm" id="reconnGoogleBtn" type="button">Reconnect</button></div>` : ""}
      ${dups.length ? `<div class="banner"><span>${I.svg("alert", 17)} ${dups.length} possible duplicate transaction${dups.length > 1 ? "s" : ""} found</span><button class="btn btn-outline btn-sm" id="openRecBtn" type="button">${I.svg("link", 14)} Connect / Reconcile</button></div>` : ""}

      <div class="period-bar">
        <div style="display:flex;align-items:center;gap:4px">
          <button class="icon-btn" id="pPrev" type="button">${I.svg("chevron_left", 18)}</button>
          <strong style="min-width:118px;text-align:center;font-size:.9rem">${esc(pr.label)}</strong>
          <button class="icon-btn" id="pNext" type="button">${I.svg("chevron_right", 18)}</button>
        </div>
        <div class="seg">
          ${["month","quarter","year","all"].map(m => `<button type="button" class="${state.period.mode === m ? "active" : ""}" data-pm="${m}">${m[0].toUpperCase() + m.slice(1)}</button>`).join("")}
        </div>
      </div>

      <div class="kpi-grid">
        <div class="kpi"><div class="kpi-icon" style="background:var(--income-soft);color:var(--income)">${I.svg("trending_up", 20)}</div><div><div class="kpi-label">Income</div><div class="kpi-val inc">${esc(fmtMoney(inc))}</div></div></div>
        <div class="kpi"><div class="kpi-icon" style="background:var(--expense-soft);color:var(--expense)">${I.svg("trending_down", 20)}</div><div><div class="kpi-label">Expense</div><div class="kpi-val exp">${esc(fmtMoney(exp))}</div></div></div>
        <div class="kpi"><div class="kpi-icon" style="background:var(--primary-soft);color:var(--primary)">${I.svg("wallet", 20)}</div><div><div class="kpi-label">Net Balance</div><div class="kpi-val ${inc - exp >= 0 ? "inc" : "exp"}">${esc(fmtMoney(inc - exp))}</div></div></div>
      </div>

      <div class="toolbar">
        <input class="input grow" id="txSearchIn" type="search" placeholder="Search notes, accounts, categories…" value="${esc(txSearch)}" />
        <select class="select" id="txAccSel"><option value="">All Accounts</option>${state.accounts.map(a => `<option value="${a.id}" ${String(a.id) === txAccFilter ? "selected" : ""}>${esc(a.name)}</option>`).join("")}</select>
        <select class="select" id="txTypeSel">${["ALL","EXPENSE","INCOME","TRANSFER"].map(t => `<option value="${t}" ${t === txTypeFilter ? "selected" : ""}>${t === "ALL" ? "All Types" : t}</option>`).join("")}</select>
      </div>

      <div class="card">
        ${visible.length ? visible.map(t => {
          const cat = catMap.get(t.categoryId), acc = accMap.get(t.accountId), toAcc = accMap.get(t.toAccountId);
          const isInc = t.type === "INCOME", isTrf = t.type === "TRANSFER";
          const cls = isInc ? "inc" : isTrf ? "trf" : "exp";
          const clr = cat?.colorHex || (isInc ? "#2E7D4F" : isTrf ? "#3F6EA8" : "#C44D3D");
          const title = (t.note && t.note.trim()) ? t.note : (isTrf ? `${acc?.name || "Acc"} → ${toAcc?.name || "Acc"}` : (cat?.name || t.type));
          return `<div class="list-row" data-tx="${t.id}">
            <div class="badge-icon" style="background:${clr}20;color:${clr}">${I.svg(isTrf ? "transfer" : (cat?.iconName || "category"), 18)}</div>
            <div class="row-meta">
              <div class="row-title">${esc(title)} ${t.repeatFrequency ? `<span class="chip">${I.svg("refresh", 10)} ${t.repeatFrequency}</span>` : ""}</div>
              <div class="row-sub">${esc(acc?.name || "Account")}${cat ? " • " + esc(cat.name) : ""} • ${esc(fmtWhen(t.dateMillis))}</div>
            </div>
            <div class="row-amt ${cls}">${isInc ? "+" : isTrf ? "⇄ " : "-"}${esc(fmtMoney(t.amount))}</div>
          </div>`;
        }).join("") : `<div class="empty">No entries in ${esc(pr.label)}. Click <strong>+ New Entry</strong> to add one.</div>`}
      </div>
    `;
    $("recAddBtn").onclick = () => openTxModal(null);
    updateSyncPill();
    if ($("reconnGoogleBtn")) $("reconnGoogleBtn").onclick = () => launchGoogleOAuth({ prompt: "" });
    if ($("recSyncBtn")) $("recSyncBtn").onclick = async () => {
      if (isGoogleLinked() && !hasGoogleToken()) { launchGoogleOAuth({ prompt: "" }); return; }
      if (isGoogleLinked()) { await syncNowWithDrive({ silent: false }); return; }
      try { await sendPhoneCmd({ id: C.crypto.randHex(6), from: "web", cmd: "SYNC_REQ", sessionId: state.sessionId }); toast("Sync requested from phone"); setTimeout(pollOnce, 2200); }
      catch (e) { toast("Sync failed: " + e.message); }
    };
    if ($("openRecBtn")) $("openRecBtn").onclick = () => openReconcileModal(dups);
    $("pPrev").onclick = () => shiftPeriod(-1);
    $("pNext").onclick = () => shiftPeriod(1);
    el.querySelectorAll("[data-pm]").forEach(b => b.onclick = () => { state.period.mode = b.dataset.pm; saveState(); renderMain(); });
    $("txSearchIn").oninput = e => { txSearch = e.target.value; renderRecords(el); $("txSearchIn").focus(); };
    $("txAccSel").onchange = e => { txAccFilter = e.target.value; renderRecords(el); };
    $("txTypeSel").onchange = e => { txTypeFilter = e.target.value; renderRecords(el); };
    el.querySelectorAll("[data-tx]").forEach(row => row.onclick = () => {
      const tx = state.transactions.find(x => String(x.id) === row.dataset.tx);
      if (tx) openTxModal(tx);
    });
  }

  function openReconcileModal(dups) {
    openModal(`
      <h2>${I.svg("link", 20)} Connect / Reconcile Duplicates</h2>
      <div style="display:flex;flex-direction:column;gap:8px">
        ${dups.slice(0, 10).map((p, idx) => `
          <div class="card card-pad" style="font-size:.82rem">
            <strong>${esc(fmtMoney(p.a.amount))} • ${esc(p.a.type)}</strong>
            <div style="color:var(--muted);margin:4px 0">1) ${esc(p.a.note || "Entry")} (${esc(fmtWhen(p.a.dateMillis))})<br/>2) ${esc(p.b.note || "Entry")} (${esc(fmtWhen(p.b.dateMillis))})</div>
            <div style="display:flex;gap:6px;margin-top:6px">
              <button class="btn btn-primary btn-sm" data-mrg="${idx}" type="button">Merge into 1</button>
              <button class="btn btn-outline btn-sm" data-ign="${idx}" type="button">Not Duplicate</button>
            </div>
          </div>`).join("")}
      </div>
      <div class="modal-actions"><button class="btn btn-outline" id="rcClose" type="button">Close</button></div>
    `);
    $("rcClose").onclick = closeModal;
    $("modalBox").querySelectorAll("[data-mrg]").forEach(b => b.onclick = () => {
      const pair = dups[Number(b.dataset.mrg)];
      state.transactions = state.transactions.filter(t => t.id !== pair.b.id);
      logChange("RECONCILE_TX", `Merged duplicate ${fmtMoney(pair.b.amount)}`, "transaction", pair.b);
      saveState(); closeModal(); render(); toast("Merged 2 transactions into 1");
    });
    $("modalBox").querySelectorAll("[data-ign]").forEach(b => b.onclick = () => {
      state.ignoredDuplicates.push(dups[Number(b.dataset.ign)].key);
      saveState(); closeModal(); render();
    });
  }

  // ===== TAB 2: Analysis (Pure SVG Donut + 6-Month Bar Chart) =====
  function renderAnalysis(el) {
    const pr = getPeriodRange();
    const catMap = new Map(state.categories.map(c => [c.id, c]));
    const totals = new Map();
    let grand = 0;
    state.transactions.filter(t => t.type === analysisType && (t.dateMillis || 0) >= pr.start && (t.dateMillis || 0) < pr.end).forEach(t => {
      const cid = t.categoryId || 0;
      const amt = Number(t.amount) || 0;
      totals.set(cid, (totals.get(cid) || 0) + amt);
      grand += amt;
    });
    const ranked = Array.from(totals.entries()).map(([cid, amt]) => {
      const cat = catMap.get(cid) || { name: "Uncategorized", iconName: "category", colorHex: "#7A7566" };
      return { cat, amt, pct: grand ? (amt / grand) * 100 : 0 };
    }).sort((a, b) => b.amt - a.amt);

    // Build SVG Donut
    const r = 64, circ = 2 * Math.PI * r;
    let offset = 0;
    const slices = ranked.map(x => {
      const len = grand ? (x.amt / grand) * circ : 0;
      const s = `<circle r="${r}" cx="80" cy="80" fill="none" stroke="${x.cat.colorHex}" stroke-width="22" stroke-dasharray="${len} ${circ - len}" stroke-dashoffset="${-offset}" transform="rotate(-90 80 80)"/>`;
      offset += len; return s;
    }).join("");

    // 6-Month Bar Chart
    const now = new Date();
    const months = [];
    for (let i = 5; i >= 0; i--) {
      const md = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const st = md.getTime(), en = new Date(md.getFullYear(), md.getMonth() + 1, 1).getTime();
      let mi = 0, me = 0;
      state.transactions.forEach(t => {
        if ((t.dateMillis || 0) >= st && (t.dateMillis || 0) < en) {
          if (t.type === "INCOME") mi += Number(t.amount) || 0;
          if (t.type === "EXPENSE") me += Number(t.amount) || 0;
        }
      });
      months.push({ lbl: md.toLocaleDateString([], { month: "short" }), mi, me });
    }
    const maxB = Math.max(1, ...months.flatMap(m => [m.mi, m.me]));

    el.innerHTML = `
      <div class="page-head">
        <h1 class="page-title">${I.svg("chart", 22)} Analysis</h1>
        <div class="seg">
          <button type="button" class="${analysisType === "EXPENSE" ? "active" : ""}" data-at="EXPENSE">Expense</button>
          <button type="button" class="${analysisType === "INCOME" ? "active" : ""}" data-at="INCOME">Income</button>
        </div>
      </div>
      <div class="chart-grid">
        <div class="card card-pad">
          <div style="font-weight:700;margin-bottom:10px">${analysisType === "EXPENSE" ? "Spending" : "Income"} Breakdown (${esc(pr.label)})</div>
          <div class="donut-wrap">
            <svg width="160" height="160" viewBox="0 0 160 160">
              <circle r="${r}" cx="80" cy="80" fill="none" stroke="var(--surface-alt)" stroke-width="22"/>
              ${slices}
              <text x="80" y="76" text-anchor="middle" fill="var(--muted)" font-size="11" font-weight="700">TOTAL</text>
              <text x="80" y="95" text-anchor="middle" fill="var(--text)" font-size="14" font-weight="800">${esc(fmtMoney(grand))}</text>
            </svg>
          </div>
        </div>
        <div class="card card-pad">
          <div style="font-weight:700;margin-bottom:10px">6-Month Cash Flow</div>
          <svg viewBox="0 0 320 155" width="100%" height="155">
            ${months.map((m, i) => {
              const x = 14 + i * 50, ih = (m.mi / maxB) * 112, eh = (m.me / maxB) * 112;
              return `<rect x="${x}" y="${128 - ih}" width="16" height="${ih}" rx="4" fill="var(--income)"/>
                <rect x="${x + 19}" y="${128 - eh}" width="16" height="${eh}" rx="4" fill="var(--expense)"/>
                <text x="${x + 17}" y="146" text-anchor="middle" fill="var(--muted)" font-size="10" font-weight="600">${m.lbl}</text>`;
            }).join("")}
          </svg>
        </div>
      </div>
      <div class="card">
        ${ranked.length ? ranked.map(x => `
          <div class="list-row" style="cursor:default">
            <div class="badge-icon" style="background:${x.cat.colorHex}20;color:${x.cat.colorHex}">${I.svg(x.cat.iconName, 18)}</div>
            <div class="row-meta">
              <div class="row-title">${esc(x.cat.name)}</div>
              <div class="goal-bar" style="height:7px;margin-top:4px"><div class="goal-fill" style="width:${x.pct.toFixed(1)}%;background:${x.cat.colorHex}"></div></div>
            </div>
            <div class="row-amt"><div>${esc(fmtMoney(x.amt))}</div><div class="row-sub">${x.pct.toFixed(1)}%</div></div>
          </div>`).join("") : `<div class="empty">No ${analysisType.toLowerCase()} records in this period.</div>`}
      </div>
    `;
    el.querySelectorAll("[data-at]").forEach(b => b.onclick = () => { analysisType = b.dataset.at; renderAnalysis(el); });
  }

  // ===== TAB 3: Goals / Budgets (Two-Shade Progress Bars) =====
  function renderGoals(el) {
    const ym = ymKey();
    const map = state.budgets[ym] || {};
    const expCats = state.categories.filter(c => c.type === "EXPENSE");
    const pr = getPeriodRange();
    const spentByCat = new Map();
    state.transactions.filter(t => t.type === "EXPENSE" && (t.dateMillis || 0) >= pr.start && (t.dateMillis || 0) < pr.end).forEach(t => {
      if (t.categoryId) spentByCat.set(t.categoryId, (spentByCat.get(t.categoryId) || 0) + (Number(t.amount) || 0));
    });
    const goalIds = Object.keys(map).map(Number).filter(id => map[id] > 0);
    const totalBudget = goalIds.reduce((s, id) => s + (Number(map[id]) || 0), 0);
    const totalSpent = goalIds.reduce((s, id) => s + (spentByCat.get(id) || 0), 0);

    el.innerHTML = `
      <div class="page-head">
        <h1 class="page-title">${I.svg("target", 22)} Goals (${esc(ym)})</h1>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-outline btn-sm" id="gCarryBtn" type="button">Carry Over Prev</button>
          <button class="btn btn-primary btn-sm" id="gAddBtn" type="button">${I.svg("plus", 15)} Set Goal</button>
        </div>
      </div>
      <div class="kpi-grid">
        <div class="kpi"><div class="kpi-icon" style="background:var(--primary-soft);color:var(--primary)">${I.svg("target", 20)}</div><div><div class="kpi-label">Total Goals</div><div class="kpi-val">${esc(fmtMoney(totalBudget))}</div></div></div>
        <div class="kpi"><div class="kpi-icon" style="background:var(--expense-soft);color:var(--expense)">${I.svg("trending_down", 20)}</div><div><div class="kpi-label">Spent</div><div class="kpi-val exp">${esc(fmtMoney(totalSpent))}</div></div></div>
        <div class="kpi"><div class="kpi-icon" style="background:var(--income-soft);color:var(--income)">${I.svg("paid", 20)}</div><div><div class="kpi-label">Remaining</div><div class="kpi-val ${totalBudget - totalSpent >= 0 ? "inc" : "exp"}">${esc(fmtMoney(totalBudget - totalSpent))}</div></div></div>
      </div>
      ${goalIds.length ? goalIds.map(id => {
        const cat = state.categories.find(c => c.id === id); if (!cat) return "";
        const lim = Number(map[id]) || 0, sp = spentByCat.get(id) || 0, pct = lim ? Math.min(100, (sp / lim) * 100) : 0;
        const barClr = sp > lim ? "var(--expense)" : cat.colorHex;
        return `<div class="goal-card">
          <div style="display:flex;align-items:center;gap:10px">
            <div class="badge-icon" style="background:${cat.colorHex}20;color:${cat.colorHex}">${I.svg(cat.iconName, 18)}</div>
            <div class="row-meta"><div class="row-title">${esc(cat.name)}</div><div class="row-sub">${esc(fmtMoney(sp))} spent of ${esc(fmtMoney(lim))} • ${Math.round(pct)}%</div></div>
            <button class="icon-btn" data-gedit="${id}" type="button">${I.svg("edit", 16)}</button>
          </div>
          <div class="goal-bar" style="background:${barClr}28"><div class="goal-fill" style="width:${pct}%;background:${barClr}"></div></div>
        </div>`;
      }).join("") : `<div class="card"><div class="empty">No goals set for ${esc(ym)} yet. Click <strong>+ Set Goal</strong> to start tracking.</div></div>`}
    `;
    const openGoal = preId => {
      openModal(`
        <h2>${I.svg("target", 20)} Set Monthly Goal (${esc(ym)})</h2>
        <div class="field"><label>Expense Category</label><select class="select" id="glCat">${expCats.map(c => `<option value="${c.id}" ${c.id === preId ? "selected" : ""}>${esc(c.name)}</option>`).join("")}</select></div>
        <div class="field"><label>Monthly Limit</label><input class="input" id="glAmt" type="number" step="0.01" min="0" value="${preId && map[preId] ? map[preId] : ""}" placeholder="e.g. 5000" /></div>
        <div class="modal-actions">
          ${preId && map[preId] ? `<button class="btn btn-danger" id="glDel" type="button" style="margin-right:auto">Remove</button>` : ""}
          <button class="btn btn-outline" id="glCancel" type="button">Cancel</button>
          <button class="btn btn-primary" id="glSave" type="button">Save Goal</button>
        </div>
      `);
      $("glCancel").onclick = closeModal;
      if ($("glDel")) $("glDel").onclick = () => { delete state.budgets[ym][preId]; saveState(); closeModal(); renderMain(); };
      $("glSave").onclick = () => {
        const cid = Number($("glCat").value), val = parseFloat($("glAmt").value) || 0;
        if (!state.budgets[ym]) state.budgets[ym] = {};
        if (val > 0) state.budgets[ym][cid] = val; else delete state.budgets[ym][cid];
        logChange("SAVE_BUDGET", `Set goal ${fmtMoney(val)} for ${state.categories.find(c => c.id === cid)?.name || "Category"}`, "budget");
        saveState(); closeModal(); renderMain(); toast("Goal saved");
      };
    };
    $("gAddBtn").onclick = () => openGoal(null);
    $("gCarryBtn").onclick = () => {
      const d = new Date(ym + "-01T00:00:00"); d.setMonth(d.getMonth() - 1);
      const prev = state.budgets[d.toISOString().slice(0, 7)];
      if (!prev || !Object.keys(prev).length) { toast("No goals in previous month"); return; }
      state.budgets[ym] = Object.assign({}, prev, state.budgets[ym] || {});
      saveState(); renderMain(); toast("Carried over previous month goals");
    };
    el.querySelectorAll("[data-gedit]").forEach(b => b.onclick = () => openGoal(Number(b.dataset.gedit)));
  }

  // ===== TAB 4: Accounts (Grouped by Type / Category!) =====
  function renderAccounts(el) {
    const bals = getBalances();
    const groups = new Map();
    state.accounts.forEach(a => {
      const k = a.type || "BANK";
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(a);
    });
    const total = Array.from(bals.values()).reduce((s, v) => s + v, 0);
    el.innerHTML = `
      <div class="page-head">
        <h1 class="page-title">${I.svg("wallet", 22)} Accounts</h1>
        <button class="btn btn-primary btn-sm" id="accAddBtn" type="button">${I.svg("plus", 15)} Add Account</button>
      </div>
      <div class="kpi" style="margin-bottom:14px">
        <div class="kpi-icon" style="background:var(--primary-soft);color:var(--primary)">${I.svg("bank", 22)}</div>
        <div><div class="kpi-label">Total Net Worth (${state.accounts.length} accounts)</div><div class="kpi-val ${total >= 0 ? "inc" : "exp"}">${esc(fmtMoney(total))}</div></div>
      </div>
      ${Array.from(groups.entries()).map(([key, accs]) => {
        const built = BUILTIN_TYPES.find(t => t.key === key);
        const catMatch = state.categories.find(c => c.name.toLowerCase() === key.toLowerCase());
        const gClr = built?.color || catMatch?.colorHex || "#6B6759";
        const gIcon = built?.icon || catMatch?.iconName || "category";
        const gSum = accs.reduce((s, a) => s + (bals.get(a.id) || 0), 0);
        return `<div class="group-card">
          <div class="group-head" style="background:var(--surface-alt);cursor:default">
            <div class="badge-icon" style="background:${gClr}22;color:${gClr};width:34px;height:34px">${I.svg(gIcon, 17)}</div>
            <div class="row-meta"><div class="row-title">${esc(typeLabel(key))} <span class="chip">${accs.length}</span></div></div>
            <div class="row-amt ${gSum >= 0 ? "inc" : "exp"}">${esc(fmtMoney(gSum))}</div>
          </div>
          ${accs.map(a => {
            const b = bals.get(a.id) || 0;
            return `<div class="list-row" data-acc="${a.id}">
              <div class="badge-icon" style="background:${a.colorHex}20;color:${a.colorHex}">${I.svg(a.iconName, 18)}</div>
              <div class="row-meta"><div class="row-title">${esc(a.name)}</div><div class="row-sub">${esc([a.accountNumber, a.ifscCode].filter(Boolean).join(" • ") || typeLabel(a.type))}</div></div>
              <div class="row-amt ${b >= 0 ? "inc" : "exp"}">${esc(fmtMoney(b))}</div>
              <button class="icon-btn" data-accedit="${a.id}" type="button">${I.svg("edit", 16)}</button>
            </div>`;
          }).join("")}
        </div>`;
      }).join("")}
    `;
    $("accAddBtn").onclick = () => openAccountModal(null);
    el.querySelectorAll("[data-accedit]").forEach(b => b.onclick = e => { e.stopPropagation(); openAccountModal(state.accounts.find(a => String(a.id) === b.dataset.accedit)); });
    el.querySelectorAll("[data-acc]").forEach(r => r.onclick = () => { txAccFilter = r.dataset.acc; activeTab = "records"; render(); });
  }

  // ===== TAB 5: Categories (Type → Collapsible Parent Group Cards) =====
  function renderCategories(el) {
    const sums = new Map();
    state.transactions.forEach(t => { if (t.categoryId) sums.set(t.categoryId, (sums.get(t.categoryId) || 0) + (Number(t.amount) || 0)); });
    const types = catTypeFilter === "ALL" ? ["EXPENSE", "INCOME"] : [catTypeFilter];
    el.innerHTML = `
      <div class="page-head">
        <h1 class="page-title">${I.svg("category", 22)} Categories</h1>
        <button class="btn btn-primary btn-sm" id="catAddBtn" type="button">${I.svg("plus", 15)} New Category</button>
      </div>
      <div class="seg" style="width:100%;margin-bottom:12px">
        ${["ALL","EXPENSE","INCOME"].map(t => `<button style="flex:1" type="button" class="${catTypeFilter === t ? "active" : ""}" data-cf="${t}">${t === "ALL" ? "All" : t[0] + t.slice(1).toLowerCase()}</button>`).join("")}
      </div>
      ${types.map(tp => {
        const list = state.categories.filter(c => c.type === tp);
        const parents = list.filter(c => !c.parentCategoryId || !list.some(p => p.id === c.parentCategoryId));
        const clr = tp === "EXPENSE" ? "var(--expense)" : "var(--income)";
        return `<div class="settings-group-title" style="color:${clr}">${tp} GROUPS (${parents.length})</div>
          ${parents.map(p => {
            const kids = list.filter(c => c.parentCategoryId === p.id);
            const rolled = (sums.get(p.id) || 0) + kids.reduce((s, k) => s + (sums.get(k.id) || 0), 0);
            const isOpen = !expandedCatGroups.has(p.id);
            return `<div class="group-card">
              <div class="group-head" data-ctgl="${p.id}">
                <div class="badge-icon" style="background:${p.colorHex}20;color:${p.colorHex}">${I.svg(p.iconName, 19)}</div>
                <div class="row-meta"><div class="row-title">${esc(p.name)} ${kids.length ? `<span class="chip">${kids.length} sub</span>` : ""}</div></div>
                <div class="row-amt" style="color:${clr}">${esc(fmtMoney(rolled))}</div>
                <button class="icon-btn" data-caddsub="${p.id}" type="button" title="Add sub-category">${I.svg("plus", 16)}</button>
                <button class="icon-btn" data-cedit="${p.id}" type="button" title="Edit">${I.svg("edit", 15)}</button>
                ${kids.length ? `<span style="color:var(--muted)">${I.svg(isOpen ? "chevron_up" : "chevron_down", 17)}</span>` : ""}
              </div>
              ${kids.length && isOpen ? `<div class="group-children">${kids.map(k => `
                <div class="sub-row" data-cedit="${k.id}">
                  <div class="badge-icon" style="width:30px;height:30px;background:${k.colorHex}20;color:${k.colorHex}">${I.svg(k.iconName, 15)}</div>
                  <div class="row-meta"><div class="row-title" style="font-size:.88rem">${esc(k.name)}</div></div>
                  <div class="row-amt" style="color:${clr};font-size:.86rem">${esc(fmtMoney(sums.get(k.id) || 0))}</div>
                  <button class="icon-btn" data-cedit="${k.id}" type="button">${I.svg("edit", 14)}</button>
                </div>`).join("")}</div>` : ""}
            </div>`;
          }).join("")}`;
      }).join("")}
    `;
    $("catAddBtn").onclick = () => openCategoryModal(null, catTypeFilter === "INCOME" ? "INCOME" : "EXPENSE", null);
    el.querySelectorAll("[data-cf]").forEach(b => b.onclick = () => { catTypeFilter = b.dataset.cf; renderCategories(el); });
    el.querySelectorAll("[data-ctgl]").forEach(r => r.onclick = () => { const id = Number(r.dataset.ctgl); expandedCatGroups.has(id) ? expandedCatGroups.delete(id) : expandedCatGroups.add(id); renderCategories(el); });
    el.querySelectorAll("[data-caddsub]").forEach(b => b.onclick = e => { e.stopPropagation(); const p = state.categories.find(c => String(c.id) === b.dataset.caddsub); openCategoryModal(null, p.type, p.id); });
    el.querySelectorAll("[data-cedit]").forEach(b => b.onclick = e => { e.stopPropagation(); openCategoryModal(state.categories.find(c => String(c.id) === b.dataset.cedit)); });
  }

  // ===== TAB 6: Split (Splitwise-style Groups, Friends, Simplified Debts & UPI Request QR) =====
  function renderSplit(el) {
    const grp = state.splitGroups.find(g => g.id === activeSplitGroupId) || state.splitGroups[0] || null;
    if (grp) activeSplitGroupId = grp.id;
    const calc = grp ? C.split.computeSettlements(grp.expenses, grp.settlements) : null;
    el.innerHTML = `
      <div class="page-head">
        <h1 class="page-title">${I.svg("groups", 22)} Split Bills</h1>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-outline btn-sm" id="spUpiBtn" type="button">${I.svg("qr", 15)} Request UPI</button>
          <button class="btn btn-primary btn-sm" id="spNewGrpBtn" type="button">${I.svg("plus", 15)} New Group</button>
        </div>
      </div>
      ${!grp ? `<div class="card"><div class="empty">No split groups yet. Create a group like <strong>Goa Trip</strong> or <strong>Flatmates</strong> to split bills equally and settle up easily.</div></div>` : `
        <div class="toolbar">
          <select class="select grow" id="spGrpSel">${state.splitGroups.map(g => `<option value="${g.id}" ${g.id === grp.id ? "selected" : ""}>${esc(g.name)} (${g.members.length} members)</option>`).join("")}</select>
          <button class="btn btn-primary btn-sm" id="spAddBillBtn" type="button">${I.svg("plus", 15)} Add Bill</button>
          <button class="btn btn-danger btn-sm" id="spDelGrpBtn" type="button">${I.svg("trash", 14)}</button>
        </div>
        <div class="card card-pad" style="margin-bottom:12px">
          <div style="font-weight:700;margin-bottom:8px">Simplified Settlements</div>
          ${calc.settlements.length ? calc.settlements.map((s, idx) => `
            <div style="display:flex;align-items:center;justify-content:space-between;padding:7px 0;border-bottom:1px solid var(--border)">
              <span><strong>${esc(s.from)}</strong> pays <strong>${esc(s.to)}</strong> • <strong class="exp">${esc(fmtMoney(s.amount))}</strong></span>
              <button class="btn btn-outline btn-sm" data-settle="${idx}" type="button">Settle</button>
            </div>`).join("") : `<div style="color:var(--income);font-weight:600;font-size:.88rem">${I.svg("check", 15)} Everyone is settled up!</div>`}
        </div>
        <div class="card">
          ${(grp.expenses || []).length ? grp.expenses.map(e => `
            <div class="list-row" style="cursor:default">
              <div class="badge-icon" style="background:var(--primary-soft);color:var(--primary)">${I.svg("receipt", 18)}</div>
              <div class="row-meta"><div class="row-title">${esc(e.description)}</div><div class="row-sub">Paid by ${esc(e.paidBy)} • ${Object.keys(e.shares || {}).length} split • ${esc(fmtWhen(e.dateMillis))}</div></div>
              <div class="row-amt">${esc(fmtMoney(e.totalAmount))}</div>
              <button class="icon-btn" data-spdel="${e.id}" type="button">${I.svg("trash", 15)}</button>
            </div>`).join("") : `<div class="empty">No shared bills yet in ${esc(grp.name)}.</div>`}
        </div>`}
    `;
    $("spNewGrpBtn").onclick = () => {
      openModal(`
        <h2>${I.svg("groups", 20)} New Split Group</h2>
        <div class="field"><label>Group Name</label><input class="input" id="sgName" placeholder="e.g. Goa Trip, Flatmates" /></div>
        <div class="field"><label>Members (comma-separated)</label><input class="input" id="sgMem" value="Me, Friend 1, Friend 2" /></div>
        <div class="modal-actions"><button class="btn btn-outline" id="sgC" type="button">Cancel</button><button class="btn btn-primary" id="sgS" type="button">Create Group</button></div>
      `);
      $("sgC").onclick = closeModal;
      $("sgS").onclick = () => {
        const name = $("sgName").value.trim(); if (!name) return;
        const members = $("sgMem").value.split(",").map(s => s.trim()).filter(Boolean);
        const g = { id: uid(), name, members: members.length ? members : ["Me"], expenses: [], settlements: [] };
        state.splitGroups.push(g); activeSplitGroupId = g.id; saveState(); closeModal(); renderMain();
      };
    };
    $("spUpiBtn").onclick = () => {
      openModal(`
        <h2>${I.svg("qr", 20)} Request Payment via UPI</h2>
        <div class="field"><label>Your UPI ID</label><input class="input" id="uPa" placeholder="name@okicici" value="${esc(state.prefs.upiId)}" /></div>
        <div class="row2">
          <div class="field"><label>Name</label><input class="input" id="uPn" value="${esc(state.prefs.displayName || "RupeeQuill User")}" /></div>
          <div class="field"><label>Amount (INR)</label><input class="input" id="uAmt" type="number" step="0.01" placeholder="500" /></div>
        </div>
        <div class="field"><label>Note</label><input class="input" id="uTn" placeholder="Dinner split" /></div>
        <div id="uQrOut" style="display:grid;place-items:center"></div>
        <div class="modal-actions"><button class="btn btn-outline" id="uC" type="button">Close</button><button class="btn btn-primary" id="uGen" type="button">Generate UPI QR</button></div>
      `);
      $("uC").onclick = closeModal;
      $("uGen").onclick = () => {
        const pa = $("uPa").value.trim(), pn = $("uPn").value.trim(), amt = $("uAmt").value.trim(), tn = $("uTn").value.trim();
        if (!pa) { toast("Enter your UPI ID"); return; }
        state.prefs.upiId = pa; saveState();
        const uri = `upi://pay?pa=${encodeURIComponent(pa)}&pn=${encodeURIComponent(pn)}&am=${encodeURIComponent(amt)}&cu=INR&tn=${encodeURIComponent(tn)}`;
        $("uQrOut").innerHTML = `<div class="qr-frame" style="width:200px;height:200px;margin:6px 0">${window.MyMoneyQR.renderSvg(uri, { margin: 2 })}</div><a class="btn btn-outline btn-sm" href="${esc(uri)}">Open UPI App</a>`;
      };
    };
    if (grp) {
      $("spGrpSel").onchange = e => { activeSplitGroupId = Number(e.target.value); renderSplit(el); };
      $("spDelGrpBtn").onclick = () => { state.splitGroups = state.splitGroups.filter(g => g.id !== grp.id); activeSplitGroupId = null; saveState(); renderSplit(el); };
      $("spAddBillBtn").onclick = () => {
        openModal(`
          <h2>${I.svg("receipt", 20)} Add Shared Bill (${esc(grp.name)})</h2>
          <div class="field"><label>Description</label><input class="input" id="sbDesc" placeholder="e.g. Dinner, Cab, Groceries" /></div>
          <div class="row2">
            <div class="field"><label>Total Amount</label><input class="input" id="sbAmt" type="number" step="0.01" /></div>
            <div class="field"><label>Paid By</label><select class="select" id="sbPaid">${grp.members.map(m => `<option value="${esc(m)}">${esc(m)}</option>`).join("")}</select></div>
          </div>
          <div class="modal-actions"><button class="btn btn-outline" id="sbC" type="button">Cancel</button><button class="btn btn-primary" id="sbS" type="button">Split Equally</button></div>
        `);
        $("sbC").onclick = closeModal;
        $("sbS").onclick = () => {
          const desc = $("sbDesc").value.trim() || "Shared bill", amt = parseFloat($("sbAmt").value) || 0, paidBy = $("sbPaid").value;
          if (amt <= 0) return;
          const each = Math.round((amt / grp.members.length) * 100) / 100;
          const shares = {}; grp.members.forEach(m => shares[m] = each);
          grp.expenses.unshift({ id: uid(), description: desc, totalAmount: amt, paidBy, shares, dateMillis: Date.now() });
          saveState(); closeModal(); renderSplit(el); toast("Bill split equally!");
        };
      };
      el.querySelectorAll("[data-settle]").forEach(b => b.onclick = () => {
        const s = calc.settlements[Number(b.dataset.settle)];
        grp.settlements.push({ id: uid(), from: s.from, to: s.to, amount: s.amount, dateMillis: Date.now() });
        saveState(); renderSplit(el); toast(`Recorded settlement: ${s.from} → ${s.to}`);
      });
      el.querySelectorAll("[data-spdel]").forEach(b => b.onclick = () => {
        grp.expenses = grp.expenses.filter(e => String(e.id) !== b.dataset.spdel);
        saveState(); renderSplit(el);
      });
    }
  }

  // ===== TAB 7: Settings (Dedicated Full Sub-Pages!) =====
  function renderSettings(el) {
    if (settingsPage !== "home") {
      const titles = { profile: "Profile & Google Account", appearance: "Appearance & Themes", currency: "Currency & Formatting", backup: "Backup, Drive & CSV", changelog: "Change Log & Restore", sms: "Smart SMS Parser", linked: "Linked Phone (QR Sync)", notifications: "Notifications" };
      el.innerHTML = `<div class="page-head"><h1 class="page-title"><button class="icon-btn" id="sBackBtn" type="button">${I.svg("chevron_left", 22)}</button> ${esc(titles[settingsPage] || "Settings")}</h1></div><div id="sBody"></div>`;
      $("sBackBtn").onclick = () => { settingsPage = "home"; renderSettings(el); };
      const body = $("sBody");

      if (settingsPage === "profile") {
        const expCnt = state.splitGroups.reduce((s, g) => s + (g.expenses || []).length, 0);
        const setCnt = state.splitGroups.reduce((s, g) => s + (g.settlements || []).length, 0);
        body.innerHTML = `
          <div class="card card-pad" style="margin-bottom:12px">
            <div style="display:flex;align-items:center;gap:12px;margin-bottom:12px">
              ${state.google?.picture ? `<img src="${esc(state.google.picture)}" style="width:52px;height:52px;border-radius:50%" alt="" />` : `<div class="badge-icon" style="width:52px;height:52px;background:var(--primary-soft);color:var(--primary)">${I.svg("user", 24)}</div>`}
              <div style="flex:1">
                <strong>${esc(state.google?.name || state.prefs.displayName || "RupeeQuill User")}</strong>
                <div class="row-sub">${esc(state.google?.email || "Not signed in with Google")}</div>
                <div style="font-size:.76rem;color:${hasGoogleToken() ? "var(--income)" : "var(--muted)"};font-weight:600;margin-top:2px">
                  ${hasGoogleToken() ? `Connected • Last Drive sync: ${esc(fmtAgo(state.lastDriveSync))}` : (isGoogleLinked() ? "Token expired — tap Reconnect to resume sync" : "Local browser storage only")}
                </div>
              </div>
            </div>
            <div class="field" style="margin-bottom:10px">
              <div style="display:flex;justify-content:space-between;align-items:center">
                <label>Google OAuth Web Client ID</label>
                <button class="btn btn-outline btn-sm" id="spSetupGuide" type="button" style="padding:2px 8px;font-size:.72rem">Setup Guide</button>
              </div>
              <input class="input" id="spGid" placeholder="123456-xxx.apps.googleusercontent.com" value="${esc(state.google?.clientId || "")}" />
            </div>
            <label style="display:flex;align-items:center;gap:8px;font-size:.86rem;margin-bottom:12px;cursor:pointer">
              <input type="checkbox" id="spAutoSync" ${state.google?.autoSync !== false ? "checked" : ""} />
              <span><strong>Auto-sync all data to Google Drive</strong> (saves automatically on every change)</span>
            </label>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button class="google-btn" id="spGLogin" type="button" style="flex:1">${I.googleSvg} ${hasGoogleToken() ? "Refresh / Switch Google" : (isGoogleLinked() ? "Reconnect Google" : "Sign in with Google")}</button>
              ${isGoogleLinked() ? `<button class="btn btn-primary btn-sm" id="spGSyncNow" type="button">${I.svg("refresh", 14)} Sync All Now</button>` : ""}
              ${isGoogleLinked() ? `<button class="btn btn-outline btn-sm" id="spGOut" type="button">Sign out</button>` : ""}
              ${isGoogleLinked() ? `<button class="btn btn-danger btn-sm" id="spGRevoke" type="button">Disconnect</button>` : ""}
            </div>
          </div>
          <div class="card card-pad" style="margin-bottom:12px">
            <strong style="display:block;margin-bottom:6px">Complete Cloud Sync Coverage</strong>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;font-size:.8rem;color:var(--muted)">
              <div class="card card-pad"><strong>${state.accounts.length}</strong><br/>Accounts</div>
              <div class="card card-pad"><strong>${state.categories.length}</strong><br/>Categories</div>
              <div class="card card-pad"><strong>${state.transactions.length}</strong><br/>Records</div>
              <div class="card card-pad"><strong>${Object.values(state.budgets || {}).reduce((s, m) => s + Object.keys(m || {}).length, 0)}</strong><br/>Budgets / Goals</div>
              <div class="card card-pad"><strong>${state.splitGroups.length}</strong> grp / <strong>${expCnt + setCnt}</strong><br/>Split items</div>
              <div class="card card-pad"><strong>${state.friends.length}</strong> / <strong>${state.changeLog.length}</strong><br/>Friends / Log</div>
            </div>
            <div style="font-size:.76rem;color:var(--muted);margin-top:8px">Synced file: <code>MyMoney Backups / ${esc(C.drive.CLOUD_SYNC_FILE)}</code> &amp; <code>${esc(C.drive.CHANGELOG_FILE)}</code> (compatible with Android backups).</div>
          </div>
          <div class="card card-pad" style="display:flex;flex-direction:column;gap:10px">
            <div class="field"><label>Display Name</label><input class="input" id="spName" value="${esc(state.prefs.displayName)}" /></div>
            <div class="field"><label>UPI ID</label><input class="input" id="spUpi" value="${esc(state.prefs.upiId)}" placeholder="yourname@okicici" /></div>
            <button class="btn btn-primary" id="spSave" type="button">Save Profile</button>
          </div>`;
        $("spSetupGuide").onclick = () => promptGoogleSetupAndLogin(true);
        $("spAutoSync").onchange = () => { state.google.autoSync = $("spAutoSync").checked; saveState({ skipDrivePush: true }); toast(state.google.autoSync ? "Auto-sync enabled" : "Auto-sync paused"); };
        $("spGLogin").onclick = () => { state.google.clientId = $("spGid").value.trim(); saveState({ skipDrivePush: true }); promptGoogleSetupAndLogin(false); };
        if ($("spGSyncNow")) $("spGSyncNow").onclick = () => hasGoogleToken() ? syncNowWithDrive({ silent: false }) : launchGoogleOAuth({ prompt: "" });
        if ($("spGOut")) $("spGOut").onclick = () => signOutGoogle(false);
        if ($("spGRevoke")) $("spGRevoke").onclick = () => signOutGoogle(true);
        $("spSave").onclick = () => { state.prefs.displayName = $("spName").value.trim(); state.prefs.upiId = $("spUpi").value.trim(); state.google.clientId = $("spGid").value.trim(); saveState(); toast("Profile saved"); };
      } else if (settingsPage === "appearance") {
        const pals = [
          { id: "olive_cream", label: "Olive Cream", c: "#556B2F" },
          { id: "forest_slate", label: "Forest Slate", c: "#2F5E5B" },
          { id: "warm_amber", label: "Warm Amber", c: "#9A5B25" },
          { id: "amoled_midnight", label: "AMOLED Midnight", c: "#000000" }
        ];
        body.innerHTML = `<div class="card card-pad" style="display:flex;flex-direction:column;gap:12px">
          <div class="field"><label>Mode</label><div class="seg" style="width:max-content">${["light","dark"].map(m => `<button type="button" class="${state.prefs.theme === m ? "active" : ""}" data-tm="${m}">${m[0].toUpperCase() + m.slice(1)}</button>`).join("")}</div></div>
          <div class="field"><label>Theme Palette</label><div class="palette-grid">${pals.map(p => `<button type="button" class="palette-opt ${state.prefs.palette === p.id ? "active" : ""}" data-pal="${p.id}"><span class="swatch-dot" style="background:${p.c}"></span>${p.label}</button>`).join("")}</div></div>
        </div>`;
        body.querySelectorAll("[data-tm]").forEach(b => b.onclick = () => { state.prefs.theme = b.dataset.tm; saveState(); render(); });
        body.querySelectorAll("[data-pal]").forEach(b => b.onclick = () => { state.prefs.palette = b.dataset.pal; saveState(); render(); });
      } else if (settingsPage === "currency") {
        const syms = ["₹","$","€","£","¥","৳","AED"];
        body.innerHTML = `<div class="card card-pad" style="display:flex;flex-direction:column;gap:12px">
          <div class="field"><label>Currency Symbol</label><div style="display:flex;gap:6px;flex-wrap:wrap">${syms.map(s => `<button type="button" class="btn ${state.prefs.currency === s ? "btn-primary" : "btn-outline"} btn-sm" data-cs="${s}">${s}</button>`).join("")}</div></div>
          <div class="field"><label>Decimal Places</label><div style="display:flex;gap:6px">${[0,2].map(d => `<button type="button" class="btn ${state.prefs.decimals === d ? "btn-primary" : "btn-outline"} btn-sm" data-dc="${d}">${d} decimals</button>`).join("")}</div></div>
        </div>`;
        body.querySelectorAll("[data-cs]").forEach(b => b.onclick = () => { state.prefs.currency = b.dataset.cs; saveState(); renderSettings(el); });
        body.querySelectorAll("[data-dc]").forEach(b => b.onclick = () => { state.prefs.decimals = Number(b.dataset.dc); saveState(); renderSettings(el); });
      } else if (settingsPage === "backup") {
        body.innerHTML = `
          <div class="card card-pad" style="margin-bottom:12px;display:flex;flex-direction:column;gap:10px">
            <strong>Local JSON &amp; CSV</strong>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button class="btn btn-primary btn-sm" id="bkDlJson" type="button">${I.svg("download", 14)} Download JSON</button>
              <button class="btn btn-outline btn-sm" id="bkUpJson" type="button">${I.svg("upload", 14)} Restore JSON</button>
              <button class="btn btn-outline btn-sm" id="bkDlCsv" type="button">${I.svg("download", 14)} Export CSV</button>
              <button class="btn btn-outline btn-sm" id="bkUpCsv" type="button">${I.svg("upload", 14)} Import CSV / Bank Statement</button>
            </div>
          </div>
          <div class="card card-pad" style="display:flex;flex-direction:column;gap:10px">
            <strong>Google Drive Sync &amp; Backups</strong>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button class="btn btn-primary btn-sm" id="gdSyncNowBtn" type="button">${I.svg("refresh", 14)} Sync All Data Now</button>
              <button class="btn btn-outline btn-sm" id="gdUpBtn" type="button">${I.svg("cloud", 14)} Save Snapshot</button>
              <button class="btn btn-outline btn-sm" id="gdListBtn" type="button">${I.svg("restore", 14)} Browse Drive Backups</button>
            </div>
            <div id="gdListOut" style="font-size:.82rem;color:var(--muted)">${hasGoogleToken() ? `Connected to Google Drive ('MyMoney Backups'). Last sync: ${esc(fmtAgo(state.lastDriveSync))}.` : (isGoogleLinked() ? "Google token expired — tap Sync All Data Now or Reconnect to resume." : "Sign in with Google first to sync all data automatically to Drive.")}</div>
          </div>`;
        const dl = (txt, name, mime) => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([txt], { type: mime })); a.download = name; a.click(); };
        $("bkDlJson").onclick = () => dl(JSON.stringify(makeBackupPayload(), null, 2), `RupeeQuill_Web_${new Date().toISOString().slice(0, 10)}.json`, "application/json");
        $("bkUpJson").onclick = () => $("jsonFileInput").click();
        $("bkDlCsv").onclick = () => dl(C.csv.exportCsv(state.transactions, new Map(state.accounts.map(a => [a.id, a])), new Map(state.categories.map(c => [c.id, c]))), `RupeeQuill_Web_${new Date().toISOString().slice(0, 10)}.csv`, "text/csv");
        $("bkUpCsv").onclick = () => $("csvFileInput").click();
        $("gdSyncNowBtn").onclick = () => hasGoogleToken() ? syncNowWithDrive({ silent: false }) : launchGoogleOAuth({ prompt: state.google.email ? "" : "select_account" });
        $("gdUpBtn").onclick = async () => {
          if (!hasGoogleToken()) { promptGoogleSetupAndLogin(false); return; }
          try {
            const fname = `rupeequill_web_${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
            await C.drive.uploadOrUpdateJson(state.google.token, fname, JSON.stringify(makeBackupPayload(), null, 2));
            state.lastDriveSync = Date.now(); logChange("BACKUP_RUN", `Backed up snapshot to Drive: ${fname}`, "backup"); saveState({ skipDrivePush: true }); toast("Snapshot uploaded to Google Drive!");
          } catch (e) { handleDriveError(e, "Drive upload failed"); }
        };
        $("gdListBtn").onclick = async () => {
          if (!hasGoogleToken()) { promptGoogleSetupAndLogin(false); return; }
          try {
            const files = (await C.drive.listBackups(state.google.token)).filter(f => f.name !== C.drive.CHANGELOG_FILE);
            $("gdListOut").innerHTML = files.length ? files.map(f => `<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--border)"><span>${esc(f.name)}</span><button class="btn btn-outline btn-sm" data-gdr="${f.id}" data-gdn="${esc(f.name)}" type="button">Restore</button></div>`).join("") : "No backups in MyMoney Backups folder yet.";
            $("gdListOut").querySelectorAll("[data-gdr]").forEach(b => b.onclick = async () => {
              try {
                const txt = await C.drive.downloadFile(state.google.token, b.dataset.gdr);
                applyBackupJson(txt, b.dataset.gdn);
              } catch (e) { handleDriveError(e, "Restore failed"); }
            });
          } catch (e) { handleDriveError(e, "Drive error"); }
        };
      } else if (settingsPage === "changelog") {
        body.innerHTML = `
          <div class="card card-pad" style="margin-bottom:12px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <button class="btn btn-primary btn-sm" id="clPush" type="button">${I.svg("upload", 14)} Sync Log to Drive</button>
            <button class="btn btn-outline btn-sm" id="clPull" type="button">${I.svg("download", 14)} Load Log from Drive</button>
            <span style="font-size:.78rem;color:var(--muted)">${state.changeLog.length} entries</span>
          </div>
          <div class="card">
            ${state.changeLog.length ? state.changeLog.map((e, i) => `
              <div class="list-row" style="cursor:default">
                <div class="row-meta"><div class="row-title"><span class="chip">${esc(e.action)}</span> ${esc(e.summary)}</div><div class="row-sub">${esc(fmtWhen(e.ts))}</div></div>
                ${e.entityType === "transaction" && e.snapshot ? `<button class="btn btn-outline btn-sm" data-clr="${i}" type="button">${I.svg("restore", 13)} Restore</button>` : ""}
              </div>`).join("") : `<div class="empty">No changes logged yet.</div>`}
          </div>`;
        $("clPush").onclick = async () => {
          if (!hasGoogleToken()) { promptGoogleSetupAndLogin(false); return; }
          try { await C.drive.uploadOrUpdateJson(state.google.token, C.drive.CHANGELOG_FILE, JSON.stringify(state.changeLog, null, 2)); state.lastLogDriveSync = Date.now(); saveState({ skipDrivePush: true }); toast("Change log synced to Drive!"); }
          catch (e) { handleDriveError(e, "Drive sync failed"); }
        };
        $("clPull").onclick = async () => {
          if (!hasGoogleToken()) { promptGoogleSetupAndLogin(false); return; }
          try {
            const raw = await C.drive.downloadByName(state.google.token, C.drive.CHANGELOG_FILE);
            if (!raw) { toast("No mymoney_changelog.json in Drive yet"); return; }
            const remote = JSON.parse(raw);
            const seen = new Set(state.changeLog.map(x => x.id));
            remote.forEach(r => { if (r.id && !seen.has(r.id)) state.changeLog.push(r); });
            state.changeLog.sort((a, b) => (b.ts || 0) - (a.ts || 0));
            saveState({ skipDrivePush: true }); renderSettings(el); toast(`Merged ${remote.length} Drive log entries`);
          } catch (e) { handleDriveError(e, "Load failed"); }
        };
        body.querySelectorAll("[data-clr]").forEach(b => b.onclick = () => {
          const entry = state.changeLog[Number(b.dataset.clr)];
          const tx = Object.assign({}, entry.snapshot, { id: uid() });
          state.transactions.unshift(tx); saveState(); render(); toast("Transaction restored from log!");
        });
      } else if (settingsPage === "sms") {
        body.innerHTML = `<div class="card card-pad" style="display:flex;flex-direction:column;gap:10px">
          <div style="font-size:.86rem;color:var(--muted)">Paste any bank or UPI SMS below. Automatically blocks <strong>upcoming bills, EMI reminders, auto-debits, OTPs</strong>, and <strong>incomplete/pending/cancelled</strong> alerts — matching Android v1.27.0!</div>
          <textarea class="textarea" id="smsIn" placeholder="e.g. Rs.450.00 debited from A/c XX1234 to SWIGGY Ref 436512345678"></textarea>
          <button class="btn btn-primary" id="smsTestBtn" type="button">${I.svg("sms", 15)} Parse SMS</button>
          <div id="smsOut"></div>
        </div>`;
        $("smsTestBtn").onclick = () => {
          const res = C.sms.parse($("smsIn").value);
          if (!res.ok) { $("smsOut").innerHTML = `<div class="banner" style="margin:0">${I.svg("alert", 16)} ${esc(res.reason)}</div>`; return; }
          $("smsOut").innerHTML = `<div class="card card-pad" style="background:var(--income-soft);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
            <div><strong>${esc(res.tx.type)} ${esc(fmtMoney(res.tx.amount))}</strong><div class="row-sub">${esc(res.tx.note)}</div></div>
            <button class="btn btn-primary btn-sm" id="smsAddBtn" type="button">Open in Entry Form</button>
          </div>`;
          $("smsAddBtn").onclick = () => openTxModal(null, res.tx);
        };
      } else if (settingsPage === "linked") {
        body.innerHTML = `<div class="card card-pad" style="display:flex;flex-direction:column;gap:12px">
          <strong>${isQrLinked() ? `Connected to ${esc(state.deviceName)}` : "No phone linked yet"}</strong>
          <div class="qr-frame" style="width:210px;height:210px;margin:0 auto">${window.MyMoneyQR.renderSvg(pairCode(), { margin: 2 })}</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
            <button class="btn btn-outline btn-sm" id="lkCopy" type="button">${I.svg("copy", 14)} Copy Pair Code</button>
            ${isQrLinked() ? `<button class="btn btn-primary btn-sm" id="lkSync" type="button">${I.svg("refresh", 14)} Sync Now</button>` : ""}
            <button class="btn btn-danger btn-sm" id="lkReset" type="button">${I.svg("logout", 14)} Unlink / New QR</button>
          </div>
        </div>`;
        $("lkCopy").onclick = () => navigator.clipboard.writeText(pairCode()).then(() => toast("Pairing code copied!"));
        if ($("lkSync")) $("lkSync").onclick = () => sendPhoneCmd({ id: C.crypto.randHex(6), from: "web", cmd: "SYNC_REQ", sessionId: state.sessionId }).then(() => { toast("Requested refresh"); setTimeout(pollOnce, 2200); });
        $("lkReset").onclick = resetToLogin;
      } else if (settingsPage === "notifications") {
        const dups = C.reconcile.findDuplicatePairs(state.transactions, new Set(state.ignoredDuplicates));
        const ym = ymKey(), map = state.budgets[ym] || {}, pr = getPeriodRange();
        const over = Object.entries(map).filter(([cid, lim]) => {
          const sp = state.transactions.filter(t => t.type === "EXPENSE" && t.categoryId === Number(cid) && (t.dateMillis || 0) >= pr.start && (t.dateMillis || 0) < pr.end).reduce((s, t) => s + (Number(t.amount) || 0), 0);
          return lim > 0 && sp > lim;
        });
        body.innerHTML = `<div class="card">
          ${dups.length ? `<div class="list-row" style="cursor:default"><div class="badge-icon" style="background:var(--warn-soft);color:var(--warn)">${I.svg("alert", 18)}</div><div class="row-meta"><div class="row-title">${dups.length} possible duplicate(s)</div><div class="row-sub">Review in Records → Connect / Reconcile</div></div></div>` : ""}
          ${over.map(([cid]) => `<div class="list-row" style="cursor:default"><div class="badge-icon" style="background:var(--expense-soft);color:var(--expense)">${I.svg("target", 18)}</div><div class="row-meta"><div class="row-title">Over goal: ${esc(state.categories.find(c => c.id === Number(cid))?.name || "Category")}</div><div class="row-sub">Exceeded limit for ${esc(ym)}</div></div></div>`).join("")}
          ${!dups.length && !over.length ? `<div class="empty">All caught up — no alerts right now!</div>` : ""}
        </div>`;
      }
      return;
    }

    const items = [
      { id: "profile", icon: "user", title: "Profile & Google Account", sub: state.google?.email ? `${state.google.email} • ${hasGoogleToken() ? "Synced " + fmtAgo(state.lastDriveSync) : "Reconnect needed"}` : "Google Login, Drive OAuth Client ID, Name & UPI" },
      { id: "appearance", icon: "palette", title: "Appearance & Themes", sub: `${state.prefs.palette.replace("_", " ")} • ${state.prefs.theme}` },
      { id: "currency", icon: "rupee", title: "Currency & Formatting", sub: `${state.prefs.currency} • ${state.prefs.decimals} decimals` },
      { id: "backup", icon: "cloud", title: "Backup, Google Drive & CSV", sub: "Full auto-sync, JSON backups, bank statement CSV import" },
      { id: "changelog", icon: "history", title: "Change Log & Restore", sub: `${state.changeLog.length} logged change(s) • Drive sync & 1-tap restore` },
      { id: "sms", icon: "sms", title: "Smart SMS Parser", sub: "Test & import bank/UPI SMS (blocks upcoming bills/EMI)" },
      { id: "linked", icon: "qr", title: "Linked Phone (QR Sync)", sub: isQrLinked() ? `Connected to ${state.deviceName}` : "Scan QR to link your phone" },
      { id: "notifications", icon: "bell", title: "Notifications & Alerts", sub: "Over-budget warnings & duplicate alerts" }
    ];
    el.innerHTML = `
      <div class="page-head"><h1 class="page-title">${I.svg("settings", 22)} Settings</h1></div>
      <div class="card">
        ${items.map(it => `<div class="settings-row" data-sp="${it.id}">
          <div class="badge-icon" style="background:var(--primary-soft);color:var(--primary)">${I.svg(it.icon, 18)}</div>
          <div class="row-meta"><div class="row-title">${esc(it.title)}</div><div class="row-sub">${esc(it.sub)}</div></div>
          <span style="color:var(--muted)">${I.svg("chevron_right", 18)}</span>
        </div>`).join("")}
      </div>
      <p style="font-size:.76rem;color:var(--muted);margin:14px 4px 0">RupeeQuill Web v2.1 • Complete Google Drive Auto-Sync • 83 Free Icons • E2E AES-256-GCM</p>
    `;
    el.querySelectorAll("[data-sp]").forEach(r => r.onclick = () => { settingsPage = r.dataset.sp; renderSettings(el); });
  }

  // ===== File Inputs =====
  $("jsonFileInput").onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    try { applyBackupJson(await f.text(), f.name); } catch (err) { toast("Invalid JSON: " + err.message); }
    e.target.value = "";
  };
  $("csvFileInput").onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    const rows = C.csv.importCsv(await f.text());
    if (!rows.length) { toast("No valid rows found in CSV"); e.target.value = ""; return; }
    const defAcc = state.accounts[0]?.id || 1;
    rows.forEach(r => {
      let acc = state.accounts.find(a => a.name.toLowerCase() === (r.accountName || "").toLowerCase());
      if (!acc && r.accountName) { acc = { id: uid(), name: r.accountName, type: "BANK", initialBalance: 0, iconName: "bank", colorHex: "#476A8A" }; state.accounts.push(acc); }
      let cat = state.categories.find(c => c.name.toLowerCase() === (r.categoryName || "").toLowerCase());
      if (!cat && r.categoryName) { cat = { id: uid(), name: r.categoryName, type: r.type === "INCOME" ? "INCOME" : "EXPENSE", iconName: "category", colorHex: "#556B2F", parentCategoryId: null }; state.categories.push(cat); }
      state.transactions.push({ id: uid(), type: r.type, amount: r.amount, accountId: acc?.id || defAcc, categoryId: cat?.id || null, note: r.note, dateMillis: r.dateMillis, excludeFromReconcile: true });
    });
    state.transactions.sort((a, b) => (b.dateMillis || 0) - (a.dateMillis || 0));
    logChange("CSV_IMPORT", `Imported ${rows.length} record(s) from ${f.name}`, "backup");
    saveState(); render(); toast(`Imported ${rows.length} records from CSV!`);
    e.target.value = "";
  };

  // ===== Login Screen Events =====
  $("loginGoogleBtn").onclick = () => promptGoogleSetupAndLogin(false);
  $("startLocalBtn").onclick = () => { state.started = true; state.mode = "local"; saveState(); render(); toast("Started in Offline / Local Mode"); };
  $("copyCodeBtn").onclick = () => navigator.clipboard.writeText(pairCode()).then(() => toast("Pairing code copied! Paste in RupeeQuill QR Hub."));
  $("regenQrBtn").onclick = () => { resetToLogin(); toast("Fresh QR generated"); };

  // Auto-sync when tab regains focus or internet reconnects
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && hasGoogleToken() && state.google.autoSync !== false) {
      pullFromGoogleDrive({ silent: true });
    }
  });
  window.addEventListener("online", () => {
    if (hasGoogleToken() && state.google.autoSync !== false) {
      if (state.localUpdatedAtMillis > (state.lastDriveSync || 0)) pushToGoogleDrive({ silent: true });
      else pullFromGoogleDrive({ silent: true });
    }
  });

  // Boot
  render();
  if (!state.started || isQrLinked()) startStreams();
  if (isGoogleLinked()) {
    startDriveAutoPoll();
    if (hasGoogleToken() && state.google.autoSync !== false) pullFromGoogleDrive({ silent: true });
  }
})();
