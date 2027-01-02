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
      throw new Error(`Drive HTTP ${res.status}: ${body.slice(0, 120)}`);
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
    const r = await driveReq(`https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=modifiedTime%20desc&pageSize=25&fields=files(id,name,modifiedTime,size)`, token);
    return (await r.json()).files || [];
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
    const folderId = await driveFindFolder(token);
    if (!folderId) return null;
    const safe = fileName.replace(/'/g, "\\'");
    const q = encodeURIComponent(`'${folderId}' in parents and name = '${safe}' and trashed = false`);
    const found = await (await driveReq(`https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=1&fields=files(id)`, token)).json();
    if (!found.files || !found.files[0]) return null;
    return driveDownloadFile(token, found.files[0].id);
  }

  global.MyMoneyCore = {
    crypto: { PREFIX, b64UrlEncode, b64UrlDecode, randHex, genKey, deriveTopic, encrypt, decrypt, chunkJson },
    sms: { parse: parseSms },
    csv: { importCsv, exportCsv },
    reconcile: { findDuplicatePairs },
    split: { computeSettlements },
    drive: {
      CHANGELOG_FILE,
      listBackups: driveListBackups,
      downloadFile: driveDownloadFile,
      uploadOrUpdateJson: driveUploadOrUpdateJson,
      downloadByName: driveDownloadByName
    }
  };
})(typeof window !== "undefined" ? window : globalThis);
