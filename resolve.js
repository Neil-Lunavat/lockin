// Resolves display names to channel IDs by guessing handles and verifying
// the returned channel's TITLE against the expected name. A wrong-but-existing
// handle (e.g. @primer belonging to someone else) therefore can't silently
// pollute the feed. Near-misses become 'unverified' candidates for one-click
// acceptance in Settings; total failures become 'unresolved' (manual paste).
const Resolve = (() => {
  function normName(s) {
    return (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  function titleMatches(expected, actual) {
    const a = normName(expected);
    const b = normName(actual);
    if (!a || !b) return false;
    if (a === b) return true;
    // Actual title contained in the expected name ("Outperform" within
    // "Outperform | Marvin Payne") — safe direction.
    //
    // The reverse (expected within actual) is deliberately NOT auto-accepted:
    // it would match sibling channels like "Vsauce2" for "Vsauce". Those hits
    // become 'unverified' candidates the user confirms with one click.
    return b.length >= 4 && a.includes(b);
  }

  const STOP_WORDS = new Set(['the', 'with', 'and', 'of', 'a']);

  function handleGuesses(name, hints = []) {
    const guesses = [];
    const push = (s) => {
      const g = normName(s);
      if (g && g.length >= 3 && !guesses.includes(g)) guesses.push(g);
    };
    for (const h of hints) push(h);

    const cleaned = (name || '').replace(/\*/g, ' ').trim();
    const segments = cleaned.split('|').map((s) => s.trim()).filter(Boolean);
    const first = segments[0] || cleaned;
    const words = first.split(/\s+/).filter(Boolean);

    push(cleaned); // full name, all segments concatenated
    push(first); // segment before any "|"
    if (words.length >= 2) push(words.slice(0, 2).join('')); // first two words
    const meaningful = words.filter((w) => !STOP_WORDS.has(w.toLowerCase()));
    if (meaningful[0] && meaningful[0].length >= 5) push(meaningful[0]);
    if (segments.length > 1) push(segments[segments.length - 1]); // after "|"

    return guesses.slice(0, 6);
  }

  // entry: {name, handle?, id?}.
  // Returns {status, id?, title?, avatar?, via?, candidateId?, candidateTitle?, note?}.
  async function resolveChannel(entry, apiKey) {
    if (entry.id) {
      const found = await Api.lookupChannelId(entry.id, apiKey);
      return found
        ? { status: 'ok', id: found.id, title: found.title, avatar: found.avatar, via: 'pinned id' }
        : { status: 'unresolved', note: 'The pinned channel ID was not found by the API.' };
    }

    const guesses = handleGuesses(entry.name, entry.handle ? [entry.handle] : []);
    let candidate = null;

    for (const g of guesses) {
      const found = await Api.lookupHandle(g, apiKey);
      if (!found) continue;
      if (titleMatches(entry.name, found.title)) {
        return { status: 'ok', id: found.id, title: found.title, avatar: found.avatar, via: `@${g}` };
      }
      if (!candidate) candidate = { ...found, via: `@${g}` };
    }

    for (const g of guesses.slice(0, 2)) {
      const found = await Api.lookupUsername(g, apiKey);
      if (!found) continue;
      if (titleMatches(entry.name, found.title)) {
        return { status: 'ok', id: found.id, title: found.title, avatar: found.avatar, via: `username:${g}` };
      }
      if (!candidate) candidate = { ...found, via: `username:${g}` };
    }

    if (candidate) {
      return {
        status: 'unverified',
        candidateId: candidate.id,
        candidateTitle: candidate.title,
        via: candidate.via,
      };
    }
    return { status: 'unresolved' };
  }

  return { normName, titleMatches, handleGuesses, resolveChannel };
})();
