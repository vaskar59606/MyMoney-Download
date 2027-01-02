/* MyMoney Web Core Engines:
 * - AES-256-GCM E2E encryption matching SplitP2pCrypto.kt byte-for-byte
 * - Smart SMS parser matching SmsTransactionParser.kt (blocks upcoming bills/EMI/incomplete)
 * - Legacy & Bank Statement CSV importer/exporter
 * - Duplicate transaction reconciler
 * - Splitwise minimal debt settlement calculator
 * - Google Drive REST API v3 sync client (drive.file scope, zero server needed)
 */
(function (global) {
  const PREFIX = "MM1.";
  const MAX_CHUNK = 2100;
  const BACKUP_FOLDER = "MyMoney Backups";
  const CHANGELOG_FILE = "mymoney_changelog.json";
  const CLOUD_SYNC_FILE = "rupeequill_cloud_sync.json";

  function b64UrlEncode(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function b64UrlDecode(str) {
    const clean = String(str || "").trim().replace(/-/g, "+").replace(/_/g, "/");
    const pad = clean.length % 4 ? "=".repeat(4 - (clean.length % 4)) : "";
    const bin = atob(clean + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function randHex(n) {
    const b = new Uint8Array(n);
    crypto.getRandomValues(b);
    return Array.from(b).map(x => x.toString(16).padStart(2, "0")).join("");
  }
  function genKey() {
    const b = new Uint8Array(32);
    crypto.getRandomValues(b);
    return b64UrlEncode(b);
  }
  async function deriveTopic(encodedKey) {
    const data = new TextEncoder().encode("mymoney-p2p-topic-v1:" + String(encodedKey || "").trim());
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
    return "mm_" + Array.from(hash).map(x => x.toString(16).padStart(2, "0")).join("").slice(0, 28);
  }
  async function importAesKey(encodedKey) {
    return crypto.subtle.importKey("raw", b64UrlDecode(encodedKey), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  }
  async function encrypt(plaintext, encodedKey) {
    const key = await importAesKey(encodedKey);
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    const pt = new TextEncoder().encode(plaintext);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, tagLength: 128 }, key, pt));
    const combined = new Uint8Array(12 + ct.length);
    combined.set(iv, 0); combined.set(ct, 12);
    return PREFIX + b64UrlEncode(combined);
  }
  async function decrypt(envelope, encodedKey) {
    const t = String(envelope || "").trim();
    if (!t.startsWith(PREFIX)) return null;
    const combined = b64UrlDecode(t.slice(PREFIX.length));
    if (combined.length <= 28) return null;
    const key = await importAesKey(encodedKey);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: combined.slice(0, 12), tagLength: 128 }, key, combined.slice(12));
    return new TextDecoder().decode(pt);
  }
  function chunkJson(json, msgId) {
    const enc = b64UrlEncode(new TextEncoder().encode(json));
    const out = [];
    for (let i = 0; i < enc.length || out.length === 0; i += MAX_CHUNK) out.push(enc.slice(i, i + MAX_CHUNK));
    return out.map((slice, idx) => `CHUNK|${msgId}|${idx}|${out.length}|${slice}`);
  }

  // ===== Smart SMS Transaction Parser (blocks upcoming bills, EMI reminders & incomplete txns) =====
  const UPCOMING_OR_INCOMPLETE = new RegExp(
    "\\b(" +
    "upcoming\\s+(?:bill|emi|payment|debit|transaction|due|auto-?debit|si|mandate)|" +
    "will\\s+be\\s+(?:auto-?)?(?:debited|deducted|charged)|" +
    "scheduled\\s+(?:to\\s+be\\s+|for\\s+)?(?:debit|auto-?debit|payment|emi|sip)|" +
    "to\\s+be\\s+(?:auto-?)?(?:debited|deducted|charged)|" +
    "due\\s+(?:on|by|date|soon|today|tomorrow|amount|amt)|is\\s+due\\b|" +
    "total\\s+(?:amount|amt)?\\s*due|min(?:imum)?\\s+(?:amount\\s+|amt\\s+)?due|" +
    "bill\\s+(?:is\\s+)?(?:generated|ready|due|payable|reminder)|" +
    "e-?statement\\s+(?:is\\s+)?(?:generated|ready|sent)|statement\\s+(?:is\\s+)?(?:generated|ready|for)|" +
    "emi\\s+(?:of\\s+\\S+\\s+)?(?:is\\s+)?(?:due|reminder|scheduled|upcoming|pending)|" +
    "auto-?pay\\s+(?:reminder|alert|upcoming|scheduled|mandate|will)|" +
    "auto-?debit\\s+(?:reminder|alert|upcoming|scheduled|mandate|will)|" +
    "nach\\s+(?:debit\\s+)?(?:reminder|scheduled|presentation|upcoming)|" +
    "mandate\\s+(?:created|registered|approved|presentation|pre-debit|reminder|scheduled|will)|" +
    "pre-?debit\\s+(?:notification|alert|reminder|notice)|" +
    "keep\\s+(?:sufficient|enough|adequate)\\s+bal(?:ance)?|" +
    "reminder\\s*[:\\-]|gentle\\s+reminder|payment\\s+reminder|pay\\s+(?:now|before|by|on\\s+time)|" +
    "incomplete|pending|under\\s+process|processing|in\\s+progress|awaiting\\s+(?:confirmation|approval)|" +
    "initiated|not\\s+completed|could\\s+not\\s+be\\s+(?:processed|completed)|cannot\\s+be\\s+processed|" +
    "failed|declined|unsuccessful|cancelled|canceled|aborted|bounced|dishonou?red|rejected|" +
    "insufficient\\s+(?:funds|balance)|low\\s+balance|timed?\\s*out|ecs\\s+return|cheque\\s+return" +
    ")", "i"
  );
  const OTP_IGNORE = ["otp", "one time password", "one-time password", "verification code", "login code", "do not share", "collect request", "has requested", "special offer", "loan offer", "pre-approved", "apply now"];
  const DEBIT_RE = /\b(debited|debit\s+of|spent|paid|sent|withdrawn|withdrawal|purchase|purchased|deducted|charged|dr\b|transferred to|trf to)\b/i;
  const CREDIT_RE = /\b(credited|credit\s+of|received|recd|deposited|refund|refunded|cashback credited|cr\b|transferred from|trf from|salary)\b/i;
  const AMT_RE = /(?:rs\.?|inr|₹)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i;
  const NO_SYM_AMT_RE = /\b(?:debited|credited|paid|sent|received|withdrawn|spent|deducted|deposited|refunded)\s+(?:by|for|with|of|amt)?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)\b/i;
  const REF_RE = /(?:upi\s*ref(?:\s*no\.?)?|ref(?:erence)?\s*(?:no\.?|id|#)?|utr(?:\s*no\.?)?|rrn|txn\s*(?:id|no\.?|ref))\s*[:\-#/\s.]+([A-Za-z0-9]{6,28})\b/i;
  const MERCH_RE = /(?:trf\s+to|transfer\s+to|to|at|towards|from)\s+(?:vpa\s+)?([A-Za-z0-9@._&\-' ]{2,34}?)(?:\s+on|\s+ref|\s+via|\s+avl|\s+bal|\s+upi|\s+if\s+not|\.|,|$)/i;

  function parseSms(raw) {
    const clean = String(raw || "").replace(/\s+/g, " ").trim();
    if (clean.length < 12) return { ok: false, reason: "Message too short" };
    if (UPCOMING_OR_INCOMPLETE.test(clean)) return { ok: false, reason: "Blocked: upcoming bill, EMI reminder, or incomplete/failed transaction" };
    const low = clean.toLowerCase();
    if (OTP_IGNORE.some(k => low.includes(k))) return { ok: false, reason: "Blocked: OTP, collect request, or promo SMS" };
    const hasD = DEBIT_RE.test(clean), hasC = CREDIT_RE.test(clean);
    if (!hasD && !hasC) return { ok: false, reason: "No debit/credit keywords detected" };
    const isIncome = hasC && !hasD ? true : (hasD && !hasC ? false : clean.search(CREDIT_RE) < clean.search(DEBIT_RE));
    const am = clean.match(AMT_RE) || clean.match(NO_SYM_AMT_RE);
    if (!am) return { ok: false, reason: "No valid amount found" };
    const amount = parseFloat(am[1].replace(/,/g, ""));
    if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: "Invalid amount" };
    const refMatch = clean.match(REF_RE);
    const refId = refMatch && /\d/.test(refMatch[1]) ? refMatch[1].toUpperCase() : "";
    const mm = clean.match(MERCH_RE);
    const merchant = mm ? mm[1].trim().replace(/[.,:\-]+$/, "") : "SMS Transaction";
    return { ok: true, tx: { type: isIncome ? "INCOME" : "EXPENSE", amount, note: `[SMS] ${merchant}${refId ? " • Ref:" + refId : ""}`, smsRefId: refId, dateMillis: Date.now() } };
  }

  // ===== CSV Exporter & Importer (supports legacy TIME column & bank statements) =====
  function parseCsvLine(line) {
    const out = []; let cur = "", inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') { if (inQ && line[i + 1] === '"') { cur += '"'; i++; } else inQ = !inQ; }
      else if (ch === "," && !inQ) { out.push(cur.trim()); cur = ""; }
      else cur += ch;
    }
    out.push(cur.trim());
    return out;
  }
  function parseFlexibleDate(dateStr, timeStr) {
    const combined = `${String(dateStr || "").replace(/\u202F/g, " ").replace(/(\d+)(st|nd|rd|th)/gi, "$1").trim()} ${String(timeStr || "").trim()}`.trim();
    if (!combined) return null;
    // 1. ISO YYYY-MM-DD first
    const iso = combined.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?/i);
    if (iso) {
      let hr = iso[4] ? parseInt(iso[4], 10) : 12;
      const mn = iso[5] ? parseInt(iso[5], 10) : 0;
      const sc = iso[6] ? parseInt(iso[6], 10) : 0;
      if (iso[7]) {
        if (/pm/i.test(iso[7]) && hr < 12) hr += 12;
        if (/am/i.test(iso[7]) && hr === 12) hr = 0;
      }
      return new Date(parseInt(iso[1], 10), parseInt(iso[2], 10) - 1, parseInt(iso[3], 10), hr, mn, sc).getTime();
    }
    // 2. DD/MM/YYYY or DD-MM-YYYY (Indian standard) before Date.parse (which assumes MM/DD/YYYY)
    const m = combined.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?/i);
    if (m) {
      let y = parseInt(m[3], 10); if (y < 100) y += 2000;
      const p1 = parseInt(m[1], 10), p2 = parseInt(m[2], 10);
      const da = p2 > 12 ? p2 : p1;
      const mo = (p2 > 12 ? p1 : p2) - 1;
      let hr = m[4] ? parseInt(m[4], 10) : 12;
      const mn = m[5] ? parseInt(m[5], 10) : 0;
      const sc = m[6] ? parseInt(m[6], 10) : 0;
      if (m[7]) {
        if (/pm/i.test(m[7]) && hr < 12) hr += 12;
        if (/am/i.test(m[7]) && hr === 12) hr = 0;
      }
      return new Date(y, mo, da, hr, mn, sc).getTime();
    }
    const direct = Date.parse(combined.replace(/a\.m\./gi, "AM").replace(/p\.m\./gi, "PM"));
    return Number.isNaN(direct) ? null : direct;
  }
  function importCsv(text) {
    const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/).filter(l => l.trim());
    if (lines.length < 2) return [];
    let hdrIdx = 0;
    for (let i = 0; i < Math.min(15, lines.length); i++) {
      const low = lines[i].toLowerCase();
      if (low.includes("date") && (low.includes("amount") || low.includes("debit") || low.includes("withdrawal"))) { hdrIdx = i; break; }
    }
    const hdr = parseCsvLine(lines[hdrIdx]).map(h => h.toLowerCase());
    const idx = (...keys) => hdr.findIndex(h => keys.some(k => h.includes(k)));
    const iDate = idx("date"), iTime = idx("time"), iType = idx("type"), iAmt = idx("amount"),
      iDr = idx("debit", "withdrawal"), iCr = idx("credit", "deposit"),
      iAcc = idx("account"), iCat = idx("category"), iNote = idx("note", "narration", "description", "particulars", "remarks");
    const rows = [];
    for (let i = hdrIdx + 1; i < lines.length; i++) {
      const c = parseCsvLine(lines[i]);
      if (c.length < 2) continue;
      let amount = 0, type = "EXPENSE";
      if (iAmt >= 0 && c[iAmt]) {
        amount = parseFloat(c[iAmt].replace(/[^0-9.\-]/g, ""));
        if (iType >= 0 && /inc|cr|credit|deposit/i.test(c[iType] || "")) type = "INCOME";
        else if (iType >= 0 && /trf|transfer/i.test(c[iType] || "")) type = "TRANSFER";
        else if (amount < 0) { type = "EXPENSE"; amount = Math.abs(amount); }
      } else {
        const dr = iDr >= 0 ? parseFloat((c[iDr] || "").replace(/[^0-9.]/g, "")) : 0;
        const cr = iCr >= 0 ? parseFloat((c[iCr] || "").replace(/[^0-9.]/g, "")) : 0;
        if (cr > 0) { amount = cr; type = "INCOME"; }
        else if (dr > 0) { amount = dr; type = "EXPENSE"; }
      }
      if (!Number.isFinite(amount) || amount <= 0) continue;
      const ts = parseFlexibleDate(iDate >= 0 ? c[iDate] : "", iTime >= 0 ? c[iTime] : "") || Date.now();
      rows.push({
        type, amount, dateMillis: ts,
        accountName: iAcc >= 0 ? (c[iAcc] || "") : "",
        categoryName: iCat >= 0 ? (c[iCat] || "") : "",
        note: iNote >= 0 ? (c[iNote] || "") : ""
      });
    }
    return rows;
  }
  function exportCsv(transactions, accMap, catMap) {
    const q = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const rows = [["Date", "Time", "Type", "Amount", "Account", "Category", "Note"].map(q).join(",")];
    transactions.forEach(t => {
      const d = new Date(t.dateMillis || Date.now());
      rows.push([
        d.toISOString().slice(0, 10),
        d.toTimeString().slice(0, 5),
        t.type, t.amount,
        accMap.get(t.accountId)?.name || "",
        catMap.get(t.categoryId)?.name || "",
        t.note || ""
      ].map(q).join(","));
    });
    return rows.join("\r\n");
  }

  // ===== Duplicate Transaction Reconciler =====
  function findDuplicatePairs(transactions, ignoredSet) {
    const list = transactions.filter(t => !t.excludeFromReconcile).slice().sort((a, b) => (a.dateMillis || 0) - (b.dateMillis || 0));
    const pairs = [];
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        if (Math.abs((b.dateMillis || 0) - (a.dateMillis || 0)) > 48 * 3600 * 1000) break;
        if (a.type !== b.type) continue;
        if (Math.abs((Number(a.amount) || 0) - (Number(b.amount) || 0)) > 0.01) continue;
        const key = [a.id, b.id].sort().join("_");
        if (ignoredSet && ignoredSet.has(key)) continue;
        pairs.push({ key, a, b });
      }
    }
    return pairs.slice(0, 20);
  }

  // ===== Splitwise Simplified Settlements =====
  function computeSettlements(expenses, settlements) {
    const bal = new Map();
    const add = (m, v) => bal.set(m, (bal.get(m) || 0) + v);
    (expenses || []).forEach(e => {
      add(e.paidBy, Number(e.totalAmount) || 0);
      Object.entries(e.shares || {}).forEach(([m, amt]) => add(m, -(Number(amt) || 0)));
    });
    (settlements || []).forEach(s => {
      add(s.from, Number(s.amount) || 0);
      add(s.to, -(Number(s.amount) || 0));
    });
    const debtors = [], creditors = [];
    bal.forEach((v, m) => {
      if (v < -0.01) debtors.push({ m, amt: -v });
      else if (v > 0.01) creditors.push({ m, amt: v });
    });
    debtors.sort((a, b) => b.amt - a.amt);
    creditors.sort((a, b) => b.amt - a.amt);
    const txns = [];
    let i = 0, j = 0;
    while (i < debtors.length && j < creditors.length) {
      const pay = Math.min(debtors[i].amt, creditors[j].amt);
      if (pay > 0.01) txns.push({ from: debtors[i].m, to: creditors[j].m, amount: Math.round(pay * 100) / 100 });
      debtors[i].amt -= pay; creditors[j].amt -= pay;
      if (debtors[i].amt < 0.01) i++;
      if (creditors[j].amt < 0.01) j++;
    }
    return { balances: Object.fromEntries(bal), settlements: txns };
  }

  // ===== Google Drive REST API v3 Client =====
  async function driveReq(url, token, opts) {
    const res = await fetch(url, Object.assign({}, opts, {
      headers: Object.assign({ Authorization: `Bearer ${token}` }, (opts && opts.headers) || {})
    }));
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const err = new Error(`Drive HTTP ${res.status}: ${body.slice(0, 140)}`);
      err.status = res.status;
      throw err;
    }
    return res;
  }
  async function driveFindFolder(token) {
    const q = encodeURIComponent(`name = '${BACKUP_FOLDER}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
    const r = await driveReq(`https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=1&fields=files(id,name)`, token);
    const j = await r.json();
    return j.files && j.files[0] ? j.files[0].id : null;
  }
  async function driveFindOrCreateFolder(token) {
    const existing = await driveFindFolder(token);
    if (existing) return existing;
    const r = await driveReq("https://www.googleapis.com/drive/v3/files?fields=id,name", token, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ name: BACKUP_FOLDER, mimeType: "application/vnd.google-apps.folder" })
    });
    return (await r.json()).id;
  }
  async function driveListBackups(token) {
    const folderId = await driveFindFolder(token);
    if (!folderId) return [];
    const q = encodeURIComponent(`'${folderId}' in parents and trashed = false and (mimeType = 'application/json' or name contains '.json')`);
    const r = await driveReq(`https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=modifiedTime%20desc&pageSize=30&fields=files(id,name,modifiedTime,size)`, token);
    return (await r.json()).files || [];
  }
  async function driveGetFileMetaByName(token, fileName) {
    const folderId = await driveFindFolder(token);
    if (!folderId) return null;
    const safe = fileName.replace(/'/g, "\\'");
    const q = encodeURIComponent(`'${folderId}' in parents and name = '${safe}' and trashed = false`);
    const found = await (await driveReq(`https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=1&fields=files(id,name,modifiedTime,size)`, token)).json();
    return found.files && found.files[0] ? found.files[0] : null;
  }
  async function driveDownloadFile(token, fileId) {
    const r = await driveReq(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, token);
    return r.text();
  }
  async function driveUploadOrUpdateJson(token, fileName, jsonContent) {
    const folderId = await driveFindOrCreateFolder(token);
    const safe = fileName.replace(/'/g, "\\'");
    const q = encodeURIComponent(`'${folderId}' in parents and name = '${safe}' and trashed = false`);
    const found = await (await driveReq(`https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=1&fields=files(id)`, token)).json();
    if (found.files && found.files[0]) {
      const r = await driveReq(`https://www.googleapis.com/upload/drive/v3/files/${found.files[0].id}?uploadType=media&fields=id,name,modifiedTime,size`, token, {
        method: "PATCH", headers: { "Content-Type": "application/json; charset=UTF-8" }, body: jsonContent
      });
      return r.json();
    }
    const boundary = "mm_" + randHex(8);
    const meta = JSON.stringify({ name: fileName, mimeType: "application/json", parents: [folderId] });
    const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${jsonContent}\r\n--${boundary}--`;
    const r = await driveReq("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,modifiedTime,size", token, {
      method: "POST", headers: { "Content-Type": `multipart/related; boundary=${boundary}` }, body
    });
    return r.json();
  }
  async function driveDownloadByName(token, fileName) {
    const meta = await driveGetFileMetaByName(token, fileName);
    if (!meta) return null;
    return driveDownloadFile(token, meta.id);
  }
  async function driveDownloadLatestBackup(token) {
    const files = (await driveListBackups(token)).filter(f => f.name !== CHANGELOG_FILE);
    if (!files.length) return null;
    const newest = files[0];
    const content = await driveDownloadFile(token, newest.id);
    return { meta: newest, content };
  }
  async function driveRevokeToken(token) {
    if (!token) return false;
    try {
      const r = await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" }
      });
      return r.ok;
    } catch (_) {
      return false;
    }
  }

  // ===== Complete Cross-Device Backup & Sync Payload Engine (Android v5 <-> Web) =====
  function parseColorHex(val, fallback) {
    if (typeof val === "string" && val.startsWith("#")) return val;
    if (typeof val === "number" && Number.isFinite(val)) {
      return "#" + ((val >>> 0) & 0xFFFFFF).toString(16).padStart(6, "0");
    }
    return fallback || "#556B2F";
  }
  function colorHexToLong(val) {
    if (typeof val === "number" && Number.isFinite(val)) return val;
    const h = String(val || "#556B2F").replace(/^#/, "");
    if (/^[0-9a-f]{6}$/i.test(h)) return parseInt("FF" + h, 16);
    if (/^[0-9a-f]{8}$/i.test(h)) return parseInt(h, 16);
    return 0xFF556B2F;
  }
  function txSig(t) {
    return `${t.type || ""}|${Number(t.amount || 0).toFixed(2)}|${Math.round((Number(t.dateMillis) || 0) / 60000)}|${String(t.note || "").trim().toLowerCase()}`;
  }
  function buildPayload(st) {
    const splitGroupsOut = [];
    const splitExpensesOut = [];
    const splitSettlementsOut = [];
    (st.splitGroups || []).forEach(g => {
      const membersArr = Array.isArray(g.members)
        ? g.members.map(s => String(s || "").trim()).filter(Boolean)
        : String(g.membersCsv || "").split(",").map(s => s.trim()).filter(Boolean);
      splitGroupsOut.push({
        id: Number(g.id) || 0,
        name: g.name || "Group",
        membersCsv: membersArr.join(","),
        colorHex: colorHexToLong(g.colorHex || "#556B2F"),
        createdAtMillis: Number(g.createdAtMillis) || Date.now(),
        syncId: g.syncId || "",
        syncKey: g.syncKey || "",
        syncEnabled: !!g.syncEnabled,
        lastSyncedMillis: Number(g.lastSyncedMillis) || 0,
        relayUrl: g.relayUrl || ""
      });
      (g.expenses || []).forEach(e => {
        const sharesObj = e.shares && typeof e.shares === "object"
          ? e.shares
          : (() => { try { return JSON.parse(e.sharesJson || "{}"); } catch (_) { return {}; } })();
        splitExpensesOut.push({
          id: Number(e.id) || 0,
          groupId: Number(g.id) || 0,
          description: e.description || "",
          totalAmount: Number(e.totalAmount) || 0,
          paidBy: e.paidBy || "Me",
          splitMode: e.splitMode || "EQUAL",
          sharesJson: JSON.stringify(sharesObj),
          note: e.note || "",
          dateMillis: Number(e.dateMillis) || Date.now(),
          syncId: e.syncId || "",
          updatedAtMillis: Number(e.updatedAtMillis || e.dateMillis) || Date.now(),
          isDeleted: !!e.isDeleted
        });
      });
      (g.settlements || []).forEach(s => {
        splitSettlementsOut.push({
          id: Number(s.id) || 0,
          groupId: Number(g.id) || 0,
          fromMember: s.from || s.fromMember || "",
          toMember: s.to || s.toMember || "",
          amount: Number(s.amount) || 0,
          note: s.note || "",
          dateMillis: Number(s.dateMillis) || Date.now(),
          syncId: s.syncId || "",
          updatedAtMillis: Number(s.updatedAtMillis || s.dateMillis) || Date.now(),
          isDeleted: !!s.isDeleted
        });
      });
    });
    const splitFriendsOut = (st.friends || []).map(f => ({
      id: Number(f.id) || 0,
      name: f.name || "",
      syncId: f.syncId || "",
      linkedAccountId: f.linkedAccountId != null ? Number(f.linkedAccountId) : null,
      note: f.note || f.upiId || "",
      colorHex: colorHexToLong(f.colorHex || "#476A8A"),
      createdAtMillis: Number(f.createdAtMillis) || Date.now(),
      lastUsedMillis: Number(f.lastUsedMillis) || Date.now()
    }));
    const budgetsArr = [];
    Object.entries(st.budgets || {}).forEach(([ym, m]) => {
      Object.entries(m || {}).forEach(([cid, lim]) => {
        const val = Number(lim) || 0;
        if (val > 0) budgetsArr.push({ categoryId: Number(cid), yearMonth: ym, limitAmount: val });
      });
    });
    return {
      version: 5,
      appName: "RupeeQuill",
      createdAtMillis: Number(st.localUpdatedAtMillis) || Date.now(),
      currencySymbol: (st.prefs && st.prefs.currency) || "₹",
      decimalPlaces: st.prefs && st.prefs.decimals != null ? Number(st.prefs.decimals) : 2,
      accounts: (st.accounts || []).map(a => Object.assign({}, a, { colorHex: colorHexToLong(a.colorHex) })),
      categories: (st.categories || []).map(c => Object.assign({}, c, { colorHex: colorHexToLong(c.colorHex) })),
      transactions: (st.transactions || []).slice(),
      budgets: budgetsArr,
      splitGroups: splitGroupsOut,
      splitExpenses: splitExpensesOut,
      splitSettlements: splitSettlementsOut,
      splitFriends: splitFriendsOut,
      webPrefs: {
        displayName: (st.prefs && st.prefs.displayName) || "",
        upiId: (st.prefs && st.prefs.upiId) || "",
        palette: (st.prefs && st.prefs.palette) || "olive_cream",
        theme: (st.prefs && st.prefs.theme) || "light",
        customTypes: (st.prefs && Array.isArray(st.prefs.customTypes)) ? st.prefs.customTypes : [],
        ignoredDuplicates: Array.isArray(st.ignoredDuplicates) ? st.ignoredDuplicates : []
      }
    };
  }
  function extractFromPayload(raw) {
    const p = typeof raw === "string" ? JSON.parse(raw) : (raw || {});
    const accounts = Array.isArray(p.accounts) ? p.accounts.map(a => Object.assign({
      iconName: "wallet", initialBalance: 0, accountNumber: "", ifscCode: "", branchOrIssuer: "", holderName: "", creditLimitOrLoanAmount: "", dueOrEmiDate: "", upiOrNotes: ""
    }, a, { colorHex: parseColorHex(a.colorHex, "#556B2F") })) : null;
    const categories = Array.isArray(p.categories) ? p.categories.map(c => Object.assign({
      iconName: "category", parentCategoryId: null
    }, c, { colorHex: parseColorHex(c.colorHex, "#556B2F") })) : null;
    const transactions = Array.isArray(p.transactions) ? p.transactions.slice().sort((a, b) => (b.dateMillis || 0) - (a.dateMillis || 0)) : null;
    let budgets = null;
    if (Array.isArray(p.budgets)) {
      budgets = {};
      p.budgets.forEach(b => {
        if (!b || !b.yearMonth) return;
        if (!budgets[b.yearMonth]) budgets[b.yearMonth] = {};
        budgets[b.yearMonth][b.categoryId] = Number(b.limitAmount) || 0;
      });
    } else if (p.budgets && typeof p.budgets === "object") {
      budgets = p.budgets;
    }
    let splitGroups = null;
    if (Array.isArray(p.splitGroups)) {
      const expByG = new Map();
      const setByG = new Map();
      (Array.isArray(p.splitExpenses) ? p.splitExpenses : []).forEach(e => {
        if (e.isDeleted) return;
        const arr = expByG.get(Number(e.groupId)) || [];
        let shares = {};
        if (e.shares && typeof e.shares === "object") shares = e.shares;
        else if (e.sharesJson) { try { shares = JSON.parse(e.sharesJson); } catch (_) {} }
        arr.push({
          id: Number(e.id) || Date.now(),
          description: e.description || "",
          totalAmount: Number(e.totalAmount) || 0,
          paidBy: e.paidBy || "Me",
          splitMode: e.splitMode || "EQUAL",
          shares,
          note: e.note || "",
          dateMillis: Number(e.dateMillis) || Date.now(),
          syncId: e.syncId || "",
          updatedAtMillis: Number(e.updatedAtMillis || e.dateMillis) || Date.now()
        });
        expByG.set(Number(e.groupId), arr);
      });
      (Array.isArray(p.splitSettlements) ? p.splitSettlements : []).forEach(s => {
        if (s.isDeleted) return;
        const arr = setByG.get(Number(s.groupId)) || [];
        arr.push({
          id: Number(s.id) || Date.now(),
          from: s.from || s.fromMember || "",
          to: s.to || s.toMember || "",
          amount: Number(s.amount) || 0,
          note: s.note || "",
          dateMillis: Number(s.dateMillis) || Date.now(),
          syncId: s.syncId || "",
          updatedAtMillis: Number(s.updatedAtMillis || s.dateMillis) || Date.now()
        });
        setByG.set(Number(s.groupId), arr);
      });
      splitGroups = p.splitGroups.map(g => {
        const members = Array.isArray(g.members)
          ? g.members.map(m => String(m || "").trim()).filter(Boolean)
          : String(g.membersCsv || "").split(",").map(m => m.trim()).filter(Boolean);
        const nestedExp = Array.isArray(g.expenses) ? g.expenses : [];
        const nestedSet = Array.isArray(g.settlements) ? g.settlements : [];
        return {
          id: Number(g.id) || Date.now(),
          name: g.name || "Group",
          members: members.length ? members : ["Me"],
          colorHex: parseColorHex(g.colorHex, "#556B2F"),
          createdAtMillis: Number(g.createdAtMillis) || Date.now(),
          syncId: g.syncId || "",
          syncKey: g.syncKey || "",
          syncEnabled: !!g.syncEnabled,
          lastSyncedMillis: Number(g.lastSyncedMillis) || 0,
          relayUrl: g.relayUrl || "",
          expenses: expByG.has(Number(g.id)) ? expByG.get(Number(g.id)) : nestedExp,
          settlements: setByG.has(Number(g.id)) ? setByG.get(Number(g.id)) : nestedSet
        };
      });
    }
    const friends = Array.isArray(p.splitFriends) ? p.splitFriends.map(f => ({
      id: Number(f.id) || Date.now(),
      name: f.name || "",
      syncId: f.syncId || "",
      linkedAccountId: f.linkedAccountId != null ? Number(f.linkedAccountId) : null,
      note: f.note || "",
      upiId: f.upiId || (f.note && f.note.includes("@") ? f.note : ""),
      colorHex: parseColorHex(f.colorHex, "#476A8A"),
      createdAtMillis: Number(f.createdAtMillis) || Date.now(),
      lastUsedMillis: Number(f.lastUsedMillis) || Date.now()
    })) : null;
    return {
      createdAtMillis: Number(p.createdAtMillis) || 0,
      currencySymbol: p.currencySymbol || null,
      decimalPlaces: p.decimalPlaces != null ? Number(p.decimalPlaces) : null,
      accounts, categories, transactions, budgets, splitGroups, friends,
      webPrefs: p.webPrefs && typeof p.webPrefs === "object" ? p.webPrefs : null
    };
  }
  function mergePayloads(localSt, remoteRaw) {
    const loc = buildPayload(localSt);
    const rem = extractFromPayload(remoteRaw);
    const locOut = extractFromPayload(loc);

    const mergeByKey = (aList, bList, keyFn) => {
      const m = new Map();
      (aList || []).forEach(x => m.set(keyFn(x), x));
      (bList || []).forEach(x => {
        const k = keyFn(x);
        if (!m.has(k)) m.set(k, x);
        else {
          const prev = m.get(k);
          const pt = Number(prev.updatedAtMillis || prev.lastUsedMillis || 0);
          const nt = Number(x.updatedAtMillis || x.lastUsedMillis || 0);
          if (nt >= pt) m.set(k, x);
        }
      });
      return Array.from(m.values());
    };

    const accKey = a => `${String(a.name || "").trim().toLowerCase()}|${a.type || ""}`;
    const catKey = c => `${c.type || ""}|${String(c.name || "").trim().toLowerCase()}`;
    const accounts = mergeByKey(locOut.accounts, rem.accounts || [], accKey);
    const categories = mergeByKey(locOut.categories, rem.categories || [], catKey);
    const accIdByKey = new Map(accounts.map(a => [accKey(a), a.id]));
    const catIdByKey = new Map(categories.map(c => [catKey(c), c.id]));
    const remAccMap = new Map((rem.accounts || []).map(a => [a.id, accIdByKey.get(accKey(a)) ?? a.id]));
    const remCatMap = new Map((rem.categories || []).map(c => [c.id, catIdByKey.get(catKey(c)) ?? c.id]));
    const locAccMap = new Map((locOut.accounts || []).map(a => [a.id, accIdByKey.get(accKey(a)) ?? a.id]));
    const locCatMap = new Map((locOut.categories || []).map(c => [c.id, catIdByKey.get(catKey(c)) ?? c.id]));
    // Remap parentCategoryId on merged categories cleanly
    categories.forEach(c => {
      if (c.parentCategoryId != null && !categories.some(p => p.id === c.parentCategoryId)) {
        const mapped = remCatMap.get(c.parentCategoryId) ?? locCatMap.get(c.parentCategoryId);
        c.parentCategoryId = (mapped != null && mapped !== c.id) ? mapped : null;
      }
    });

    // Merge transactions by signature so duplicates across phone/web are avoided
    const txMap = new Map();
    (locOut.transactions || []).forEach(t => {
      const nt = Object.assign({}, t, {
        accountId: locAccMap.get(t.accountId) ?? t.accountId,
        toAccountId: t.toAccountId != null ? (locAccMap.get(t.toAccountId) ?? t.toAccountId) : null,
        categoryId: t.categoryId != null ? (locCatMap.get(t.categoryId) ?? t.categoryId) : null
      });
      txMap.set(nt.smsRefId ? `ref:${nt.smsRefId}` : txSig(nt), nt);
    });
    (rem.transactions || []).forEach(t => {
      const nt = Object.assign({}, t, {
        accountId: remAccMap.get(t.accountId) ?? t.accountId,
        toAccountId: t.toAccountId != null ? (remAccMap.get(t.toAccountId) ?? t.toAccountId) : null,
        categoryId: t.categoryId != null ? (remCatMap.get(t.categoryId) ?? t.categoryId) : null
      });
      const k = nt.smsRefId ? `ref:${nt.smsRefId}` : txSig(nt);
      if (!txMap.has(k)) txMap.set(k, nt);
    });
    const transactions = Array.from(txMap.values()).sort((a, b) => (b.dateMillis || 0) - (a.dateMillis || 0));

    // Budgets: merge by yearMonth + remapped categoryId (remote newer wins)
    const budgets = {};
    Object.entries(locOut.budgets || {}).forEach(([ym, m]) => {
      if (!budgets[ym]) budgets[ym] = {};
      Object.entries(m || {}).forEach(([cid, lim]) => {
        const nc = locCatMap.get(Number(cid)) ?? Number(cid);
        budgets[ym][nc] = Number(lim) || 0;
      });
    });
    Object.entries(rem.budgets || {}).forEach(([ym, m]) => {
      if (!budgets[ym]) budgets[ym] = {};
      Object.entries(m || {}).forEach(([cid, lim]) => {
        const nc = remCatMap.get(Number(cid)) ?? Number(cid);
        if (budgets[ym][nc] == null || (rem.createdAtMillis >= (loc.createdAtMillis || 0))) {
          budgets[ym][nc] = Number(lim) || 0;
        }
      });
    });

    // Split groups: merge by syncId or lowercase name, then merge inner expenses & settlements
    const gMap = new Map();
    const gKey = g => g.syncId ? `sid:${g.syncId}` : `n:${String(g.name || "").trim().toLowerCase()}`;
    (locOut.splitGroups || []).forEach(g => gMap.set(gKey(g), Object.assign({}, g)));
    (rem.splitGroups || []).forEach(g => {
      const k = gKey(g);
      if (!gMap.has(k)) gMap.set(k, g);
      else {
        const cur = gMap.get(k);
        cur.members = Array.from(new Set([...(cur.members || []), ...(g.members || [])]));
        cur.expenses = mergeByKey(cur.expenses, g.expenses, e => e.syncId || `${e.description}|${e.totalAmount}|${e.paidBy}|${Math.round((e.dateMillis || 0) / 60000)}`);
        cur.settlements = mergeByKey(cur.settlements, g.settlements, s => s.syncId || `${s.from}|${s.to}|${s.amount}|${Math.round((s.dateMillis || 0) / 60000)}`);
        gMap.set(k, cur);
      }
    });
    const splitGroups = Array.from(gMap.values());
    const friends = mergeByKey(locOut.friends, rem.friends || [], f => f.syncId || String(f.name || "").trim().toLowerCase());
    const ignoredDuplicates = Array.from(new Set([
      ...(localSt.ignoredDuplicates || []),
      ...((rem.webPrefs && rem.webPrefs.ignoredDuplicates) || [])
    ]));
    const customTypes = mergeByKey(
      (localSt.prefs && localSt.prefs.customTypes) || [],
      (rem.webPrefs && rem.webPrefs.customTypes) || [],
      ct => typeof ct === "string" ? ct : (ct.key || ct.label || JSON.stringify(ct))
    );

    return {
      createdAtMillis: Math.max(Date.now(), rem.createdAtMillis || 0),
      currencySymbol: rem.currencySymbol || (localSt.prefs && localSt.prefs.currency) || "₹",
      decimalPlaces: rem.decimalPlaces != null ? rem.decimalPlaces : ((localSt.prefs && localSt.prefs.decimals) ?? 2),
      accounts, categories, transactions, budgets, splitGroups, friends,
      webPrefs: Object.assign({}, (localSt.prefs || {}), (rem.webPrefs || {}), { customTypes, ignoredDuplicates })
    };
  }

  global.MyMoneyCore = {
    crypto: { PREFIX, b64UrlEncode, b64UrlDecode, randHex, genKey, deriveTopic, encrypt, decrypt, chunkJson },
    sms: { parse: parseSms },
    csv: { importCsv, exportCsv },
    reconcile: { findDuplicatePairs },
    split: { computeSettlements },
    sync: { buildPayload, extractFromPayload, mergePayloads },
    drive: {
      BACKUP_FOLDER,
      CHANGELOG_FILE,
      CLOUD_SYNC_FILE,
      listBackups: driveListBackups,
      getFileMetaByName: driveGetFileMetaByName,
      downloadFile: driveDownloadFile,
      uploadOrUpdateJson: driveUploadOrUpdateJson,
      downloadByName: driveDownloadByName,
      downloadLatestBackup: driveDownloadLatestBackup,
      revokeToken: driveRevokeToken
    }
  };
})(typeof window !== "undefined" ? window : globalThis);
