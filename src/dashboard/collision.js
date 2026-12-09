'use strict';

/**
 * Shortest-path collision resolution for the freeform dashboard layout.
 * ────────────────────────────────────────────────────────────────────────────
 * Historical behaviour: a card dropped overlapping another was shoved
 * straight DOWN below the bottom edge of whatever it hit. The requested
 * semantics: on collision, push the moved card out along the SHORTEST
 * axial path that gets it OUT of the collision.
 *
 * Because several cards can be overlapped at once, "shortest path out"
 * is computed per direction over the WHOLE overlapping set (clearing the
 * furthest-hit in that direction), and a direction whose landing spot is
 * collision-free is preferred over one that just trades one overlap for
 * another. If no direction lands clean (pathological enclosure), the
 * shortest aggregated escape is applied as progress and the loop runs
 * again — bounded by a 60-sweep guard, like the old resolver.
 *
 * Dual-context by design (same pattern as the rest of the dashboard's
 * browser JS):
 *   • In Node (tests): require() it — pure geometry on plain rect objects.
 *   • In the browser:  buildDashboardPage() inlines the resolver source
 *     into the client script via collisionBrowserJs(), because the
 *     dashboard is a single standalone HTML file with no build step and
 *     no separate script assets (see dashboard-page.js header).
 *
 * All functions are dependency-free and side-effect free: they take rect
 * objects { left, top, right, bottom } in canvas px and return values;
 * only applyMove() mutates its argument (translating the whole rect).
 */

const COLLISION_GAP = 16; // px of breathing room kept between separated cards

/** Rect overlap test: true when the two rects share area (edges touching is NOT overlap). */
function _rectsOverlap(a, b) {
  return a.left < b.right && a.right > b.left &&
         a.top < b.bottom && a.bottom > b.top;
}

/**
 * Pairwise building block: shortest axial escape for `moved` out of a
 * single `hit` rect. Returns { dx, dy } — the smallest displacement of
 * the four axial routes (clear the hit's right edge by moving right,
 * left edge by moving left, bottom edge by moving down, top edge by
 * moving up), each padded by COLLISION_GAP so cards never touch.
 */
function _shortestEscape(moved, hit) {
  const options = [
    { dx: hit.right + COLLISION_GAP - moved.left, dy: 0 },            // → right
    { dx: hit.left  - COLLISION_GAP - moved.right, dy: 0 },           // ← left
    { dx: 0, dy: hit.bottom + COLLISION_GAP - moved.top },            // ↓ down
    { dx: 0, dy: hit.top   - COLLISION_GAP - moved.bottom },         // ↑ up
  ];
  let best = options[0];
  for (const o of options) if (_len(o) < _len(best)) best = o;
  return best;
}

function _len(v) { return Math.sqrt(v.dx * v.dx + v.dy * v.dy); }

/**
 * Per-direction displacement needed to clear the WHOLE overlapping set
 * at once: right/left take the max/min clearance over every hit, so the
 * moved card ends up beyond the furthest-hit edge in that direction.
 */
function _escapeOptions(moved, hitRects) {
  return {
    right: Math.max(...hitRects.map(h => h.right + COLLISION_GAP - moved.left)),
    left:  Math.min(...hitRects.map(h => h.left  - COLLISION_GAP - moved.right)),
    down:  Math.max(...hitRects.map(h => h.bottom + COLLISION_GAP - moved.top)),
    up:    Math.min(...hitRects.map(h => h.top   - COLLISION_GAP - moved.bottom)),
  };
}

/**
 * Resolve until `moved` overlaps nothing (bounded — a pathological
 * enclosure cannot loop forever; the guard bails after 60 sweeps,
 * matching the old downward-only resolver's bound).
 *
 * Per sweep:
 *   1. collect every card overlapping `moved`;
 *   2. compute the four aggregated axial escapes for that set;
 *   3. discard routes that would NOT clear the current overlap set
 *      after clamping (a truncated escape that still overlaps its hits
 *      is a blocked route, not a cheaper one);
 *   4. prefer the shortest escape whose LANDING rect is collision-free
 *      against every other card (a true shortest path OUT — never trades
 *      one overlap for another);
 *   5. if no direction lands clean, apply the shortest usable escape
 *      as progress and sweep again; if no usable route remains, stop.
 *
 * `getRect(card)` abstracts reading geometry, so the same loop runs in
 * Node tests on plain objects and in the browser on real .widget-cards
 * (where it reads style.left/top + offset sizes). Returns the number of
 * moves made (0 = already clear, or pinned with every route blocked).
 *
 * Node tests run on an unbounded canvas. The BROWSER splice (below)
 * additionally clamps escapes at the canvas origin (cards cannot go
 * negative — same clamp the drag itself applies) before the usable
 * check, which is what turns a truncated escape into a blocked route.
 */
function _resolveCollisions(moved, others, getRect) {
  let moves = 0;
  for (let guard = 0; guard < 60; guard++) {
    const r = getRect(moved);
    const hitRects = others
      .filter(o => _rectsOverlap(r, getRect(o)))
      .map(o => getRect(o));
    if (hitRects.length === 0) break;
    const opts = _escapeOptions(r, hitRects);
    const candidates = [
      { dx: opts.right, dy: 0 },
      { dx: opts.left,  dy: 0 },
      { dx: 0, dy: opts.down },
      { dx: 0, dy: opts.up },
    ];
    // Landing rect = current rect translated (card size never changes).
    const lands = v => ({
      left: r.left + v.dx, top: r.top + v.dy,
      right: r.right + v.dx, bottom: r.bottom + v.dy,
    });
    // Usable: a nonzero escape that still clears every card it currently
    // overlaps. An escape truncated below what it needs would land
    // still-overlapping — a blocked route, not a shorter one.
    const usable = candidates.filter(v =>
      (v.dx !== 0 || v.dy !== 0) &&
      hitRects.every(h => !_rectsOverlap(lands(v), h)));
    if (usable.length === 0) break; // pinned — every route is blocked
    // Feasible: additionally lands clear of every other card, so this
    // sweep is a complete escape, not just progress.
    const feasible = usable.filter(v =>
      !others.some(o => _rectsOverlap(lands(v), getRect(o))));
    const pool = feasible.length ? feasible : usable;
    let best = pool[0];
    for (const v of pool) if (_len(v) < _len(best)) best = v;
    applyMove(moved, best);
    moves++;
  }
  return moves;
}

/** Default move application: translates the whole rect (all four edges). */
function applyMove(moved, v) {
  moved.left += v.dx;   moved.right += v.dx;
  moved.top  += v.dy;  moved.bottom += v.dy;
}

// ── Browser-side inlined version ───────────────────────────────────────────
// buildDashboardPage() splices this into the client <script>. Kept in
// template-literal-safe form (no backslashes, no ${} sequences) so the
// server-side template literal around it needs no escaping.

/**
 * Inlines the resolver into the browser script. The browser version
 * differs from the Node version in exactly one respect: it reads live
 * card geometry (style.left/top + offsetWidth/Height) and writes
 * style.left/top (clamped at the canvas origin), instead of mutating
 * plain rect objects.
 */
function collisionBrowserJs() {
  return `
  // ── Collision resolution (freeform mode) — shortest-path escape ────────
  // A card dropped overlapping another used to be shoved straight DOWN
  // below the hit's bottom edge. Now it escapes along the SHORTEST axial
  // path OUT of the collision: per sweep, the displacement needed to clear
  // every overlapped card is computed for each of right / left / down /
  // up, a landing spot that is collision-free is preferred, and the
  // shortest such escape wins. If nothing lands clean (pathological
  // enclosure), the shortest aggregated escape is applied as progress and
  // the loop runs again, bounded by the same 60-sweep guard as before.
  // Geometry shared with server-side tests via src/dashboard/collision.js.
  const COLLISION_GAP = ${COLLISION_GAP};
  function _cardRect(card) {
    const l = parseInt(card.style.left) || 0;
    const t = parseInt(card.style.top)  || 0;
    return { left: l, top: t, right: l + card.offsetWidth, bottom: t + card.offsetHeight };
  }
  function _rectsOverlap(a, b) {
    return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  }
  function _escapeOptions(r, hitRects) {
    return {
      right: Math.max(...hitRects.map(h => h.right + COLLISION_GAP - r.left)),
      left:  Math.min(...hitRects.map(h => h.left  - COLLISION_GAP - r.right)),
      down:  Math.max(...hitRects.map(h => h.bottom + COLLISION_GAP - r.top)),
      up:    Math.min(...hitRects.map(h => h.top   - COLLISION_GAP - r.bottom)),
    };
  }
  function _len(v) { return Math.sqrt(v.dx * v.dx + v.dy * v.dy); }
  function resolveCollisions(moved) {
    const others = [...gridInner.querySelectorAll('.widget-card')]
      .filter(c => c !== moved);
    let guard = 0;
    while (guard++ < 60) {
      const r = _cardRect(moved);
      const hitRects = others
        .filter(o => _rectsOverlap(r, _cardRect(o)))
        .map(o => _cardRect(o));
      if (hitRects.length === 0) break;
      const opts = _escapeOptions(r, hitRects);
      // Clamp at the canvas origin — the drag itself never allows negative
      // coordinates, so neither may the escape.
      const clamped = v => ({
        dx: v.dx < 0 ? Math.max(v.dx, -r.left) : v.dx,
        dy: v.dy < 0 ? Math.max(v.dy, -r.top)  : v.dy,
      });
      const candidates = [
        clamped({ dx: opts.right, dy: 0 }),
        clamped({ dx: opts.left,  dy: 0 }),
        clamped({ dx: 0, dy: opts.down }),
        clamped({ dx: 0, dy: opts.up }),
      ];
      const lands = v => ({
        left: r.left + v.dx, top: r.top + v.dy,
        right: r.right + v.dx, bottom: r.bottom + v.dy,
      });
      // Usable: a nonzero clamped escape that still clears every card it
      // currently overlaps. A truncated escape (up needs −246 but the
      // canvas origin cuts it to −20) lands still-overlapping — that is a
      // BLOCKED route, not a cheaper one.
      const usable = candidates.filter(v =>
        (v.dx !== 0 || v.dy !== 0) &&
        hitRects.every(h => !_rectsOverlap(lands(v), h)));
      if (usable.length === 0) break; // pinned — every route is blocked
      // Feasible: additionally lands clear of every other card, so this
      // sweep is a complete escape, not just progress.
      const feasible = usable.filter(v =>
        !others.some(o => _rectsOverlap(lands(v), _cardRect(o))));
      const pool = feasible.length ? feasible : usable;
      let best = pool[0];
      for (const v of pool) if (_len(v) < _len(best)) best = v;
      const nl = (parseInt(moved.style.left) || 0) + best.dx;
      const nt = (parseInt(moved.style.top)  || 0) + best.dy;
      moved.style.left = Math.max(0, nl) + 'px';
      moved.style.top  = Math.max(0, nt) + 'px';
    }
  }
`;
}

module.exports = {
  COLLISION_GAP,
  _rectsOverlap,
  _shortestEscape,
  _escapeOptions,
  _resolveCollisions,
  applyMove,
  collisionBrowserJs,
};
