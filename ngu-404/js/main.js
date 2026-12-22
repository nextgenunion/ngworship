/* ============================================================
   NGU SITE BEHAVIOUR
   0. Facebook tracking URL cleanup
   1. Mobile menu
   2. Draggable photo stickers (hero + 404 page)
   ============================================================ */

/* ---------- 0. Clean Facebook tracking from the visible URL ---------- */
(function(){
  function cleanFacebookClickId(){
    try {
      const url = new URL(window.location.href);
      if (!url.searchParams.has('fbclid')) return;
      // Keep the original encoding and order of every other query parameter.
      const query = url.search.slice(1).split('&').filter(part =>
        !new URLSearchParams('?' + part).has('fbclid')
      ).join('&');
      url.search = query ? '?' + query : '';
      window.history.replaceState(window.history.state, '', url.href);
    } catch (_) { /* URL cleanup must never prevent the site from working. */ }
  }

  // Let existing page-load analytics read the original landing URL first.
  // If Meta Pixel is added later, capture attribution before this cleanup.
  function afterLoad(){ window.setTimeout(cleanFacebookClickId, 0); }
  if (document.readyState === 'complete') afterLoad();
  else window.addEventListener('load', afterLoad, { once: true });
})();

/* ---------- 1. Mobile menu ---------- */
(function(){
  const toggle = document.querySelector('.nav-toggle');
  const links  = document.querySelector('.nav-links');
  if (!toggle || !links) return;
  const behind = [document.querySelector('main'), document.querySelector('footer'), document.querySelector('.skip-link')];

  function setMenu(open){
    const was = links.classList.contains('open');
    if (open === was) return;
    links.classList.toggle('open', open);
    toggle.classList.toggle('open', open);
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.setAttribute('aria-label', open ? 'Цэс хаах' : 'Цэс нээх');
    document.documentElement.style.overflow = open ? 'hidden' : '';
    document.body.style.overflow = open ? 'hidden' : '';
    // Keep keyboard and screen-reader focus inside the open menu
    behind.forEach(n => { if (n) { if (open) n.setAttribute('inert', ''); else n.removeAttribute('inert'); } });
    if (open) { const first = links.querySelector('a'); if (first) first.focus(); }
    else toggle.focus();
  }
  toggle.setAttribute('aria-expanded', 'false');
  toggle.addEventListener('click', () => setMenu(!links.classList.contains('open')));
  links.querySelectorAll('a').forEach(a => a.addEventListener('click', () => setMenu(false)));
  window.addEventListener('resize', () => { if (window.innerWidth > 1060) setMenu(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') setMenu(false); });
})();

/* ---------- 1b. Highlight the section you are reading (homepage) ----------
   Marks the matching menu link with aria-current="location". */
(function(){
  if (!('IntersectionObserver' in window)) return;
  const norm = p => p.replace(/index\.html$/, '');
  const map = new Map();
  document.querySelectorAll('.nav-links a[href*="#"]').forEach(a => {
    let u; try { u = new URL(a.href, location.href); } catch (e) { return; }
    if (norm(u.pathname) !== norm(location.pathname) || !u.hash) return;
    const target = document.querySelector(u.hash);
    if (target) map.set(target, a);
  });
  if (!map.size) return;
  function mark(a){
    map.forEach(l => { if (l === a) l.setAttribute('aria-current', 'location'); else l.removeAttribute('aria-current'); });
  }
  const io = new IntersectionObserver(entries => {
    entries.forEach(en => { if (en.isIntersecting) mark(map.get(en.target)); });
  }, { rootMargin: '-35% 0px -60% 0px' });
  map.forEach((a, t) => io.observe(t));
  // Back at the hero or in a section without a menu link: clear the highlight
  const hero = document.getElementById('top');
  if (hero) new IntersectionObserver(es => { if (es[0].isIntersecting) mark(null); }, { rootMargin: '-35% 0px -60% 0px' }).observe(hero);
})();

/* ---------- 2. Draggable stickers ----------
   Every .sticker inside a [data-board] can be dragged with a
   mouse or finger, or nudged with the arrow keys. Stickers stay
   wherever you drag them, and the last one you
   touch comes to the front. Position is only kept until reload.
   Touch dragging begins directly on the photo. */
(function(){
  const boards = document.querySelectorAll('[data-board]');
  if (!boards.length) return;
  let top = 10;

  boards.forEach(board => {
    const bounds = board.closest('[data-bounds]') || board;
    board.querySelectorAll('.sticker').forEach(el => {
      let ox = 0, oy = 0;           // current offset in px
      let startX, startY, baseX, baseY, rect0, area, dragging = false, moved = false;
      let activePointer = null;

      const img = el.querySelector('img');
      el.tabIndex = 0;
      el.setAttribute('role', 'img');
      el.setAttribute('aria-label', (img && img.alt ? img.alt + '. ' : '') + 'Суман товчоор зөөж болно');

      function apply(){
        el.style.setProperty('--x', ox + 'px');
        el.style.setProperty('--y', oy + 'px');
      }
      function clampDelta(dx, dy){ return [dx, dy]; }

      function begin(e){
        dragging = true; moved = false;
        startX = e.clientX; startY = e.clientY; baseX = ox; baseY = oy;
        rect0 = el.getBoundingClientRect();
        area  = bounds.getBoundingClientRect();
        el.style.zIndex = ++top;
        el.classList.add('dragging');
        try { el.setPointerCapture(e.pointerId); } catch (_) {}
      }
      el.addEventListener('pointerdown', e => {
        if (activePointer !== null || (e.button !== undefined && e.button !== 0)) return;
        activePointer = e.pointerId;
        begin(e);
        e.preventDefault();
      });
      el.addEventListener('contextmenu', e => e.preventDefault());
      el.addEventListener('pointermove', e => {
        if (!dragging || e.pointerId !== activePointer) return;
        const [dx, dy] = clampDelta(e.clientX - startX, e.clientY - startY);
        if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
        ox = baseX + dx; oy = baseY + dy;
        apply();
      });
      function end(e){
        if (!dragging || e.pointerId !== activePointer) return;
        activePointer = null;
        dragging = false;
        el.classList.remove('dragging');
        if (el.hasPointerCapture && el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
      }
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);

      el.addEventListener('keydown', e => {
        const step = e.shiftKey ? 40 : 16;
        const map = { ArrowLeft:[-step,0], ArrowRight:[step,0], ArrowUp:[0,-step], ArrowDown:[0,step] };
        if (!map[e.key]) return;
        e.preventDefault();
        rect0 = el.getBoundingClientRect();
        area  = bounds.getBoundingClientRect();
        const [dx, dy] = clampDelta(map[e.key][0], map[e.key][1]);
        ox += dx; oy += dy;
        el.style.zIndex = ++top;
        apply();
      });
    });
  });
})();

