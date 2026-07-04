// Shared topic-tree logic. The tree is part of the settings store
// (settings.tree) and is what the graph view renders. Leaf channel entries
// are {name, id?} — `id` links the entry to a resolved feed channel, so the
// graph and the feed always describe the same channel list.
const Tree = (() => {
  function walk(node, fn, parent = null, depth = 0) {
    fn(node, parent, depth);
    for (const c of node.children) walk(c, fn, node, depth + 1);
  }

  function findNode(root, id) {
    let out = null;
    walk(root, (n) => {
      if (n.id === id) out = n;
    });
    return out;
  }

  function findParent(root, id) {
    let out = null;
    walk(root, (n, p) => {
      if (n.id === id) out = p;
    });
    return out;
  }

  function uid(root, name) {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'node';
    let id = base;
    let i = 2;
    while (findNode(root, id)) id = `${base}-${i++}`;
    return id;
  }

  function norm(s) {
    return (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  }

  // Match a seed channel entry ({name, url}) against the resolutions map.
  // Names are the trusted signal; the seed's urls are only a fallback.
  function matchResolution(ch, resList) {
    let m = resList.find((r) => norm(r.title) === norm(ch.name) || norm(r.name) === norm(ch.name));
    if (m) return m;
    const id = ((ch.url || '').match(/UC[0-9A-Za-z_-]{22}/) || [])[0];
    if (id) {
      m = resList.find((r) => r.id === id);
      if (m) return m;
    }
    const h = ((ch.url || '').match(/@([A-Za-z0-9._-]+)/) || [])[1];
    if (h) {
      m = resList.find((r) => norm(r.via) === norm('@' + h) || norm(r.via) === norm(h));
      if (m) return m;
    }
    return resList.find((r) => {
      const a = norm(ch.name);
      const b = norm(r.title);
      const c = norm(r.name);
      return (
        (a.length >= 5 && (b.includes(a) || c.includes(a))) ||
        (b.length >= 5 && a.includes(b)) ||
        (c.length >= 5 && a.includes(c))
      );
    }) || null;
  }

  const UNCAT = 'uncategorized';

  function getOrCreateUncategorized(root) {
    let n = findNode(root, UNCAT);
    if (!n) {
      n = { id: UNCAT, name: 'Uncategorized', weight: 1, channels: [], children: [] };
      root.children.push(n);
    }
    return n;
  }

  // First-launch build: take the seed topology, link every channel entry to a
  // resolved channel where possible, park resolved channels the seed doesn't
  // mention under "Uncategorized".
  function buildFromSeed(resolutions) {
    const tree = JSON.parse(JSON.stringify(CF_TREE_SEED));
    const resList = Object.values(resolutions).filter((r) => r.status === 'ok' && r.id);
    const used = new Set();
    walk(tree.root, (node) => {
      node.channels = node.channels.map((ch) => {
        const r = matchResolution(ch, resList);
        if (r && !used.has(r.id)) {
          used.add(r.id);
          return { name: r.title, id: r.id };
        }
        return { name: ch.name }; // unlinked — kept visible, but inert
      });
    });
    reconcile(tree, resolutions);
    return tree;
  }

  // Keep tree and resolutions in step:
  //  - every ok-resolution appears in the tree exactly once (new ones land in
  //    "Uncategorized"),
  //  - tree entries pointing at a removed resolution disappear (dissolving
  //    now-empty leaf nodes, same as the graph's own delete behavior),
  //  - names track the resolution titles.
  // Mutates `tree`; returns true when anything changed.
  function reconcile(tree, resolutions) {
    const root = tree.root;
    const okById = new Map();
    for (const r of Object.values(resolutions)) {
      if (r.status === 'ok' && r.id) okById.set(r.id, r);
    }
    let changed = false;
    const seen = new Set();

    const prune = [];
    walk(root, (node) => {
      const kept = [];
      for (const ch of node.channels) {
        if (!ch.id) {
          kept.push(ch); // unlinked entry — graph-only, leave it alone
          continue;
        }
        if (!okById.has(ch.id) || seen.has(ch.id)) {
          changed = true; // removed channel or duplicate link
          continue;
        }
        seen.add(ch.id);
        const title = okById.get(ch.id).title;
        if (title && ch.name !== title) {
          ch.name = title;
          changed = true;
        }
        kept.push(ch);
      }
      node.channels = kept;
      if (node.id !== 'root' && !node.channels.length && !node.children.length) prune.push(node.id);
    });

    for (const id of prune) {
      const p = findParent(root, id);
      if (p) {
        p.children = p.children.filter((c) => c.id !== id);
        changed = true;
      }
    }

    const missing = [...okById.values()].filter((r) => !seen.has(r.id));
    if (missing.length) {
      const un = getOrCreateUncategorized(root);
      for (const r of missing) un.channels.push({ name: r.title, id: r.id });
      changed = true;
    }
    return changed;
  }

  // Add a linked channel under a specific node (falls back to Uncategorized).
  function addChannelTo(tree, nodeId, name, id) {
    const node = findNode(tree.root, nodeId) || getOrCreateUncategorized(tree.root);
    if (!node.channels.some((c) => c.id === id)) node.channels.push({ name, id });
  }

  return { walk, findNode, findParent, uid, buildFromSeed, reconcile, addChannelTo, UNCAT };
})();
