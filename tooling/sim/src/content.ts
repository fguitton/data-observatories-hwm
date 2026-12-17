// A stand-in for Vizzy's wall page, for the simulated site's Chrome mode: each output shows its wall position,
// a clock, and writes console lines (including a `[vizzy-context]` marker) so telemetry has something to carry.
const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>sim wall</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; font-family: system-ui, sans-serif; color: #fff; }
  body { display: grid; place-items: center; background: var(--bg); }
  main { text-align: center; }
  h1 { font-size: 220px; margin: 0; letter-spacing: -6px; }
  p { font-size: 64px; margin: 16px 0 0; opacity: .85; }
  #clock { font-variant-numeric: tabular-nums; }
  .edge { position: fixed; inset: 0; border: 12px solid rgba(255,255,255,.35); pointer-events: none; }
</style>
<div class="edge"></div>
<main><h1 id="pos"></h1><p id="wall"></p><p id="clock"></p></main>
<script>
  const q = new URLSearchParams(location.search);
  const w = q.get('w') ?? '?', c = Number(q.get('c') ?? 0), r = Number(q.get('r') ?? 0);
  document.body.style.setProperty('--bg', 'hsl(' + ((c * 47 + r * 113) % 360) + ' 55% 32%)');
  document.getElementById('pos').textContent = c + ':' + r;
  document.getElementById('wall').textContent = w;
  const tick = () => (document.getElementById('clock').textContent = new Date().toLocaleTimeString());
  tick(); setInterval(tick, 1000);
  console.log('[vizzy-context] ' + JSON.stringify({ wall: w, c: String(c), r: String(r), scene: 'sim-demo' }));
  let n = 0;
  setInterval(() => { n++; console.log('sim wall ' + w + ' ' + c + ':' + r + ' heartbeat ' + n); if (n % 6 === 0) console.warn('sim wall ' + c + ':' + r + ' frame budget exceeded (demo warning)'); }, 10000);
</script>`;

export function startContentServer(port = 0) {
  return Bun.serve({
    port,
    hostname: '127.0.0.1',
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/favicon.ico') return new Response(null, { status: 204 });
      if (url.pathname === '/wall/' || url.pathname === '/wall') return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      return new Response('not found', { status: 404 });
    }
  });
}
