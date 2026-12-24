(() => {
  "use strict";
  const DATA = JSON.parse(document.getElementById("data").textContent);
  const P = DATA.people;
  const META = DATA.meta;

  // ------------------------------------------------------------ helpers
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const SLOTS = 8;

  function rankOf(title) {
    const t = title.toLowerCase();
    if (t.includes("teaching") || t.includes("lecturer")) return "Teaching track";
    if (t.includes("assistant professor")) return "Assistant Professor";
    if (t.includes("associate professor")) return "Associate Professor";
    if (t.includes("professor")) return "Professor";
    return "Other";
  }
  P.forEach((p, i) => { p.i = i; p.rank = rankOf(p.title); });
  // People with no text at all are not drawn but can still be found by search.
  const M = P.filter((p) => !p.off);

  // Stable group order per colour mode, computed once from all people, so a
  // filter never repaints the survivors. Largest group gets slot 1.
  function groupsFor(mode) {
    const key = mode === "area" ? (p) => String(p.area) : (p) => p[mode];
    const counts = d3.rollup(M, (v) => v.length, key);
    const order = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a) || String(a).localeCompare(String(b)));
    const label = (k) => {
      if (mode !== "area") return k;
      const a = DATA.areas.find((x) => String(x.id) === k);
      return a && a.label ? a.label : "Area " + (Number(k) + 1);
    };
    return { key, order, counts, label, slot: new Map(order.map((k, i) => [k, i < SLOTS ? i + 1 : 0])) };
  }
  const GROUPS = { department: groupsFor("department"), program: groupsFor("program"), area: groupsFor("area") };

  const DEPTS = [...new Set(P.map((p) => p.department))].sort();
  const SHAPES = ["circle", "square", "triangle", "diamond", "circle", "square"];
  const shapeOf = (p) => SHAPES[DEPTS.indexOf(p.department) % SHAPES.length];

  // ------------------------------------------------------------ state
  const state = {
    colorBy: ["department", "program", "area"].includes(META.color_by) ? META.color_by : "department",
    dept: "",
    rank: "",
    q: "",
    focus: null, // legend group key being highlighted
    sel: null, // selected person index
    hover: null,
  };

  let palette = {};
  function readPalette() {
    palette = { other: css("--other"), ink: css("--ink"), ink2: css("--ink-2"), muted: css("--muted"), surface: css("--surface"), grid: css("--grid"), hi: css("--hi") };
    for (let s = 1; s <= SLOTS; s++) palette[s] = css("--s" + s);
  }
  const colorOf = (p) => {
    const g = GROUPS[state.colorBy];
    const s = g.slot.get(g.key(p));
    return s ? palette[s] : palette.other;
  };

  // ------------------------------------------------------------ search
  // Record-level search (web/search.js): titles, keywords, interests, topics,
  // bio and the department's listed areas; people ranked by their best records.
  const norm = RMSearch.norm;
  const INDEX = RMSearch.buildIndex(P, { useListed: true });
  function search(q, limit, qvec) {
    const words = RMSearch.tokens(q);
    if (!words.length && !qvec) return null;
    const hits = RMSearch.search(INDEX, q, { limit, qvec }).map((h) => ({ p: P[h.p], score: h.score, evidence: h.evidence }));
    return { words, hits, semantic: !!qvec };
  }
  let result = null;

  // ---- search by meaning: optional, downloaded on request, remembered per browser.
  // The query is embedded in the browser with the same model the build used for
  // the records; without it (offline, declined, failed) search stays keyword-only.
  const SM = META.search_model || null;
  const TRANSFORMERS_URL = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.1";
  const sem = { state: SM && INDEX.hasVectors ? "off" : "none", embed: null, error: "", cache: new Map() };
  const PROJECT = RMSearch.projector(SM && SM.proj);
  async function loadSemantic() {
    if (sem.state === "on" || sem.state === "loading") return;
    sem.state = "loading"; renderPanel();
    try {
      const tf = await import(TRANSFORMERS_URL);
      tf.env.allowLocalModels = false;
      sem.embed = await tf.pipeline("feature-extraction", SM.browser, { dtype: "q8" });
      sem.state = "on";
      try { localStorage.setItem("rm-semantic", "on"); } catch (_) { /* storage blocked */ }
    } catch (e) {
      sem.state = "failed";
      sem.error = navigator.onLine === false ? "you appear to be offline" : String(e && e.message || e).slice(0, 120);
    }
    rerunSearch();
  }
  async function queryVector(q) {
    if (sem.state !== "on") return null;
    if (sem.cache.has(q)) return sem.cache.get(q);
    const out = await sem.embed(q, { pooling: SM.pooling, normalize: true });
    const v = PROJECT(Float32Array.from(out.data));
    sem.cache.set(q, v);
    return v;
  }
  let searchSeq = 0;
  // Keyword results at once; blended results replace them when the query vector is ready.
  async function runSearch(q, mode) {
    const seq = ++searchSeq;
    const limit = mode === "project" ? 10 : undefined;
    const show = (r) => {
      result = r ? { ...r, set: new Set(r.hits.map((h) => h.p.i)), mode } : null;
      renderPanel(); draw();
    };
    show(search(q, limit));
    if (result && result.hits.length) zoomTo(result.hits.map((h) => h.p).filter((p) => passesFilters(p) && !p.off), 3);
    if (sem.state !== "on") return;
    const qvec = await queryVector(q);
    if (seq !== searchSeq || !qvec) return; // a newer search started meanwhile
    show(search(q, limit, qvec));
  }
  function rerunSearch() {
    if (result && state.sel === null) runSearch(state.q, result.mode);
    else renderPanel();
  }
  function semanticLine() {
    if (sem.state === "none") return "";
    if (sem.state === "on") return `<p class="semline muted">Search by meaning is on: results blend matching words and similar meaning.</p>`;
    if (sem.state === "loading") return `<p class="semline muted">Loading the search model (${SM.size_mb} MB, once)…</p>`;
    const failed = sem.state === "failed" ? `Search by meaning could not load (${esc(sem.error)}); showing word matches. ` : "";
    return `<p class="semline muted">${failed}<button type="button" class="small ghost" id="semon">Also search by meaning</button> downloads a ${SM.size_mb} MB model once; finds related wording, not just the same words.</p>`;
  }

  const passesFilters = (p) => (!state.dept || p.department === state.dept) && (!state.rank || p.rank === state.rank);
  function isActive(p) {
    if (!passesFilters(p)) return false;
    if (state.focus !== null && GROUPS[state.colorBy].key(p) !== state.focus) return false;
    if (result && !result.set.has(p.i)) return false;
    return true;
  }
  const selected = () => (state.sel !== null && !P[state.sel].off ? P[state.sel] : null);

  // The selection and the people it links to, cached while the selection holds.
  let linkedFor = -2, linkedIdx = new Set();
  function linkedSet() {
    if (linkedFor !== state.sel) {
      linkedFor = state.sel;
      const s = selected();
      linkedIdx = new Set(s ? [s.i, ...s.near.map((n) => n.i)] : []);
    }
    return linkedIdx;
  }
  // How strongly a person is drawn. With someone selected, they and the people
  // they link to keep full strength and the rest of the map falls back, so the
  // neighbourhood reads first; filtered-out people stay fainter still.
  function alphaOf(p) {
    if (!isActive(p)) return 0.16;
    return !selected() || linkedSet().has(p.i) ? 1 : 0.3;
  }

  // ------------------------------------------------------------ canvas & zoom
  const canvas = $("map");
  const ctx = canvas.getContext("2d");
  const wrap = canvas.parentElement;
  let W = 0, H = 0, DPR = 1, base = { s: 1, ox: 0, oy: 0 };
  let T = d3.zoomIdentity;
  const PAD = 48;

  function resize() {
    const r = wrap.getBoundingClientRect();
    W = Math.max(200, r.width); H = Math.max(200, r.height);
    DPR = window.devicePixelRatio || 1;
    canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
    const xs = d3.extent(M, (p) => p.x), ys = d3.extent(M, (p) => p.y);
    // Keep the open legend (top-left) clear of points when there is room beside it.
    const lb = $("legendbox");
    const left = lb.open && W > 700 ? lb.offsetWidth + 24 : PAD;
    const s = Math.min((W - left - PAD) / (xs[1] - xs[0] || 1), (H - 2 * PAD) / (ys[1] - ys[0] || 1));
    base = { s, ox: left + (W - left - PAD - s * (xs[1] - xs[0])) / 2 - s * xs[0], oy: (H - s * (ys[1] - ys[0])) / 2 - s * ys[0] };
    zoom.extent([[0, 0], [W, H]]).translateExtent([[-W, -H], [2 * W, 2 * H]]);
    draw();
  }
  const sx = (x) => T.applyX(base.ox + base.s * x);
  const sy = (y) => T.applyY(base.oy + base.s * y);

  const zoom = d3.zoom().scaleExtent([0.6, 14]).on("zoom", (e) => { T = e.transform; hideTip(); draw(); });
  d3.select(canvas).call(zoom).on("dblclick.zoom", null);
  $("zin").onclick = () => d3.select(canvas).transition().duration(250).call(zoom.scaleBy, 1.6);
  $("zout").onclick = () => d3.select(canvas).transition().duration(250).call(zoom.scaleBy, 1 / 1.6);
  $("zreset").onclick = () => d3.select(canvas).transition().duration(350).call(zoom.transform, d3.zoomIdentity);

  // World coordinates: the fixed layout that the zoom transform is applied to.
  const wx = (p) => base.ox + base.s * p.x;
  const wy = (p) => base.oy + base.s * p.y;

  function zoomTo(points, maxK = 4) {
    if (!points.length) return;
    const xs = d3.extent(points, wx), ys = d3.extent(points, wy);
    const w = Math.max(xs[1] - xs[0], 40), h = Math.max(ys[1] - ys[0], 40);
    const panelSafe = W > 500 ? 0.7 : 0.8;
    const k = Math.min(maxK, panelSafe * Math.min(W / w, H / h));
    const cx = (xs[0] + xs[1]) / 2, cy = (ys[0] + ys[1]) / 2;
    d3.select(canvas).transition().duration(450).call(zoom.transform, d3.zoomIdentity.translate(W / 2 - k * cx, H / 2 - k * cy).scale(k));
  }

  // ---- bringing the selected person to the middle of the map
  const REDUCED = matchMedia("(prefers-reduced-motion: reduce)");
  // A click on the map draws you in by one step of the zoom buttons, but no
  // further than the scale at which every name is drawn (see drawLabels): so
  // clicking around the map closes in a little each time and then settles,
  // and it never zooms out from a closer view you had chosen yourself.
  const SELECT_STEP = 1.6, SELECT_K = 3.2;
  // Slide the map until `p` sits at the centre of the canvas. With `around`,
  // the scale instead takes in those people around them.
  //
  // The map is a flat plane (a UMAP projection), so there is no sphere to turn:
  // the move is a translation of the zoom transform. d3's zoom transitions
  // interpolate along d3.interpolateZoom's path (Van Wijk's smooth zoom), which
  // holds the apparent speed steady and, when the scale changes too, pulls back
  // and zooms in again instead of sliding across. The same curve gives the
  // duration, so a nudge is quick and a trip across the map takes its time.
  function centerOn(p, around = null, maxK = 4) {
    const cx = wx(p), cy = wy(p);
    const [kMin, kMax] = zoom.scaleExtent();
    let k = Math.min(kMax, Math.max(T.k, Math.min(T.k * SELECT_STEP, SELECT_K)));
    if (around && around.length) {
      const dx = Math.max(40, ...around.map((q) => Math.abs(wx(q) - cx)));
      const dy = Math.max(40, ...around.map((q) => Math.abs(wy(q) - cy)));
      k = Math.min(maxK, kMax, Math.max(kMin, 0.8 * Math.min(W / (2 * dx), H / (2 * dy))));
    }
    const to = d3.zoomIdentity.translate(W / 2 - k * cx, H / 2 - k * cy).scale(k);
    const mid = [W / 2, H / 2], span = Math.max(W, H);
    const path = d3.interpolateZoom(T.invert(mid).concat(span / T.k), to.invert(mid).concat(span / to.k));
    if (path.duration < 6) return; // already there, within a few pixels
    state.hover = null; hideTip();
    d3.select(canvas).transition()
      .duration(REDUCED.matches ? 0 : Math.min(1500, Math.max(300, path.duration)))
      .call(zoom.transform, to);
  }

  // ------------------------------------------------------------ drawing
  const R = 5.5;
  function marker(x, y, r, shape) {
    ctx.beginPath();
    if (shape === "square") { const a = r * 0.9; ctx.rect(x - a, y - a, 2 * a, 2 * a); }
    else if (shape === "triangle") { const a = r * 1.25; ctx.moveTo(x, y - a); ctx.lineTo(x + a * 0.95, y + a * 0.7); ctx.lineTo(x - a * 0.95, y + a * 0.7); ctx.closePath(); }
    else if (shape === "diamond") { const a = r * 1.2; ctx.moveTo(x, y - a); ctx.lineTo(x + a, y); ctx.lineTo(x, y + a); ctx.lineTo(x - a, y); ctx.closePath(); }
    else ctx.arc(x, y, r, 0, Math.PI * 2);
  }

  function draw() {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const k = T.k;
    const r = R * Math.min(1.6, Math.max(1, Math.sqrt(k) * 0.85));
    const sel = selected();

    // Links from the selected person to their nearest people.
    if (sel) {
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = palette.muted;
      ctx.globalAlpha = 0.55;
      for (const n of sel.near.slice(0, 10)) {
        const q = P[n.i];
        ctx.beginPath(); ctx.moveTo(sx(sel.x), sy(sel.y)); ctx.lineTo(sx(q.x), sy(q.y)); ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    // Faintest first, so the bright neighbourhood is drawn over the rest.
    const order = [...M].sort((a, b) => alphaOf(a) - alphaOf(b));
    for (const p of order) {
      const x = sx(p.x), y = sy(p.y);
      if (x < -20 || y < -20 || x > W + 20 || y > H + 20) continue;
      ctx.globalAlpha = alphaOf(p);
      const col = colorOf(p);
      marker(x, y, r, shapeOf(p));
      if (p.sparse) {
        ctx.fillStyle = palette.surface; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = col; ctx.stroke();
      } else {
        ctx.fillStyle = col; ctx.fill();
        ctx.lineWidth = 1.5; ctx.strokeStyle = palette.surface; ctx.stroke(); // 2px-ish surface ring on overlaps
      }
    }
    ctx.globalAlpha = 1;

    for (const idx of [state.hover, state.sel]) {
      if (idx === null || P[idx].off) continue;
      const p = P[idx];
      marker(sx(p.x), sy(p.y), r + 4, "circle");
      ctx.lineWidth = 2; ctx.strokeStyle = palette.hi; ctx.stroke();
    }

    drawLabels(k, r);
  }

  function drawLabels(k, r) {
    const boxes = [];
    const fits = (b) => !boxes.some((o) => b.x < o.x + o.w && b.x + b.w > o.x && b.y < o.y + o.h && b.y + b.h > o.y);
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    const label = (text, x, y, font, color, align = "center") => {
      ctx.font = font;
      const w = ctx.measureText(text).width;
      const bx = align === "center" ? x - w / 2 : x;
      const b = { x: bx - 3, y: y - 9, w: w + 6, h: 18 };
      if (b.x < 0 || b.x + b.w > W || b.y < 0 || b.y + b.h > H || !fits(b)) return false;
      boxes.push(b);
      ctx.textAlign = align;
      ctx.lineWidth = 4; ctx.strokeStyle = palette.surface; ctx.strokeText(text, x, y);
      ctx.fillStyle = color; ctx.fillText(text, x, y);
      return true;
    };

    // Selected and hovered names always win the space.
    for (const idx of [state.sel, state.hover]) {
      if (idx === null || P[idx].off) continue;
      const p = P[idx];
      label(p.name, sx(p.x) + r + 7, sy(p.y), "600 13px system-ui, sans-serif", palette.ink, "left");
    }
    // Then the people linked to the selection, since they are the ones left
    // bright: a faded name must not take the space from one of theirs.
    if (state.sel !== null && !P[state.sel].off) {
      for (const n of P[state.sel].near) {
        const q = P[n.i];
        if (!q.off) label(q.name, sx(q.x) + r + 5, sy(q.y), "550 12px system-ui, sans-serif", palette.ink2, "left");
      }
    }

    if (k < 1.7) {
      for (const a of DATA.areas) if (a.label) label(a.label, sx(a.x), sy(a.y), "650 13px system-ui, sans-serif", palette.ink);
    } else if (k < 3.2) {
      for (const a of DATA.topics) if (a.label && a.n > 1) label(a.label, sx(a.x), sy(a.y), "600 12px system-ui, sans-serif", palette.ink2);
    }
    if (k >= 2.4) {
      const visible = M.filter((p) => isActive(p) && sx(p.x) > 0 && sx(p.x) < W && sy(p.y) > 0 && sy(p.y) < H);
      if (k >= 3.2 || visible.length < 40) {
        for (const p of visible) label(p.name, sx(p.x) + r + 5, sy(p.y), "12px system-ui, sans-serif", palette.ink2, "left");
      }
    }
  }

  // ------------------------------------------------------------ hit testing & tooltip
  function hit(mx, my) {
    let best = null, bd = 14 * 14;
    for (const p of M) {
      const dx = sx(p.x) - mx, dy = sy(p.y) - my, d = dx * dx + dy * dy;
      if (d < bd && (isActive(p) || d < 36)) { bd = d; best = p; }
    }
    return best;
  }
  const tip = $("tip");
  function showTip(p, mx, my) {
    tip.innerHTML = `<b>${esc(p.name)}</b><span class="k">${esc(p.title)} · ${esc(p.program)}</span><div>${esc((p.keywords || p.interests || p.terms.join(", ")).slice(0, 160))}</div>`;
    tip.hidden = false;
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let x = mx + 14, y = my + 14;
    if (x + tw > W - 8) x = mx - tw - 14;
    if (y + th > H - 8) y = my - th - 14;
    tip.style.left = Math.max(4, x) + "px"; tip.style.top = Math.max(4, y) + "px";
  }
  function hideTip() { tip.hidden = true; }

  canvas.addEventListener("pointermove", (e) => {
    if (e.buttons) return;
    const r = canvas.getBoundingClientRect();
    const p = hit(e.clientX - r.left, e.clientY - r.top);
    const idx = p ? p.i : null;
    canvas.classList.toggle("pointing", !!p);
    if (idx !== state.hover) { state.hover = idx; draw(); }
    if (p) showTip(p, e.clientX - r.left, e.clientY - r.top); else hideTip();
  });
  canvas.addEventListener("pointerleave", () => { state.hover = null; hideTip(); draw(); });
  canvas.addEventListener("click", (e) => {
    const r = canvas.getBoundingClientRect();
    const p = hit(e.clientX - r.left, e.clientY - r.top);
    select(p ? p.i : null);
  });

  // ------------------------------------------------------------ panel
  const panel = $("panel");
  function chips(list) { return list.length ? `<ul class="chips">${list.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>` : ""; }
  // Highlight words that start with a query stem ("network" marks "networks").
  function hl(text, words) {
    let out = esc(text);
    for (const w of words || []) {
      if (w.length < 2) continue;
      out = out.replace(new RegExp("\\b(" + w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[a-z]*)", "gi"), "<mark>$1</mark>");
    }
    return out;
  }

  function renderOverview() {
    const n = M.length;
    const areas = DATA.areas.filter((a) => a.label).map((a) =>
      `<li><button type="button" data-area="${a.id}"><span class="who">${esc(a.label)}</span><span class="score">${a.n}</span></button></li>`).join("");
    panel.innerHTML = `
      <h2>${esc(META.name)}</h2>
      <p class="sub muted">${n} faculty · as of ${esc(META.as_of)}</p>
      <p>Each point is a faculty member. People who describe similar research sit close together. Click a point to see that person's research and the ten people closest to them.</p>
      <p class="muted">Shapes mark departments. Hollow points have few publications and little profile text to go on, so their position is less certain.</p>
      <h3>Find advisors for a project</h3>
      <form id="projectform" class="project">
        <label class="sr" for="project">Project description</label>
        <textarea id="project" rows="4" placeholder="Paste a project idea or call for proposals, e.g. low-cost sensors to monitor stream water quality with machine learning"></textarea>
        <button type="submit">Find people</button>
      </form>
      <h3>Research areas</h3>
      <ul class="near">${areas}</ul>
      ${META.left_off.length ? `<p class="muted">Not on the map, because there is no research or teaching text or matched publication for them (they can still be found by search): ${META.left_off.map(esc).join(", ")}.</p>` : ""}
      <h3>How this map is made</h3>
      <p class="bio">${esc(META.method)}</p>
      <p class="bio">Sources: ${META.sources.map((u) => `<a href="${esc(u)}">${esc(u.replace(/^https?:\/\//, ""))}</a>`).join(", ")}. Corrections go to the directory page; the map is rebuilt from it.</p>`;
    $("projectform").onsubmit = (e) => {
      e.preventDefault();
      const text = $("project").value.trim();
      if (text) runProject(text);
    };
    panel.querySelectorAll("[data-area]").forEach((b) => b.onclick = () => {
      const id = Number(b.dataset.area);
      setColorBy("area");
      state.focus = String(id);
      renderLegend(); draw();
      zoomTo(M.filter((p) => p.area === id), 3);
    });
  }

  function renderPerson(p) {
    const links = [`<a href="${esc(p.url)}" target="_blank" rel="noopener">Directory profile</a>`]
      .concat(p.links.map((l) => `<a href="${esc(l.href)}" target="_blank" rel="noopener">${esc(l.text)}</a>`))
      .concat(p.orcid ? [`<a href="https://orcid.org/${esc(p.orcid)}" target="_blank" rel="noopener">ORCID</a>`] : [])
      .concat(p.openalex.map((a, k) => `<a href="https://openalex.org/${esc(a)}" target="_blank" rel="noopener">OpenAlex${p.openalex.length > 1 ? " " + (k + 1) : ""}</a>`));
    const works = p.pubs.slice(0, 8).map(([t, y, v, u]) =>
      `<li><a href="${esc(u)}" target="_blank" rel="noopener">${hl(t, result ? result.words : [])}</a><span class="why">${esc(y || "")}${v ? " · " + esc(v) : ""}</span></li>`).join("");
    const co = (p.coauthors || []).map(([j, n]) =>
      `<li><button type="button" data-i="${j}"><span class="who">${esc(P[j].name)}</span><span class="score">${n} paper${n === 1 ? "" : "s"}</span></button></li>`).join("");
    const near = p.near.map((n) => {
      const q = P[n.i];
      const why = n.t.length ? "shared: " + n.t.join(", ") : esc(q.keywords || q.interests).slice(0, 90);
      return `<li><button type="button" data-i="${q.i}"><span class="who">${esc(q.name)}</span><span class="score">${q.department === p.department ? "" : esc(q.department)}</span><span class="why">${esc(q.program)} · ${esc(why)}</span></button></li>`;
    }).join("");
    const words = result ? result.words : [];
    panel.innerHTML = `
      <div class="card">
        <button type="button" class="ghost back" id="back">← ${result ? "Back to results" : "Overview"}</button>
        <h2>${esc(p.name)}</h2>
        <p class="sub">${esc(p.title)} · ${esc(p.program)}${p.program !== p.department ? " (" + esc(p.department) + ")" : ""}</p>
        ${p.keywords ? `<h3>Research (directory)</h3><p>${hl(p.keywords, words)}</p>` : ""}
        ${p.interests && p.interests !== p.keywords ? `<h3>Research interests (profile)</h3><p>${hl(p.interests, words)}</p>` : ""}
        ${p.listed.length ? `<h3>Listed research areas</h3>${chips(p.listed)}` : ""}
        ${p.off ? `<p class="muted">Not on the map: the directory and profile pages have no research or teaching text for this person, and no publications were matched.</p>` : ""}
        ${p.terms.length ? `<h3>Distinctive terms</h3>${chips(p.terms)}` : ""}
        ${p.oa_topics.length ? `<h3>Publication topics (OpenAlex)</h3>${chips(p.oa_topics)}` : ""}
        ${p.off ? "" : `<h3>Closest people</h3>${near ? `<ul class="near">${near}</ul>` : `<p class="muted">No one is close enough to show: this person's research is unlike the rest of the school's.</p>`}`}
        ${co ? `<h3>Co-authors on this map</h3><ul class="near">${co}</ul>` : ""}
        ${p.pubs.length ? `<h3>Recent publications <span class="count">(${p.n_works} since 2011)</span></h3><ul class="pubs">${works}</ul>` : ""}
        ${p.bio ? `<h3>Bio</h3><p class="bio">${hl(p.bio, words)}</p>` : ""}
        <h3>Links</h3><div class="links">${links.join("")}</div>
        ${p.sparse && !p.off ? `<p class="muted" style="margin-top:12px">Few publications and little profile text are available for this person, so the position is approximate.</p>` : ""}
      </div>`;
    $("back").onclick = () => select(null);
    panel.querySelectorAll("[data-i]").forEach((b) => b.onclick = () => select(Number(b.dataset.i), true));
    panel.scrollTop = 0;
  }

  const KIND_LABEL = { title: "paper", keywords: "directory", interests: "profile", bio: "bio", topic: "topic", listed: "listed area" };
  function evidenceLine(r, words) {
    const label = r.kind === "title" ? `${r.y || ""}${r.v ? " · " + r.v : ""}` : KIND_LABEL[r.kind];
    const text = hl(r.text.length > 170 ? r.text.slice(0, 170) + "…" : r.text, words);
    return `<span class="ev"><span class="evk">${esc(label)}</span> ${text}</span>`;
  }

  function renderHits() {
    const project = result.mode === "project";
    const shown = result.hits.filter((h) => passesFilters(h.p));
    const head = project
      ? `<h2>Possible advisors</h2><p class="sub muted">Top ${shown.length} for your project description${state.dept || state.rank ? ", within the filters" : ""}. Ranked by matching publications and profile text; read the evidence before contacting anyone.</p>
         <button type="button" class="ghost back" id="clearproject">← Overview</button>`
      : `<h2>${shown.length} match${shown.length === 1 ? "" : "es"}</h2>
         <p class="sub muted">for “${esc(state.q)}”${state.dept || state.rank ? " within the filters" : ""}. Each result shows the records that matched.</p>`;
    const semHtml = semanticLine();
    panel.innerHTML = head + semHtml + `
      <ul class="hits">${shown.map(({ p, evidence }) => {
        const ev = evidence.slice(0, project ? 3 : 2).map((r) => evidenceLine(r, result.words)).join("");
        return `<li><button type="button" data-i="${p.i}"><b>${hl(p.name, result.words)}</b> <span class="muted">${esc(p.program)}${p.off ? " · not on map" : ""}</span>${ev}</button></li>`;
      }).join("")}</ul>
      ${shown.length ? "" : `<p class="muted">No one matches. Try a broader word, or clear the filters.</p>`}`;
    panel.querySelectorAll("[data-i]").forEach((b) => b.onclick = () => select(Number(b.dataset.i), true));
    if (project) $("clearproject").onclick = () => { result = null; state.q = ""; renderPanel(); draw(); };
    if ($("semon")) $("semon").onclick = loadSemantic;
  }

  function runProject(text) {
    $("q").value = "";
    state.q = text;
    state.sel = null;
    runSearch(text, "project");
  }

  function renderPanel() {
    if (state.sel !== null) renderPerson(P[state.sel]);
    else if (result) renderHits();
    else renderOverview();
  }

  // `fromList` marks a choice made off the map (search, a neighbour, a link):
  // the person may be anywhere at any scale, so the scale is set to take in
  // their nearest people as well. A click on the map closes in by one step.
  function select(i, fromList = false) {
    state.sel = i;
    try { history.replaceState(null, "", i === null ? location.pathname + location.search : "#p=" + encodeURIComponent(P[i].id)); } catch (_) { /* file:// in some browsers */ }
    renderPanel(); draw();
    if (i !== null && !P[i].off) {
      const p = P[i];
      centerOn(p, fromList ? [p, ...p.near.slice(0, 5).map((n) => P[n.i])] : null, 4);
    }
  }

  // ------------------------------------------------------------ legend
  const legend = $("legend");
  function swatch(color, shape, hollow = false) {
    const s = 14, c = s / 2;
    const fill = hollow ? "none" : color, stroke = color;
    let el;
    if (shape === "square") el = `<rect x="2.5" y="2.5" width="9" height="9"/>`;
    else if (shape === "triangle") el = `<polygon points="${c},1.5 12.5,11.5 1.5,11.5"/>`;
    else if (shape === "diamond") el = `<polygon points="${c},1 13,${c} ${c},13 1,${c}"/>`;
    else el = `<circle cx="${c}" cy="${c}" r="5"/>`;
    return `<svg width="${s}" height="${s}" aria-hidden="true"><g fill="${fill}" stroke="${stroke}" stroke-width="${hollow ? 2 : 0}">${el}</g></svg>`;
  }
  function renderLegend() {
    const g = GROUPS[state.colorBy];
    const shown = g.order.filter((k) => g.slot.get(k));
    const rest = g.order.filter((k) => !g.slot.get(k));
    const rows = shown.map((k) => {
      const shape = state.colorBy === "department" ? shapeOf({ department: k }) : "circle";
      return `<button type="button" data-k="${esc(k)}" aria-pressed="${state.focus === k}">${swatch(palette[g.slot.get(k)], shape)}<span>${esc(g.label(k))}</span><span class="n">${g.counts.get(k)}</span></button>`;
    });
    if (rest.length) rows.push(`<div class="note">${swatch(palette.other, "circle")} Other: ${rest.length} smaller groups</div>`);
    const shapes = state.colorBy === "department" ? "" :
      `<div class="note">${DEPTS.map((d) => swatch(palette.ink2, shapeOf({ department: d })) + " " + esc(d)).join("<br>")}</div>`;
    legend.innerHTML = rows.join("") + shapes + `<div class="note">${swatch(palette.ink2, "circle", true)} few publications, little text</div>`;
    legend.querySelectorAll("[data-k]").forEach((b) => b.onclick = () => {
      state.focus = state.focus === b.dataset.k ? null : b.dataset.k;
      renderLegend(); draw();
    });
  }

  // ------------------------------------------------------------ controls
  function setColorBy(mode) {
    state.colorBy = mode; state.focus = null;
    $("colorby").value = mode;
    renderLegend(); draw();
  }
  $("colorby").value = state.colorBy;
  $("colorby").onchange = (e) => setColorBy(e.target.value);

  for (const d of DEPTS) $("dept").insertAdjacentHTML("beforeend", `<option>${esc(d)}</option>`);
  for (const r of ["Professor", "Associate Professor", "Assistant Professor", "Teaching track", "Other"]) {
    const n = P.filter((p) => p.rank === r).length;
    if (n) $("rank").insertAdjacentHTML("beforeend", `<option value="${r}">${r} (${n})</option>`);
  }
  $("dept").onchange = (e) => { state.dept = e.target.value; renderPanel(); draw(); };
  $("rank").onchange = (e) => { state.rank = e.target.value; renderPanel(); draw(); };

  let qTimer = null;
  $("q").addEventListener("input", (e) => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => {
      state.q = e.target.value.trim();
      state.sel = null;
      if (!state.q) { result = null; renderPanel(); draw(); return; }
      runSearch(state.q, "search");
    }, 160);
  });
  $("q").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && result && result.hits.length) select(result.hits[0].p.i, true);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && document.activeElement !== $("q")) select(null);
  });

  function applyTheme(t) {
    if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
    readPalette(); renderLegend(); themeLabel(); draw();
  }
  function themeLabel() {
    const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
    $("theme").textContent = dark ? "Light" : "Dark";
    $("theme").setAttribute("aria-label", dark ? "Switch to light theme" : "Switch to dark theme");
  }
  $("theme").onclick = () => {
    const dark = matchMedia("(prefers-color-scheme: dark)").matches;
    const cur = document.documentElement.dataset.theme || (dark ? "dark" : "light");
    const next = cur === "dark" ? "light" : "dark";
    try { localStorage.setItem("rm-theme", next); } catch (_) { /* storage blocked */ }
    applyTheme(next);
  };
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { readPalette(); renderLegend(); draw(); });

  // ------------------------------------------------------------ start
  $("title").textContent = META.name + " research map";
  $("subtitle").textContent = `${M.length} faculty · built ${META.as_of} from public directory pages and OpenAlex`;
  $("foot").innerHTML = `Data: public ${esc(META.university)} directory and profile pages, and publications from <a href="https://openalex.org">OpenAlex</a>, as of ${esc(META.as_of)}. Not a ranking or evaluation of anyone. Model: ${esc(META.model)}. <a href="../index.html">All maps</a> · <a href="../about.html">About Research Map</a>`;

  let saved = null;
  try { saved = localStorage.getItem("rm-theme"); } catch (_) { /* storage blocked */ }
  if (saved === "dark" || saved === "light") document.documentElement.dataset.theme = saved;
  readPalette();
  themeLabel();
  renderLegend();
  if (window.innerWidth < 820) $("legendbox").open = false;
  $("legendbox").addEventListener("toggle", resize);
  new ResizeObserver(resize).observe(wrap);
  resize();
  const m = location.hash.match(/p=([^&]+)/);
  const start = m ? P.find((p) => p.id === decodeURIComponent(m[1])) : null;
  if (start) select(start.i, true); else renderPanel();
  let semPref = null;
  try { semPref = localStorage.getItem("rm-semantic"); } catch (_) { /* storage blocked */ }
  if (semPref === "on" && sem.state === "off" && navigator.onLine !== false) loadSemantic();
  window.__rm = {
    state, P, select, runProject, loadSemantic, sem,
    screenOf: (i) => ({ x: sx(P[i].x), y: sy(P[i].y) }),
    scale: () => T.k,
    alphaOf: (i) => alphaOf(P[i]),
    search: (q) => { $("q").value = q; $("q").dispatchEvent(new Event("input")); },
  };
})();
