// What the screens show while their wall is in setup: one reference picture spread over the whole wall, each screen
// drawing its piece at the position the admin's current guess gives it, with its machine's code on top. When every
// machine is in its right place the picture is whole: the circle is round, the diagonals run corner to corner and the
// grid lines meet. A self-contained data: URL, so it needs no server and no network.

/** One wall in setup, as stored in MongoDB (`wall_setups`, keyed by wall). */
export type SetupDoc = {
  _id: string;
  wall: string;
  /** `"c:r"` → output: the admin's current guess. */
  draft: Record<string, string>;
  /** Every machine taking part, with the code and colour its screens show. */
  machines: { node: string; code: string; hue: number }[];
  /** Make one machine's screens blink, to find them on the wall; `n` changes on every request so they blink again. */
  flash: { node: string; n: number } | null;
  version: number;
  started_at: string;
  started_by: { person: string | null; via: string };
};

export type PatternParams = { cols: number; rows: number; c: number | null; r: number | null; code: string; label: string; hue: number; blink: number };

const PAGE = `<!doctype html><meta charset=utf-8><title>Wall setup</title>
<style>html,body{margin:0;height:100%;overflow:hidden;background:#000;transition:opacity .2s}canvas{display:block}</style>
<canvas id=c></canvas><script>
const P = __P__;
const cv = document.getElementById('c'), x = cv.getContext('2d');
function line(ax, ay, bx, by) { x.beginPath(); x.moveTo(ax, ay); x.lineTo(bx, by); x.stroke(); }
function draw() {
  const W = innerWidth, H = innerHeight, u = Math.min(W, H);
  cv.width = W; cv.height = H;
  x.fillStyle = 'hsl(' + P.hue + ' 55% 24%)';
  x.fillRect(0, 0, W, H);
  if (P.c) {
    // the whole wall's picture, shifted so this screen shows its own piece
    const TW = P.cols * W, TH = P.rows * H;
    x.save();
    x.translate(-(P.c - 1) * W, -(P.r - 1) * H);
    x.strokeStyle = 'rgba(255,255,255,.4)'; x.lineWidth = u / 90;
    for (let i = 0; i <= P.cols; i++) line(i * W, 0, i * W, TH);
    for (let j = 0; j <= P.rows; j++) line(0, j * H, TW, j * H);
    x.strokeStyle = '#fff'; x.lineWidth = u / 45;
    line(0, 0, TW, TH); line(TW, 0, 0, TH);
    for (let j = 1; j < 2 * P.rows; j += 2) line(0, j * H / 2, TW, j * H / 2);
    x.beginPath(); x.arc(TW / 2, TH / 2, Math.min(TW, TH) * 0.46, 0, Math.PI * 2); x.stroke();
    x.restore();
    x.fillStyle = 'rgba(255,255,255,.9)'; x.font = 'bold ' + u / 9 + 'px system-ui,sans-serif';
    x.textBaseline = 'top'; x.textAlign = 'left'; x.fillText(P.c + ':' + P.r, u / 30, u / 30);
  } else {
    x.strokeStyle = 'rgba(255,255,255,.12)'; x.lineWidth = u / 20;
    for (let i = -H; i < W; i += u / 6) line(i, H, i + H, 0);
  }
  x.textAlign = 'center'; x.textBaseline = 'middle';
  const box = u * 0.62;
  x.fillStyle = 'rgba(0,0,0,.55)'; x.fillRect(W / 2 - box * 0.7, H / 2 - box * 0.42, box * 1.4, box * 0.84);
  x.fillStyle = '#fff'; x.font = 'bold ' + u / 3.2 + 'px system-ui,sans-serif'; x.fillText(P.code, W / 2, H / 2 - u / 20);
  x.font = u / 16 + 'px system-ui,sans-serif'; x.fillText(P.c ? P.label : P.label + ' · not placed', W / 2, H / 2 + u / 5.2);
}
draw(); addEventListener('resize', draw);
if (P.blink) { let n = 0; const t = setInterval(() => { document.body.style.opacity = n % 2 ? 1 : 0.1; if (++n >= P.blink * 4) { clearInterval(t); document.body.style.opacity = 1; } }, 250); }
</script>`;

export function patternUrl(p: PatternParams): string {
  return 'data:text/html;base64,' + Buffer.from(PAGE.replace('__P__', JSON.stringify(p))).toString('base64');
}

/** Machine codes: A1…Z1, A2…, letters that cannot be mistaken for digits across a room. */
const LETTERS = 'ABCDEFGHJKLMNPRSTUVWXYZ';
export function machineCode(i: number) {
  return `${LETTERS[i % LETTERS.length]}${Math.floor(i / LETTERS.length) + 1}`;
}
/** Hues spread by the golden angle, so neighbours in the list never look alike. */
export function machineHue(i: number) {
  return Math.round((i * 137.508) % 360);
}
