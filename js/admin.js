(() => {
  "use strict";

  /* =========================================================
     Config
     ========================================================= */
  const onPages = location.hostname.endsWith(".github.io");
  const CONFIG = {
    owner: onPages ? location.hostname.split(".")[0] : "finkalink",
    repo: (onPages && location.pathname.split("/")[1]) || "benf-ceramics",
    branch: "main",
    recordsRepo: "benf-records",   // PRIVATE repo for owner names, prices paid, notes
    recordsPath: "records.json",
  };
  // SHA-256 of "benf-admin:" + PIN. The PIN keeps casual visitors out of this
  // screen; the GitHub token (stored only on Ben's devices) is what allows changes.
  const PIN_HASH = "c152bec4789f2dd9ce2bfb61cf66c88322d78b78085e58d997eb93cf0dd2b493";
  const TOKEN_KEY = "benf-admin-token";
  const UNLOCK_KEY = "benf-admin-unlocked";
  const FAIL_KEY = "benf-admin-fails";
  const MAX_PHOTO_PX = 1800;
  const PHOTO_QUALITY = 0.82;
  const NEW_LIMIT = 3;

  /* =========================================================
     Helpers
     ========================================================= */
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (n) => `$${Number(n || 0).toLocaleString("en-US")}`;
  const slug = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "piece";
  const rand = () => Math.random().toString(36).slice(2, 7);
  const STATUS = { available: "Available", reserved: "On hold", sold: "Sold", gifted: "Gifted", kept: "Kept" };
  const ARCHIVE = ["sold", "gifted", "kept"];
  const isArchived = (p) => ARCHIVE.includes(p.status);
  const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const RECORD_KEYS = ["owner", "contact", "date", "paid", "method", "delivery", "notes"];
  const store$ = {
    get: (k, s = localStorage) => { try { return s.getItem(k); } catch { return null; } },
    set: (k, v, s = localStorage) => { try { s.setItem(k, v); } catch { /* ignore */ } },
    del: (k, s = localStorage) => { try { s.removeItem(k); } catch { /* ignore */ } },
  };

  async function sha256(text) {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  let toastTimer;
  function toast(html, ms = 4200) {
    const t = $("#toast");
    t.innerHTML = html;
    t.hidden = false;
    clearTimeout(toastTimer);
    if (ms) toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }

  function confirmBox({ title, body, ok = "Delete", cancel = "Cancel", danger = true }) {
    const d = $("#confirm");
    $("#confirm-title").textContent = title;
    $("#confirm-body").textContent = body;
    const yes = $("#confirm-yes");
    yes.textContent = ok;
    yes.className = `btn ${danger ? "btn--danger" : ""}`;
    $("#confirm-no").textContent = cancel;
    d.showModal();
    return new Promise((resolve) => {
      const done = (v) => { d.close(); yes.onclick = no.onclick = null; resolve(v); };
      const no = $("#confirm-no");
      yes.onclick = () => done(true);
      no.onclick = () => done(false);
      d.oncancel = (e) => { e.preventDefault(); done(false); };
    });
  }

  function showScreen(name) {
    ["lock", "connect", "app"].forEach((s) => { $(`#screen-${s}`).hidden = s !== name; });
    if (name === "lock") setTimeout(() => $("#pin-input").focus({ preventScroll: true }), 50);
  }

  /* =========================================================
     State
     ========================================================= */
  let store = null;
  let data = { settings: {}, products: [] };
  let originals = new WeakMap();   // product object -> JSON at load / last publish
  let originalList = [];           // product objects present at load
  let originalSettings = "";
  const pending = new Map();       // "pending:id" -> { base64, url }
  const previews = new Map();      // published path -> local object URL (until the site rebuilds)
  const view = { show: "all", q: "" };
  let publishing = false;

  // Private archive records, keyed by catalog no. Lives in a separate private repo.
  let recordsStore = null;
  let records = {};
  let recordsSha = null;
  let originalRecords = "{}";
  let recordsState = "off";        // "ok" | "missing" | "noaccess" | "error" | "off"

  const isPending = (src) => typeof src === "string" && src.startsWith("pending:");

  function normalize(p) {
    return {
      no: String(p.no ?? "").trim(),
      name: p.name || "",
      category: p.category || "",
      shape: p.shape || "vase",
      price: Number(p.price) || 0,
      status: STATUS[p.status] ? p.status : "available",
      year: p.year ? Number(p.year) : new Date().getFullYear(),
      clay: p.clay || "",
      glaze: p.glaze || "",
      size: p.size || "",
      description: p.description || "",
      glazeColor: p.glazeColor || "#D8C7A8",
      clayColor: p.clayColor || "#B98A64",
      speckle: !!p.speckle,
      images: Array.isArray(p.images) ? p.images.filter(Boolean) : (p.image ? [p.image] : []),
      // Shown after the photos: { src, poster, w, h } (poster = the still shown before it plays)
      videos: Array.isArray(p.videos) ? p.videos.filter((v) => v && v.src) : [],
      hidden: !!p.hidden,
      // Crop per photo: { src: { s, x, y } } made in a 4:5 frame. Used on the piece page; the cover's also on its card
      crops: p.crops && typeof p.crops === "object" ? { ...p.crops } : {},
    };
  }

  function snapshot() {
    originals = new WeakMap();
    data.products.forEach((p) => originals.set(p, JSON.stringify(p)));
    originalList = [...data.products];
    originalSettings = JSON.stringify(data.settings);
    originalRecords = JSON.stringify(records);
  }

  function changes() {
    const changed = data.products.filter((p) => originals.get(p) !== JSON.stringify(p));
    const deleted = originalList.filter((p) => !data.products.includes(p));
    const settings = JSON.stringify(data.settings) !== originalSettings;
    const siteCount = changed.length + deleted.length + (settings ? 1 : 0);
    const recordsChanged = JSON.stringify(records) !== originalRecords;
    const recordsOnly = recordsChanged
      ? Object.keys({ ...records, ...JSON.parse(originalRecords) })
        .filter((no) => JSON.stringify(records[no]) !== JSON.stringify(JSON.parse(originalRecords)[no]))
        .filter((no) => !changed.some((p) => p.no === no)).length
      : 0;
    return { changed, deleted, settings, siteCount, recordsChanged, count: siteCount + recordsOnly };
  }

  /* Records: tidy a record, dropping empty fields; null when nothing is left */
  function cleanRecord(r) {
    const out = {};
    RECORD_KEYS.forEach((k) => {
      const v = r && r[k];
      if (v !== undefined && v !== null && String(v).trim() !== "") out[k] = k === "paid" ? Number(v) : String(v).trim();
    });
    return Object.keys(out).length ? out : null;
  }

  /* =========================================================
     1. PIN lock
     ========================================================= */
  function setupLock() {
    const input = $("#pin-input");
    const dots = $$("#pin-dots i");
    const hint = $("#pin-hint");
    let digits = "";
    let busy = false;

    const paint = () => dots.forEach((d, i) => d.classList.toggle("is-on", i < digits.length));

    function lockedFor() {
      const f = JSON.parse(store$.get(FAIL_KEY) || "{}");
      return f.until && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0;
    }
    function cooldown() {
      const s = lockedFor();
      $$("#keypad button").forEach((b) => { b.disabled = s > 0; });
      if (s > 0) {
        hint.textContent = `Too many tries. Wait ${s}s`;
        hint.classList.add("is-error");
        setTimeout(cooldown, 1000);
      } else if (hint.textContent.startsWith("Too many")) {
        hint.textContent = "Enter your PIN";
        hint.classList.remove("is-error");
      }
    }

    async function check() {
      busy = true;
      const ok = (await sha256(`benf-admin:${digits}`)) === PIN_HASH;
      if (ok) {
        store$.del(FAIL_KEY);
        store$.set(UNLOCK_KEY, "1", sessionStorage);
        digits = "";
        paint();
        busy = false;
        afterUnlock();
        return;
      }
      const f = JSON.parse(store$.get(FAIL_KEY) || "{}");
      f.n = (f.n || 0) + 1;
      if (f.n >= 5) { f.until = Date.now() + 30000; f.n = 0; }
      store$.set(FAIL_KEY, JSON.stringify(f));
      $("#pin-dots").classList.add("is-shake");
      hint.textContent = "Wrong PIN";
      hint.classList.add("is-error");
      setTimeout(() => {
        $("#pin-dots").classList.remove("is-shake");
        digits = "";
        paint();
        busy = false;
        cooldown();
      }, 420);
    }

    function press(k) {
      if (busy || lockedFor()) return;
      if (k === "del") digits = digits.slice(0, -1);
      else if (/^\d$/.test(k) && digits.length < 4) digits += k;
      hint.classList.remove("is-error");
      hint.textContent = "Enter your PIN";
      paint();
      if (digits.length === 4) check();
    }

    $("#keypad").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-key]");
      if (b) { press(b.dataset.key); input.focus({ preventScroll: true }); }
    });
    // Physical keyboard / phone number pad
    input.addEventListener("input", () => {
      const v = input.value.replace(/\D/g, "");
      input.value = "";
      [...v].forEach(press);
    });
    input.addEventListener("keydown", (e) => { if (e.key === "Backspace") { e.preventDefault(); press("del"); } });
    $("#screen-lock").addEventListener("click", () => input.focus({ preventScroll: true }));
    cooldown();
  }

  /* =========================================================
     2. Connect
     ========================================================= */
  function setupConnect() {
    $("#connect-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const token = $("#token").value.trim();
      const err = $("#connect-error");
      err.hidden = true;
      if (!token) return;
      const btn = $("#connect-btn");
      btn.disabled = true;
      btn.textContent = "Checking…";
      try {
        makeStores(token);
        await loadData();
        store$.set(TOKEN_KEY, token);
        $("#token").value = "";
        startApp();
      } catch (ex) {
        err.textContent = ex.message || "Couldn't connect.";
        err.hidden = false;
        store = null;
      } finally {
        btn.disabled = false;
        btn.textContent = "Connect";
      }
    });

    $("#demo-btn").addEventListener("click", async () => {
      store = new DemoStore();
      recordsStore = new DemoStore({ records: true });
      await loadData();
      startApp();
    });
  }

  async function afterUnlock() {
    const token = store$.get(TOKEN_KEY);
    if (!token) { showScreen("connect"); return; }
    makeStores(token);
    try {
      await loadData();
      startApp();
    } catch (ex) {
      showScreen("connect");
      const err = $("#connect-error");
      err.textContent = ex.kind === "auth" || ex.kind === "notfound"
        ? `${ex.message} Make a new token and paste it below.`
        : ex.message;
      err.hidden = false;
    }
  }

  /* =========================================================
     3. Data
     ========================================================= */
  function makeStores(token) {
    store = new GitHubStore({ ...CONFIG, token });
    recordsStore = new GitHubStore({ owner: CONFIG.owner, repo: CONFIG.recordsRepo, branch: CONFIG.branch, token, path: CONFIG.recordsPath });
  }

  /* Private records: a problem here never blocks editing the site */
  async function loadRecords() {
    records = {};
    recordsSha = null;
    if (!recordsStore) { recordsState = "off"; return; }
    try {
      const info = await recordsStore.repoInfo();
      if (!info) { recordsState = "missing"; return; }
      if (info.private === false) { recordsState = "public"; return; } // never write private notes to a public repo
      const res = await recordsStore.load(undefined, { allowMissing: true });
      records = res.data && typeof res.data === "object" ? res.data : {};
      recordsSha = res.sha;
      recordsState = "ok";
    } catch (e) {
      recordsState = e.kind === "auth" || e.kind === "notfound" ? "noaccess" : "error";
    }
  }

  async function loadData() {
    const res = await store.load();
    await loadRecords();
    data = {
      settings: { name: "BEN F", currency: "USD", heroPiece: "", newPieces: [], ...res.data.settings },
      products: (res.data.products || []).map(normalize),
    };
    pending.clear();
    snapshot();
  }

  // One work as written to the public file: "hidden" only when it's on, videos only if it has any, crops only for photos it still has
  function tidy({ hidden, crops, videos, ...p }) {
    const out = { ...p };
    if (videos && videos.length) out.videos = videos;
    const used = Object.fromEntries(Object.entries(crops || {}).filter(([src]) => p.images.includes(src)));
    if (Object.keys(used).length) out.crops = used;
    if (hidden) out.hidden = true;
    return out;
  }

  /* =========================================================
     Photos: display + processing
     ========================================================= */
  function imgSrc(src) {
    if (isPending(src)) return pending.get(src)?.url || "";
    return previews.get(src) || src;
  }
  function photoImg(src, alt = "") {
    const raw = !isPending(src) && store ? store.rawUrl(src) : "";
    return `<img src="${esc(imgSrc(src))}" alt="${esc(alt)}" data-raw="${esc(raw)}" loading="lazy" decoding="async">`;
  }
  // If a photo isn't on the live site yet, fall back to GitHub's copy
  document.addEventListener("error", (e) => {
    const img = e.target;
    if (img.tagName === "IMG" && img.dataset.raw && img.src !== img.dataset.raw) img.src = img.dataset.raw;
  }, true);

  function thumb(p) {
    const cover = p.images[0] || p.videos[0]?.poster;
    return cover ? photoImg(cover, p.name) : Pottery.svg(p, { label: p.name });
  }

  async function decode(file) {
    if ("createImageBitmap" in window) {
      try { return await createImageBitmap(file, { imageOrientation: "from-image" }); } catch { /* fall through */ }
    }
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  function addPending(base64, blob) {
    const id = `pending:${rand()}${rand()}`;
    pending.set(id, { base64, url: URL.createObjectURL(blob) });
    return id;
  }
  const blobToBase64 = (blob) => new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(",")[1]);
    fr.onerror = reject;
    fr.readAsDataURL(blob);
  });

  async function processVideo(file, opts) {
    const { video, poster, w, h, lostSound } = await StudioVideo.prepare(file, opts);
    const [v, p] = [await blobToBase64(video), await blobToBase64(poster)];
    return { entry: { src: addPending(v, video), poster: addPending(p, poster), w, h }, lostSound };
  }

  async function processPhoto(file) {
    const src = await decode(file);
    const w = src.width, h = src.height;
    const scale = Math.min(1, MAX_PHOTO_PX / Math.max(w, h));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
    if (src.close) src.close();
    const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", PHOTO_QUALITY));
    const base64 = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result).split(",")[1]);
      fr.onerror = reject;
      fr.readAsDataURL(blob);
    });
    const id = `pending:${rand()}${rand()}`;
    pending.set(id, { base64, url: URL.createObjectURL(blob) });
    return id;
  }

  /* =========================================================
     Works list
     ========================================================= */
  function sortedProducts() {
    return [...data.products].sort((a, b) => b.no.localeCompare(a.no, undefined, { numeric: true }));
  }

  function renderList() {
    const q = view.q.trim().toLowerCase();
    const matchesView = (p) => view.show === "all"
      || (view.show === "archive" ? isArchived(p) : p.status === view.show);
    const list = sortedProducts().filter((p) => matchesView(p) &&
      (!q || `${p.no} ${p.name} ${p.category} ${p.glaze} ${records[p.no]?.owner || ""}`.toLowerCase().includes(q)));

    const total = data.products.length;
    const avail = data.products.filter((p) => p.status === "available").length;
    const archived = data.products.filter(isArchived);
    const raised = archived.reduce((sum, p) => sum + (p.status === "sold" ? Number(records[p.no]?.paid) || 0 : 0), 0);
    const homes = data.products.filter((p) => ["sold", "gifted"].includes(p.status)).length;
    $("#works-title").textContent = `${total} work${total === 1 ? "" : "s"} · ${avail} available`;
    $("#stats").textContent = archived.length
      ? `${homes} out in the world${raised ? ` · ${money(raised)} raised for classes & studio time` : ""}`
      : "";

    $("#works").innerHTML = list.map((p) => {
      const changed = originals.get(p) !== JSON.stringify(p) || JSON.stringify(records[p.no]) !== JSON.stringify(JSON.parse(originalRecords)[p.no]);
      const r = records[p.no] || {};
      const who = { sold: "Sold to", gifted: "Given to", reserved: "Held for" }[p.status];
      const meta = (isArchived(p) || p.status === "reserved") && (r.owner || r.paid || r.date)
        ? [r.owner && who ? `${who} ${esc(r.owner)}` : "", r.paid ? money(r.paid) : "", r.date ? esc(r.date) : ""].filter(Boolean).join(" · ")
        : `${money(p.price)}${p.glaze ? ` · ${esc(p.glaze)}` : ""}`;
      const tags = [
        data.settings.heroPiece === p.no ? '<span class="tag">Top</span>' : "",
        (data.settings.newPieces || []).includes(p.no) ? '<span class="tag tag--plain">New</span>' : "",
        p.hidden ? '<span class="tag tag--plain">Hidden</span>' : "",
      ].join("");
      return `
        <li class="work${changed ? " is-changed" : ""}" data-no="${esc(p.no)}">
          <button type="button" class="work__thumb" data-edit aria-label="Edit ${esc(p.name)}">${thumb(p)}</button>
          <button type="button" class="work__main" data-edit>
            <span class="work__no">No. ${esc(p.no)} · ${esc(p.category)}${p.images.length ? ` · ${p.images.length} photo${p.images.length === 1 ? "" : "s"}` : ""}${p.videos.length ? ` · ${p.videos.length === 1 ? "video" : `${p.videos.length} videos`}` : ""}</span>
            <span class="work__name">${esc(p.name) || "<em>Untitled</em>"}${tags}</span>
            <span class="work__meta">${meta}</span>
          </button>
          <div class="work__side">
            <label class="sr-only" for="st-${esc(p.no)}">Status of ${esc(p.name)}</label>
            <select class="status-select" id="st-${esc(p.no)}" data-status data-v="${p.status}">
              ${Object.entries(STATUS).map(([v, t]) => `<option value="${v}"${v === p.status ? " selected" : ""}>${t}</option>`).join("")}
            </select>
            <button type="button" class="btn btn--ghost btn--sm work__edit" data-edit>Edit</button>
          </div>
        </li>`;
    }).join("");
    $("#works-empty").hidden = list.length > 0;
    updateState();
  }

  function updateState() {
    const c = changes();
    const el = $("#state");
    const btn = $("#publish-btn");
    if (publishing) return;
    el.classList.toggle("is-dirty", c.count > 0);
    el.textContent = c.count
      ? `${c.count} unpublished change${c.count === 1 ? "" : "s"}`
      : store?.demo ? "Practice mode" : "Everything is published";
    btn.disabled = c.count === 0;
    btn.textContent = c.count ? `Publish${c.count > 1 ? ` ${c.count}` : ""}` : "Publish";
    $("#discard-btn").hidden = c.count === 0;
  }

  function setupList() {
    $("#works").addEventListener("click", (e) => {
      const row = e.target.closest(".work");
      if (row && e.target.closest("[data-edit]")) openEditor(data.products.find((p) => p.no === row.dataset.no));
    });
    $("#works").addEventListener("change", (e) => {
      const sel = e.target.closest("[data-status]");
      if (!sel) return;
      const p = data.products.find((x) => x.no === sel.closest(".work").dataset.no);
      p.status = sel.value;
      renderList();
      if (["sold", "gifted", "reserved"].includes(p.status) && recordsState === "ok" && !records[p.no]?.owner) {
        // Open the work so its new owner can be noted right away
        openEditor(p, { focusRecord: true });
        toast(`No. ${esc(p.no)} marked <strong>${STATUS[p.status]}</strong>. Add who has it, or tap Save to skip.`);
      } else {
        toast(`No. ${esc(p.no)} marked <strong>${STATUS[p.status]}</strong>. Publish when you're ready.`);
      }
    });
    $("#search").addEventListener("input", (e) => { view.q = e.target.value; renderList(); });
    $$(".admin-tools .seg button").forEach((b) => b.addEventListener("click", () => {
      view.show = b.dataset.show;
      $$(".admin-tools .seg button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      renderList();
    }));
    $("#add-btn").addEventListener("click", () => openEditor(null));
  }

  /* =========================================================
     Editor
     ========================================================= */
  const editor = $("#editor");
  const form = $("#editor-form");
  let target = null;          // product being edited (null = new)
  let draft = null;           // working copy
  let draftTop = null;        // photo shown first when this work is featured at the top
  let preparing = null;       // AbortController while a video is being converted
  let draftCrops = {};        // homepage crop per photo of the featured work: { src: { s, x, y } }

  function nextNo() {
    const nums = data.products.map((p) => parseInt(p.no, 10)).filter((n) => !isNaN(n));
    return String((nums.length ? Math.max(...nums) : 0) + 1).padStart(3, "0");
  }

  /* Which record fields each status uses, and how they're labeled */
  const RECORD_LAYOUT = {
    reserved: { title: "Hold", owner: "Held for", date: "Held since", paid: "Agreed price ($)", fields: ["owner", "contact", "date", "paid", "notes"] },
    sold: { title: "Sale record", owner: "Sold to", date: "Date sold", paid: "Price paid ($)", fields: ["owner", "contact", "date", "paid", "method", "delivery", "notes"] },
    gifted: { title: "Gift record", owner: "Given to", date: "Date given", fields: ["owner", "contact", "date", "delivery", "notes"] },
    kept: { title: "Keeping it", date: "Kept since", notes: "Why I'm keeping it", fields: ["date", "notes"] },
  };

  function renderRecord() {
    const status = form.querySelector('input[name="status"]:checked')?.value || "available";
    const layout = RECORD_LAYOUT[status];
    const section = $("#record");
    section.hidden = !layout;
    if (!layout) return;
    $("#record-title").textContent = layout.title;
    $("#r-owner-label").textContent = layout.owner || "Owner";
    $("#r-date-label").textContent = layout.date || "Date";
    $("#r-paid-label").textContent = layout.paid || "Price paid ($)";
    $("#r-notes-label").textContent = layout.notes || "Notes";
    $$("#record-fields [data-r]").forEach((el) => { el.hidden = !layout.fields.includes(el.dataset.r); });
    $("#r-paid").placeholder = draft.price ? `Suggested ${money(draft.price)}` : "";

    const setup = $("#record-setup");
    const ok = recordsState === "ok";
    const msg = {
      missing: `Private records need a private GitHub repository named <strong>${CONFIG.recordsRepo}</strong>. Once it exists and your access token includes it, these fields will save.`,
      noaccess: `Your access token can't open the private <strong>${CONFIG.recordsRepo}</strong> repository. Edit the token on GitHub and add that repository (Contents: Read and write).`,
      public: `<strong>${CONFIG.recordsRepo}</strong> is a public repository, so records are switched off to keep them private. Make it private on GitHub.`,
      error: "Couldn't load your private records right now. Reload the page to try again.",
      off: "Private records aren't available in this mode.",
    }[recordsState];
    setup.hidden = ok;
    setup.innerHTML = ok ? "" : msg || "";
    $$("#record-fields input, #record-fields select, #record-fields textarea").forEach((el) => { el.disabled = !ok; });
  }

  function fillRecord(r = {}) {
    RECORD_KEYS.forEach((k) => { form.elements[`r_${k}`].value = r[k] ?? ""; });
  }
  function readRecord() {
    const r = {};
    RECORD_KEYS.forEach((k) => { r[k] = form.elements[`r_${k}`].value; });
    return r;
  }

  /* ---------- Not losing work ----------
     Esc or Cancel with unsaved edits asks first. If the editor closes anyway, the edits are kept
     and come back the next time that work is opened. */
  let editorBase = "";     // the editor's contents when it opened
  let stash = null;        // unsaved edits from an editor that closed: { no, draft, record, isNew, isHero, top, crops, aspect }
  let closingOk = false;   // the editor is closing on purpose (saved or discarded)

  function editorSnapshot() {
    readForm();
    const f = form.elements;
    return { draft: structuredClone(draft), record: readRecord(), isNew: f.isNew.checked, isHero: f.isHero.checked,
      top: draftTop, crops: structuredClone(draftCrops), aspect: draftAspect };
  }
  const editorDirty = () => editor.open && (!!preparing || JSON.stringify(editorSnapshot()) !== editorBase);

  function fillForm(isNew, isHero, record) {
    const f = form.elements;
    ["name", "no", "price", "category", "year", "clay", "glaze", "size", "description", "shape", "glazeColor", "clayColor"]
      .forEach((k) => { f[k].value = draft[k] ?? ""; });
    form.querySelector(`input[name="status"][value="${draft.status}"]`).checked = true;
    f.speckle.checked = !!draft.speckle;
    f.isNew.checked = isNew;
    f.isHero.checked = isHero;
    f.isHidden.checked = !!draft.hidden;
    fillRecord(record || {});
  }

  function closeEditor() {
    if (!editor.open) return;
    closingOk = true;
    editor.close();
  }
  let askingToClose = false;  async function requestCloseEditor() {
    if (askingToClose) return;
    if (!editorDirty()) { closeEditor(); return; }
    askingToClose = true;
    const discard = await confirmBox({
      title: "Discard your changes?",
      body: "You have edits to this work that aren't saved yet.",
      ok: "Discard", cancel: "Keep editing",
    });
    askingToClose = false;
    if (editor.open) { if (discard) closeEditor(); return; }
    // The browser closed the editor anyway (a quick second Esc can force that); its edits were kept
    if (discard) stash = null;
    else if (stash) openEditor(target);
  }

  function openEditor(p, { focusRecord = false } = {}) {
    target = p;
    draft = p ? structuredClone(p) : normalize({
      no: nextNo(), status: "available", year: new Date().getFullYear(), shape: "mug",
      glazeColor: "#D8C7A8", clayColor: "#B98A64",
    });
    $("#editor-title").textContent = p ? `No. ${p.no}` : "New work";
    $("#delete-wrap").hidden = !p;
    $("#editor-error").hidden = true;

    const f = form.elements;
    fillForm(p ? (data.settings.newPieces || []).includes(p.no) : true, p ? data.settings.heroPiece === p.no : false, p ? records[p.no] : {});
    if (focusRecord && !f.r_date.value && ["sold", "gifted", "reserved"].includes(draft.status)) f.r_date.value = today();
    draftTop = f.isHero.checked && draft.images.includes(data.settings.heroPhoto)
      ? data.settings.heroPhoto
      : draft.images[0] || null;
    draftCrops = {};
    draftAspect = (f.isHero.checked && data.settings.heroAspect) || SHAPES.tall;
    if (f.isHero.checked) {
      Object.entries(data.settings.heroCrops || {}).forEach(([src, c]) => { if (draft.images.includes(src)) draftCrops[src] = { ...c }; });
    }
    $$(".is-touched", form).forEach((el) => el.classList.remove("is-touched"));
    editorBase = JSON.stringify(editorSnapshot());

    // Pick up edits left behind when this work's editor last closed without saving
    const restoring = stash && (p ? stash.no === p.no : stash.no === null);
    if (restoring) {
      draft = structuredClone(stash.draft);
      fillForm(stash.isNew, stash.isHero, stash.record);
      draftTop = stash.top;
      draftCrops = structuredClone(stash.crops);
      draftAspect = stash.aspect;
      stash = null;
    }

    $("#categories").innerHTML = [...new Set(data.products.map((x) => x.category).filter(Boolean))]
      .map((c) => `<option value="${esc(c)}">`).join("");

    renderPhotos();
    renderDrawing();
    renderRecord();
    $("#drawing").open = draft.images.length === 0 && !p;
    closingOk = false;
    editor.showModal();
    $(".sheet__body", editor).scrollTop = 0;
    if (restoring) toast("Picked up your unsaved edits. Tap Cancel to discard them.", 5200);
    if (!p) setTimeout(() => f.name.focus(), 60);
    if (focusRecord && !$("#record").hidden) {
      setTimeout(() => {
        $("#record").scrollIntoView({ block: "start" });
        if (recordsState === "ok") (f.r_owner.closest("[data-r]").hidden ? f.r_notes : f.r_owner).focus({ preventScroll: true });
      }, 80);
    }
  }

  function readForm() {
    const f = form.elements;
    Object.assign(draft, {
      name: f.name.value.trim(),
      no: f.no.value.trim(),
      price: Number(f.price.value),
      category: f.category.value.trim(),
      year: f.year.value ? Number(f.year.value) : "",
      clay: f.clay.value.trim(),
      glaze: f.glaze.value.trim(),
      size: f.size.value.trim(),
      description: f.description.value.trim(),
      shape: f.shape.value,
      glazeColor: f.glazeColor.value,
      clayColor: f.clayColor.value,
      speckle: f.speckle.checked,
      status: form.querySelector('input[name="status"]:checked')?.value || "available",
      hidden: f.isHidden.checked,
    });
  }

  function validate() {
    const f = form.elements;
    const problems = [];
    if (!draft.name) { problems.push("Add a name."); f.name.classList.add("is-touched"); }
    if (!draft.no) { problems.push("Add a catalog number."); f.no.classList.add("is-touched"); }
    else if (data.products.some((p) => p !== target && p.no === draft.no)) {
      problems.push(`No. ${draft.no} is already used by another work.`); f.no.classList.add("is-touched");
    }
    if (f.price.value === "" || isNaN(draft.price) || draft.price < 0) { problems.push("Add a price."); f.price.classList.add("is-touched"); }
    if (!draft.category) { problems.push("Add a type, like Mugs or Bowls."); f.category.classList.add("is-touched"); }
    return problems;
  }

  function renderDrawing() {
    $("#drawing-preview").innerHTML = Pottery.svg(draft, { label: "Drawing preview" });
  }

  function renderPhotos() {
    const imgs = draft.images;
    const arrowL = '<svg viewBox="0 0 24 24"><path d="M15 5 8 12l7 7"/></svg>';
    const arrowR = '<svg viewBox="0 0 24 24"><path d="m9 5 7 7-7 7"/></svg>';
    const cross = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    const featured = form.elements.isHero.checked && imgs.length > 0;
    if (!imgs.includes(draftTop)) draftTop = imgs[0] || null;
    $("#photo-top-hint").hidden = !featured;
    $("#photos").innerHTML = imgs.map((src, i) => `
      <li class="photo" draggable="true" data-i="${i}">
        ${photoImg(src, `Photo ${i + 1}`)}
        ${i === 0 ? '<span class="photo__cover">Cover</span>' : ""}
        ${featured ? `<button type="button" class="photo__top" data-top aria-pressed="${src === draftTop}"
          aria-label="Show photo ${i + 1} first at the top of the homepage">${src === draftTop ? "★ Top photo" : "Use at top"}</button>
          <button type="button" class="photo__crop${draftCrops[src] ? " is-set" : ""}" data-crop
            aria-label="Adjust how photo ${i + 1} is cropped at the top of the homepage">${draftCrops[src] ? "Top crop ✓" : "Crop top"}</button>` : ""}
        <button type="button" class="photo__cardcrop${draft.crops[src] ? " is-set" : ""}" data-cardcrop
          aria-label="Crop photo ${i + 1}">${draft.crops[src] ? "Cropped ✓" : "Crop"}</button>
        <div class="photo__tools">
          <button type="button" data-move="-1" aria-label="Move photo ${i + 1} earlier" ${i === 0 ? "disabled" : ""}>${arrowL}</button>
          <button type="button" data-remove class="is-remove" aria-label="Remove photo ${i + 1}">${cross}</button>
          <button type="button" data-move="1" aria-label="Move photo ${i + 1} later" ${i === imgs.length - 1 ? "disabled" : ""}>${arrowR}</button>
        </div>
      </li>`).join("") + draft.videos.map((v, i) => `
      <li class="photo photo--video" data-v="${i}">
        <video src="${esc(imgSrc(v.src))}" poster="${esc(imgSrc(v.poster))}" preload="none" playsinline loop></video>
        <span class="photo__cover">Video</span>
        <button type="button" class="photo__play" data-play aria-label="Play video ${i + 1}">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>
        </button>
        <div class="photo__tools">
          <button type="button" data-remove-video class="is-remove" aria-label="Remove video ${i + 1}">${cross}</button>
        </div>
      </li>`).join("") + `
      <li><button type="button" class="photo photo--add${preparing ? " photo--busy" : ""}" id="add-photo">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>
        Add photos or&nbsp;video
      </button></li>`;
    // With a single photo there's nothing to choose between
    if (imgs.length < 2) $$("#photos [data-top]").forEach((b) => b.remove());
    // Tiles are 4:5 like the crop frame, so a cropped photo's tile shows exactly its crop
    $$("#photos .photo[data-i]").forEach((li) => {
      const c = draft.crops[imgs[+li.dataset.i]], img = li.querySelector("img");
      if (!c || !img) return;
      img.classList.add("is-cropped");
      img.style.cssText = `--s:${c.s};--x:${c.x};--y:${c.y}`;
    });
  }

  /* ---------- Homepage crop (featured work) ----------
     Frame is 4:5 like the homepage. Crop = { s: image width ÷ frame width, x/y: image point (%) at the frame center } */
  // Homepage frame shapes (width / height). The photo always covers the frame: no white space.
  const SHAPES = { tall: "4/5", square: "1/1", wide: "4/3" };
  const ratio = (a) => { const [w, h] = String(a || "4/5").split("/").map(Number); return w && h ? w / h : 0.8; };
  let draftAspect = SHAPES.tall;
  // mode "card": the piece's card photo (always a tall 4:5 frame); "hero": homepage top (shape is choosable)
  const crop = { src: null, s: 1, x: 50, y: 50, aspect: 4 / 3, cover: 1, mode: "hero" };
  const frameAspect = () => (crop.mode === "card" ? SHAPES.tall : draftAspect);

  // Keep the photo covering the frame: zoom at least "fill", and no panning past an edge
  function clampCrop() {
    const F = ratio(frameAspect()), A = crop.aspect;
    crop.cover = Math.max(1, A / F);
    crop.s = Math.max(crop.cover, crop.s);
    const halfX = 50 / crop.s;                 // half the visible width, in % of the image
    const halfY = (50 * A) / (crop.s * F);     // half the visible height, in % of the image
    crop.x = Math.min(100 - halfX, Math.max(halfX, crop.x));
    crop.y = Math.min(100 - halfY, Math.max(halfY, crop.y));
  }

  function paintCrop() {
    clampCrop();
    const img = $("#crop-img");
    $("#crop-frame").style.aspectRatio = frameAspect().replace("/", " / ");
    img.style.setProperty("--s", crop.s);
    img.style.setProperty("--x", crop.x);
    img.style.setProperty("--y", crop.y);
    const zoom = $("#crop-zoom");
    zoom.min = crop.cover.toFixed(3);
    zoom.max = (crop.cover * 3).toFixed(3);
    zoom.value = crop.s;
    $$("#crop-shapes [data-shape]").forEach((b) => b.setAttribute("aria-pressed", String(SHAPES[b.dataset.shape] === draftAspect)));
  }

  function openCrop(src, mode = "hero") {
    const img = $("#crop-img");
    crop.mode = mode;
    const card = mode === "card";
    const isCover = draft.images[0] === src;
    $("#crop-title").textContent = card ? `Crop photo ${draft.images.indexOf(src) + 1}` : "Crop for the top of the homepage";
    $("#crop-intro").textContent = card
      ? `Drag to move and use the slider to zoom. The piece page shows just what's in the frame${isCover ? ", and so does this piece's card in the gallery" : ""}. Leave it alone and the whole photo shows${isCover ? " (the card centers it automatically)" : ""}.`
      : "Pick a frame shape, then drag to move and use the slider to zoom. What's inside the frame is exactly what the homepage shows.";
    $("#crop-shapes").hidden = card;
    $("#crop-shape-note").hidden = card;
    const start = () => {
      crop.src = src;
      crop.aspect = img.naturalWidth / img.naturalHeight || 4 / 3;
      const saved = card ? draft.crops[src] : draftCrops[src];
      Object.assign(crop, saved ? { s: saved.s, x: saved.x, y: saved.y } : { s: 0, x: 50, y: 50 }); // s: 0 → clamps to "fill"
      paintCrop();
    };
    img.onload = start;
    img.src = imgSrc(src);
    if (img.complete && img.naturalWidth) start();
    $("#cropper").showModal();
  }

  function setupCrop() {
    const frame = $("#crop-frame");
    const clamp = (v) => Math.max(0, Math.min(100, v));
    let drag = null;
    frame.addEventListener("pointerdown", (e) => {
      drag = { x: e.clientX, y: e.clientY, cx: crop.x, cy: crop.y };
      frame.setPointerCapture(e.pointerId);
      frame.classList.add("is-dragging");
    });
    frame.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const w = frame.clientWidth * crop.s;           // shown image width in px
      const h = w / crop.aspect;
      crop.x = clamp(drag.cx - ((e.clientX - drag.x) / w) * 100);
      crop.y = clamp(drag.cy - ((e.clientY - drag.y) / h) * 100);
      paintCrop();
    });
    const end = () => { drag = null; frame.classList.remove("is-dragging"); };
    frame.addEventListener("pointerup", end);
    frame.addEventListener("pointercancel", end);
    // Arrow keys nudge for keyboard users
    frame.addEventListener("keydown", (e) => {
      const step = e.shiftKey ? 5 : 1;
      const moves = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
      if (!moves) return;
      e.preventDefault();
      crop.x = clamp(crop.x + moves[0]);
      crop.y = clamp(crop.y + moves[1]);
      paintCrop();
    });
    $("#crop-zoom").addEventListener("input", (e) => { crop.s = Number(e.target.value); paintCrop(); });
    $("#crop-shapes").addEventListener("click", (e) => {
      const b = e.target.closest("[data-shape]");
      if (!b) return;
      if (SHAPES[b.dataset.shape] !== draftAspect) {
        // Crops made for the old shape don't fit the new one: start the others fresh (filled, centered)
        Object.keys(draftCrops).forEach((src) => { if (src !== crop.src) delete draftCrops[src]; });
      }
      draftAspect = SHAPES[b.dataset.shape];  // one shape for all of this work's homepage photos
      crop.s = 0;                              // start the new shape filled and centered
      crop.x = 50; crop.y = 50;
      paintCrop();
    });
    $("#crop-reset").addEventListener("click", () => { Object.assign(crop, { s: 0, x: 50, y: 50 }); paintCrop(); });
    $("#crop-cancel").addEventListener("click", () => $("#cropper").close());
    $("#crop-save").addEventListener("click", () => {
      const r = (v, d) => Math.round(v * 10 ** d) / 10 ** d;
      const isDefault = Math.abs(crop.s - crop.cover) < 0.005 && Math.abs(crop.x - 50) < 0.5 && Math.abs(crop.y - 50) < 0.5;
      const target = crop.mode === "card" ? draft.crops : draftCrops;   // untouched = automatic (centered)
      if (isDefault) delete target[crop.src];
      else target[crop.src] = { s: r(crop.s, 3), x: r(crop.x, 1), y: r(crop.y, 1) };
      $("#cropper").close();
      renderPhotos();
    });
  }

  async function addFiles(files) {
    const all = [...files];
    const videos = all.filter(StudioVideo.isVideo);
    const list = all.filter((f) => !videos.includes(f) && (f.type.startsWith("image/") || /\.(heic|heif)$/i.test(f.name)));
    if (preparing) { toast("A video is still being prepared. Add more when it's done."); return; }
    if (list.length) await addPhotos(list);
    if (videos.length) await addVideos(videos);
  }

  /* Converting a video takes a while, so it can be stopped by closing the editor,
     and Save and Publish wait for it. */
  async function addVideos(files) {
    if (!editor.open) return;
    const status = $("#photo-status");
    const mine = draft;
    const job = preparing = new AbortController();
    const sound = $("#keep-sound").checked;
    const problems = [];
    let done = 0;
    renderPhotos();
    for (const [i, file] of files.entries()) {
      const label = `Preparing video${files.length > 1 ? ` ${i + 1} of ${files.length}` : ""}…`;
      status.textContent = label;
      try {
        const { entry, lostSound } = await processVideo(file, {
          sound, signal: job.signal,
          onProgress: (p) => { if (!job.signal.aborted) status.textContent = `${label} ${Math.round(p * 100)}%`; },
        });
        if (job.signal.aborted) return;
        mine.videos.push(entry);
        done++;
        if (lostSound) problems.push("Its sound couldn't be converted, so it will play silently.");
      } catch (ex) {
        if (job.signal.aborted) return;
        console.error(ex);
        problems.push(ex instanceof StudioVideo.VideoError ? ex.message : "This video couldn't be converted. Try an MP4 or MOV.");
      }
      renderPhotos();
    }
    preparing = null;
    renderPhotos();
    status.textContent = [done ? `${done === 1 ? "Video" : `${done} videos`} added.` : "", ...problems].filter(Boolean).join(" ");
    if (!problems.length) setTimeout(() => { if (!preparing) status.textContent = ""; }, 3000);
  }

  async function addPhotos(list) {
    const status = $("#photo-status");
    const add = $("#add-photo");
    add.classList.add("photo--busy");
    let done = 0, failed = 0;
    for (const file of list) {
      status.textContent = `Preparing photo ${done + failed + 1} of ${list.length}…`;
      try {
        draft.images.push(await processPhoto(file));
        done++;
      } catch {
        failed++;
      }
      renderPhotos();
    }
    status.textContent = failed
      ? `${failed} photo${failed === 1 ? "" : "s"} couldn't be read. Try JPEG or PNG.`
      : `${done} photo${done === 1 ? "" : "s"} added.`;
    setTimeout(() => { if (!failed) status.textContent = ""; }, 3000);
  }

  function setupEditor() {
    const fileInput = $("#file-input");
    const photos = $("#photos");

    photos.addEventListener("click", (e) => {
      if (e.target.closest("#add-photo")) { fileInput.click(); return; }
      const vid = e.target.closest(".photo[data-v]");
      if (vid) {
        if (e.target.closest("[data-remove-video]")) {
          draft.videos.splice(+vid.dataset.v, 1);
          renderPhotos();
        } else if (e.target.closest("[data-play]")) {
          const v = $("video", vid);
          if (v.paused) v.play().catch(() => toast("This video isn't on the site yet. Try again in a minute."));
          else v.pause();
          vid.classList.toggle("is-playing", !v.paused);
        }
        return;
      }
      const li = e.target.closest(".photo[data-i]");
      if (!li) return;
      const i = +li.dataset.i;
      const mv = e.target.closest("[data-move]");
      if (mv) {
        const j = i + Number(mv.dataset.move);
        [draft.images[i], draft.images[j]] = [draft.images[j], draft.images[i]];
        renderPhotos();
      }
      if (e.target.closest("[data-remove]")) {
        const [src] = draft.images.splice(i, 1);
        delete draft.crops[src];
        delete draftCrops[src];
        renderPhotos();
      }
      if (e.target.closest("[data-top]")) {
        draftTop = draft.images[i];
        renderPhotos();
      }
      if (e.target.closest("[data-crop]")) openCrop(draft.images[i], "hero");
      if (e.target.closest("[data-cardcrop]")) openCrop(draft.images[i], "card");
    });
    // Show or hide the top-photo buttons as "Feature at the top" is ticked
    form.elements.isHero.addEventListener("change", renderPhotos);
    fileInput.addEventListener("change", () => { addFiles(fileInput.files); fileInput.value = ""; });

    // Drag to reorder, or drop new files anywhere on the photo grid
    let dragFrom = null;
    photos.addEventListener("dragstart", (e) => {
      const li = e.target.closest(".photo[data-i]");
      if (!li) return;
      dragFrom = +li.dataset.i;
      li.classList.add("is-dragging");
      e.dataTransfer.effectAllowed = "move";
    });
    photos.addEventListener("dragend", () => { dragFrom = null; $$(".photo", photos).forEach((x) => x.classList.remove("is-dragging", "is-over")); });
    photos.addEventListener("dragover", (e) => {
      e.preventDefault();
      const li = e.target.closest(".photo");
      $$(".photo", photos).forEach((x) => x.classList.toggle("is-over", x === li));
    });
    photos.addEventListener("dragleave", (e) => { if (!photos.contains(e.relatedTarget)) $$(".photo", photos).forEach((x) => x.classList.remove("is-over")); });
    photos.addEventListener("drop", (e) => {
      e.preventDefault();
      $$(".photo", photos).forEach((x) => x.classList.remove("is-over"));
      if (e.dataTransfer.files && e.dataTransfer.files.length) { addFiles(e.dataTransfer.files); return; }
      const li = e.target.closest(".photo[data-i]");
      if (dragFrom === null || !li) return;
      const to = +li.dataset.i;
      const [m] = draft.images.splice(dragFrom, 1);
      draft.images.splice(to, 0, m);
      renderPhotos();
    });

    // Live drawing preview
    form.addEventListener("input", (e) => {
      if (["shape", "glazeColor", "clayColor", "speckle"].includes(e.target.name)) { readForm(); renderDrawing(); }
      if (e.target.name === "status") {
        // Date it when it leaves the studio
        if (["sold", "gifted", "reserved"].includes(e.target.value) && !form.elements.r_date.value) form.elements.r_date.value = today();
        renderRecord();
      }
      e.target.classList.remove("is-touched");
    });

    // Save keeps the change here until you publish; Publish sends just this work to the site now
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const publishNow = e.submitter?.value === "publish";
      if (preparing) { toast("The video is still being prepared. Try again when it's done."); return; }
      readForm();
      const problems = validate();
      const err = $("#editor-error");
      if (problems.length) {
        err.textContent = problems.join(" ");
        err.hidden = false;
        err.scrollIntoView({ block: "center", behavior: "smooth" });
        return;
      }
      if (publishNow && publishing) {
        toast("Another publish is still running. Try again in a moment.");
        return;
      }
      const piece = saveDraft({ quiet: publishNow });
      closeEditor();
      if (publishNow) publishSelection({ single: true, pieces: [piece], deleted: [] });
    });

    // Esc and Cancel ask before throwing away edits
    $$("[data-close]", editor).forEach((b) => b.addEventListener("click", requestCloseEditor));
    editor.addEventListener("cancel", (e) => { e.preventDefault(); requestCloseEditor(); });
    // If the editor closes some other way with unsaved edits, keep them for next time
    editor.addEventListener("close", () => {
      if (preparing) { preparing.abort(); preparing = null; }
      $$("#photos video").forEach((v) => v.pause());
      $("#photo-status").textContent = "";
      if (closingOk) { closingOk = false; return; }
      const snap = editorSnapshot();
      if (JSON.stringify(snap) === editorBase) return;
      stash = { no: target ? target.no : null, ...snap };
      toast(`Your unsaved edits are kept. Open ${target ? `No. ${esc(target.no)}` : "Add a work"} again to pick up where you left off.`, 6000);
    });

    $("#delete-btn").addEventListener("click", async () => {
      const ok = await confirmBox({
        title: `Delete No. ${target.no}?`,
        body: `${target.name} and its photos and videos will be removed from the site when you publish.`,
      });
      if (!ok) return;
      data.products = data.products.filter((p) => p !== target);
      const s = data.settings;
      s.newPieces = (s.newPieces || []).filter((n) => n !== target.no);
      if (s.heroPiece === target.no) { s.heroPiece = ""; s.heroPhoto = ""; delete s.heroCrops; delete s.heroAspect; }
      delete records[target.no];
      closeEditor();
      renderList();
      toast(`Deleted No. ${esc(target.no)}. Publish to update the site.`);
    });
  }

  function saveDraft({ quiet = false } = {}) {
    const f = form.elements;
    const s = data.settings;
    const oldNo = target ? target.no : null;

    if (target) {
      Object.keys(target).forEach((k) => delete target[k]);
      Object.assign(target, draft);
    } else {
      target = draft;
      data.products.push(target);
    }

    // Private record: follows the work if it's renumbered; dropped if it's back on the shelf
    if (recordsState === "ok") {
      const rec = target.status === "available" ? null : cleanRecord(readRecord());
      if (oldNo && oldNo !== target.no) delete records[oldNo];
      if (rec) records[target.no] = rec;
      else delete records[target.no];
    }

    // Keep homepage references in step with a renumbered work
    s.newPieces = (s.newPieces || []).map((n) => (n === oldNo ? target.no : n));
    if (oldNo && s.heroPiece === oldNo) s.heroPiece = target.no;

    let note = "";
    if (f.isNew.checked) {
      if (!s.newPieces.includes(target.no)) s.newPieces.push(target.no);
    } else {
      s.newPieces = s.newPieces.filter((n) => n !== target.no);
    }
    s.newPieces = s.newPieces
      .filter((n) => data.products.some((p) => p.no === n))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    if (s.newPieces.length > NEW_LIMIT) {
      if (s.newPieces.indexOf(target.no) >= NEW_LIMIT) note = ` Only the ${NEW_LIMIT} newest show under "New from the kiln".`;
      s.newPieces = s.newPieces.slice(0, NEW_LIMIT);
    }
    if (f.isHero.checked) {
      s.heroPiece = target.no;
      s.heroPhoto = target.images.includes(draftTop) ? draftTop : target.images[0] || "";
      const crops = {};
      target.images.forEach((src) => { if (draftCrops[src]) crops[src] = draftCrops[src]; });
      if (Object.keys(crops).length) s.heroCrops = crops; else delete s.heroCrops;
      if (draftAspect !== SHAPES.tall) s.heroAspect = draftAspect; else delete s.heroAspect;
    } else if (s.heroPiece === target.no) {
      s.heroPiece = "";
      s.heroPhoto = "";
      delete s.heroCrops;
      delete s.heroAspect;
    }

    renderList();
    if (!quiet || note) toast(`Saved No. ${esc(target.no)}.${note}${quiet ? "" : " Publish when you're ready."}`, 5200);
    return target;
  }

  /* =========================================================
     Settings
     ========================================================= */
  function setupSettings() {
    const d = $("#settings");
    const f = $("#settings-form");
    $("#settings-btn").addEventListener("click", () => {
      closeMenu();
      f.elements.email.value = data.settings.email || "";
      f.elements.venmo.value = data.settings.venmo || "";
      f.elements.web3formsKey.value = data.settings.web3formsKey || "";
      d.showModal();
    });
    $$("[data-close]", d).forEach((b) => b.addEventListener("click", () => d.close()));
    f.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!f.reportValidity()) return;
      data.settings.email = f.elements.email.value.trim();
      data.settings.venmo = f.elements.venmo.value.trim().replace(/^@/, "");
      data.settings.web3formsKey = f.elements.web3formsKey.value.trim();
      d.close();
      renderList();
    });
  }

  /* =========================================================
     Publish
     Every publish starts from the latest version on GitHub and applies only the chosen changes.
     So one piece can go out on its own, and edits published from another device aren't overwritten.
     ========================================================= */
  const HERO_KEYS = ["heroPiece", "heroPhoto", "heroCrops", "heroAspect"];
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const baseOf = (p) => (originals.has(p) ? JSON.parse(originals.get(p)) : null); // as last loaded / published
  const newestFirst = (a, b) => b.localeCompare(a, undefined, { numeric: true });
  const filesOf = (p) => (p ? [...p.images, ...p.videos.flatMap((v) => [v.src, v.poster])].filter(Boolean) : []);
  const copyKey = (to, from, k) => { if (from[k] === undefined) delete to[k]; else to[k] = structuredClone(from[k]); };

  /* Where a local work's published version sits in a list of works (-1 if it isn't there).
     Found by the number it was published under; if two share that number, the one that matches best. */
  function publishedIndex(list, p) {
    const base = baseOf(p);
    if (!base) return -1;
    const hits = list.map((x, i) => [x, i]).filter(([x]) => x.no === base.no);
    const pick = hits.find(([x]) => same(x, base)) || hits.find(([x]) => x.name === base.name) || hits[0];
    return pick ? pick[1] : -1;
  }

  function commitMessage(sel) {
    if (sel.single) {
      const p = sel.pieces[0];
      return `Studio: ${sel.baseNo.get(p) ? "Update" : "Add"} No. ${p.no}`;
    }
    const added = sel.pieces.filter((p) => !sel.baseNo.get(p)).length;
    const edited = sel.pieces.length - added;
    const parts = [];
    if (added) parts.push(`add ${added} work${added === 1 ? "" : "s"}`);
    if (edited) parts.push(`update ${edited} work${edited === 1 ? "" : "s"}`);
    if (sel.deleted.length) parts.push(`remove ${sel.deleted.length} work${sel.deleted.length === 1 ? "" : "s"}`);
    if (sel.settingsChanged) parts.push("update shop settings");
    // (private record details never appear in public commit messages)
    const msg = parts.join(", ") || "update works";
    return `Studio: ${msg.charAt(0).toUpperCase()}${msg.slice(1)}`;
  }

  /* Homepage settings that go out with this publish, applied on top of GitHub's latest settings */
  function mergeSettings(remote, sel) {
    const S = structuredClone(remote || {});
    const orig = JSON.parse(originalSettings);
    const local = data.settings;
    if (!sel.single) {
      Object.keys({ ...orig, ...local }).forEach((k) => { if (!same(orig[k], local[k])) copyKey(S, local, k); });
      return S;
    }
    const p = sel.pieces[0];
    const nos = sel.nos;
    // "New from the kiln": only this piece's place in the list
    const wasNew = (orig.newPieces || []).includes(sel.baseNo.get(p));
    const isNew = (local.newPieces || []).includes(p.no);
    if (wasNew !== isNew || sel.baseNo.get(p) !== p.no) {
      const list = (S.newPieces || []).filter((n) => !nos.includes(n));
      if (isNew) list.push(p.no);
      S.newPieces = list.sort(newestFirst).slice(0, NEW_LIMIT);
    }
    // The featured piece: only when this piece's featuring changed
    if (sel.heroGoesOut) HERO_KEYS.forEach((k) => copyKey(S, local, k));
    return S;
  }

  /* After a publish: what's on GitHub, plus any local edits that haven't gone out yet */
  function rebaseSettings(published, sel) {
    const orig = JSON.parse(originalSettings);
    const local = data.settings;
    const S = structuredClone(published);
    if (sel.single) {
      Object.keys({ ...orig, ...local })
        .filter((k) => k !== "newPieces" && !HERO_KEYS.includes(k))
        .forEach((k) => { if (!same(orig[k], local[k])) copyKey(S, local, k); });
      const was = new Set(orig.newPieces || []), now = new Set(local.newPieces || []);
      let list = [...(S.newPieces || [])];
      [...new Set([...was, ...now])].filter((n) => !sel.nos.includes(n)).forEach((n) => {
        if (now.has(n) && !was.has(n) && !list.includes(n)) list.push(n);
        if (was.has(n) && !now.has(n)) list = list.filter((x) => x !== n);
      });
      S.newPieces = list.sort(newestFirst);
      if (!sel.heroGoesOut && HERO_KEYS.some((k) => !same(orig[k], local[k]))) HERO_KEYS.forEach((k) => copyKey(S, local, k));
    }
    return S;
  }

  /* Private records for the chosen pieces go to the private repo, merged the same way */
  async function publishRecords(sel) {
    if (recordsState !== "ok") return;
    const orig = JSON.parse(originalRecords);
    const all = Object.keys({ ...orig, ...records }).filter((n) => !same(orig[n], records[n]));
    const go = sel.single ? all.filter((n) => sel.nos.includes(n)) : all;
    if (!go.length) return;
    $("#state").textContent = "Saving private records…";
    const latest = await recordsStore.load(undefined, { allowMissing: true });
    const R = latest.data && typeof latest.data === "object" ? latest.data : {};
    go.forEach((n) => { if (records[n]) R[n] = records[n]; else delete R[n]; });
    const r = await recordsStore.publish({ data: R, message: "Studio: update records", expectedSha: latest.sha });
    const local = structuredClone(R);
    all.filter((n) => !go.includes(n)).forEach((n) => { if (records[n]) local[n] = records[n]; else delete local[n]; });
    records = local;
    originalRecords = JSON.stringify(R);
    recordsSha = r.dataSha;
  }

  /* The public site: GitHub's latest file with the chosen pieces swapped in */
  async function publishSite(sel) {
    const latest = await store.load();
    const remote = latest.data || {};
    const products = (remote.products || []).map(normalize);
    const before = JSON.stringify({ ...remote, products: products.map(tidy) });
    const remoteList = [...products];

    // Chosen pieces replace their published versions (found by the number they were published under)
    const copies = new Set();
    const slots = sel.pieces.map((p) => publishedIndex(products, p));
    const goneIdx = new Set(sel.deleted.map((d) => publishedIndex(products, d)).filter((i) => i >= 0));
    sel.pieces.forEach((p, k) => {
      const copy = structuredClone(p);
      copies.add(copy);
      if (slots[k] >= 0) products[slots[k]] = copy; else products.push(copy);
    });
    const list = products.filter((x, i) => copies.has(x) || !goneIdx.has(i));
    for (const x of copies) {
      if (list.some((y) => y !== x && y.no === x.no)) {
        throw new GitHubError(`No. ${x.no} is already used on the site. Give this piece a different number`, 0, "clash");
      }
    }

    // New photos and videos get their final file names
    const addFiles = [];
    const renamed = new Map();
    const rename = (src, folder = "images", ext = "jpg") => {
      if (!isPending(src)) return src;
      if (!renamed.has(src)) {
        const owner = list.find((x) => filesOf(x).includes(src));
        const path = `${folder}/${slug(owner?.no || "new")}-${slug(owner?.name || "work")}-${rand()}.${ext}`;
        renamed.set(src, path);
        addFiles.push({ path, base64: pending.get(src).base64 });
      }
      return renamed.get(src);
    };
    list.forEach((x) => {
      if (!copies.has(x)) return;
      x.crops = Object.fromEntries(Object.entries(x.crops || {}).map(([s, c]) => [rename(s), c]));
      x.images = x.images.map((s) => rename(s));
      x.videos = x.videos.map((v) => ({ ...v, src: rename(v.src, "videos", "mp4"), poster: rename(v.poster, "videos") }));
    });
    const settings = mergeSettings(remote.settings, sel);
    if (settings.heroPhoto) settings.heroPhoto = renamed.get(settings.heroPhoto) || settings.heroPhoto;
    if (settings.heroCrops) {
      settings.heroCrops = Object.fromEntries(Object.entries(settings.heroCrops).map(([s, c]) => [renamed.get(s) || s, c]));
    }

    // Photos and videos that no piece uses any more
    const used = new Set(list.flatMap(filesOf));
    const deletePaths = [...new Set([...sel.pieces, ...sel.deleted]
      .flatMap((p) => filesOf(remoteList[publishedIndex(remoteList, p)]))
      .filter((src) => !used.has(src) && /^(images|videos)\//.test(src)))];

    const out = { ...remote, settings, products: list.map(tidy) };
    if (JSON.stringify(out) === before && !addFiles.length && !deletePaths.length) {
      return { out, renamed, commitSha: null }; // nothing new for the site
    }
    const res = await store.publish({ data: out, addFiles, deletePaths, message: commitMessage(sel), expectedSha: latest.sha });
    return { out, renamed, commitSha: res.commitSha };
  }

  /* sel: { single, pieces: [local works to publish], deleted: [works deleted here] } */
  async function publishSelection(sel) {
    if (publishing) { toast("Another publish is still running. Try again in a moment."); return false; }
    publishing = true;
    const btn = $("#publish-btn");
    btn.classList.add("is-busy");
    btn.textContent = "Publishing…";

    const c = changes();
    sel.baseNo = new Map([...sel.pieces, ...sel.deleted].map((p) => [p, baseOf(p)?.no || null]));
    sel.nos = sel.single ? [...new Set([sel.baseNo.get(sel.pieces[0]), sel.pieces[0].no].filter(Boolean))] : [];
    const orig = JSON.parse(originalSettings);
    sel.settingsChanged = !sel.single && c.settings;
    sel.heroGoesOut = sel.single && HERO_KEYS.some((k) => !same(orig[k], data.settings[k]))
      && [orig.heroPiece, data.settings.heroPiece].some((n) => sel.nos.includes(n));
    const waiting = { changed: c.changed.filter((p) => !sel.pieces.includes(p)), deleted: c.deleted.filter((p) => !sel.deleted.includes(p)) };

    try {
      await publishRecords(sel);
      $("#state").textContent = "Saving to GitHub…";
      let result;
      for (let attempt = 0; ; attempt++) {
        try { result = await publishSite(sel); break; }
        catch (ex) { if (ex.kind !== "conflict" || attempt >= 2) throw ex; } // published elsewhere a moment ago: start again from the newest
      }

      // Local state = what's now on GitHub, plus edits that are still waiting
      const { out, renamed } = result;
      renamed.forEach((path, id) => { previews.set(path, pending.get(id).url); });
      const fresh = out.products.map(normalize);
      const nextOriginals = new WeakMap();
      fresh.forEach((p) => nextOriginals.set(p, JSON.stringify(p)));
      const list = [...fresh];
      const base = [...fresh];
      waiting.changed.forEach((u) => {
        const i = publishedIndex(list.map((x) => (fresh.includes(x) ? x : {})), u);
        if (i >= 0) {
          base.splice(base.indexOf(list[i]), 1, u);
          list[i] = u;
          nextOriginals.set(u, originals.get(u));
        } else {
          list.push(u);
        }
      });
      const goneFresh = new Set(waiting.deleted.map((d) => fresh[publishedIndex(fresh, d)]).filter(Boolean));
      data.settings = rebaseSettings(out.settings, sel);
      originalSettings = JSON.stringify(out.settings);
      data.products = list.filter((x) => !goneFresh.has(x));
      originals = nextOriginals;
      originalList = base;
      renamed.forEach((_, id) => pending.delete(id));
      if (stash) {
        const r = (s) => renamed.get(s) || s;
        stash.draft.images = stash.draft.images.map(r);
        stash.draft.videos = stash.draft.videos.map((v) => ({ ...v, src: r(v.src), poster: r(v.poster) }));
        stash.draft.crops = Object.fromEntries(Object.entries(stash.draft.crops || {}).map(([s, v]) => [r(s), v]));
        stash.crops = Object.fromEntries(Object.entries(stash.crops || {}).map(([s, v]) => [r(s), v]));
        stash.top = r(stash.top);
      }

      publishing = false;
      btn.classList.remove("is-busy");
      renderList();
      const what = sel.single ? `No. ${esc(sel.pieces[0].no)}` : "Your changes";
      const left = changes().count;
      const rest = left ? ` ${left} other change${left === 1 ? " is" : "s are"} still waiting to publish.` : "";
      if (store.demo) {
        toast(`Practice mode: ${what} would now be published.${rest}`);
      } else if (!result.commitSha) {
        toast(`${what} saved.${rest}`);
      } else {
        $("#state").textContent = "Published · site updating…";
        toast(`Published ${what}. The site updates in about a minute.${rest} <a href="./" target="_blank" rel="noopener">View site</a>`, 7000);
        watchBuild(result.commitSha);
      }
      return true;
    } catch (ex) {
      publishing = false;
      btn.classList.remove("is-busy");
      updateState();
      toast(`Couldn't publish: ${esc(ex.message || "unknown error")}. Your changes are still here.`, 9000);
      return false;
    }
  }

  function publish() {
    const c = changes();
    if (!c.count) return;
    publishSelection({ single: false, pieces: c.changed, deleted: c.deleted });
  }

  async function watchBuild(sha, tries = 0) {
    if (tries > 30) return;
    const b = await store.pagesBuild();
    if (!b) { setTimeout(() => { if (!changes().count) $("#state").textContent = "Published"; }, 60000); return; }
    if (b.commit === sha && b.status === "built") {
      if (!changes().count) $("#state").textContent = "Live on the site";
      toast('Your changes are live. <a href="./" target="_blank" rel="noopener">View site</a>');
      return;
    }
    if (b.commit === sha && b.status === "errored") {
      toast("GitHub couldn't build the site. Try publishing again in a minute.", 9000);
      return;
    }
    setTimeout(() => watchBuild(sha, tries + 1), 6000);
  }

  /* =========================================================
     App shell
     ========================================================= */
  function closeMenu() { $(".menu-pop").open = false; }

  function startApp() {
    showScreen("app");
    $("#demo-banner").hidden = !store.demo;
    renderList();
  }

  function setupApp() {
    $("#publish-btn").addEventListener("click", publish);
    $("#lock-btn").addEventListener("click", () => {
      store$.del(UNLOCK_KEY, sessionStorage);
      closeMenu();
      showScreen("lock");
    });
    $("#disconnect-btn").addEventListener("click", async () => {
      closeMenu();
      const ok = await confirmBox({
        title: "Disconnect this device?",
        body: "The GitHub token is removed from this browser. You'll need to paste a token again to make changes here.",
        ok: "Disconnect",
      });
      if (!ok) return;
      store$.del(TOKEN_KEY);
      store = null;
      showScreen("connect");
    });
    $("#discard-btn").addEventListener("click", async () => {
      closeMenu();
      const ok = await confirmBox({
        title: "Discard unpublished changes?",
        body: "Everything you changed since the last publish will be undone.",
        ok: "Discard",
      });
      if (!ok) return;
      await loadData();
      stash = null;
      renderList();
      toast("Changes discarded.");
    });
    document.addEventListener("click", (e) => { if (!e.target.closest(".menu-pop")) closeMenu(); });
    addEventListener("beforeunload", (e) => {
      if (store && (changes().count || stash || editorDirty())) { e.preventDefault(); e.returnValue = ""; }
    });
  }

  /* =========================================================
     Go
     ========================================================= */
  setupLock();
  setupConnect();
  setupList();
  setupEditor();
  setupCrop();
  setupSettings();
  setupApp();

  if (store$.get(UNLOCK_KEY, sessionStorage) === "1") afterUnlock();
  else showScreen("lock");
})();
