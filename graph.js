// Graph view: the topic tree rendered as a force-directed radial graph.
// Same data as the feed — the tree lives in settings.tree, channel entries
// link to feed channels by id. Opened/closed from app.js via Graph.open().
const Graph = (() => {
  const $ = (id) => document.getElementById(id);
  const gv = () => $('graph-view');

  /* ---------------- state ---------------- */
  let tree = null; // live reference; persisted via Store.set({tree})
  let nodes = [];
  let nodeById = new Map();
  let selectedId = null;
  let deleteMode = false;
  let running = false;
  let openedOnce = false;

  const NS = 'http://www.w3.org/2000/svg';
  let stage, world, gEdges, gNodes;

  /* ---------------- persistence ---------------- */
  async function persist() {
    await Store.set({ tree }); // FileSync mirrors this into data.json
  }

  async function reload() {
    const s = await Store.getAll();
    tree = s.tree || { version: 1, root: { id: 'root', name: 'Knowledge', weight: 1, channels: [], children: [] } };
  }

  /* ---------------- tree helpers (delegate to shared Tree) ---------------- */
  const walk = (fn) => Tree.walk(tree.root, fn);
  const findNode = (id) => Tree.findNode(tree.root, id);
  const findParent = (id) => Tree.findParent(tree.root, id);
  function leafCount(n) { return n.children.length ? n.children.reduce((s, c) => s + leafCount(c), 0) : 1; }
  function subtreeChannels(n) { return n.channels.length + n.children.reduce((s, c) => s + subtreeChannels(c), 0); }
  function pathTo(id) {
    const path = [];
    (function rec(n, trail) {
      if (n.id === id) { path.push(...trail, n); return true; }
      return n.children.some((c) => rec(c, [...trail, n]));
    })(tree.root, []);
    return path;
  }

  /* ---------------- layout ----------------
     Ring-based radial layout: every depth sits on its own ring around the
     center, so deeper (denser) levels gain arc length instead of piling up
     next to their parents — that's what keeps leaf labels readable. */
  const ringDelta = (depth) => Math.max(95, 190 - 25 * depth); // 165, 140, 115, 95…
  function computeLayout() {
    const homes = new Map();
    homes.set(tree.root.id, { x: 0, y: 0 });
    (function place(node, angle0, angle1, depth, parentR) {
      const total = node.children.reduce((s, c) => s + leafCount(c), 0) || 1;
      let a = angle0;
      node.children.forEach((c) => {
        const span = (angle1 - angle0) * leafCount(c) / total;
        const mid = a + span / 2;
        const r = parentR + ringDelta(depth + 1) * (c.weight || 1);
        homes.set(c.id, { x: Math.cos(mid) * r, y: Math.sin(mid) * r });
        place(c, a + span * 0.06, a + span * 0.94, depth + 1, r);
        a += span;
      });
    })(tree.root, -Math.PI / 2, Math.PI * 1.5, 0, 0);
    return homes;
  }

  /* ---------------- physics ---------------- */
  function rebuildPhysics(preservePositions = true) {
    const homes = computeLayout();
    const old = new Map(nodes.map((n) => [n.id, n]));
    nodes = [];
    nodeById = new Map();
    walk((n, parent, depth) => {
      const home = homes.get(n.id);
      const prev = old.get(n.id);
      const ph = parent ? homes.get(parent.id) : null;
      const pn = {
        id: n.id, ref: n, parentId: parent ? parent.id : null, depth,
        hx: home.x, hy: home.y,
        x: preservePositions && prev ? prev.x : home.x + (Math.random() - .5) * 8,
        y: preservePositions && prev ? prev.y : home.y + (Math.random() - .5) * 8,
        vx: 0, vy: 0,
        rest: ph ? Math.hypot(home.x - ph.x, home.y - ph.y) : 0,
        r: nodeRadius(n, depth),
        dragging: false,
      };
      nodes.push(pn);
      nodeById.set(n.id, pn);
    });
  }
  function nodeRadius(n, depth) {
    const own = n.channels.length;
    const sub = subtreeChannels(n);
    if (depth === 0) return 13;
    if (n.children.length) return Math.min(15, 6.5 + 1.1 * Math.sqrt(sub));
    return Math.min(13, 4.2 + 2.1 * Math.sqrt(own));
  }

  const PH = { homeK: .02, edgeK: .05, rep: 3000, repRange2: 64000, damp: .86, maxV: 14 };
  function stepPhysics() {
    const N = nodes.length;
    for (let i = 0; i < N; i++) {
      const a = nodes[i];
      if (a.dragging) continue;
      a.vx += (a.hx - a.x) * PH.homeK;
      a.vy += (a.hy - a.y) * PH.homeK;
      for (let j = i + 1; j < N; j++) {
        const b = nodes[j];
        let dx = a.x - b.x, dy = a.y - b.y;
        const d2 = dx * dx + dy * dy;
        if (d2 > PH.repRange2 || d2 < 0.01) continue;
        const f = PH.rep / d2;
        const d = Math.sqrt(d2);
        dx /= d; dy /= d;
        a.vx += dx * f; a.vy += dy * f;
        if (!b.dragging) { b.vx -= dx * f; b.vy -= dy * f; }
      }
    }
    for (const n of nodes) {
      if (!n.parentId) continue;
      const p = nodeById.get(n.parentId);
      let dx = n.x - p.x, dy = n.y - p.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = (d - n.rest) * PH.edgeK;
      dx /= d; dy /= d;
      if (!n.dragging) { n.vx -= dx * f; n.vy -= dy * f; }
      if (!p.dragging) { p.vx += dx * f * .6; p.vy += dy * f * .6; }
    }
    for (const n of nodes) {
      if (n.dragging) continue;
      n.vx *= PH.damp; n.vy *= PH.damp;
      const v = Math.hypot(n.vx, n.vy);
      if (v > PH.maxV) { n.vx *= PH.maxV / v; n.vy *= PH.maxV / v; }
      n.x += n.vx; n.y += n.vy;
    }
  }

  /* ---------------- rendering ---------------- */
  let elEdges = new Map(), elNodes = new Map();

  function labelPlacement(n) {
    // Leaves point radially outward (away from the crowd); internal nodes get
    // their label perpendicular to the branch so it stays out of the fan of
    // children. Residual collisions are resolved by dodgeLabels().
    if (!n.parentId || n.depth <= 1) return { mode: 'below' };
    const ang = Math.atan2(n.hy, n.hx); // radial direction from the center
    const c = Math.cos(ang), s = Math.sin(ang);
    if (n.ref.children.length) {
      if (Math.abs(c) > 0.45) return { mode: s > 0 ? 'above' : 'below' };
      return { mode: c > 0 ? 'left' : 'right' };
    }
    if (Math.abs(c) > 0.45) return { mode: c > 0 ? 'right' : 'left' };
    return { mode: s > 0 ? 'below' : 'above' };
  }

  // Position a label (+ optional count line) around its node, `extra` px
  // further out along the label's own direction.
  function applyLabelPos(n, label, cnt, mode, extra, major) {
    const off = n.r + 7 + extra;
    if (mode === 'right' || mode === 'left') {
      const anchor = mode === 'right' ? 'start' : 'end';
      const x = mode === 'right' ? off : -off;
      label.setAttribute('text-anchor', anchor);
      label.setAttribute('x', x);
      label.setAttribute('y', 3.5);
      if (cnt) { cnt.setAttribute('text-anchor', anchor); cnt.setAttribute('x', x); cnt.setAttribute('y', 15); }
    } else if (mode === 'above') {
      label.setAttribute('text-anchor', 'middle');
      label.setAttribute('y', -(n.r + (cnt ? 19 : 9) + extra));
      if (cnt) { cnt.setAttribute('text-anchor', 'middle'); cnt.setAttribute('y', -(n.r + 8 + extra)); }
    } else {
      label.setAttribute('text-anchor', 'middle');
      label.setAttribute('y', n.r + (major ? 20 : 14) + extra);
      if (cnt) { cnt.setAttribute('text-anchor', 'middle'); cnt.setAttribute('y', n.r + 25 + extra); }
    }
  }

  // Estimated world-space rect of a label block (Fira Code is monospace, so
  // width is just character count — no need for getBBox on a hidden SVG).
  function labelRect(item, extra) {
    const { n, cnt, mode, major } = item;
    const w = Math.max(n.ref.name.length * (major ? 7.6 : 6.2), cnt ? cnt.textContent.length * 5.2 : 0) + 4;
    const h = cnt ? 24 : 13;
    const { hx, hy } = n;
    if (mode === 'right') return { x0: hx + n.r + 7 + extra, x1: hx + n.r + 7 + extra + w, y0: hy - 7, y1: hy - 7 + h };
    if (mode === 'left') return { x0: hx - n.r - 7 - extra - w, x1: hx - n.r - 7 - extra, y0: hy - 7, y1: hy - 7 + h };
    if (mode === 'above') return { x0: hx - w / 2, x1: hx + w / 2, y1: hy - n.r - 6 - extra, y0: hy - n.r - 6 - extra - h };
    return { x0: hx - w / 2, x1: hx + w / 2, y0: hy + n.r + 6 + extra, y1: hy + n.r + 6 + extra + h };
  }

  function rectsOverlap(a, b) {
    return a.x0 < b.x1 + 3 && b.x0 < a.x1 + 3 && a.y0 < b.y1 + 2 && b.y0 < a.y1 + 2;
  }

  // Greedy label collision pass: topic labels are fixed obstacles, leaf labels
  // step outward (12px at a time) until they stop intersecting anything placed.
  let labelBounds = null; // world-space extent of all labels, for fitView
  function dodgeLabels(items) {
    const placed = [];
    const obstacles = items.filter((it) => it.fixed);
    const movable = items.filter((it) => !it.fixed)
      .sort((a, b) => Math.atan2(a.n.hy, a.n.hx) - Math.atan2(b.n.hy, b.n.hx));
    for (const it of obstacles) placed.push(labelRect(it, 0));
    for (const it of movable) {
      let extra = 0;
      for (let step = 0; step < 8; step++) {
        const rect = labelRect(it, extra);
        if (!placed.some((p) => rectsOverlap(rect, p))) break;
        extra += 12;
      }
      if (extra) applyLabelPos(it.n, it.label, it.cnt, it.mode, extra, it.major);
      placed.push(labelRect(it, extra));
    }
    labelBounds = placed.reduce(
      (b, r) => ({ x0: Math.min(b.x0, r.x0), x1: Math.max(b.x1, r.x1), y0: Math.min(b.y0, r.y0), y1: Math.max(b.y1, r.y1) }),
      { x0: 0, x1: 0, y0: 0, y1: 0 },
    );
  }

  function buildDOM() {
    gEdges.innerHTML = ''; gNodes.innerHTML = '';
    elEdges.clear(); elNodes.clear();
    const labelItems = [];
    for (const n of nodes) {
      if (n.parentId) {
        const l = document.createElementNS(NS, 'line');
        l.setAttribute('class', 'edge');
        l.style.opacity = Math.max(.3, 1 - n.depth * .16);
        gEdges.appendChild(l);
        elEdges.set(n.id, l);
      }
    }
    for (const n of nodes) {
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('class', 'node');
      g.dataset.id = n.id;

      const halo = document.createElementNS(NS, 'circle');
      halo.setAttribute('class', 'halo');
      halo.setAttribute('r', n.r + 5);
      halo.style.transformOrigin = '0 0';

      const c = document.createElementNS(NS, 'circle');
      c.setAttribute('class', 'body');
      c.setAttribute('r', n.r);

      const major = n.depth <= 1;
      const place = labelPlacement(n);
      const label = document.createElementNS(NS, 'text');
      label.setAttribute('class', major ? 'lbl-major' : 'lbl-minor');
      label.textContent = n.ref.name;

      const total = n.ref.children.length ? subtreeChannels(n.ref) : n.ref.channels.length;
      let cnt = null;
      if (total > 0 && !major) {
        cnt = document.createElementNS(NS, 'text');
        cnt.setAttribute('class', 'count');
        cnt.textContent = total + (total === 1 ? ' ch' : ' chs');
      }

      applyLabelPos(n, label, cnt, place.mode, 0, major);
      labelItems.push({ n, label, cnt, mode: place.mode, major, fixed: major || n.ref.children.length > 0 });

      g.appendChild(halo); g.appendChild(c); g.appendChild(label);
      if (cnt) g.appendChild(cnt);
      gNodes.appendChild(g);
      elNodes.set(n.id, g);
    }
    dodgeLabels(labelItems);
    applySelectionClass();
    applySearch();
  }

  function render() {
    for (const n of nodes) {
      const g = elNodes.get(n.id);
      if (g) g.setAttribute('transform', `translate(${n.x.toFixed(2)},${n.y.toFixed(2)})`);
      if (n.parentId) {
        const p = nodeById.get(n.parentId);
        const l = elEdges.get(n.id);
        if (l) {
          l.setAttribute('x1', p.x.toFixed(2)); l.setAttribute('y1', p.y.toFixed(2));
          l.setAttribute('x2', n.x.toFixed(2)); l.setAttribute('y2', n.y.toFixed(2));
        }
      }
    }
  }

  /* ---------------- view: pan / zoom ---------------- */
  const view = { x: 0, y: 0, k: 1 };
  function applyView() {
    const w = stage.clientWidth, h = stage.clientHeight;
    world.setAttribute('transform', `translate(${w / 2 + view.x},${h / 2 + view.y}) scale(${view.k})`);
  }

  // Fit the whole tree (labels included) into the viewport — fixes nodes and
  // text getting cut off at the edges.
  function fitView() {
    if (!nodes.length) return;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const n of nodes) {
      minX = Math.min(minX, n.hx); maxX = Math.max(maxX, n.hx);
      minY = Math.min(minY, n.hy); maxY = Math.max(maxY, n.hy);
    }
    if (labelBounds) {
      minX = Math.min(minX, labelBounds.x0); maxX = Math.max(maxX, labelBounds.x1);
      minY = Math.min(minY, labelBounds.y0); maxY = Math.max(maxY, labelBounds.y1);
    }
    const pad = 55; // physics jitter + top chrome (search bar)
    const w = stage.clientWidth, h = stage.clientHeight;
    if (!w || !h) return;
    const bw = (maxX - minX) + pad * 2, bh = (maxY - minY) + pad * 2;
    view.k = Math.min(1.15, w / bw, h / bh);
    view.x = -((minX + maxX) / 2) * view.k;
    view.y = -((minY + maxY) / 2) * view.k + 22; // clear the floating search bar
    applyView();
  }

  /* ---------------- pointer interaction ---------------- */
  const pointer = { mode: null, node: null, sx: 0, sy: 0, vx0: 0, vy0: 0, moved: false };

  function toWorld(cx, cy) {
    const rect = stage.getBoundingClientRect();
    const w = stage.clientWidth, h = stage.clientHeight;
    return { x: (cx - rect.left - w / 2 - view.x) / view.k, y: (cy - rect.top - h / 2 - view.y) / view.k };
  }

  let hoveredId = null;
  function hoverNode(id, cx, cy) {
    const tooltip = $('g-tooltip');
    if (hoveredId && hoveredId !== id) {
      const g = elNodes.get(hoveredId);
      if (g) g.classList.remove('hovered');
    }
    hoveredId = id;
    if (!id) { tooltip.style.opacity = 0; return; }
    const g = elNodes.get(id);
    if (g) g.classList.add('hovered');
    const n = findNode(id);
    if (!n) return;
    const subs = n.children.length, chs = subtreeChannels(n);
    tooltip.innerHTML = `${esc(n.name)} <span class="t-sub">· ${chs} channel${chs !== 1 ? 's' : ''}${subs ? ` · ${subs} subtopic${subs !== 1 ? 's' : ''}` : ''}</span>`;
    tooltip.style.left = (cx + 14) + 'px';
    tooltip.style.top = (cy + 14) + 'px';
    tooltip.style.opacity = 1;
  }

  /* ---------------- selection & sidebar ---------------- */
  function applySelectionClass() {
    elNodes.forEach((g, id) => g.classList.toggle('selected', id === selectedId));
  }
  function selectNode(id) {
    selectedId = id;
    applySelectionClass();
    $('g-addNodeBtn').disabled = !id;
    if (id) { gv().classList.add('sb-open'); renderSidebar(); }
  }
  function deselect() {
    selectedId = null;
    applySelectionClass();
    $('g-addNodeBtn').disabled = true;
    gv().classList.remove('sb-open');
    deleteMode = false;
    updateDelUI();
    closeAddChannelForm();
  }

  function esc(s) { return String(s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])); }

  function renderSidebar() {
    const n = findNode(selectedId);
    if (!n) { deselect(); return; }
    const path = pathTo(n.id);
    $('g-sbCrumb').textContent = path.slice(0, -1).map((p) => p.name).join(' / ') || ' ';
    $('g-sbTitle').textContent = n.name;
    const chs = n.channels.length, subs = n.children.length, all = subtreeChannels(n);
    $('g-sbMeta').textContent = `${chs} channel${chs !== 1 ? 's' : ''} here · ${subs} subtopic${subs !== 1 ? 's' : ''} · ${all} in subtree`;

    const list = $('g-sbList');
    list.innerHTML = '';

    if (n.channels.length) {
      const lab = document.createElement('div');
      lab.className = 'sect-label';
      lab.textContent = 'channels — click to open in lockin';
      list.appendChild(lab);
      n.channels.forEach((ch, idx) => {
        const row = document.createElement('div');
        row.className = 'gch-row';
        row.dataset.idx = idx;
        row.style.animationDelay = (idx * 22) + 'ms';
        row.innerHTML = `<span class="gch-name">${esc(ch.name)}</span>
          ${ch.id ? '' : '<span class="unlinked">not in feed</span>'}
          <span class="gch-actions">${deleteMode ? `<button class="gch-btn del" data-del="${idx}">×</button>` : ''}</span>`;
        list.appendChild(row);
      });
    }

    if (n.children.length) {
      const lab = document.createElement('div');
      lab.className = 'sect-label';
      lab.textContent = 'subtopics';
      list.appendChild(lab);
      n.children.forEach((c) => {
        const row = document.createElement('div');
        row.className = 'sub-row';
        row.dataset.goto = c.id;
        const cc = subtreeChannels(c);
        row.innerHTML = `<span class="dot"></span><span>${esc(c.name)}</span><span style="margin-left:auto;opacity:.6">${cc}</span>`;
        list.appendChild(row);
      });
    }

    if (!n.channels.length && !n.children.length) {
      const em = document.createElement('div');
      em.id = 'g-sbEmpty';
      em.innerHTML = 'Empty node.<br>Add a channel below, or a subtopic with the + button.';
      list.appendChild(em);
    }
  }

  function centerOn(id) {
    const n = nodeById.get(id);
    if (!n) return;
    view.x = -n.x * view.k;
    view.y = -n.y * view.k;
    applyView();
  }

  async function deleteChannel(idx) {
    const n = findNode(selectedId);
    if (!n || !n.channels[idx]) return;
    const ch = n.channels[idx];
    if (ch.id) {
      // Shared data: removing here removes the feed channel + its videos too.
      toast(`Removing “${ch.name}” from your feed…`);
      const ok = await App.removeChannelById(ch.id);
      if (!ok) { toast('Remove failed — check lockin settings.'); return; }
    }
    n.channels.splice(idx, 1);
    if (n.channels.length === 0 && n.children.length === 0 && n.id !== 'root') {
      const p = findParent(n.id);
      p.children = p.children.filter((c) => c.id !== n.id);
      toast(`Removed node “${n.name}”`);
      await persist();
      rebuildAll();
      selectNode(p.id);
      return;
    }
    await persist();
    rebuildAll();
    renderSidebar();
    toast(`Removed “${ch.name}”`);
  }

  /* ---------------- add channel (shared with the feed) ---------------- */
  function closeAddChannelForm() {
    $('g-addChForm').classList.remove('open');
    $('g-addChBtn').style.display = 'block';
    $('g-chInput').value = '';
    $('g-addChStatus').textContent = '';
  }

  async function addChannel() {
    const n = findNode(selectedId);
    if (!n) return;
    const raw = $('g-chInput').value.trim();
    if (!raw) return;
    const status = $('g-addChStatus');
    const btn = $('g-chSave');
    btn.disabled = true;
    const result = await App.addChannelToNode(raw, n.id, (msg) => { status.textContent = msg; });
    btn.disabled = false;
    if (result.status === 'added') {
      await reload(); // App updated the tree — pick it up
      closeAddChannelForm();
      rebuildAll();
      renderSidebar();
      toast(`Added “${result.name}” — ${result.count.toLocaleString()} videos in your feed`);
    } else if (result.status === 'duplicate') {
      status.textContent = `Already in your feed as “${result.name}”.`;
    } else if (result.status === 'attention') {
      await reload();
      closeAddChannelForm();
      rebuildAll();
      renderSidebar();
      toast(`Added “${result.name}” — needs verification in lockin settings`);
    } else {
      status.textContent = result.message || 'Nothing found for that input.';
    }
  }

  /* ---------------- subtopics / rename ---------------- */
  function closeModal() { $('g-modalScrim').classList.remove('open'); }

  async function createSubtopic() {
    const parent = findNode(selectedId);
    if (!parent) return;
    const name = $('g-mName').value.trim();
    const weight = Math.min(3, Math.max(.3, parseFloat($('g-mWeight').value) || 1));
    if (!name) { toast('Subtopic needs a name'); return; }
    parent.children.push({ id: Tree.uid(tree.root, name), name, weight, channels: [], children: [] });
    closeModal();
    await persist();
    rebuildAll();
    renderSidebar();
    toast(`Created “${name}”`);
  }

  async function commitRename() {
    const n = findNode(selectedId);
    const inp = $('g-sbTitleInput');
    if (n && inp.value.trim() && inp.value.trim() !== n.name) {
      n.name = inp.value.trim();
      await persist();
    }
    inp.style.display = 'none';
    $('g-sbTitle').style.display = 'block';
    rebuildAll();
    renderSidebar();
  }

  function updateDelUI() {
    $('g-delModeBtn').classList.toggle('active', deleteMode);
    $('g-delHint').classList.toggle('show', deleteMode);
  }

  /* ---------------- search ---------------- */
  function applySearch() {
    const q = $('g-search').value.trim().toLowerCase();
    if (!q) {
      elNodes.forEach((g) => g.classList.remove('dimmed', 'searchhit'));
      elEdges.forEach((l) => l.classList.remove('dimmed'));
      return;
    }
    const hits = new Set();
    walk((n) => {
      const inName = n.name.toLowerCase().includes(q);
      const inCh = n.channels.some((c) => c.name.toLowerCase().includes(q));
      if (inName || inCh) {
        pathTo(n.id).forEach((p) => hits.add(p.id));
        hits.add(n.id);
      }
    });
    elNodes.forEach((g, id) => {
      g.classList.toggle('dimmed', !hits.has(id));
      g.classList.toggle('searchhit', hits.has(id));
    });
    elEdges.forEach((l, id) => l.classList.toggle('dimmed', !hits.has(id)));
  }

  /* ---------------- theme / toast ---------------- */
  function setTheme(t) {
    gv().dataset.theme = t;
    localStorage.setItem('lockin.graphTheme', t);
  }

  let toastTimer = null;
  function toast(msg) {
    const t = $('g-toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
  }

  /* ---------------- events ---------------- */
  function bind() {
    stage = $('g-stage'); world = $('g-world'); gEdges = $('g-edges'); gNodes = $('g-nodes');

    stage.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = stage.getBoundingClientRect();
      const mx = e.clientX - rect.left - stage.clientWidth / 2, my = e.clientY - rect.top - stage.clientHeight / 2;
      const k0 = view.k;
      view.k = Math.min(2.6, Math.max(.2, view.k * (e.deltaY < 0 ? 1.09 : 0.92)));
      view.x = mx - (mx - view.x) * (view.k / k0);
      view.y = my - (my - view.y) * (view.k / k0);
      applyView();
    }, { passive: false });

    stage.addEventListener('pointerdown', (e) => {
      const g = e.target.closest('.node');
      pointer.sx = e.clientX; pointer.sy = e.clientY; pointer.moved = false;
      if (g) {
        const n = nodeById.get(g.dataset.id);
        pointer.mode = 'node'; pointer.node = n;
        n.dragging = true;
      } else {
        pointer.mode = 'pan';
        pointer.vx0 = view.x; pointer.vy0 = view.y;
        stage.classList.add('panning');
      }
      stage.setPointerCapture(e.pointerId);
    });
    stage.addEventListener('pointermove', (e) => {
      if (pointer.mode === 'node' && pointer.node) {
        const wpt = toWorld(e.clientX, e.clientY);
        pointer.node.x = wpt.x; pointer.node.y = wpt.y;
        pointer.node.vx = 0; pointer.node.vy = 0;
      } else if (pointer.mode === 'pan') {
        view.x = pointer.vx0 + (e.clientX - pointer.sx);
        view.y = pointer.vy0 + (e.clientY - pointer.sy);
        applyView();
      } else {
        const g = e.target.closest('.node');
        hoverNode(g ? g.dataset.id : null, e.clientX, e.clientY);
        return;
      }
      if (Math.hypot(e.clientX - pointer.sx, e.clientY - pointer.sy) > 4) pointer.moved = true;
    });
    stage.addEventListener('pointerup', () => {
      if (pointer.mode === 'node' && pointer.node) {
        pointer.node.dragging = false;
        if (!pointer.moved) selectNode(pointer.node.id);
      }
      pointer.mode = null; pointer.node = null;
      stage.classList.remove('panning');
    });
    stage.addEventListener('dblclick', (e) => {
      if (!e.target.closest('.node')) fitView();
    });

    $('g-back').addEventListener('click', close);

    $('g-sbList').addEventListener('click', (e) => {
      const n = findNode(selectedId);
      if (!n) return;
      const delBtn = e.target.closest('[data-del]');
      if (delBtn) {
        if (!delBtn.classList.contains('confirm')) {
          $('g-sbList').querySelectorAll('.gch-btn.confirm').forEach((b) => { b.classList.remove('confirm'); b.textContent = '×'; });
          delBtn.classList.add('confirm');
          delBtn.textContent = 'sure?';
          return;
        }
        deleteChannel(+delBtn.dataset.del);
        return;
      }
      const sub = e.target.closest('[data-goto]');
      if (sub) { selectNode(sub.dataset.goto); centerOn(sub.dataset.goto); return; }
      const row = e.target.closest('.gch-row');
      if (row) {
        const ch = n.channels[+row.dataset.idx];
        if (!ch) return;
        if (ch.id) {
          close();
          App.showChannelInFeed(ch.id);
        } else {
          toast('Not linked to a feed channel — remove & re-add with its @handle');
        }
      }
    });

    $('g-sbTitle').addEventListener('click', () => {
      const n = findNode(selectedId);
      if (!n) return;
      $('g-sbTitle').style.display = 'none';
      const inp = $('g-sbTitleInput');
      inp.style.display = 'block';
      inp.value = n.name;
      inp.focus();
      inp.select();
    });
    $('g-sbTitleInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') commitRename();
      if (e.key === 'Escape') { $('g-sbTitleInput').style.display = 'none'; $('g-sbTitle').style.display = 'block'; }
    });
    $('g-sbTitleInput').addEventListener('blur', commitRename);

    $('g-delModeBtn').addEventListener('click', () => {
      deleteMode = !deleteMode;
      updateDelUI();
      renderSidebar();
    });
    $('g-closeSb').addEventListener('click', deselect);

    $('g-addChBtn').addEventListener('click', () => {
      $('g-addChBtn').style.display = 'none';
      $('g-addChForm').classList.add('open');
      $('g-chInput').focus();
    });
    $('g-chCancel').addEventListener('click', closeAddChannelForm);
    $('g-chSave').addEventListener('click', addChannel);
    $('g-chInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') addChannel(); });

    $('g-addNodeBtn').addEventListener('click', () => {
      const n = findNode(selectedId);
      if (!n) return;
      $('g-modalParent').textContent = 'under ' + pathTo(n.id).map((p) => p.name).join(' / ');
      $('g-mName').value = '';
      $('g-mWeight').value = '1';
      $('g-modalScrim').classList.add('open');
      setTimeout(() => $('g-mName').focus(), 60);
    });
    $('g-mCancel').addEventListener('click', closeModal);
    $('g-modalScrim').addEventListener('click', (e) => { if (e.target.id === 'g-modalScrim') closeModal(); });
    $('g-mCreate').addEventListener('click', createSubtopic);
    $('g-mWeight').addEventListener('keydown', (e) => { if (e.key === 'Enter') createSubtopic(); });
    $('g-mName').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('g-mWeight').focus(); });

    $('g-search').addEventListener('input', applySearch);
    $('g-search').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const q = $('g-search').value.trim().toLowerCase();
      if (!q) return;
      let first = null;
      walk((n) => {
        if (first) return;
        if (n.name.toLowerCase().includes(q) || n.channels.some((c) => c.name.toLowerCase().includes(q))) first = n;
      });
      if (first) { selectNode(first.id); centerOn(first.id); }
    });

    $('g-themeBtn').addEventListener('click', () => {
      setTheme(gv().dataset.theme === 'dark' ? 'light' : 'dark');
    });
    setTheme(localStorage.getItem('lockin.graphTheme') || 'dark');

    document.addEventListener('keydown', (e) => {
      if (!isOpen()) return;
      if (e.key === 'Escape') {
        if ($('g-modalScrim').classList.contains('open')) closeModal();
        else if (gv().classList.contains('sb-open')) deselect();
        else close();
      }
      if (e.key === '/' && document.activeElement.tagName !== 'INPUT') {
        e.preventDefault();
        $('g-search').focus();
      }
    });

    window.addEventListener('resize', () => { if (isOpen()) applyView(); });
  }

  /* ---------------- lifecycle ---------------- */
  function rebuildAll() {
    rebuildPhysics(true);
    buildDOM();
  }

  function loop() {
    if (!running) return;
    stepPhysics();
    render();
    requestAnimationFrame(loop);
  }

  function isOpen() { return !gv().classList.contains('hidden'); }

  async function open() {
    await reload();
    rebuildPhysics(openedOnce);
    buildDOM();
    if (selectedId && !findNode(selectedId)) deselect();
    gv().classList.remove('hidden');
    document.body.classList.add('graph-open');
    if (!openedOnce) { fitView(); openedOnce = true; }
    applyView();
    running = true;
    requestAnimationFrame(loop);
  }

  function close() {
    running = false;
    gv().classList.add('hidden');
    document.body.classList.remove('graph-open');
  }

  // Called by app.js after it changes the tree (add/remove from feed settings,
  // boot-time reconcile) so an open graph repaints.
  async function refresh() {
    await reload();
    if (isOpen()) {
      rebuildAll();
      if (selectedId) {
        if (findNode(selectedId)) renderSidebar();
        else deselect();
      }
    }
  }

  bind(); // scripts load at the end of <body>, the DOM is already there

  return { open, close, refresh, isOpen };
})();
