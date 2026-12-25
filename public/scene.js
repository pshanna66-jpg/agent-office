export const COLS = 16;
export const ROWS = 10;
const TW = 64;
const TH = 32;
const WALL = 124;
const OX = (ROWS * TW) / 2 + 34;
const OY = WALL + 78;
export const WORLD_W = ((COLS + ROWS) * TW) / 2 + 68;
export const WORLD_H = OY + ((COLS + ROWS) * TH) / 2 + 92;
/** An employee nobody has called for this long walks to the rest house and sleeps. */
export const SLEEP_AFTER_MS = Number(new URLSearchParams(globalThis.location?.search ?? '').get('sleepAfterSec')) * 1000 || 10 * 60 * 1000;

/**
 * Rest house beside the office: beds along both side walls, a centre aisle two tiles wide and a
 * corridor row from the door, reached over the stepping-stone tile just outside the office.
 */
const HOUSE = { x0: COLS + 1, y0: 5, x1: COLS + 5, y1: 10, wall: 66, doorRow: 7 };
const AISLE = [HOUSE.x0 + 1, HOUSE.x0 + 2];
const BED_ROWS = [5, 6, 8, 9];
const BED = { length: 1.2, width: 0.62 };
const bedOrigin = (i) => ({ x: i % 2 ? HOUSE.x0 + 2.75 : HOUSE.x0 + 0.05, y: BED_ROWS[Math.floor(i / 2)] + 0.19 });
const bedTile = (i) => ({ x: AISLE[i % 2], y: BED_ROWS[Math.floor(i / 2)] });

/** Meeting corner at the right end of the office: one long table, four seats on each side, a whiteboard behind. */
const MEET = { x: 13, y0: 3, y1: 7 };
export const MEET_SEATS = 8;
const meetSeat = (i) => ({ x: i % 2 ? MEET.x + 1 : MEET.x - 1, y: MEET.y0 + Math.floor(i / 2), face: i % 2 ? 'back' : 'front' });
/** Actor coordinates of the pillow, where a sleeper's head rests. */
export const bedHead = (i) => ({ x: bedOrigin(i).x + 0.24 - 0.5, y: bedOrigin(i).y + BED.width / 2 - 0.5 });
const inHouse = (x, y) => (AISLE.includes(x) && y >= HOUSE.y0 && y < HOUSE.y1) || (y === HOUSE.doorRow && x >= COLS && x < HOUSE.x1);

export const iso = (x, y, z = 0) => [OX + ((x - y) * TW) / 2, OY + ((x + y) * TH) / 2 - z];

const DESK_X = [3, 5, 7, 9];
export const deskAt = (i) => ({ x: DESK_X[i % 4], y: i < 4 ? 4 : 7 });
export const DOOR = { x: 1, y: 8 };

const STATIONS = {
  read: [[1, 1], [2, 1], [3, 1]],
  web: [[5, 1], [4, 1], [6, 1]],
  shell: [[8, 1], [9, 1]],
  coffee: [[1, 2], [1, 3]],
};

const BLOCKED = new Set([
  ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => { const d = deskAt(i); return `${d.x},${d.y}`; }),
  ...[1, 2, 3, 5, 8, 9, COLS - 1].map((x) => `${x},0`),
  ...[1, 2, 3, 5, 6].map((y) => `0,${y}`),
  `${COLS - 1},${ROWS - 1}`,
  ...[MEET.y0, MEET.y0 + 1, MEET.y0 + 2, MEET.y0 + 3].map((y) => `${MEET.x},${y}`),
]);

const walkable = (x, y) => inHouse(x, y) || (x >= 0 && y >= 0 && x < COLS && y < ROWS && !BLOCKED.has(`${x},${y}`));

export function findPath(from, to) {
  const key = (p) => `${p.x},${p.y}`;
  const prev = new Map([[key(from), null]]);
  const queue = [from];
  while (queue.length) {
    const cur = queue.shift();
    if (cur.x === to.x && cur.y === to.y) {
      const path = [];
      for (let p = cur; p; p = prev.get(key(p))) path.unshift(p);
      return path.slice(1);
    }
    for (const [dx, dy] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
      const next = { x: cur.x + dx, y: cur.y + dy };
      if (!walkable(next.x, next.y) || prev.has(key(next))) continue;
      prev.set(key(next), cur);
      queue.push(next);
    }
  }
  return [to];
}

export const IDLE_SLOT_MS = 45000;
const sleepy = (emp, now) => emp.resting || now - emp.idleSince > SLEEP_AFTER_MS;
/** Free to wander: idle, awake, and not seated in a meeting. */
const atLeisure = (emp, now) => emp.status === 'idle' && emp.meetingSeat == null && !sleepy(emp, now);

/** What an idle employee feels like doing in the current time slot. Stable for the whole slot. */
function leisureSlot(emp, now) {
  const epoch = Math.floor(now / IDLE_SLOT_MS);
  let h = Math.imul(epoch ^ Math.imul(emp.desk + 1, 0x9e3779b1), 0x85ebca6b);
  h ^= h >>> 15;
  return (Math.imul(h, 0xc2b2ae35) >>> 0) % 12;
}

const LEISURE = { 0: 'coffee', 1: 'coffee', 2: 'sofa', 3: 'gaze', 4: 'water', 5: 'chat', 6: 'chat', 7: 'stretch' };
const leisureOf = (emp, now) => (atLeisure(emp, now) ? LEISURE[leisureSlot(emp, now)] ?? 'desk' : null);

/**
 * How many colleagues with a lower desk number are doing the same leisure right now. Shared spots (the two
 * sofa cushions, the two plants, the coffee table, the windows) are handed out by this, so two people never
 * end up on one spot; whoever finds no free spot stays at their desk.
 */
function leisureRank(emp, emps, now, kind) {
  let rank = 0;
  for (const other of emps.values()) if (other.id !== emp.id && other.desk < emp.desk && leisureOf(other, now) === kind) rank += 1;
  return rank;
}
/** The plants that can be watered: the one by the bottom-right corner and the one by the top-right corner. */
const WATER_SPOTS = [[COLS - 2, ROWS - 1], [COLS - 2, 0]];
const GAZE_SPOTS = [[4, 1], [6, 1]];

/** The colleague this employee strolls over to chat with: the next one by desk who is sitting at their own desk. */
export function chatPartner(emp, emps, now) {
  if (leisureOf(emp, now) !== 'chat') return null;
  const others = [...emps.values()].filter((o) => o.id !== emp.id && ['desk', 'stretch'].includes(leisureOf(o, now)));
  others.sort((p, q) => ((p.desk - emp.desk + 8) % 8) - ((q.desk - emp.desk + 8) % 8));
  return others[0] ?? null;
}

/**
 * Where an employee should be, and how they look once there. `at` overrides the drawn position after
 * arrival (a sofa cushion is not a walkable tile), `depth` its draw order, `tag` names a leisure activity.
 */
export function goalFor(emp, emps, now) {
  const desk = deskAt(emp.desk);
  const seat = { x: desk.x, y: desk.y - 1, face: 'front' };
  const kind = emp.activity.kind;
  if (kind === 'collab') {
    const target = emps.get(emp.activity.target);
    if (target) {
      const td = deskAt(target.desk);
      return { x: td.x + 1, y: td.y - 2, pose: 'talk', face: 'front' };
    }
  }
  if (emp.meetingSeat != null) {
    return { ...meetSeat(emp.meetingSeat), pose: emp.status === 'working' ? 'talk' : 'sit' };
  }
  if (kind === 'ask') return { ...seat, pose: 'raise' };
  if (STATIONS[kind]) {
    const spots = STATIONS[kind];
    const [x, y] = spots[emp.desk % spots.length];
    return { x, y, pose: kind, face: 'back' };
  }
  if (emp.status === 'error') return { ...seat, pose: 'slump' };
  if (emp.status === 'idle' && sleepy(emp, now)) {
    return { ...bedTile(emp.desk), pose: 'sleep', face: 'front' };
  }
  const leisure = leisureOf(emp, now);
  const rank = leisure ? leisureRank(emp, emps, now, leisure) : 0;
  switch (leisure) {
    case 'coffee': {
      if (rank >= STATIONS.coffee.length) break;
      const [x, y] = STATIONS.coffee[rank];
      return { x, y, pose: 'coffee', face: 'front', tag: 'coffee' };
    }
    case 'sofa': {
      // Two cushions side by side.
      if (rank >= 2) break;
      const cushion = 5.25 + rank * 0.85;
      return { x: 1, y: 5 + rank, pose: 'sit', face: 'front', tag: 'sofa', at: { x: -0.1, y: cushion - 0.5 }, depth: 7.4 };
    }
    case 'gaze': {
      if (rank >= GAZE_SPOTS.length) break;
      const [x, y] = GAZE_SPOTS[rank];
      return { x, y, pose: 'gaze', face: 'back', tag: 'gaze' };
    }
    case 'water': {
      if (rank >= WATER_SPOTS.length) break;
      const [x, y] = WATER_SPOTS[rank];
      return { x, y, pose: 'water', face: 'front', tag: 'water' };
    }
    case 'chat': {
      const partner = chatPartner(emp, emps, now);
      if (partner) {
        const pd = deskAt(partner.desk);
        return { x: pd.x + 1, y: pd.y - 2, pose: 'talk', face: 'front', tag: 'chat' };
      }
      break;
    }
    case 'stretch': return { ...seat, pose: 'stretch', tag: 'stretch' };
    default:
  }
  return { ...seat, pose: emp.status === 'working' ? (kind === 'think' ? 'think' : 'type') : 'sit' };
}

const SKIN = ['#f7d6bd', '#eec39f', '#c9906c', '#8f5c3e'];
/** The last colour, white, is never picked at hire (only the first six are); it is set by hand, as for an old sage. */
const HAIR = ['#2b2320', '#5a3a22', '#b5651d', '#dcb970', '#7a7f8c', '#c0396b', '#ebe8e1'];
/**
 * Optional look fields set by hand, never at hire: `style: 4` is a bald crown with hair left at the sides,
 * `beard` a full beard in the hair colour, `toga` a white robe with a sash over one shoulder.
 * For dressing someone to their job: `headphones`, `hood` (a hooded top with drawstrings), `coat` (an open
 * white lab coat over the shirt), `cap` (a peaked cap in the shirt colour) and `apron` (a work apron).
 */
const TOGA = '#f1ede2';
const COAT = '#f4f6f8';
const APRON = '#8a6a4a';
const HEADPHONES = '#2f3340';
export const SHIRT = ['#ff7a59', '#4f9dde', '#58b368', '#b07cd8', '#f2b134', '#3fbfbf', '#e86a92', '#8a93a6'];
export const STATUS_COLOR = { idle: '#7bd88f', working: '#ffb454', error: '#ff6b6b' };
const FONT = '"Segoe UI", "Malgun Gothic", "Apple SD Gothic Neo", sans-serif';

function tone(hex, amt) {
  if (!amt) return hex;
  const n = parseInt(hex.slice(1), 16);
  const ch = (v) => Math.max(0, Math.min(255, Math.round(v + (amt > 0 ? (255 - v) * amt : v * amt))));
  return `rgb(${ch(n >> 16)},${ch((n >> 8) & 255)},${ch(n & 255)})`;
}

function poly(ctx, pts, fill, stroke) {
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.closePath();
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 1; ctx.stroke(); }
}

function box(ctx, x, y, w, d, h, z, color) {
  const top = z + h;
  poly(ctx, [iso(x, y + d, top), iso(x + w, y + d, top), iso(x + w, y + d, z), iso(x, y + d, z)], tone(color, -0.14));
  poly(ctx, [iso(x + w, y + d, top), iso(x + w, y, top), iso(x + w, y, z), iso(x + w, y + d, z)], tone(color, -0.3));
  poly(ctx, [iso(x, y, top), iso(x + w, y, top), iso(x + w, y + d, top), iso(x, y + d, top)], color);
}

function disc(ctx, cx, cy, r, fill) {
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
}

function pill(ctx, x, y, w, h, r, fill) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
}

function skyColors() {
  const h = new Date().getHours() + new Date().getMinutes() / 60;
  if (h >= 7 && h < 17) return ['#8ecbff', '#d8f0ff', false];
  if (h >= 17 && h < 19.5) return ['#ff9e7a', '#ffd9a8', false];
  if (h >= 5.5 && h < 7) return ['#f7b7a3', '#cfe3ff', false];
  return ['#141b3a', '#2b3a6b', true];
}

const SYNODIC_DAYS = 29.530588853;
const KNOWN_NEW_MOON = Date.UTC(2000, 0, 6, 18, 14);

/** 0 = new moon, 0.5 = full moon, for the given date. */
function moonPhase(date) {
  const days = (date.getTime() - KNOWN_NEW_MOON) / 86400000;
  return (((days % SYNODIC_DAYS) + SYNODIC_DAYS) % SYNODIC_DAYS) / SYNODIC_DAYS;
}

/** Moon as seen from the northern hemisphere: lit on the right while waxing, on the left while waning. */
function drawMoon(ctx, x, y, r, phase) {
  const lit = '#fff6d6';
  const dark = '#39446e';
  const waxing = phase < 0.5;
  const terminator = Math.cos(phase * 2 * Math.PI);
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.clip();
  disc(ctx, x, y, r, dark);
  ctx.fillStyle = lit;
  ctx.beginPath();
  ctx.arc(x, y, r, waxing ? -Math.PI / 2 : Math.PI / 2, waxing ? Math.PI / 2 : Math.PI * 1.5);
  ctx.fill();
  ctx.fillStyle = terminator > 0 ? dark : lit;
  ctx.beginPath();
  ctx.ellipse(x, y, Math.max(0.01, r * Math.abs(terminator)), r, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/** The sun by day or the moon by night, crossing the window as the hours pass. */
function drawSkyBody(ctx, cx, cy, night) {
  const now = new Date();
  const h = now.getHours() + now.getMinutes() / 60;
  const progress = night ? ((h - 19.5 + 24) % 24) / 10 : (h - 5.5) / 14;
  const x = cx - 30 + Math.min(1, Math.max(0, progress)) * 60;
  const y = cy + 8 - Math.sin(Math.min(1, Math.max(0, progress)) * Math.PI) * 24;
  if (night) {
    drawMoon(ctx, x, y, 7, moonPhase(now));
  } else {
    disc(ctx, x, y, 12, 'rgba(255,244,190,.45)');
    disc(ctx, x, y, 7, '#fff3b0');
  }
}

function windowPane(ctx, quad, t, withSkyBody) {
  const [c1, c2, night] = skyColors();
  const ys = quad.map((p) => p[1]);
  const grad = ctx.createLinearGradient(0, Math.min(...ys), 0, Math.max(...ys));
  grad.addColorStop(0, c1);
  grad.addColorStop(1, c2);
  poly(ctx, quad, grad);
  ctx.save();
  ctx.beginPath();
  quad.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
  ctx.clip();
  const cx = (quad[0][0] + quad[2][0]) / 2;
  const cy = (quad[0][1] + quad[2][1]) / 2;
  if (withSkyBody) drawSkyBody(ctx, cx, cy, night);
  if (night) {
    for (let i = 0; i < 9; i += 1) {
      ctx.globalAlpha = 0.5 + 0.5 * Math.sin(t * 2 + i * 1.9);
      disc(ctx, cx - 40 + ((i * 37) % 85), cy - 22 + ((i * 23) % 40), 0.9, '#fff');
    }
    ctx.globalAlpha = 1;
  } else {
    const drift = ((t * 4) % 140) - 70;
    ctx.fillStyle = 'rgba(255,255,255,.85)';
    for (const [ox, oy, r] of [[0, 0, 9], [10, 3, 7], [-10, 4, 6]]) disc(ctx, cx + drift + ox, cy - 6 + oy, r, ctx.fillStyle);
  }
  ctx.restore();
  poly(ctx, quad, null, '#fbf6ee');
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo((quad[0][0] + quad[1][0]) / 2, (quad[0][1] + quad[1][1]) / 2);
  ctx.lineTo((quad[3][0] + quad[2][0]) / 2, (quad[3][1] + quad[2][1]) / 2);
  ctx.stroke();
}

/** Whiteboard on the back wall behind the meeting table. Shows the meeting topic while one is running. */
function drawWhiteboard(ctx, board) {
  const [bx, by] = iso(MEET.x - 0.85, 0, 106);
  const width = 84;
  ctx.save();
  ctx.transform(1, 0.5, 0, 1, bx, by);
  pill(ctx, -3, -3, width + 6, 62, 3, '#8a8f9c');
  pill(ctx, 0, 0, width, 56, 2, '#fbfcff');
  pill(ctx, 6, 58, width - 12, 3, 1, '#6d7280');
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  if (board?.topic) {
    ctx.fillStyle = '#c0392b';
    ctx.font = `700 7.5px ${FONT}`;
    ctx.fillText(board.done ? '회의 종료' : `회의 중 · ${board.round}`, width / 2, 8);
    ctx.fillStyle = '#2a2f3d';
    ctx.font = `700 9px ${FONT}`;
    const lines = [];
    let line = '';
    for (const ch of clip(board.topic, 40)) {
      if (ctx.measureText(line + ch).width > width - 10) { lines.push(line); line = ch.trim(); } else line += ch;
    }
    lines.push(line);
    lines.slice(0, 3).forEach((text, i) => ctx.fillText(text, width / 2, 21 + i * 12));
  } else {
    ctx.strokeStyle = '#9aa7c7';
    ctx.lineWidth = 1.2;
    for (const [x0, y0, x1, y1] of [[10, 14, 46, 14], [10, 24, 58, 24], [10, 34, 38, 34]]) {
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }
    ctx.strokeStyle = '#e07a5f';
    ctx.beginPath();
    ctx.arc(66, 36, 8, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

function drawMeetingTable(ctx) {
  box(ctx, MEET.x + 0.3, MEET.y0 + 0.3, 0.4, 0.4, 14, 0, '#6d5846');
  box(ctx, MEET.x + 0.3, MEET.y1 - 0.7, 0.4, 0.4, 14, 0, '#6d5846');
  box(ctx, MEET.x + 0.08, MEET.y0 + 0.08, 0.84, MEET.y1 - MEET.y0 - 0.16, 4, 14, '#b98a5e');
  for (let k = 0; k < 3; k += 1) {
    poly(ctx, [iso(MEET.x + 0.3, MEET.y0 + 0.7 + k * 1.1, 18.3), iso(MEET.x + 0.62, MEET.y0 + 0.7 + k * 1.1, 18.3), iso(MEET.x + 0.62, MEET.y0 + 1.1 + k * 1.1, 18.3), iso(MEET.x + 0.3, MEET.y0 + 1.1 + k * 1.1, 18.3)], '#fdfaf3');
  }
}

function drawStool(ctx, i) {
  const { x, y } = meetSeat(i);
  box(ctx, x + 0.42, y + 0.42, 0.16, 0.16, 8, 0, '#2f3542');
  box(ctx, x + 0.28, y + 0.28, 0.44, 0.44, 3, 8, '#7c6fb0');
}

function drawRoom(ctx, t, board) {
  const wallBack = '#efe4d2';
  const wallLeft = '#e2d4be';
  poly(ctx, [iso(0, 0), iso(COLS, 0), iso(COLS, 0, WALL), iso(0, 0, WALL)], wallBack);
  poly(ctx, [iso(0, 0), iso(0, ROWS), iso(0, ROWS, WALL), iso(0, 0, WALL)], wallLeft);
  poly(ctx, [iso(0, 0, WALL), iso(COLS, 0, WALL), iso(COLS, 0, WALL + 6), iso(0, 0, WALL + 6)], '#cbb99d');
  poly(ctx, [iso(0, 0, WALL), iso(0, ROWS, WALL), iso(0, ROWS, WALL + 6), iso(0, 0, WALL + 6)], '#bca988');

  for (let x = 0; x < COLS; x += 1) {
    for (let y = 0; y < ROWS; y += 1) {
      const fill = (x + y) % 2 ? '#d9b48a' : '#d2ab80';
      poly(ctx, [iso(x, y), iso(x + 1, y), iso(x + 1, y + 1), iso(x, y + 1)], fill, 'rgba(120,80,40,.10)');
    }
  }
  poly(ctx, [iso(0, 0), iso(COLS, 0), iso(COLS, 0, 7), iso(0, 0, 7)], '#b89a78');
  poly(ctx, [iso(0, 0), iso(0, ROWS), iso(0, ROWS, 7), iso(0, 0, 7)], '#a98b69');
  poly(ctx, [iso(COLS, 0), iso(COLS, ROWS), iso(COLS, ROWS, -10), iso(COLS, 0, -10)], '#a07a52');
  poly(ctx, [iso(0, ROWS), iso(COLS, ROWS), iso(COLS, ROWS, -10), iso(0, ROWS, -10)], '#b58d62');

  poly(ctx, [iso(2.4, 2.5), iso(10.6, 2.5), iso(10.6, 8.5), iso(2.4, 8.5)], 'rgba(63,143,150,.32)');
  poly(ctx, [iso(2.7, 2.8), iso(10.3, 2.8), iso(10.3, 8.2), iso(2.7, 8.2)], null, 'rgba(255,255,255,.35)');

  poly(ctx, [iso(MEET.x - 1.4, MEET.y0 - 0.5), iso(MEET.x + 2.4, MEET.y0 - 0.5), iso(MEET.x + 2.4, MEET.y1 + 0.5), iso(MEET.x - 1.4, MEET.y1 + 0.5)], 'rgba(176,124,216,.26)');
  poly(ctx, [iso(MEET.x - 1.15, MEET.y0 - 0.25), iso(MEET.x + 2.15, MEET.y0 - 0.25), iso(MEET.x + 2.15, MEET.y1 + 0.25), iso(MEET.x - 1.15, MEET.y1 + 0.25)], null, 'rgba(255,255,255,.35)');
  drawWhiteboard(ctx, board);

  windowPane(ctx, [iso(4.2, 0, 96), iso(6.8, 0, 96), iso(6.8, 0, 44), iso(4.2, 0, 44)], t, true);
  windowPane(ctx, [iso(0, 4.9, 96), iso(0, 3.1, 96), iso(0, 3.1, 44), iso(0, 4.9, 44)], t + 30, false);

  poly(ctx, [iso(0, 7.55, 86), iso(0, 8.75, 86), iso(0, 8.75), iso(0, 7.55)], '#8a5a3a');
  poly(ctx, [iso(0, 7.65, 80), iso(0, 8.65, 80), iso(0, 8.65), iso(0, 7.65)], '#a9714a');
  disc(ctx, ...iso(0, 7.8, 38), 2.2, '#f2c94c');

  const [sx, sy] = iso(7.5, 0, 120);
  ctx.save();
  ctx.transform(1, 0.5, 0, 1, sx, sy);
  pill(ctx, 0, 0, 108, 24, 5, '#2f3b52');
  ctx.fillStyle = '#ffd98a';
  ctx.font = `700 12px ${FONT}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.fillText('AGENT OFFICE', 54, 12.5);
  ctx.restore();

  // A digital clock on the back wall, above the bookshelves, drawn in that wall's sheared plane like the sign.
  const [cx, cy] = iso(1.75, 0, 108);
  const now = new Date();
  const two = (n) => String(n).padStart(2, '0');
  ctx.save();
  ctx.transform(1, 0.5, 0, 1, cx, cy);
  pill(ctx, 0, 0, 44, 19, 4, '#2a2f3d');
  pill(ctx, 2, 2, 40, 15, 3, '#10151f');
  ctx.fillStyle = '#7dffb0';
  ctx.font = '700 12px Menlo, Consolas, monospace';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  ctx.fillText(two(now.getHours()), 19.5, 10);
  ctx.textAlign = 'left';
  ctx.fillText(two(now.getMinutes()), 24.5, 10);
  // The colon blinks once a second.
  if (now.getMilliseconds() < 500) {
    ctx.textAlign = 'center';
    ctx.fillText(':', 22, 9.3);
  }
  ctx.restore();
}

function drawDesk(ctx, i, owner) {
  const { x, y } = deskAt(i);
  const wood = '#c79a6b';
  box(ctx, x + 0.08, y + 0.24, 0.1, 0.5, 15, 0, '#8a6a4a');
  box(ctx, x + 0.82, y + 0.24, 0.1, 0.5, 15, 0, '#8a6a4a');
  box(ctx, x + 0.04, y + 0.2, 0.92, 0.58, 4, 15, wood);
  box(ctx, x + 0.47, y + 0.4, 0.07, 0.07, 5, 19, '#3a3f4b');
  box(ctx, x + 0.26, y + 0.4, 0.48, 0.05, 16, 23, '#2c313c');
  const led = owner ? STATUS_COLOR[owner.status] : '#555b68';
  disc(ctx, ...iso(x + 0.5, y + 0.45, 30), 1.8, led);
  for (let k = 0; k < (owner?.cups ?? 0); k += 1) {
    // Empty paper cups pile up while a long job runs.
    box(ctx, x + 0.3 + k * 0.1, y + 0.62, 0.07, 0.07, 5, 19, '#f7f3ea');
    disc(ctx, ...iso(x + 0.335 + k * 0.1, y + 0.655, 24.2), 1.5, '#7a4b2a');
  }
  if (owner) {
    box(ctx, x + 0.12, y + 0.52, 0.1, 0.1, 6, 19, SHIRT[owner.look.shirt % SHIRT.length]);
    poly(ctx, [iso(x + 0.74, y + 0.5, 19.3), iso(x + 0.9, y + 0.5, 19.3), iso(x + 0.9, y + 0.7, 19.3), iso(x + 0.74, y + 0.7, 19.3)], '#fdfaf3');
  }
}

function drawChair(ctx, i) {
  const { x, y } = deskAt(i);
  box(ctx, x + 0.32, y - 0.72, 0.36, 0.06, 26, 0, '#4a5568');
  box(ctx, x + 0.3, y - 0.7, 0.4, 0.4, 3, 9, '#5b6780');
  box(ctx, x + 0.46, y - 0.54, 0.08, 0.08, 9, 0, '#2f3542');
}

function drawShelf(ctx, x) {
  box(ctx, x + 0.04, 0.02, 0.92, 0.36, 74, 0, '#9c6f47');
  const colors = ['#e4572e', '#17bebb', '#ffc914', '#76b041', '#6a4c93', '#f2f2f2', '#3d5a80'];
  for (let row = 0; row < 3; row += 1) {
    const z = 8 + row * 22;
    poly(ctx, [iso(x + 0.1, 0.38, z + 18), iso(x + 0.9, 0.38, z + 18), iso(x + 0.9, 0.38, z), iso(x + 0.1, 0.38, z)], '#5e3f26');
    for (let b = 0; b < 8; b += 1) {
      const seed = (x * 7 + row * 5 + b * 3) % 7;
      if (seed === 6) continue;
      const h = 11 + (seed % 3) * 2.5;
      const u = x + 0.12 + b * 0.095;
      poly(ctx, [iso(u, 0.38, z + h), iso(u + 0.08, 0.38, z + h), iso(u + 0.08, 0.38, z), iso(u, 0.38, z)], colors[seed]);
    }
  }
}

function drawRack(ctx, x, t) {
  box(ctx, x + 0.12, 0.02, 0.76, 0.5, 78, 0, '#343b4d');
  for (let row = 0; row < 6; row += 1) {
    const z = 10 + row * 11;
    poly(ctx, [iso(x + 0.2, 0.52, z + 7), iso(x + 0.8, 0.52, z + 7), iso(x + 0.8, 0.52, z), iso(x + 0.2, 0.52, z)], '#1f2430');
    for (let k = 0; k < 3; k += 1) {
      const on = Math.sin(t * (3 + k) + x * 3 + row * 1.7 + k) > -0.2;
      disc(ctx, ...iso(x + 0.28 + k * 0.09, 0.52, z + 3.5), 1.3, on ? (k === 2 ? '#ffb454' : '#6ee7a0') : '#3a4252');
    }
  }
}

function drawGlobe(ctx, t) {
  box(ctx, 5.12, 0.06, 0.76, 0.44, 22, 0, '#f1ece2');
  box(ctx, 5.44, 0.22, 0.12, 0.12, 8, 22, '#8a93a6');
  const [gx, gy] = iso(5.5, 0.28, 46);
  const grad = ctx.createRadialGradient(gx - 4, gy - 5, 2, gx, gy, 15);
  grad.addColorStop(0, '#8fd3ff');
  grad.addColorStop(1, '#2f77c9');
  disc(ctx, gx, gy, 14, grad);
  ctx.save();
  ctx.beginPath();
  ctx.arc(gx, gy, 14, 0, Math.PI * 2);
  ctx.clip();
  ctx.fillStyle = '#7ccf7a';
  for (let i = 0; i < 4; i += 1) {
    const lx = ((t * 6 + i * 16) % 56) - 28;
    ctx.beginPath();
    ctx.ellipse(gx + lx, gy + ((i % 2) * 10 - 5), 7, 4.5, 0.4, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
  ctx.strokeStyle = 'rgba(255,255,255,.6)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.ellipse(gx, gy, 18, 5, -0.35, 0, Math.PI * 2);
  ctx.stroke();
}

function drawCoffee(ctx, t) {
  box(ctx, 0.02, 1.05, 0.46, 1.9, 24, 0, '#e9dcc6');
  box(ctx, 0.08, 1.35, 0.3, 0.4, 20, 24, '#c8553d');
  box(ctx, 0.12, 2.1, 0.1, 0.1, 5, 24, '#ffffff');
  box(ctx, 0.12, 2.35, 0.1, 0.1, 5, 24, '#ffffff');
  const [sx, sy] = iso(0.3, 1.55, 46);
  for (let i = 0; i < 3; i += 1) {
    const p = (t * 0.5 + i / 3) % 1;
    ctx.globalAlpha = 0.5 * (1 - p);
    disc(ctx, sx + Math.sin(p * 6 + i) * 3, sy - p * 18, 2 + p * 3, '#ffffff');
  }
  ctx.globalAlpha = 1;
}

function drawSofa(ctx) {
  box(ctx, 0.02, 5.05, 0.18, 1.9, 28, 0, '#4f7cac');
  box(ctx, 0.2, 5.05, 0.42, 1.9, 13, 0, '#6a97c7');
  box(ctx, 0.02, 5.0, 0.62, 0.14, 20, 0, '#4f7cac');
  box(ctx, 0.02, 6.86, 0.62, 0.14, 20, 0, '#4f7cac');
  box(ctx, 0.24, 5.3, 0.3, 0.3, 5, 13, '#ffd166');
}

function drawPlant(ctx, x, y, t) {
  box(ctx, x + 0.34, y + 0.34, 0.32, 0.32, 13, 0, '#c9744f');
  const sway = Math.sin(t * 1.3 + x) * 1.2;
  for (const [dx, dz, r, c] of [[0, 30, 11, '#3f9b5a'], [-8, 24, 8, '#57b46f'], [8, 25, 8, '#4aa765'], [0, 40, 8, '#6cc481']]) {
    const [px, py] = iso(x + 0.5, y + 0.5, dz);
    disc(ctx, px + dx + sway, py, r, c);
  }
}

const SEATED = new Set(['sit', 'type', 'think', 'raise', 'stretch', 'slump']);
export const EMOTES = { joy: '🎉', sad: '😢', angry: '💢', surprise: '❗', love: '💖', laugh: '😆' };

/** Only the head shows: the bed draws the blanket over the body. */
function drawSleeper(ctx, a, t) {
  const [px, py] = iso(a.x + 0.5, a.y + 0.5, 15);
  const breathe = Math.sin(t * 1.4 + a.seed) * 0.5;
  ctx.save();
  ctx.translate(px, py + breathe);
  ctx.globalAlpha = a.alpha ?? 1;
  if (a.selected) {
    ctx.strokeStyle = '#ffd166';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(0, 0, 11, 0, Math.PI * 2);
    ctx.stroke();
  }
  disc(ctx, 0, 0, 8, SKIN[a.look.skin % SKIN.length]);
  ctx.fillStyle = HAIR[a.look.hair % HAIR.length];
  if (a.look.style === 4) {
    disc(ctx, -7.4, 0.5, 2.6, ctx.fillStyle);
    disc(ctx, 7.4, 0.5, 2.6, ctx.fillStyle);
  } else {
    ctx.beginPath();
    ctx.arc(0, 0, 8.3, Math.PI * 0.95, Math.PI * 1.9);
    ctx.quadraticCurveTo(0, -3, -8.2, 0.5);
    ctx.fill();
  }
  ctx.strokeStyle = '#2a2320';
  ctx.lineWidth = 1;
  for (const ex of [-3, 3]) {
    ctx.beginPath();
    ctx.arc(ex, 1.6, 1.5, 0.1 * Math.PI, 0.9 * Math.PI);
    ctx.stroke();
  }
  ctx.restore();
}

function drawActor(ctx, a, t) {
  if (a.pose === 'sleep' && !a.walking) { drawSleeper(ctx, a, t); return; }
  const [px, py] = iso(a.x + 0.5, a.y + 0.5);
  const s = a.scale ?? 1;
  const seated = SEATED.has(a.pose) && !a.walking;
  const bob = a.walking ? -Math.abs(Math.sin(t * 11 + a.seed)) * 2.5 : Math.sin(t * 2 + a.seed) * 0.6;
  const lift = (seated ? -10 : 0) + bob;
  // A finished job gets the same arms-up cheer as an expressed joy.
  const emote = a.emote?.kind ?? (a.cheer > 0 ? 'cheer' : null);
  const ep = a.emote?.p ?? 0;
  const jump = {
    joy: -Math.abs(Math.sin(ep * Math.PI * 6)) * 9,
    love: -Math.abs(Math.sin(ep * Math.PI * 4)) * 5,
    laugh: -Math.abs(Math.sin(ep * Math.PI * 14)) * 3,
    surprise: -Math.sin(Math.min(1, ep * 5) * Math.PI) * 10,
  }[emote] ?? 0;
  const shake = emote === 'angry' ? Math.sin(ep * 90) * 1.6 : 0;
  const headDrop = emote === 'sad' || (a.pose === 'slump' && !a.walking) ? 4 : 0;
  const skin = SKIN[a.look.skin % SKIN.length];
  const hair = HAIR[a.look.hair % HAIR.length];
  const shirt = a.look.toga ? TOGA : SHIRT[a.look.shirt % SHIRT.length];
  const front = a.face === 'front';
  const bald = a.look.style === 4;

  ctx.save();
  ctx.translate(px, py);
  ctx.scale(s, s);
  ctx.globalAlpha = a.alpha ?? 1;

  if (a.selected) {
    ctx.strokeStyle = '#ffd166';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.ellipse(0, 0, 17, 8.5, 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.fillStyle = 'rgba(40,25,10,.22)';
  ctx.beginPath();
  ctx.ellipse(0, 0, 11, 5, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.translate(shake, jump);

  if (!seated) {
    const step = a.walking ? Math.sin(t * 11 + a.seed) * 3 : 0;
    pill(ctx, -6, -10 + bob + Math.max(0, step), 5, 10 - Math.max(0, step), 2, '#3a4254');
    pill(ctx, 1, -10 + bob + Math.max(0, -step), 5, 10 - Math.max(0, -step), 2, '#3a4254');
  }

  if (a.look.style === 3) pill(ctx, -10.5, -40 + lift, 21, 19, 6, hair);
  pill(ctx, -8.5, -29 + lift, 17, 20, 6, shirt);
  if (a.look.toga) {
    // The sash runs from the left shoulder across to the right hip.
    ctx.strokeStyle = SHIRT[a.look.shirt % SHIRT.length];
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(-6, -28 + lift);
    ctx.lineTo(7, -11 + lift);
    ctx.stroke();
  } else if (front) pill(ctx, -2, -29 + lift, 4, 5, 2, tone(shirt, 0.45));
  if (a.look.coat && !a.look.toga) {
    // Open at the front: the shirt shows down the middle between the two lapels.
    pill(ctx, -8.5, -29 + lift, 17, 20, 6, COAT);
    if (front) {
      pill(ctx, -2.4, -29 + lift, 4.8, 18, 2, shirt);
      ctx.strokeStyle = tone(COAT, -0.22);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(-2.4, -28 + lift);
      ctx.lineTo(-5.2, -22 + lift);
      ctx.moveTo(2.4, -28 + lift);
      ctx.lineTo(5.2, -22 + lift);
      ctx.stroke();
      pill(ctx, 3.6, -19 + lift, 3, 3.4, 0.8, tone(COAT, -0.12));
    }
  }
  if (a.look.apron && !a.look.toga) {
    ctx.strokeStyle = APRON;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    if (front) {
      ctx.moveTo(-3.5, -22 + lift);
      ctx.lineTo(-5.5, -28.5 + lift);
      ctx.moveTo(3.5, -22 + lift);
      ctx.lineTo(5.5, -28.5 + lift);
    } else {
      ctx.moveTo(-5.5, -28 + lift);
      ctx.lineTo(5.5, -14 + lift);
      ctx.moveTo(5.5, -28 + lift);
      ctx.lineTo(-5.5, -14 + lift);
    }
    ctx.stroke();
    if (front) {
      pill(ctx, -6, -23 + lift, 12, 14, 2, APRON);
      pill(ctx, -3, -18 + lift, 6, 4.5, 1, tone(APRON, -0.2));
    }
  }
  if (a.look.hood && !a.look.toga) {
    // The hood lies on the shoulders: a collar round the neck from the front, a pouch on the back from behind.
    if (front) {
      pill(ctx, -7.5, -31.5 + lift, 15, 6, 3, tone(shirt, -0.18));
      ctx.strokeStyle = '#f1ede2';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(-2.2, -26.5 + lift);
      ctx.lineTo(-2.6, -20.5 + lift);
      ctx.moveTo(2.2, -26.5 + lift);
      ctx.lineTo(2.6, -20.5 + lift);
      ctx.stroke();
    } else pill(ctx, -7, -31 + lift, 14, 11, 5, tone(shirt, -0.18));
  }

  const hand = (hx, hy) => disc(ctx, hx, hy + lift, 2.8, skin);
  const beat = Math.sin(t * 16 + a.seed);
  if (emote === 'joy' || emote === 'love' || emote === 'laugh' || emote === 'cheer') {
    hand(-11, -41 + beat * 1.5);
    hand(11, -41 - beat * 1.5);
  } else if (emote === 'sad') {
    hand(-5, -31);
    hand(5, -31);
  } else if (emote === 'angry') {
    hand(-11, -24 + beat);
    hand(11, -24 - beat);
  } else if (emote === 'surprise') {
    hand(-13, -29);
    hand(13, -29);
  } else if (a.walking) {
    hand(-10, -17 + beat * 2);
    hand(10, -17 - beat * 2);
  } else if (a.pose === 'raise') {
    hand(-9, -16);
    hand(10, -47 + Math.sin(t * 7 + a.seed) * 2.5);
  } else if (a.pose === 'stretch') {
    hand(-9, -44 + Math.sin(t * 1.6 + a.seed) * 2);
    hand(9, -44 - Math.sin(t * 1.6 + a.seed) * 2);
  } else if (a.pose === 'slump') {
    hand(-6, -31);
    hand(6, -31);
  } else if (a.pose === 'water') {
    hand(-10, -17);
    pill(ctx, 6, -24 + lift, 9, 7, 2, '#5aa9e6');
    pill(ctx, 14, -22 + lift, 6, 2, 1, '#5aa9e6');
    hand(8, -17);
  } else if (a.pose === 'type') {
    hand(-5, -14 + beat * 1.6);
    hand(5, -14 - beat * 1.6);
  } else if (a.pose === 'think') {
    hand(-9, -16);
    hand(5, -26);
  } else if (a.pose === 'coffee') {
    hand(-10, -17);
    pill(ctx, 7, -24 + lift, 6, 7, 1.5, '#ffffff');
    hand(9, -18);
  } else if (a.pose === 'talk') {
    hand(-10, -17);
    hand(11, -24 + beat * 3);
  } else if (a.pose === 'read' || a.pose === 'shell' || a.pose === 'web') {
    hand(-9, -27 + Math.sin(t * 5 + a.seed) * 3);
    hand(10, -17);
  } else {
    hand(-10, -17);
    hand(10, -17);
  }

  const hy = -38 + lift + headDrop;
  disc(ctx, 0, hy, 9.5, front || bald ? skin : hair);
  if (bald) {
    disc(ctx, -8.6, hy + 1, 3, hair);
    disc(ctx, 8.6, hy + 1, 3, hair);
    if (!front) pill(ctx, -9, hy + 1.5, 18, 6, 3, hair);
  }
  if (front) {
    if (!bald) {
      ctx.fillStyle = hair;
      ctx.beginPath();
      ctx.arc(0, hy, 9.8, Math.PI * 1.02, Math.PI * 1.98);
      ctx.quadraticCurveTo(a.look.style === 1 ? 2 : 0, hy - (a.look.style === 1 ? 1 : 4.5), -9.8, hy - 0.5);
      ctx.fill();
    }
    const blink = (t * 0.7 + a.seed) % 4 < 0.12;
    ctx.fillStyle = '#2a2320';
    if (emote === 'laugh' || emote === 'joy' || emote === 'cheer') {
      ctx.strokeStyle = '#2a2320';
      ctx.lineWidth = 1.2;
      for (const ex of [-3.2, 3.2]) {
        ctx.beginPath();
        ctx.arc(ex, hy + 2.2, 1.7, 1.1 * Math.PI, 1.9 * Math.PI);
        ctx.stroke();
      }
    } else if (emote === 'angry') {
      disc(ctx, -3.2, hy + 1.8, 1.3, '#2a2320');
      disc(ctx, 3.2, hy + 1.8, 1.3, '#2a2320');
      ctx.strokeStyle = '#2a2320';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(-5.6, hy - 1.6);
      ctx.lineTo(-1.6, hy + 0.2);
      ctx.moveTo(5.6, hy - 1.6);
      ctx.lineTo(1.6, hy + 0.2);
      ctx.stroke();
    } else if (blink) {
      ctx.fillRect(-4.6, hy + 1.2, 3, 1);
      ctx.fillRect(1.6, hy + 1.2, 3, 1);
    } else {
      disc(ctx, -3.2, hy + 1.5, 1.35, '#2a2320');
      disc(ctx, 3.2, hy + 1.5, 1.35, '#2a2320');
    }
    if (a.look.glasses) {
      ctx.strokeStyle = '#3a3f4b';
      ctx.lineWidth = 1;
      ctx.strokeRect(-6, hy - 0.8, 5, 4.4);
      ctx.strokeRect(1, hy - 0.8, 5, 4.4);
    }
    ctx.fillStyle = 'rgba(230,120,110,.35)';
    ctx.fillRect(-7, hy + 3.4, 3, 1.6);
    ctx.fillRect(4, hy + 3.4, 3, 1.6);
    if (a.look.beard) {
      // A full beard from cheek to cheek, down over the chest, with a moustache above the mouth.
      ctx.fillStyle = hair;
      ctx.beginPath();
      ctx.moveTo(-8.8, hy + 1.5);
      ctx.quadraticCurveTo(-8.5, hy + 13, 0, hy + 15);
      ctx.quadraticCurveTo(8.5, hy + 13, 8.8, hy + 1.5);
      ctx.quadraticCurveTo(4, hy + 6.5, 0, hy + 6.5);
      ctx.quadraticCurveTo(-4, hy + 6.5, -8.8, hy + 1.5);
      ctx.fill();
      pill(ctx, -4.2, hy + 3.2, 8.4, 2.4, 1.2, hair);
    }
    ctx.strokeStyle = '#8a4a3a';
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (emote === 'sad' || emote === 'angry' || a.pose === 'slump') ctx.arc(0, hy + 6.6, 2, 1.15 * Math.PI, 1.85 * Math.PI);
    else if (emote === 'surprise') ctx.ellipse(0, hy + 5.4, 1.7, 2.1, 0, 0, Math.PI * 2);
    else if (emote === 'joy' || emote === 'laugh' || emote === 'cheer' || emote === 'love') ctx.arc(0, hy + 3.6, 2.8, 0.1 * Math.PI, 0.9 * Math.PI);
    else if (a.pose === 'talk' && beat > 0) ctx.ellipse(0, hy + 5.2, 1.6, 1.4, 0, 0, Math.PI * 2);
    else ctx.arc(0, hy + 4.2, 2, 0.15 * Math.PI, 0.85 * Math.PI);
    ctx.stroke();
  } else {
    pill(ctx, -3, hy + 7, 6, 4, 1.5, a.look.beard ? hair : skin);
  }
  if (a.look.style === 2) disc(ctx, 0, hy - 10.5, 4.2, hair);
  if (a.look.cap) {
    const capColor = SHIRT[a.look.shirt % SHIRT.length];
    ctx.fillStyle = capColor;
    ctx.beginPath();
    ctx.arc(0, hy - 2.2, 10.2, Math.PI, Math.PI * 2);
    ctx.fill();
    // The peak points at the viewer; from behind only the strap shows.
    if (front) pill(ctx, -8.5, hy - 3.4, 17, 3.2, 1.6, tone(capColor, -0.28));
    else pill(ctx, -3, hy - 3.6, 6, 1.8, 0.9, tone(capColor, -0.28));
    disc(ctx, 0, hy - 12.2, 1.3, tone(capColor, -0.28));
  }
  if (a.look.headphones) {
    ctx.strokeStyle = HEADPHONES;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.arc(0, hy, 10.8, Math.PI * 1.06, Math.PI * 1.94);
    ctx.stroke();
    for (const side of [-1, 1]) {
      pill(ctx, side * 10.6 - 2, hy - 2.6, 4, 7.6, 1.8, HEADPHONES);
      pill(ctx, side * 10.6 - 0.7 + side * 1.1, hy - 0.8, 1.4, 4, 0.7, SHIRT[a.look.shirt % SHIRT.length]);
    }
  }
  ctx.restore();
}

function clip(text, max) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const BUBBLE_WIDTH = 176;
const BUBBLE_LINES = 3;
const bubbleCache = new Map();

/** Wraps bubble text to a few lines by measured width (Korean has no spaces to break on). */
function wrapBubble(ctx, text) {
  const hit = bubbleCache.get(text);
  if (hit) return hit;
  const lines = [];
  let line = '';
  for (const ch of String(text).replace(/\s+/g, ' ').trim()) {
    if (line && ctx.measureText(line + ch).width > BUBBLE_WIDTH) {
      if (lines.length === BUBBLE_LINES - 1) { line = `${line.slice(0, -1)}…`; break; }
      lines.push(line);
      line = ch === ' ' ? '' : ch;
    } else {
      line += ch;
    }
  }
  if (line) lines.push(line);
  const wrapped = { lines, width: Math.max(0, ...lines.map((l) => ctx.measureText(l).width)) };
  if (bubbleCache.size > 400) bubbleCache.clear();
  bubbleCache.set(text, wrapped);
  return wrapped;
}

/** Draws name tag and bubble as one stack, lifted until it clears the stacks already placed. */
function drawLabels(ctx, a, placed) {
  const [px, py] = iso(a.x + 0.5, a.y + 0.5);
  const s = a.scale ?? 1;
  const seated = SEATED.has(a.pose) && !a.walking;
  ctx.save();
  ctx.globalAlpha = a.alpha ?? 1;
  ctx.textBaseline = 'middle';

  const nameFont = `600 ${a.small ? 9.5 : 11}px ${FONT}`;
  const subFont = `500 9px ${FONT}`;
  const name = clip(a.name, 14);
  // Someone at work gets three bouncing dots where the others have one still dot.
  const dot = a.busy ? 19 : a.status ? 11 : 0;
  ctx.font = nameFont;
  const nameW = ctx.measureText(name).width;
  ctx.font = subFont;
  const subW = a.sub ? ctx.measureText(a.sub).width + 6 : 0;
  const w = nameW + subW + 14 + dot;
  ctx.font = `500 11px ${FONT}`;
  const bubble = a.bubble ? wrapBubble(ctx, a.bubble) : { lines: [], width: 0 };
  const bw = bubble.lines.length ? bubble.width + 16 : 0;
  const bh = bubble.lines.length ? 8 + bubble.lines.length * 14 : 0;

  const steps = a.progress?.total > 0 ? a.progress : null;
  const box = { w: Math.max(w, bw) + 4, h: 18 + (bh ? bh + 6 : 0) + (steps ? 6 : 0) };
  const asleep = a.pose === 'sleep' && !a.walking;
  let y = py - (asleep ? 34 : seated ? 62 : 54) * s;
  const hits = (r) => Math.abs(r.x - px) < (r.w + box.w) / 2 && y + 9 > r.top && y + 9 - box.h < r.bottom;
  for (let i = 0; i < 14 && placed.some(hits); i += 1) y -= 8;
  placed.push({ x: px, w: box.w, top: y + 9 - box.h, bottom: y + 9 });

  if (steps) {
    // Step progress sits just under the name tag; the stack above shifts up to make room.
    pill(ctx, px - w / 2 + 4, y + 4, w - 8, 4, 2, 'rgba(24,23,32,.84)');
    pill(ctx, px - w / 2 + 5, y + 5, Math.max(2, (w - 10) * Math.min(1, steps.done / steps.total)), 2, 1, '#7bd88f');
    y -= 6;
  }
  pill(ctx, px - w / 2, y - 8, w, 16, 8, 'rgba(24,23,32,.84)');
  if (a.busy) {
    const beat = Date.now() / 140;
    for (let i = 0; i < 3; i += 1) {
      const lift = Math.max(0, Math.sin(beat - i * 0.9)) * 3.2;
      disc(ctx, px - w / 2 + 8 + i * 5, y + 1.5 - lift, 1.9, STATUS_COLOR.working);
    }
  } else if (a.status) disc(ctx, px - w / 2 + 9, y, 3, STATUS_COLOR[a.status]);
  ctx.font = nameFont;
  ctx.fillStyle = '#fff';
  ctx.fillText(name, px - w / 2 + 7 + dot, y + 0.5);
  if (a.sub) {
    ctx.font = subFont;
    ctx.fillStyle = '#b6b3c6';
    ctx.fillText(a.sub, px - w / 2 + 7 + dot + nameW + 6, y + 1);
  }

  if (bh) {
    const top = y - 14 - bh;
    ctx.font = `500 11px ${FONT}`;
    ctx.shadowColor = 'rgba(0,0,0,.18)';
    ctx.shadowBlur = 6;
    pill(ctx, px - bw / 2, top, bw, bh, 9, '#ffffff');
    ctx.shadowBlur = 0;
    poly(ctx, [[px - 4, top + bh - 1], [px + 4, top + bh - 1], [px, top + bh + 4]], '#ffffff');
    ctx.fillStyle = '#2a2a35';
    bubble.lines.forEach((line, i) => ctx.fillText(line, px - bw / 2 + 8, top + 11.5 + i * 14));
  }
  ctx.restore();
}

/** actors: [{x,y,pose,face,walking,look,seed,name,status,bubble,selected,scale,alpha,small}] */
export function render(ctx, t, actors, owners, board) {
  drawRoom(ctx, t, board);
  drawHouseShell(ctx);
  for (const [i, owner] of owners) {
    if (!owner.teamColor) continue;
    const d = deskAt(i);
    const mat = [iso(d.x - 0.12, d.y - 1.05), iso(d.x + 1.12, d.y - 1.05), iso(d.x + 1.12, d.y + 0.95), iso(d.x - 0.12, d.y + 0.95)];
    ctx.globalAlpha = 0.45;
    poly(ctx, mat, owner.teamColor);
    ctx.globalAlpha = 1;
    poly(ctx, mat, null, owner.teamColor);
  }
  const items = [
    ...[1, 2, 3].map((x) => ({ depth: x + 1, draw: () => drawShelf(ctx, x) })),
    { depth: 6, draw: () => drawGlobe(ctx, t) },
    ...[8, 9].map((x) => ({ depth: x + 1, draw: () => drawRack(ctx, x, t) })),
    { depth: COLS, draw: () => drawPlant(ctx, COLS - 1, 0, t) },
    { depth: COLS + ROWS - 1, draw: () => drawPlant(ctx, COLS - 1, ROWS - 1, t) },
    { depth: MEET.x + MEET.y1 - 0.5, draw: () => drawMeetingTable(ctx) },
    ...Array.from({ length: MEET_SEATS }, (_, i) => ({ depth: meetSeat(i).x + meetSeat(i).y + 0.9, draw: () => drawStool(ctx, i) })),
    { depth: 3, draw: () => drawCoffee(ctx, t) },
    { depth: 7, draw: () => drawSofa(ctx) },
  ];
  for (let i = 0; i < 8; i += 1) {
    const bed = bedOrigin(i);
    items.push({ depth: bed.x + bed.y, draw: () => drawBed(ctx, i, owners.get(i)) });
    const d = deskAt(i);
    items.push({ depth: d.x + d.y - 0.05, draw: () => drawChair(ctx, i) });
    items.push({ depth: d.x + d.y + 1, draw: () => drawDesk(ctx, i, owners.get(i)) });
  }
  for (const a of actors) items.push({ depth: a.depth ?? a.x + a.y + 1, draw: () => drawActor(ctx, a, t) });
  items.sort((p, q) => p.depth - q.depth);
  for (const item of items) item.draw();
  drawLighting(ctx, owners);
  for (const a of actors) drawEffects(ctx, a, actors, t);
  const placed = [];
  for (const a of [...actors].sort((p, q) => q.x + q.y - (p.x + p.y))) drawLabels(ctx, a, placed);
}

function glow(ctx, x, y, r, color) {
  const grad = ctx.createRadialGradient(x, y, 0, x, y, r);
  grad.addColorStop(0, color);
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(x - r, y - r, r * 2, r * 2);
}

/** Silhouette of a cutaway room: back walls up to `wall`, floor slab down to -10. */
const roomOutline = (x0, y0, x1, y1, wall) => [iso(x0, y0, wall), iso(x1, y0, wall), iso(x1, y0, -10), iso(x1, y1, -10), iso(x0, y1, -10), iso(x0, y1, wall)];

function drawHouseShell(ctx) {
  const { x0, y0, x1, y1, wall } = HOUSE;
  for (const [sx, sy] of [[0.2, 7.3], [0.55, 7.6], [0.3, 7.75], [0.75, 7.35]]) {
    const [px, py] = iso(COLS + sx, sy);
    ctx.fillStyle = '#8f8a99';
    ctx.beginPath();
    ctx.ellipse(px, py, 9, 4.5, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  poly(ctx, [iso(x0, y0), iso(x1, y0), iso(x1, y0, wall), iso(x0, y0, wall)], '#e9dfe6');
  poly(ctx, [iso(x0, y0), iso(x0, 7), iso(x0, 7, wall), iso(x0, y0, wall)], '#dccfdb');
  poly(ctx, [iso(x0, 8), iso(x0, y1), iso(x0, y1, wall), iso(x0, 8, wall)], '#dccfdb');
  poly(ctx, [iso(x0, 7, 52), iso(x0, 8, 52), iso(x0, 8, wall), iso(x0, 7, wall)], '#dccfdb');
  poly(ctx, [iso(x0, y0, wall), iso(x1, y0, wall), iso(x1, y0, wall + 5), iso(x0, y0, wall + 5)], '#b9a3b8');
  poly(ctx, [iso(x0, y0, wall), iso(x0, y1, wall), iso(x0, y1, wall + 5), iso(x0, y0, wall + 5)], '#a892a8');
  for (let x = x0; x < x1; x += 1) {
    for (let y = y0; y < y1; y += 1) {
      poly(ctx, [iso(x, y), iso(x + 1, y), iso(x + 1, y + 1), iso(x, y + 1)], (x + y) % 2 ? '#cbb8a4' : '#c2ae99', 'rgba(90,60,40,.10)');
    }
  }
  poly(ctx, [iso(x1, y0), iso(x1, y1), iso(x1, y1, -10), iso(x1, y0, -10)], '#96785a');
  poly(ctx, [iso(x0, y1), iso(x1, y1), iso(x1, y1, -10), iso(x0, y1, -10)], '#a98866');
  const [sx, sy] = iso(x0 + 0.95, y0, 58);
  ctx.save();
  ctx.transform(1, 0.5, 0, 1, sx, sy);
  pill(ctx, 0, 0, 46, 18, 5, '#4a3f5c');
  ctx.fillStyle = '#ffe9a8';
  ctx.font = `700 10px ${FONT}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.fillText('🌙 숙소', 23, 9.5);
  ctx.restore();
}

function drawBed(ctx, i, owner) {
  const { x, y } = bedOrigin(i);
  const occupied = Boolean(owner?.asleep);
  box(ctx, x, y, BED.length, BED.width, 6, 0, '#8a6a4a');
  box(ctx, x + 0.03, y + 0.04, BED.length - 0.06, BED.width - 0.08, 5, 6, '#f4efe6');
  box(ctx, x + 0.07, y + 0.14, 0.32, BED.width - 0.28, 3, 11, '#ffffff');
  const blanket = owner ? SHIRT[owner.look.shirt % SHIRT.length] : '#b4bccc';
  box(ctx, x + 0.46, y + 0.04, BED.length - 0.5, BED.width - 0.08, occupied ? 8 : 2.5, 11, blanket);
}

function drawLighting(ctx, owners) {
  const night = skyColors()[2];
  ctx.save();
  ctx.beginPath();
  for (const outline of [roomOutline(0, 0, COLS, ROWS, WALL + 6), roomOutline(HOUSE.x0, HOUSE.y0, HOUSE.x1, HOUSE.y1, HOUSE.wall + 5)]) {
    outline.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
    ctx.closePath();
  }
  ctx.clip();
  if (night) {
    ctx.globalCompositeOperation = 'multiply';
    ctx.fillStyle = '#a4a7d2';
    ctx.fillRect(0, 0, WORLD_W, WORLD_H);
  }
  ctx.globalCompositeOperation = 'lighter';
  const strength = night ? 1 : 0.35;
  for (const [x, y] of [[3, 2.5], [8.5, 2.5], [3, 6.5], [8.5, 6.5], [MEET.x + 0.5, 3.5], [MEET.x + 0.5, 6.5]]) {
    glow(ctx, ...iso(x, y, 10), 150, `rgba(255,214,150,${0.26 * strength})`);
  }
  glow(ctx, ...iso(HOUSE.x0 + 2, HOUSE.y0 + 2.5, 20), 110, `rgba(255,190,120,${0.22 * strength})`);
  for (const [i, owner] of owners) {
    if (owner.asleep) continue;
    const d = deskAt(i);
    const color = owner.status === 'working' ? '120,190,255' : '150,200,255';
    glow(ctx, ...iso(d.x + 0.5, d.y + 0.2, 30), 46, `rgba(${color},${(owner.status === 'working' ? 0.5 : 0.22) * strength})`);
  }
  ctx.restore();
}

const GLYPHS = ['{ }', '</>', '( )', '=>', '01', ';'];

function drawEffects(ctx, a, actors, t) {
  const [px, py] = iso(a.x + 0.5, a.y + 0.5);
  if (a.pose === 'sleep' && !a.walking) {
    ctx.save();
    ctx.fillStyle = '#cfd6ff';
    ctx.textAlign = 'center';
    for (let i = 0; i < 3; i += 1) {
      const p = (t * 0.35 + i / 3 + a.seed) % 1;
      ctx.globalAlpha = Math.sin(p * Math.PI) * 0.9;
      ctx.font = `700 ${7 + p * 6}px ${FONT}`;
      ctx.fillText('z', px + 10 + p * 12, py - 22 - p * 20);
    }
    ctx.restore();
    return;
  }
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (a.pose === 'type' && !a.walking && !a.small) {
    const [mx, my] = iso(a.x + 0.5, a.y + 1.42, 42);
    ctx.font = `700 9px Consolas, monospace`;
    for (let i = 0; i < 3; i += 1) {
      const p = (t * 0.55 + i / 3 + a.seed) % 1;
      ctx.globalAlpha = Math.sin(p * Math.PI) * 0.9;
      ctx.fillStyle = i % 2 ? '#9fe0ff' : '#ffe08a';
      ctx.fillText(GLYPHS[(Math.floor(t * 0.55 + i / 3 + a.seed) + i * 2) % GLYPHS.length], mx + (i - 1) * 13, my - p * 26);
    }
  }
  if (a.pose === 'type' && !a.walking && !a.small) {
    // A small sheet of code scrolling above the monitor.
    const [cx, cy] = iso(a.x + 0.5, a.y + 1.42, 58);
    const colors = ['#9fe0ff', '#ffe08a', '#b6f3c1', '#f7a8c4'];
    for (let row = 0; row < 4; row += 1) {
      const line = Math.floor(t * 3 + a.seed * 7) + row;
      const indent = (line * 5) % 3;
      const width = 6 + ((line * 7) % 12);
      ctx.globalAlpha = 0.25 + 0.6 * (1 - row / 4);
      pill(ctx, cx - 13 + indent * 3, cy - 20 - row * 4 + ((t * 3) % 1) * -4, width, 2, 1, colors[line % colors.length]);
    }
    ctx.globalAlpha = 1;
  }
  if (a.pose === 'water' && !a.walking) {
    for (let i = 0; i < 4; i += 1) {
      const p = (t * 1.6 + i / 4) % 1;
      ctx.globalAlpha = 0.8 * (1 - p);
      disc(ctx, px + 20 + p * 7, py - 20 + p * 16, 1.4, '#7cc7ff');
    }
    ctx.globalAlpha = 1;
  }
  if (a.emote) {
    const p = a.emote.p;
    ctx.globalAlpha = Math.min(1, (1 - p) * 3);
    ctx.font = `${18 + Math.sin(Math.min(1, p * 6) * Math.PI) * 6}px ${FONT}`;
    // Beside the head, clear of the name tag and bubble stacked above it.
    ctx.fillText(EMOTES[a.emote.kind] ?? '❗', px - 27, py - 40 - p * 10);
    ctx.font = `10px ${FONT}`;
    for (let i = 0; i < 3; i += 1) {
      const q = (p * 2 + i / 3) % 1;
      ctx.globalAlpha = (1 - q) * Math.min(1, (1 - p) * 3);
      ctx.fillText(EMOTES[a.emote.kind] ?? '❗', px + 20 + i * 7 + Math.sin(q * 5 + i) * 3, py - 14 - q * 30);
    }
    ctx.globalAlpha = 1;
  }
  if (a.pose === 'raise' && !a.walking) {
    const pulse = (t * 1.2) % 1;
    ctx.globalAlpha = 1 - pulse;
    ctx.strokeStyle = '#ffb454';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.ellipse(px, py, 14 + pulse * 16, 7 + pulse * 8, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
  if (a.cheer > 0) {
    for (let i = 0; i < 10; i += 1) {
      const ang = (i / 10) * Math.PI * 2 + a.seed;
      const r = (1 - a.cheer) * 34 + 6;
      ctx.globalAlpha = a.cheer;
      disc(ctx, px + Math.cos(ang) * r, py - 40 + Math.sin(ang) * r * 0.8 - (1 - a.cheer) * 10, 2.2, ['#ffd166', '#7bd88f', '#ff7a59', '#9fe0ff'][i % 4]);
    }
  }
  const peer = a.linkTo && actors.find((o) => o.id === a.linkTo);
  if (peer && !a.walking) {
    const [qx, qy] = iso(peer.x + 0.5, peer.y + 0.5);
    const midX = (px + qx) / 2;
    const midY = Math.min(py, qy) - 84;
    ctx.globalAlpha = 0.9;
    for (let i = 0; i < 6; i += 1) {
      const u = (t * 0.6 + i / 6) % 1;
      const v = 1 - u;
      disc(ctx, v * v * px + 2 * v * u * midX + u * u * qx, v * v * (py - 44) + 2 * v * u * midY + u * u * (qy - 48), 2.4 - Math.abs(u - 0.5) * 2, '#ffd166');
    }
  }
  ctx.restore();
}

export function hitTest(actors, wx, wy) {
  let best = null;
  for (const a of actors) {
    if (!a.id) continue;
    const [px, py] = iso(a.x + 0.5, a.y + 0.5);
    if (Math.abs(wx - px) < 18 && wy > py - 72 && wy < py + 8 && (!best || a.x + a.y > best.x + best.y)) best = a;
  }
  return best?.id ?? null;
}
