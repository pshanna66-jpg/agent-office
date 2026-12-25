import * as scene from './scene.js';
import * as sound from './sound.js';

const $ = (sel) => document.querySelector(sel);
const canvas = $('#cv');
const ctx = canvas.getContext('2d');

const emps = new Map();
const teams = new Map();
const chars = new Map();
const unread = new Set();
let leaving = [];
/** What the side panel shows: an employee, a team, a meeting (running or past), or nothing. */
let focus = { kind: 'none', id: null };
/** The meeting in progress and finished ones, newest first. */
let meeting = null;
let meetings = [];
let boardUntil = 0;
let defaults = { cwd: '', maxDesks: 8 };
let viewport = { scale: 1, ox: 0, oy: 0 };
/** The speech-recognition session that is listening now, if any. */
let mic = null;

/** Small view preferences kept in this browser only: they are about the screen, not the office. */
function stored(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
function remember(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private window or full storage: the view just is not remembered */ }
}
const finite = (value, fallback) => (Number.isFinite(value) ? value : fallback);
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

const ZOOM_MIN = 0.6;
const ZOOM_MAX = 3;
/** The user's zoom on top of the automatic fit, and how far the office is dragged from the centre (screen px). */
const cam = (() => {
  const saved = stored('office.cam', {});
  return { zoom: clamp(finite(saved?.zoom, 1), ZOOM_MIN, ZOOM_MAX), x: finite(saved?.x, 0), y: finite(saved?.y, 0) };
})();
function camChanged() {
  $('#zoomReset').textContent = `${Math.round(cam.zoom * 100)}%`;
  clearTimeout(camChanged.timer);
  camChanged.timer = setTimeout(() => remember('office.cam', cam), 300);
}
/** Zooms around a point of the canvas (its centre by default), so what is under the pointer stays there. */
function zoomBy(factor, cx = canvas.clientWidth / 2, cy = canvas.clientHeight / 2) {
  const zoom = clamp(cam.zoom * factor, ZOOM_MIN, ZOOM_MAX);
  const k = zoom / cam.zoom;
  if (k === 1) return;
  const { clientWidth: w, clientHeight: h } = canvas;
  const next = viewport.scale * k;
  cam.x = cx - ((cx - viewport.ox) * k) - (w - scene.WORLD_W * next) / 2;
  cam.y = cy - ((cy - viewport.oy) * k) - (h - scene.WORLD_H * next) / 2;
  cam.zoom = zoom;
  camChanged();
}
let memoBase = '';
let memoDirty = false;
let memoTab = 'view';
let memoShown = null;
/** The guideline every employee follows; `rev` is the save the editor started from. */
let common = { text: '', rev: 0 };
const COMMON_LIMIT = 4000;
/** What the user has typed for each employee but not sent, so switching employees never sends it to the wrong one. */
const drafts = new Map();
const LOG_LIMIT = 300;
const LONG_LINE = 2000;
const QUOTE_DEPTH = 10;

const STATUS_TEXT = { idle: '대기 중', working: '작업 중', error: '오류' };
const MODE_TEXT = { auto: '자동 권한', acceptEdits: '파일 수정 허용', readonly: '읽기 전용' };
const EFFORT_TEXT = { low: '노력 낮음', medium: '노력 중간', high: '노력 높음', xhigh: '노력 엑스트라', max: '노력 최대' };
const NEW_TEAM = '__new';
const WALK_SPEED = 3.4;
const SAY_MS = 9000;
const REVEAL_MS = 5000;
const EMOTE_MS = 5000;
const CUP_EVERY_MS = 3 * 60 * 1000;
const LEISURE_BUBBLE = { coffee: '☕ 커피 한 잔', sofa: '😌 잠깐 쉬는 중', gaze: '🪟 창밖 구경', water: '🪴 화분에 물 주는 중', stretch: '🙆 기지개' };
/** The day's small talk made from the news: [{ lines }], the lines spoken in turn by visitor and host. Empty until it is ready, and then the stock lines are used. */
let newsTalk = [];
const usableTalk = (list) => (Array.isArray(list) ? list.filter((i) => Array.isArray(i?.lines) && i.lines.length >= 2 && i.lines.every((l) => typeof l === 'string')) : []);
/** How long one line of small talk stays up. */
const TALK_BEAT_MS = 5000;
/** Counts chats, so that each one takes the next issue. */
let talkTurn = 0;
const SMALL_TALK = ['점심 뭐 먹을까요?', '주말에 뭐 했어요?', 'ㅋㅋㅋ 진짜요?', '오늘 좀 춥네요', '그 버그 봤어요?', '커피 한 잔 할래요?', '맞아요, 맞아요', '요즘 뭐 봐요?'];

const elapsedText = (since) => {
  const sec = Math.max(0, Math.floor((Date.now() - since) / 1000));
  const min = Math.floor(sec / 60);
  const tail = `${String(min % 60).padStart(min >= 60 ? 2 : 1, '0')}:${String(sec % 60).padStart(2, '0')}`;
  return min >= 60 ? `${Math.floor(min / 60)}:${tail}` : tail;
};

const selectedEmp = () => (focus.kind === 'emp' ? emps.get(focus.id) : undefined);
const selectedTeam = () => (focus.kind === 'team' ? teams.get(focus.id) : undefined);
const teamTitle = (team) => (team.name.endsWith('팀') ? team.name : `${team.name} 팀`);
const membersOf = (teamId) => [...emps.values()].filter((e) => e.teamId === teamId);

/** "claude-haiku-5-5" → "Haiku 5.5"; falls back to the alias chosen at hire. */
function modelLabel(emp) {
  const raw = emp.actualModel || emp.model;
  if (!raw) return '기본 모델';
  const m = raw.replace(/\[.*\]$/, '').match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|$)/);
  if (!m) return raw[0].toUpperCase() + raw.slice(1);
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
}

function plainSpeech(text) {
  return text.replace(/```[\s\S]*?```/g, ' [코드] ').replace(/[*`#>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 110);
}

function newChar(emp, atDoor) {
  const goal = scene.goalFor(emp, emps, Date.now());
  const start = atDoor ? scene.DOOR : goal;
  return { x: start.x, y: start.y, path: [], goalKey: '', pose: 'sit', face: 'front', walking: false, seed: emp.desk * 2.3, say: null, ask: '', cheer: 0, emote: null, tag: '', at: null, depth: null };
}

function stepChar(c, goal, dt) {
  const key = `${goal.x},${goal.y}`;
  if (key !== c.goalKey) {
    c.goalKey = key;
    c.path = scene.findPath({ x: Math.round(c.x), y: Math.round(c.y) }, { x: goal.x, y: goal.y });
  }
  let budget = WALK_SPEED * dt;
  while (c.path.length && budget > 0) {
    const next = c.path[0];
    const dx = next.x - c.x;
    const dy = next.y - c.y;
    const dist = Math.hypot(dx, dy);
    if (dist <= budget) {
      c.x = next.x;
      c.y = next.y;
      c.path.shift();
      budget -= dist;
    } else {
      c.x += (dx / dist) * budget;
      c.y += (dy / dist) * budget;
      c.face = dx + dy > 0 ? 'front' : 'back';
      budget = 0;
    }
  }
  c.walking = c.path.length > 0;
  c.goalPose = goal.pose;
  const arrived = !c.walking;
  c.tag = arrived ? goal.tag ?? '' : '';
  c.at = arrived ? goal.at ?? null : null;
  c.depth = arrived ? goal.depth ?? null : null;
  if (arrived) {
    c.pose = goal.pose;
    c.face = goal.face;
  }
}

/**
 * Two colleagues chatting take turns: the visitor speaks on even beats, the host on odd ones. With the day's news
 * talk, one chat goes through the lines of one issue from the moment the visitor arrives, and then they fall silent.
 */
function smallTalk(emp, now, isHost, visitor = emp) {
  const since = chars.get(visitor.id)?.chat;
  const beat = Math.floor((since ? now - since.at : now) / TALK_BEAT_MS);
  if ((beat % 2 === 1) !== isHost) return '';
  if (newsTalk.length && since) {
    const line = newsTalk[since.turn % newsTalk.length].lines[beat];
    return line ? `💬 ${line}` : '';
  }
  return `💬 ${SMALL_TALK[(beat + emp.desk * 3) % SMALL_TALK.length]}`;
}

function bubbleFor(emp, c, now, chatHost) {
  if (c.reveal && now < c.reveal.until) return `🎲 ${c.reveal.text}!`;
  if (emp.questions?.length) return `❓ 물어볼 게 있어요: ${plainSpeech(emp.questions[0].question).slice(0, 60)}`;
  if (emp.permit) return `🙋 허락해 주세요: ${emp.permit.label}`;
  if (c.cheer > 0) return '✅ 완료!';
  if (emp.activity.kind === 'collab') return `💬 ${c.ask || '부탁할 게 있어요'}`;
  if (c.say && now < c.say.until) return `💬 ${c.say.text}`;
  if (emp.status === 'error') return '⚠️ 문제가 생겼어요';
  if (emp.status !== 'working') {
    if (c.walking) return c.goalPose === 'sleep' ? '🥱 자러 갑니다' : '';
    if (emp.meetingSeat != null) return '';
    if (c.tag === 'chat') return smallTalk(emp, now, false);
    if (chatHost) return smallTalk(emp, now, true, chatHost);
    return LEISURE_BUBBLE[c.tag] ?? '';
  }
  const extra = emp.queued ? ` (+${emp.queued})` : '';
  if (emp.activity.label) return emp.activity.label + extra;
  return `💭 생각 중${'.'.repeat(1 + (Math.floor(now / 400) % 3))}${extra}`;
}

function buildActors(dt, now) {
  const actors = [];
  for (const emp of emps.values()) stepChar(chars.get(emp.id), scene.goalFor(emp, emps, now), dt);
  /** Who has a colleague standing at their desk for a chat: host id → visitor. */
  const chatHosts = new Map();
  for (const emp of emps.values()) {
    const visiting = chars.get(emp.id);
    if (visiting.tag !== 'chat') { visiting.chat = null; continue; }
    // Staying on for a second slot is a new chat about the next issue.
    const slot = Math.floor(now / scene.IDLE_SLOT_MS);
    if (visiting.chat?.slot !== slot) visiting.chat = { at: now, slot, turn: talkTurn++ };
    const partner = scene.chatPartner(emp, emps, now);
    if (partner) chatHosts.set(partner.id, emp);
  }
  for (const emp of emps.values()) {
    const c = chars.get(emp.id);
    if (c.emote && now >= c.emote.until) c.emote = null;
    // An expressed feeling wins over the generic "done" cheer.
    c.cheer = c.emote ? 0 : Math.max(0, c.cheer - dt / 2.2);
    const inBed = c.pose === 'sleep' && !c.walking;
    const working = emp.status === 'working' && emp.startedAt;
    const chatWith = c.tag === 'chat' ? scene.chatPartner(emp, emps, now)?.id : null;
    actors.push({
      id: emp.id, ...(inBed ? scene.bedHead(emp.desk) : c.at ?? { x: c.x, y: c.y }), depth: c.depth, pose: c.pose, face: c.face, walking: c.walking, seed: c.seed,
      look: emp.look, name: emp.name, small: inBed, status: emp.status, busy: isBusy(emp), bubble: bubbleFor(emp, c, now, chatHosts.get(emp.id)),
      sub: inBed ? '' : working ? `${modelLabel(emp)} · ${elapsedText(emp.startedAt)}` : modelLabel(emp),
      progress: working ? emp.steps : null,
      emote: c.emote ? { kind: c.emote.kind, p: 1 - (c.emote.until - now) / EMOTE_MS } : null,
      selected: focus.kind === 'emp' && emp.id === focus.id,
      cheer: c.cheer, linkTo: emp.activity.kind === 'collab' ? emp.activity.target : chatWith,
    });
    const desk = scene.deskAt(emp.desk);
    emp.helpers.slice(0, 3).forEach((label, k) => actors.push({
      x: desk.x - 0.85 + k * 0.42, y: desk.y - 0.45 - k * 0.12, pose: 'talk', face: 'front', walking: false,
      seed: emp.desk + k * 1.3, scale: 0.72, small: true, name: '도우미', bubble: k === 0 ? label : '',
      look: { skin: (emp.look.skin + k + 1) % 4, hair: (emp.look.hair + k + 2) % 6, style: k % 3, shirt: 7, glasses: false },
    }));
  }
  leaving = leaving.filter((g) => {
    stepChar(g.c, { ...scene.DOOR, pose: 'sit', face: 'back' }, dt);
    if (!g.c.walking) g.alpha -= dt * 2.5;
    if (g.alpha <= 0) return false;
    actors.push({ x: g.c.x, y: g.c.y, pose: 'idle', face: g.c.face, walking: g.c.walking, seed: g.c.seed, look: g.look, name: g.name, bubble: '👋 그동안 감사했습니다', alpha: g.alpha });
    return true;
  });
  return actors;
}

let lastActors = [];
let lastTime = performance.now();
/** One bad frame must not stop the office: the loop always schedules the next one. */
function frame(time) {
  try {
    drawFrame(time);
  } catch (err) {
    console.error('frame failed', err);
  }
  requestAnimationFrame(frame);
}

function drawFrame(time) {
  const dt = Math.min(0.1, (time - lastTime) / 1000);
  lastTime = time;
  const dpr = window.devicePixelRatio || 1;
  const { clientWidth: w, clientHeight: h } = canvas.parentElement;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const scale = Math.min(w / scene.WORLD_W, h / scene.WORLD_H, 2.2) * cam.zoom;
  // However far it is dragged, a strip of the office stays on screen to grab.
  cam.x = clamp(cam.x, -(scene.WORLD_W * scale + w) / 2 + 120, (scene.WORLD_W * scale + w) / 2 - 120);
  cam.y = clamp(cam.y, -(scene.WORLD_H * scale + h) / 2 + 120, (scene.WORLD_H * scale + h) / 2 - 120);
  viewport = { scale, ox: (w - scene.WORLD_W * scale) / 2 + cam.x, oy: (h - scene.WORLD_H * scale) / 2 + cam.y };
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * viewport.ox, dpr * viewport.oy);
  lastActors = buildActors(dt, Date.now());
  const owners = new Map([...emps.values()].map((e) => [e.desk, {
    status: e.status, look: e.look, teamColor: teams.get(e.teamId)?.color,
    asleep: chars.get(e.id).pose === 'sleep' && !chars.get(e.id).walking,
    cups: e.status === 'working' && e.startedAt ? Math.min(4, Math.floor((Date.now() - e.startedAt) / CUP_EVERY_MS)) : 0,
  }]));
  scene.render(ctx, time / 1000, lastActors, owners, boardText());
  ambientSound(dt);
}

$('#newsBtn').addEventListener('click', () => {
  const open = $('#newsWidget').hidden;
  $('#newsWidget').hidden = !open;
  $('#newsBtn').classList.toggle('on', open);
});

/** The news list behind the "오늘의 뉴스" button: the day's issues the small talk is made from. A click on one opens its summary and link. */
function renderNews() {
  const list = $('#newsList');
  if (!newsTalk.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = '오늘 뉴스 준비 중';
    list.replaceChildren(li);
    return;
  }
  list.replaceChildren(...newsTalk.map((issue) => {
    const li = document.createElement('li');
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = `${issue.security ? '🔒 ' : ''}${String(issue.title ?? '')}`;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = [issue.source, issue.published].filter((v) => typeof v === 'string' && v).join(' · ');
    const about = document.createElement('p');
    about.className = 'summary';
    // Issues made before summaries were asked for have only the chat lines.
    about.textContent = typeof issue.summary === 'string' && issue.summary ? issue.summary : issue.lines.join(' ');
    details.append(summary, about);
    if (typeof issue.url === 'string' && /^https?:\/\//.test(issue.url)) {
      details.append(Object.assign(document.createElement('a'), { href: issue.url, target: '_blank', rel: 'noopener noreferrer', textContent: '기사 보기 ↗' }));
    }
    li.append(details, meta);
    return li;
  }));
}

/**
 * The activity widget at the top left: one line per thing that happened anywhere in the office, oldest at the
 * top, kept in memory only. Tool calls and failed tool calls from the same employee in a row fold into that
 * employee's last line, so a busy employee does not flood the list. A line goes away 10 minutes after it last
 * changed, and the widget hides when nothing is left.
 */
const FEED_LIMIT = 50;
const FEED_KEEP_MS = 10 * 60 * 1000;
const FOLDS = new Set(['tool', 'warn']);
/** [{ id, type, text, count, node }] */
const feed = [];
const shortText = (text, n = 60) => String(text ?? '').split('\n')[0].replace(/\s+/g, ' ').slice(0, n);
function feedNode(row) {
  const li = row.node ?? document.createElement('li');
  row.node = li;
  const time = new Date(row.t);
  const parts = [Object.assign(document.createElement('time'), { textContent: `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}` })];
  const emp = emps.get(row.id);
  if (row.who) {
    const who = Object.assign(document.createElement('b'), { textContent: row.who });
    if (emp) who.style.color = scene.SHIRT[emp.look.shirt % scene.SHIRT.length];
    parts.push(who);
  }
  parts.push(document.createTextNode(row.count > 1 ? `${row.text} · ${row.count}건` : row.text));
  li.replaceChildren(...parts);
  if (row.id) li.dataset.id = row.id;
  return li;
}
/** `id` is the employee the line is about (a click opens their chat); `who` is the name shown first. */
function addFeed(id, type, text, who = emps.get(id)?.name) {
  const list = $('#feedList');
  const pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 30;
  const mine = id ? feed.findLast((row) => row.id === id) : null;
  if (mine && mine.type === type && FOLDS.has(type)) {
    Object.assign(mine, { text, t: Date.now(), count: mine.count + 1 });
    feedNode(mine);
  } else {
    const row = { id, who, type, text, t: Date.now(), count: 1 };
    feed.push(row);
    if (feed.length > FEED_LIMIT) feed.shift().node.remove();
    list.append(feedNode(row));
  }
  $('#feedWidget').hidden = false;
  if (pinned) list.scrollTop = list.scrollHeight;
}
function expireFeed() {
  const cut = Date.now() - FEED_KEEP_MS;
  for (let i = feed.length - 1; i >= 0; i -= 1) {
    if (feed[i].t >= cut) continue;
    feed[i].node.remove();
    feed.splice(i, 1);
  }
  $('#feedWidget').hidden = !feed.length;
}
setInterval(expireFeed, 30000);
$('#feedList').addEventListener('click', (ev) => {
  const id = ev.target.closest('li[data-id]')?.dataset.id;
  if (id && emps.has(id)) showEmp(id);
});
/** Turns a conversation entry into a feed line, for the kinds worth a line. */
function feedLog(id, entry) {
  const emp = emps.get(id);
  if (entry.kind === 'tool') addFeed(id, 'tool', shortText(entry.text));
  else if (entry.kind === 'warn') addFeed(id, 'warn', `⚠ 도구 실패 ${shortText(entry.text, 40)}`);
  else if (entry.kind === 'permit') addFeed(id, 'permit', `✋ 승인 요청 ${shortText(entry.text, 40)}`);
  else if (entry.kind === 'question') addFeed(id, 'question', `❓ 질문 ${shortText(entry.text, 40)}`);
  else if (entry.kind === 'err') addFeed(id, 'err', `⛔ ${shortText(entry.text, 50)}`);
  else if (entry.kind === 'user' && entry.from === '나') addFeed(id, 'user', '📥 지시 받음');
  else if (entry.kind === 'user' && entry.from && entry.from !== '회의') addFeed(id, 'user', '동료 요청', `${entry.from}→${emp.name}`);
}

/** What the whiteboard shows: the running meeting, or the one that just ended for a short while. */
function boardText() {
  if (meeting) return { topic: meeting.topic, round: meeting.status === 'summarizing' ? '회의록 작성' : `${Math.min(meeting.round, meeting.rounds)}/${meeting.rounds} 라운드` };
  if (Date.now() < boardUntil && meetings[0]) return { topic: meetings[0].topic, done: true };
  return null;
}

let keyClock = 0;
let stepClock = 0;
/** Keyboard clatter while someone types and soft footsteps while someone walks. Silent unless sound is on. */
function ambientSound(dt) {
  if (!sound.isOn()) return;
  keyClock -= dt;
  stepClock -= dt;
  if (keyClock <= 0 && lastActors.some((a) => a.id && a.pose === 'type' && !a.walking)) {
    sound.play('key');
    keyClock = 0.07 + Math.random() * 0.16;
  }
  if (stepClock <= 0 && lastActors.some((a) => a.id && a.walking)) {
    sound.play('step');
    stepClock = 0.29;
  }
}

function toWorld(ev) {
  const rect = canvas.getBoundingClientRect();
  return [(ev.clientX - rect.left - viewport.ox) / viewport.scale, (ev.clientY - rect.top - viewport.oy) / viewport.scale];
}
/** A press that moves more than a few pixels is a drag of the office, not a click on someone. */
let drag = null;
canvas.addEventListener('click', (ev) => {
  if (drag?.moved) { drag = null; return; }
  drag = null;
  showEmp(scene.hitTest(lastActors, ...toWorld(ev)));
});
canvas.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0) return;
  drag = { x: ev.clientX, y: ev.clientY, moved: false };
  canvas.setPointerCapture(ev.pointerId);
});
canvas.addEventListener('pointermove', (ev) => {
  if (drag && ev.buttons & 1) {
    if (!drag.moved && Math.hypot(ev.clientX - drag.x, ev.clientY - drag.y) < 5) return;
    cam.x += ev.clientX - drag.x;
    cam.y += ev.clientY - drag.y;
    drag = { x: ev.clientX, y: ev.clientY, moved: true };
    canvas.style.cursor = 'grabbing';
    camChanged();
    return;
  }
  canvas.style.cursor = scene.hitTest(lastActors, ...toWorld(ev)) ? 'pointer' : 'grab';
});
canvas.addEventListener('pointercancel', () => { drag = null; });
canvas.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  const rect = canvas.getBoundingClientRect();
  zoomBy(Math.exp(-clamp(ev.deltaY, -120, 120) * 0.0022), ev.clientX - rect.left, ev.clientY - rect.top);
}, { passive: false });
$('#zoomIn').addEventListener('click', () => zoomBy(1.25));
$('#zoomOut').addEventListener('click', () => zoomBy(0.8));
$('#zoomReset').addEventListener('click', () => { Object.assign(cam, { zoom: 1, x: 0, y: 0 }); camChanged(); });
camChanged();

const ASIDE_DEFAULT = 400;
const ASIDE_MIN = 320;
/** The conversation panel may take most of the window, but the office keeps a usable strip. */
// In a window too narrow for both, the panel gives way down to half the window so the office is not squeezed out.
const asideMax = () => Math.max(Math.min(ASIDE_MIN, window.innerWidth / 2), Math.min(window.innerWidth * 0.75, window.innerWidth - 300));
function setAsideWidth(px, keep = true) {
  const width = Math.round(clamp(finite(px, ASIDE_DEFAULT), ASIDE_MIN, asideMax()));
  document.documentElement.style.setProperty('--aside-w', `${width}px`);
  if (keep) remember('office.asideW', width);
}
setAsideWidth(stored('office.asideW', ASIDE_DEFAULT), false);
// A narrower window squeezes the panel for now without forgetting the width the user chose.
window.addEventListener('resize', () => setAsideWidth(stored('office.asideW', ASIDE_DEFAULT), false));
$('#asideGrip').addEventListener('pointerdown', (ev) => {
  ev.preventDefault();
  ev.currentTarget.setPointerCapture(ev.pointerId);
  document.body.classList.add('resizing');
});
/** Ends a resize however it ends, and only then writes the width down. */
function endResize() {
  if (!document.body.classList.contains('resizing')) return;
  document.body.classList.remove('resizing');
  remember('office.asideW', Math.round($('aside').getBoundingClientRect().width));
}
$('#asideGrip').addEventListener('pointermove', (ev) => {
  if (!document.body.classList.contains('resizing')) return;
  // The button was let go somewhere the release never reached this element.
  if (!(ev.buttons & 1)) { endResize(); return; }
  setAsideWidth(window.innerWidth - ev.clientX, false);
});
for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) $('#asideGrip').addEventListener(name, endResize);
$('#asideGrip').addEventListener('dblclick', () => setAsideWidth(ASIDE_DEFAULT));

function toast(message) {
  const node = $('#toast');
  (document.querySelector('dialog[open]') ?? document.body).append(node);
  node.textContent = message;
  node.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.remove('show'), 4000);
}

/** Returns null on any failure, after telling the user; callers keep what the user typed unless this succeeded. */
async function api(name, body = {}) {
  let res;
  try {
    res = await fetch(`/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    toast('서버에 전달하지 못했습니다. 서버가 꺼졌거나 보낸 내용이 너무 깁니다(1MB 초과). 입력한 내용은 그대로 두었습니다.');
    return null;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    toast(data.error ?? '요청에 실패했습니다.');
    return null;
  }
  return data;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Actually working: not stopped at a question or an approval, which keep their own still mark. */
const isBusy = (emp) => emp.status === 'working' && !emp.permit && !emp.questions?.length;

/** The context gauge: a small bar and "62% · 124k", or why there is no number yet. */
function ctxGauge(emp, long = false) {
  const ctx = emp.ctx;
  const box = el('span', 'ctxGauge');
  const k = (n) => (n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : `${n >= 10000 ? Math.round(n / 1000) : (n / 1000).toFixed(1)}k`);
  if (!ctx) {
    box.textContent = long ? '대화 크기: 측정 전 (다음 답부터 보입니다)' : '';
    return box;
  }
  const pct = ctx.max ? Math.min(100, Math.round((ctx.used / ctx.max) * 100)) : null;
  if (pct !== null) box.classList.add(pct >= 80 ? 'full' : pct >= 50 ? 'warn' : 'ok');
  const bar = el('span', 'ctxBar');
  const fill = el('i');
  fill.style.width = `${pct ?? 0}%`;
  bar.append(fill);
  const text = `${pct !== null ? `${pct}% · ` : ''}${k(ctx.used)}${ctx.stale ? ' (압축 전 값, 다음 지시 때 갱신)' : ''}`;
  box.append(bar, document.createTextNode(long ? `대화 크기 ${text}${ctx.max ? ` / ${k(ctx.max)}` : ''}` : text));
  box.title = `이 직원이 매 턴 다시 읽는 대화의 크기입니다. ${ctx.max ? `최대 ${ctx.max.toLocaleString('ko-KR')} 토큰 중 ` : ''}${ctx.used.toLocaleString('ko-KR')} 토큰`;
  return box;
}

function chipFor(emp) {
  const chip = el('button', `chip${focus.kind === 'emp' && emp.id === focus.id ? ' on' : ''}`);
  const dot = el('span', isBusy(emp) ? 'dots' : 'dot');
  if (isBusy(emp)) {
    // The roster is rebuilt often; starting each dot from the clock keeps the bounce from restarting.
    for (let i = 0; i < 3; i += 1) {
      const one = el('i');
      one.style.animationDelay = `${-(Date.now() % 900) + i * 150}ms`;
      dot.append(one);
    }
  } else dot.style.background = scene.STATUS_COLOR[emp.status];
  const avatar = el('span', 'avatar', emp.name.slice(0, 1));
  avatar.style.background = scene.SHIRT[emp.look.shirt % scene.SHIRT.length];
  chip.append(avatar, el('span', 'chipName', emp.name), el('span', 'chipModel', modelLabel(emp)), ctxGauge(emp), dot);
  if (emp.questions?.length) chip.append(el('span', 'badge ask', '질문'));
  else if (emp.permit) chip.append(el('span', 'badge ask', '승인 대기'));
  else if (unread.has(emp.id)) chip.append(el('span', 'badge', '완료'));
  chip.addEventListener('click', () => showEmp(emp.id));
  return chip;
}

function renderRoster() {
  const roster = $('#roster');
  roster.replaceChildren();
  for (const team of teams.values()) {
    const members = membersOf(team.id);
    const head = el('button', `teamHead${focus.kind === 'team' && focus.id === team.id ? ' on' : ''}`);
    const swatch = el('span', 'swatch');
    swatch.style.background = team.color;
    head.append(swatch, el('span', 'teamName', team.name), el('span', 'teamInfo', `${members.length}명 · 📋 팀 메모`));
    head.addEventListener('click', () => showTeam(team.id));
    const chips = el('div', 'chips');
    chips.append(...members.map(chipFor));
    const group = el('div', 'group');
    group.style.borderColor = team.color;
    group.append(head, chips);
    roster.append(group);
  }
  const solo = [...emps.values()].filter((e) => !teams.has(e.teamId));
  if (solo.length) {
    const chips = el('div', 'chips');
    chips.append(...solo.map(chipFor));
    if (teams.size) roster.append(el('div', 'soloLabel', '팀 없음'));
    roster.append(chips);
  }
  if (meeting) {
    const live = el('button', `meetLive${focus.kind === 'meeting' && focus.id === meeting.id ? ' on' : ''}`, `🗣️ 회의 중 · ${meeting.topic}`);
    live.addEventListener('click', () => showMeeting(meeting.id));
    roster.append(live);
  }
  renderTodo();
  $('#empty').hidden = emps.size > 0;
  $('#count').textContent = `${emps.size} / ${defaults.maxDesks}명`;
  $('#meetBtn').disabled = emps.size < 2 && !meetings.length;
}

/** Only web addresses become links; anything else (javascript:, file:, data:) stays plain text. */
const WEB_URL = /^https?:\/\/[^\s<>"']+$/i;
function linkNode(label, url) {
  const a = el('a', '', label);
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\)|https?:\/\/[\w\-.~:/?#@!$&*+,;=%]+|\*[^*\s][^*\n]*\*)/g;
/** Inline markdown: code, bold, italic, strikethrough, [name](address) and bare web addresses. */
function inlineNodes(text) {
  const nodes = [];
  if (text.length > LONG_LINE) {
    // The marks are matched within a line, so the work grows with the square of the longest line. A line
    // no person would write is shown as it is.
    text.split('\n').forEach((line, i) => {
      if (i) nodes.push(document.createTextNode('\n'));
      if (line.length > LONG_LINE) nodes.push(document.createTextNode(line));
      else nodes.push(...inlineNodes(line));
    });
    return nodes;
  }
  for (const bit of text.split(INLINE)) {
    if (!bit) continue;
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(bit);
    if (/^`.+`$/.test(bit)) nodes.push(el('code', '', bit.slice(1, -1)));
    else if (/^\*\*.+\*\*$/.test(bit)) { const b = el('strong'); b.append(...inlineNodes(bit.slice(2, -2))); nodes.push(b); }
    else if (/^~~.+~~$/.test(bit)) { const d = el('del'); d.append(...inlineNodes(bit.slice(2, -2))); nodes.push(d); }
    else if (link && WEB_URL.test(link[2])) nodes.push(linkNode(link[1], link[2]));
    else if (/^https?:\/\//.test(bit) && !link) {
      // Punctuation that ends the sentence is not part of the address.
      const url = bit.replace(/[.,;:!?]+$/, '');
      nodes.push(linkNode(url, url));
      if (url.length < bit.length) nodes.push(document.createTextNode(bit.slice(url.length)));
    } else if (/^\*[^*]+\*$/.test(bit)) { const i = el('em'); i.append(...inlineNodes(bit.slice(1, -1))); nodes.push(i); }
    else nodes.push(document.createTextNode(bit));
  }
  return nodes;
}

/** Splits a table row into cells. A `|` inside inline code or written as `\\|` belongs to the cell. */
function tableCells(line) {
  const cells = [''];
  const row = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  let inCode = false;
  for (let i = 0; i < row.length; i += 1) {
    if (row[i] === '`') inCode = !inCode;
    if (row[i] === '\\' && row[i + 1] === '|') { cells[cells.length - 1] += '|'; i += 1; }
    else if (row[i] === '|' && !inCode) cells.push('');
    else cells[cells.length - 1] += row[i];
  }
  return cells.map((cell) => cell.trim());
}
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

/**
 * Markdown as the employees write it: headings, lists, tables, quotes, rules, fenced code, and the inline
 * marks above. Builds DOM nodes and sets text only, never HTML strings, so nothing in a reply can run as script.
 */
function richText(text, depth = 0) {
  const out = [];
  const lines = String(text).split('\n');
  let para = [];
  const flush = () => {
    if (!para.length) return;
    const p = el('div', 'mdP');
    p.append(...inlineNodes(para.join('\n')));
    out.push(p);
    para = [];
  };
  const block = (className, source) => { const node = el('div', className); node.append(...inlineNodes(source)); return node; };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flush();
      const code = [];
      for (i += 1; i < lines.length && !/^\s*```\s*$/.test(lines[i]); i += 1) code.push(lines[i]);
      out.push(el('pre', '', code.join('\n')));
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) { flush(); out.push(block(`mdH mdH${Math.min(heading[1].length, 4)}`, heading[2])); continue; }
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) { flush(); out.push(el('hr', 'mdRule')); continue; }
    if (line.includes('|') && TABLE_RULE.test(lines[i + 1] ?? '') && lines[i + 1].includes('-')) {
      flush();
      const table = el('table', 'mdTable');
      const head = el('tr');
      head.append(...tableCells(line).map((cell) => { const th = el('th'); th.append(...inlineNodes(cell)); return th; }));
      table.append(head);
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i += 1) {
        const row = el('tr');
        row.append(...tableCells(lines[i]).map((cell) => { const td = el('td'); td.append(...inlineNodes(cell)); return td; }));
        table.append(row);
      }
      i -= 1;
      const wrap = el('div', 'mdTableWrap');
      wrap.append(table);
      out.push(wrap);
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      flush();
      const row = el('div', 'mdLi');
      row.style.marginLeft = `${Math.min(4, Math.floor(item[1].replace(/\t/g, '  ').length / 2)) * 14}px`;
      const body = el('span', 'mdLiText');
      let source = item[3];
      // A following indented line that is not a new item continues this one.
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && !LIST_ITEM.test(lines[i + 1]) && !/^\s*```/.test(lines[i + 1])) source += `\n${lines[i += 1].trim()}`;
      body.append(...inlineNodes(source));
      row.append(el('span', 'mdMark', /^\d/.test(item[2]) ? item[2] : '•'), body);
      out.push(row);
      continue;
    }
    if (/^>\s?/.test(line) && depth < QUOTE_DEPTH) {
      flush();
      const quoted = [];
      for (; i < lines.length && /^>\s?/.test(lines[i]); i += 1) quoted.push(lines[i].replace(/^>\s?/, ''));
      i -= 1;
      const quote = el('blockquote', 'mdQuote');
      quote.append(...richText(quoted.join('\n'), depth + 1));
      out.push(quote);
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    para.push(line);
  }
  flush();
  return out;
}

/** Tells the user a text was cut and, when the whole text is kept, offers it. */
function cutNote(text, onShowAll) {
  const note = el('div', 'cutNote', text);
  if (onShowAll) {
    const all = el('button', '', '전체 보기');
    all.addEventListener('click', async () => { all.disabled = true; if (!(await onShowAll())) all.disabled = false; else note.remove(); });
    note.append(all);
  }
  return note;
}

/** Built conversation rows, so opening an employee with a long history does not parse it all again. */
const rowCache = new WeakMap();

const durationText = (ms) => {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}초`;
  return sec < 3600 ? `${Math.floor(sec / 60)}분 ${sec % 60}초` : `${Math.floor(sec / 3600)}시간 ${Math.floor((sec % 3600) / 60)}분`;
};

async function openDiff(empId, card, index) {
  const out = await api('diff', { id: empId, card: card.id, file: index });
  if (!out) return;
  $('#diffTitle').textContent = out.path;
  $('#diffNote').textContent = `${out.note}${out.truncated ? ' 너무 길어서 앞부분만 보여 줍니다.' : ''}`;
  const box = $('#diffText');
  box.hidden = !out.text;
  box.replaceChildren(...(out.text ?? '').split('\n').map((line) => {
    const kind = /^(\+\+\+|---|diff |index |new file|deleted file|similarity|rename )/.test(line) ? 'meta'
      : line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : '';
    return el('span', kind, `${line}\n`);
  }));
  $('#diffDlg').showModal();
}

/**
 * The file viewer: one file a card lists, shown inside the office. HTML and PDF go into an iframe sandboxed
 * without same-origin, so a page an employee made cannot call the office's API; text is only ever set as text.
 */
const PREVIEW_KIND = { md: '마크다운', html: 'HTML', image: '이미지', pdf: 'PDF', text: '텍스트', none: '미리보기 없음' };
let previewing = null;
function previewFrame(src, pdf) {
  const frame = el('iframe');
  // PDF gets no sandbox attribute: see the PDF note in README "보안 장치".
  if (!pdf) frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.src = src;
  return frame;
}
function previewTabs(tabs) {
  const bar = $('#pvTabs');
  bar.hidden = !tabs;
  if (!tabs) return;
  const show = (key) => {
    for (const btn of bar.children) btn.classList.toggle('on', btn.dataset.tab === key);
    $('#pvBody').replaceChildren(tabs.find((t) => t.key === key).make());
  };
  bar.replaceChildren(...tabs.map((t) => {
    const btn = el('button', '', t.label);
    btn.type = 'button';
    btn.dataset.tab = t.key;
    btn.addEventListener('click', () => show(t.key));
    return btn;
  }));
  show(tabs[0].key);
}
async function openPreview(empId, card, index) {
  const out = await api('preview', { id: empId, card: card.id, file: index });
  if (!out) return;
  previewing = { empId, card, index };
  $('#pvPath').textContent = out.path;
  $('#pvKind').textContent = `${PREVIEW_KIND[out.kind] ?? out.kind}${out.size ? ` · ${sizeText(out.size)}` : ''}`;
  const note = [out.note, out.truncated ? '너무 길어서 앞부분만 보여 줍니다.' : ''].filter(Boolean).join(' ');
  $('#pvNote').textContent = note;
  $('#pvNote').hidden = !note;
  const pre = () => el('pre', '', out.text ?? '');
  const body = $('#pvBody');
  previewTabs(null);
  if (out.kind === 'md') previewTabs([{ key: 'view', label: '보기', make: () => { const v = el('div', 'mdView text'); v.append(...richText(out.text ?? '')); return v; } }, { key: 'raw', label: '원문', make: pre }]);
  else if (out.kind === 'html') previewTabs([{ key: 'view', label: '화면', make: () => previewFrame(out.url) }, { key: 'raw', label: '소스', make: pre }]);
  else if (out.kind === 'image') { const box = el('div', 'pvImage'); const img = el('img'); img.alt = out.path; img.src = out.url; box.append(img); body.replaceChildren(box); }
  else if (out.kind === 'pdf') body.replaceChildren(previewFrame(out.url, true));
  else if (out.kind === 'text') body.replaceChildren(pre());
  else body.replaceChildren(el('div', 'pvEmpty', '여기에 보여 줄 수 없는 파일입니다.'));
  if (!$('#previewDlg').open) $('#previewDlg').showModal();
}
function closePreview() {
  // A page left running in a closed dialog would keep its scripts going.
  for (const frame of $('#pvBody').querySelectorAll('iframe')) frame.src = 'about:blank';
  $('#pvBody').replaceChildren();
  previewing = null;
  $('#previewDlg').close();
}
$('#pvClose').addEventListener('click', closePreview);
$('#previewDlg').addEventListener('cancel', (ev) => { ev.preventDefault(); closePreview(); });
$('#pvReload').addEventListener('click', () => { if (previewing) openPreview(previewing.empId, previewing.card, previewing.index); });
$('#pvDiff').addEventListener('click', () => { const p = previewing; if (!p) return; closePreview(); openDiff(p.empId, p.card, p.index); });

/**
 * The admin panel: fixed actions on the development copy and on this office. The server decides what is
 * allowed; the screen only shows its reasons and asks once more before deploying or restarting.
 */
let admin = null;
let adminConfirm = '';
let adminMsg = '';
const adSec = (title, state) => { const sec = el('section', 'adSec'); const h = el('h3', '', title); if (state) h.append(el('span', 'adState', state)); sec.append(h); return sec; };
const adRowOf = (...kids) => { const row = el('div', 'adRow'); row.append(...kids); return row; };
const adBtn = (label, run, opts = {}) => {
  const b = el('button', opts.primary ? 'primary' : '', label);
  b.type = 'button';
  b.disabled = Boolean(opts.disabled);
  if (opts.title) b.title = opts.title;
  b.addEventListener('click', async () => { b.disabled = true; try { await run(); } finally { b.disabled = Boolean(opts.disabled); } });
  return b;
};
async function loadAdmin() {
  const out = await api('adminStatus');
  if (out) admin = out;
  renderAdmin();
}
function renderAdmin() {
  const a = admin;
  const body = $('#adBody');
  if (!a) { body.replaceChildren(el('div', 'adNote', '불러오는 중…')); return; }
  $('#adSummary').textContent = `이 사무실 포트 ${a.port}${a.supervised ? ' · start 파일로 실행 중' : ' · node로 직접 실행 중'}`;
  const secs = [];
  if (adminMsg) secs.push(el('div', 'adWarn', adminMsg));
  const dev = a.dev;
  const noDev = '개발 사본이 없습니다(이 폴더 이름 뒤에 -dev가 붙은 git 폴더, 또는 OFFICE_DEV_DIR).';
  // A. development server
  const sA = adSec('A. 개발 서버', dev ? { off: '꺼짐', mine: `켜짐 · 포트 ${dev.port}`, outside: `켜짐 · 포트 ${dev.port} (이 사무실 밖에서 띄움)` }[dev.state] : '');
  if (!dev) sA.append(el('div', 'adNote', noDev));
  else {
    sA.append(el('div', 'adNote', dev.dir));
    const row = el('div', 'adRow');
    if (dev.state === 'off') row.append(adBtn('실행', async () => { await api('adminDevStart'); setTimeout(loadAdmin, 2500); }, { primary: true }));
    if (dev.state === 'mine') row.append(adBtn('중지', async () => { await api('adminDevStop'); setTimeout(loadAdmin, 1500); }));
    if (dev.state !== 'off') { const open = el('a', '', '새 탭에서 열기 ↗'); open.href = `http://127.0.0.1:${dev.port}`; open.target = '_blank'; open.rel = 'noopener'; row.append(open); }
    sA.append(row);
    if (dev.out.length) sA.append(el('pre', '', dev.out.join('\n')));
  }
  secs.push(sA);
  // B. checks
  const check = a.check;
  const sB = adSec('B. 검사', check ? `${check.ok ? '모두 통과' : '실패 있음'} · ${new Date(check.at).toLocaleTimeString('ko-KR')}` : '아직 안 함');
  if (!dev) sB.append(el('div', 'adNote', noDev));
  else {
    sB.append(adRowOf(adBtn('검사 실행', async () => { const r = await api('adminCheck'); if (r) admin.check = r; renderAdmin(); }, { primary: true })));
    if (check) {
      const list = el('ul', 'adList');
      for (const item of check.items) {
        const li = el('li', item.ok ? 'adOk' : 'adBad', `${item.ok ? '✓' : '✗'} ${item.name}`);
        list.append(li);
        if (!item.ok || item.name.startsWith('tools/')) li.append(el('pre', '', item.out || '(출력 없음)'));
      }
      sB.append(list);
    }
  }
  secs.push(sB);
  // C. changes
  const repos = a.repos;
  const sC = adSec('C. 변경 내용');
  if (!dev) sC.append(el('div', 'adNote', noDev));
  else {
    sC.append(el('div', 'adNote', `개발 사본의 커밋하지 않은 변경: ${repos.dev.dirty ? '' : '없음'}`));
    if (repos.dev.dirty) sC.append(el('pre', '', repos.dev.dirty));
    sC.append(el('div', 'adNote', repos.dev.fastForward ? `운영에 아직 없는 개발 커밋 ${repos.dev.commits.length}개 (브랜치 ${repos.dev.branch}):` : '운영 폴더가 개발 사본에서 갈라져 있어 그대로 가져올 수 없습니다.'));
    if (repos.dev.commits.length) sC.append(el('pre', '', repos.dev.commits.join('\n')));
    if (repos.prod.dirty) { sC.append(el('div', 'adWarn', '운영 폴더에 커밋하지 않은 변경이 있습니다:')); sC.append(el('pre', '', repos.prod.dirty)); }
  }
  secs.push(sC);
  // D. backup
  const sD = adSec('D. data 백업', `최근 ${a.backups.length}개`);
  sD.append(adRowOf(adBtn('지금 백업', async () => { const r = await api('adminBackup'); if (r) { adminMsg = `백업했습니다: ${r.name}`; admin.backups = r.backups; renderAdmin(); } })));
  if (a.backups.length) { const list = el('ul', 'adList'); for (const b of a.backups) list.append(el('li', '', `${b.name} · ${sizeText(b.size)}`)); sD.append(list); }
  sD.append(el('div', 'adNote', '이 사무실의 data/를 같은 위치에 날짜 이름으로 복사합니다. 복원과 삭제는 여기서 하지 않습니다.'));
  secs.push(sD);
  // E. deploy and F. restart share the reasons that block them.
  const reasons = [];
  if (a.restartBlock) reasons.push(a.restartBlock);
  for (const b of a.busy) reasons.push(`작업 중: ${b}`);
  const deployWhy = !dev ? [noDev] : [
    ...reasons,
    !check || check.head !== repos.dev.head || check.dirty !== repos.dev.dirty ? '지금 개발 사본 상태로 검사를 돌려야 합니다' : !check.ok ? '검사에 실패한 항목이 있습니다' : '',
    repos.dev.dirty ? '개발 사본에 커밋하지 않은 변경이 있습니다' : '',
    repos.prod.dirty ? '운영 폴더에 커밋하지 않은 변경이 있습니다' : '',
    !repos.dev.fastForward ? 'fast-forward로 가져올 수 없습니다' : '',
    repos.dev.fastForward && !repos.dev.commits.length ? '가져올 커밋이 없습니다' : '',
  ].filter(Boolean);
  const sE = adSec('E. 운영 반영');
  if (adminConfirm === 'deploy') {
    const box = el('div', 'adConfirm');
    box.append(el('div', 'adNote', `data 백업 → git pull --ff-only → 다시 시작 순서로 진행합니다. 다시 시작하는 동안 화면이 잠깐 끊깁니다. 가져올 커밋 ${repos.dev.commits.length}개:`), el('pre', '', repos.dev.commits.join('\n')));
    const row = el('div', 'adRow');
    row.append(adBtn('반영하고 다시 시작', async () => {
      const r = await api('adminApply', { prodHead: repos.prod.head, devHead: repos.dev.head });
      adminConfirm = '';
      adminMsg = r ? `반영했습니다(백업 ${r.backup}). 다시 시작하는 중입니다. 잠시 뒤 화면이 다시 연결됩니다.` : '';
      renderAdmin();
      if (!r) loadAdmin();
    }, { primary: true }), adBtn('취소', () => { adminConfirm = ''; renderAdmin(); }));
    box.append(row);
    sE.append(box);
  } else {
    sE.append(adRowOf(adBtn('운영에 반영…', () => { adminConfirm = 'deploy'; adminMsg = ''; renderAdmin(); }, { primary: true, disabled: deployWhy.length > 0 })));
    if (deployWhy.length) sE.append(el('div', 'adWarn', deployWhy.map((w) => `· ${w}`).join('\n')));
  }
  secs.push(sE);
  const sF = adSec('F. 다시 시작');
  if (adminConfirm === 'restart') {
    const box = el('div', 'adConfirm');
    box.append(el('div', 'adNote', '이 사무실을 다시 시작합니다. 화면이 잠깐 끊겼다가 다시 연결됩니다.'));
    const row = el('div', 'adRow');
    row.append(adBtn('다시 시작', async () => {
      const r = await api('adminRestart');
      adminConfirm = '';
      adminMsg = r ? '다시 시작하는 중입니다. 잠시 뒤 화면이 다시 연결됩니다.' : '';
      renderAdmin();
      if (!r) loadAdmin();
    }, { primary: true }), adBtn('취소', () => { adminConfirm = ''; renderAdmin(); }));
    box.append(row);
    sF.append(box);
  } else {
    sF.append(adRowOf(adBtn('다시 시작…', () => { adminConfirm = 'restart'; adminMsg = ''; renderAdmin(); }, { disabled: reasons.length > 0 })));
    if (reasons.length) sF.append(el('div', 'adWarn', reasons.map((w) => `· ${w}`).join('\n')));
  }
  secs.push(sF);
  body.replaceChildren(...secs);
}
$('#adminBtn').addEventListener('click', () => { adminConfirm = ''; adminMsg = ''; admin = null; renderAdmin(); $('#adminDlg').showModal(); loadAdmin(); });
$('#adRefresh').addEventListener('click', () => { adminMsg = ''; loadAdmin(); });
$('#adClose').addEventListener('click', () => $('#adminDlg').close());

/** The result card of one finished job: what came out, how long it took, what changed, what failed. */
function cardNode(emp, cardId) {
  const row = el('div', 'entry card');
  row.dataset.card = cardId;
  const card = (emp.cards ?? []).find((c) => c.id === cardId);
  // Only the newest cards are kept; an older one simply leaves no trace in the conversation.
  if (!card) { row.hidden = true; return row; }
  const box = el('div', `cardBox${card.stopped ? ' stopped' : card.isError ? ' bad' : ''}${card.seen ? '' : ' fresh'}`);
  const state = card.stopped ? '⏹ 중지됨' : card.isError ? '⚠️ 오류로 끝남' : '✅ 작업 완료';
  box.append(el('div', 'cardHead', `${state}${card.from === '나' ? '' : ` · ${card.from}의 요청`} · ⏱ ${durationText(card.ms)}`));
  if (card.result) box.append(el('div', 'cardResult', card.result));
  const count = card.files.length + (card.more ?? 0);
  const filesText = card.checking && !count ? '바뀐 파일 확인 중…' : `바뀐 파일 ${count}개${card.checking ? ' (더 확인 중…)' : ''}`;
  box.append(el('div', 'cardFacts', `${filesText} · ${card.failed.length ? `실패한 도구 ${card.failed.length}건` : '실패한 도구 없음'}${card.missed ? ` · 탐색 실패 ${card.missed}건(없는 파일 읽기·검색 등, 정상적인 과정)` : ''}`));
  if (card.files.length) {
    const list = el('div', 'cardFiles');
    card.files.forEach((file, i) => {
      const item = el('button', 'cardFile', `📄 ${file.path}`);
      item.title = '눌러서 바뀐 내용(diff) 보기';
      if (file.via === 'git') {
        item.append(el('small', '', ' · 작업 중 바뀜'));
        item.title += ' · 편집 도구가 아니라 폴더의 git 상태로 찾은 파일입니다. 같은 폴더의 다른 직원이 바꿨을 수도 있습니다.';
      }
      item.addEventListener('click', () => openDiff(emp.id, card, i));
      const peek = el('button', 'cardPeek', '👁 보기');
      peek.title = '이 파일을 사무실 안에서 미리 봅니다 (HTML, 마크다운, 이미지, PDF, 텍스트)';
      peek.addEventListener('click', () => openPreview(emp.id, card, i));
      const line = el('div', 'cardFileRow');
      line.append(item, peek);
      list.append(line);
    });
    if (card.more) list.append(el('div', 'cardFacts', `외 ${card.more}개`));
    box.append(list);
  }
  for (const label of card.failed) box.append(el('div', 'cardFailed', `⚠️ ${label}`));
  if (!card.seen) {
    const foot = el('div', 'cardFoot');
    const ok = el('button', '', '확인');
    ok.title = '"확인 필요" 목록에서 뺍니다';
    ok.addEventListener('click', () => api('cardSeen', { id: emp.id, card: card.id }));
    foot.append(ok);
    box.append(foot);
  }
  row.append(box);
  return row;
}

/**
 * Finished jobs the user has not looked at yet. What needs the user to act (questions, approvals, errors)
 * is not here: that is always on screen in the urgent strip, so nothing is listed twice.
 */
function todoItems() {
  const items = [];
  for (const emp of emps.values()) {
    for (const card of emp.cards ?? []) {
      // Jobs handed out after a meeting are listed once, under that meeting, when all of them have ended.
      if (!card.seen && !card.isError && !boardOf(card)) {
        items.push({
          who: `✅ 완료 · ${emp.name}`, text: card.result || card.text, seen: () => api('cardSeen', { id: emp.id, card: card.id }),
          open: () => { showEmp(emp.id); document.querySelector(`#log [data-card="${card.id}"]`)?.scrollIntoView({ block: 'center' }); },
        });
      }
    }
  }
  // Every job handed out after a meeting has ended: one line for the whole plan.
  for (const m of meetings) {
    if (m.plan?.status !== 'approved' || !m.plan.report || m.plan.report.seen) continue;
    items.push({ who: `📋 회의 할 일 모두 끝남 · ${m.topic}`, text: planSummary(m), seen: () => api('planSeen', { id: m.id }), open: () => showMeeting(m.id) });
  }
  return items;
}

/** The meeting whose board a result card belongs to, while that board still exists. */
const boardOf = (card) => (card.task ? meetings.find((m) => m.id === card.task.meeting && m.plan?.status === 'approved') : undefined);
const MEETING_HISTORY = 20;
const planPending = (m) => m.plan?.status === 'draft' || (m.plan?.items ?? []).some(taskOpen);
/** The same rule as the server: a meeting the user still has to act on is never pushed out of the history. */
function trimMeetings(list) {
  let plain = 0;
  return list.filter((m) => planPending(m) || (plain += 1) <= MEETING_HISTORY);
}
const TASK_STATE = { waiting: '⏳ 대기', running: '🔄 진행 중', done: '✅ 완료', failed: '⚠️ 실패', stopped: '⏹ 중지됨', interrupted: '⚠️ 재시작으로 중단됨' };
const PLAN_ITEMS = 20;
const TASK_REDO = 5;
const taskOpen = (item) => item.state === 'waiting' || item.state === 'running';
/** What the employee is held up by right now shows instead of a plain "running". */
function taskStateText(item) {
  const emp = emps.get(item.empId);
  if (item.state === 'running' && emp?.questions?.length) return '❓ 질문 대기';
  if (item.state === 'running' && emp?.permit) return '🙋 승인 대기';
  return TASK_STATE[item.state] ?? item.state;
}
function planSummary(m) {
  const items = m.plan?.items ?? [];
  const count = (...states) => items.filter((item) => states.includes(item.state)).length;
  const parts = [['완료', count('done')], ['진행', count('running')], ['대기', count('waiting')], ['실패', count('failed', 'interrupted')], ['중지', count('stopped')]];
  return `할 일 ${items.length}건 · ${parts.filter(([, n]) => n).map(([name, n]) => `${name} ${n}`).join(' · ')}`;
}

/**
 * The plan of a meeting as the user is editing it, before approval. Kept apart from the screen, so the
 * panel can refresh while a job is being typed. `v` counts added and removed rows.
 */
const planEdits = new Map();
/** Unsent edits also live in this browser's storage, so a reload does not lose them. */
const validRows = (rows) => Array.isArray(rows) && rows.length <= PLAN_ITEMS && rows.every((row) => row && [row.empId, row.todo, row.done].every((v) => typeof v === 'string'));
for (const [id, saved] of Object.entries(stored('office.planEdits', {}) ?? {})) {
  if (saved && validRows(saved.rows)) planEdits.set(id, { key: saved.key ?? null, v: 0, dirty: true, rows: saved.rows.map(({ empId, todo, done }) => ({ empId, todo, done })) });
}
function keepEdits() {
  remember('office.planEdits', Object.fromEntries([...planEdits].filter(([, edit]) => edit.dirty).map(([id, { key, rows }]) => [id, { key, rows }])));
}
function dropEdit(id) {
  if (planEdits.delete(id)) keepEdits();
}
function planEdit(m) {
  const key = m.plan?.key ?? null;
  if (planEdits.get(m.id)?.key !== key) {
    planEdits.set(m.id, { key, v: 0, dirty: false, rows: (m.plan?.status === 'draft' ? m.plan.items ?? [] : []).map(({ empId, todo, done }) => ({ empId, todo, done: done ?? '' })) });
  }
  return planEdits.get(m.id);
}
const approvePlan = async (m, rows) => {
  const out = await api('planApprove', { id: m.id, key: m.plan?.key ?? null, items: rows });
  if (out) dropEdit(m.id);
  return out;
};

function planEditor(m) {
  const edit = planEdit(m);
  const changed = () => {
    const first = !edit.dirty;
    edit.dirty = true;
    keepEdits();
    if (first) renderUrgent();
  };
  const restructured = () => { edit.v += 1; changed(); renderPlan(); };
  const nodes = [el('div', 'planHead', '📌 할 일 배정안 · 승인하기 전에는 아무에게도 전달되지 않습니다')];
  if (m.plan?.note) nodes.push(el('div', 'planNote', m.plan.note));
  if (m.plan?.raw) nodes.push(el('pre', 'planRaw', m.plan.raw));
  edit.rows.forEach((row, i) => {
    const line = el('div', 'planRow');
    const who = el('select');
    who.title = '담당';
    who.append(...[...emps.values()].map((emp) => new Option(emp.name, emp.id)));
    if (!emps.has(row.empId)) {
      // Whoever this was meant for has left. Nobody is picked in their place: the user chooses.
      row.empId = '';
      who.prepend(new Option('담당자 없음 (해고됨) · 고르세요', ''));
      who.classList.add('missing');
    }
    who.value = row.empId;
    who.addEventListener('change', () => { row.empId = who.value; changed(); });
    const todo = el('textarea');
    todo.rows = 2;
    todo.placeholder = '할 일 · 이 글만 읽고 시작할 수 있게';
    todo.maxLength = 2000;
    todo.value = row.todo;
    todo.addEventListener('input', () => { row.todo = todo.value; changed(); });
    const done = el('input');
    done.placeholder = '완료 기준 (선택)';
    done.maxLength = 1000;
    done.value = row.done;
    done.addEventListener('input', () => { row.done = done.value; changed(); });
    const drop = el('button', 'danger', '삭제');
    drop.type = 'button';
    drop.addEventListener('click', () => { edit.rows.splice(i, 1); restructured(); });
    const texts = el('div', 'planTexts');
    texts.append(todo, done);
    line.append(who, texts, drop);
    nodes.push(line);
  });
  const foot = el('div', 'planFoot');
  const add = el('button', '', '+ 항목 추가');
  add.disabled = edit.rows.length >= PLAN_ITEMS || !emps.size;
  add.addEventListener('click', () => { edit.rows.push({ empId: m.ids.find((id) => emps.has(id)) ?? [...emps.keys()][0] ?? '', todo: '', done: '' }); restructured(); });
  const skip = el('button', '', '배정 안 함');
  skip.addEventListener('click', async () => {
    if (m.plan?.status === 'draft' && !(await api('planDismiss', { id: m.id, key: m.plan.key }))) return;
    dropEdit(m.id);
    renderUrgent();
    renderPlan();
  });
  const ok = el('button', 'primary', `승인하고 보내기 (${edit.rows.length}건)`);
  ok.disabled = !edit.rows.length;
  ok.addEventListener('click', async () => {
    const empty = edit.rows.findIndex((row) => !emps.has(row.empId));
    if (empty >= 0) { toast(`${empty + 1}번째 줄의 담당자가 없습니다. 담당 직원을 고른 뒤 승인하세요.`); return; }
    ok.disabled = true;
    if (!(await approvePlan(m, edit.rows))) ok.disabled = false;
  });
  foot.append(add, el('span', 'planGap'), skip, ok);
  nodes.push(foot);
  return nodes;
}

function planBoard(m) {
  const nodes = [];
  const head = el('div', 'planHead', `📋 ${planSummary(m)}`);
  if (m.plan.report && !m.plan.report.seen) {
    const ok = el('button', '', '모두 끝남 · 확인');
    ok.addEventListener('click', () => api('planSeen', { id: m.id }));
    head.append(ok);
  }
  nodes.push(head);
  for (const item of m.plan.items) {
    const emp = emps.get(item.empId);
    const line = el('div', `taskRow ${item.state}`);
    const body = el('div', 'taskBody');
    body.append(el('div', 'taskWho', `${taskStateText(item)} · ${item.name}${emp ? '' : ' (퇴사)'}${item.redo ? ` · 재지시 ${item.redo}번` : ''}`), el('div', 'taskTodo', item.todo));
    if (item.done) body.append(el('div', 'taskDone', `완료 기준: ${item.done}`));
    const card = emp?.cards?.find((c) => c.id === item.cardId);
    const files = card ? ` · 바뀐 파일 ${card.files.length + (card.more ?? 0)}개` : '';
    if (item.result || files) body.append(el('div', 'taskResult', `→ ${item.result || '(결과 없음)'}${files}`));
    const acts = el('div', 'taskActs');
    if (emp) {
      const open = el('button', '', card ? '결과 보기' : '대화 열기');
      open.title = '이 직원의 대화창에서 결과 카드와 바뀐 파일을 봅니다';
      open.addEventListener('click', () => {
        showEmp(emp.id);
        if (card) document.querySelector(`#log [data-card="${card.id}"]`)?.scrollIntoView({ block: 'center' });
      });
      acts.append(open);
    }
    if (emp && !taskOpen(item)) {
      const redo = el('button', '', `재지시 (${item.redo ?? 0}/${TASK_REDO})`);
      redo.disabled = (item.redo ?? 0) >= TASK_REDO;
      redo.addEventListener('click', () => {
        Object.assign($('#redoDlg').dataset, { meeting: m.id, item: item.id });
        $('#redoAbout').textContent = `${item.name} · ${item.todo}`;
        $('#redoText').value = '';
        $('#redoDlg').showModal();
        $('#redoText').focus();
      });
      acts.append(redo);
    }
    line.append(body, acts);
    nodes.push(line);
  }
  return nodes;
}

/** Under a finished meeting: the proposal to edit and approve, or the board of jobs handed out. Redrawn only when it would look different. */
let planShown = '';
function renderPlan() {
  const box = $('#mPlan');
  const m = focus.kind === 'meeting' ? meetingById(focus.id) : null;
  if (!m || m === meeting || m.status !== 'done') { box.hidden = true; planShown = ''; return; }
  const status = m.plan?.status ?? 'none';
  const editing = status === 'draft' || (status !== 'approved' && planEdits.has(m.id));
  let sign;
  if (status === 'approved') {
    sign = JSON.stringify([m.id, m.plan.report, m.plan.items.map((item) => [item.state, item.redo, item.result, item.cardId, taskStateText(item), emps.get(item.empId)?.cards?.find((c) => c.id === item.cardId)?.files.length])]);
  } else if (editing) {
    const edit = planEdit(m);
    sign = `edit:${m.id}:${edit.key}:${edit.v}:${[...emps.keys()].join()}`;
  } else sign = `none:${m.id}:${status}:${emps.size}`;
  box.hidden = false;
  if (sign === planShown) return;
  planShown = sign;
  if (status === 'approved') { box.replaceChildren(...planBoard(m)); return; }
  if (editing) { box.replaceChildren(...planEditor(m)); return; }
  const start = el('button', '', '📌 직원별 할 일 직접 배정');
  start.title = '이 회의의 결과로 누가 무엇을 할지 직접 적어 보냅니다';
  start.disabled = !emps.size;
  start.addEventListener('click', () => {
    planEdits.set(m.id, { key: m.plan?.key ?? null, v: 0, dirty: true, rows: [{ empId: m.ids.find((id) => emps.has(id)) ?? [...emps.keys()][0] ?? '', todo: '', done: '' }] });
    keepEdits();
    renderPlan();
  });
  const foot = el('div', 'planFoot');
  foot.append(start);
  box.replaceChildren(foot);
}

/** What cannot go on without the user, across the whole office: questions, then approvals, then errors. */
function urgentItems() {
  const items = [];
  const all = [...emps.values()];
  for (const emp of all) for (const q of emp.questions ?? []) items.push({ id: `q:${emp.id}:${q.key}`, kind: 'question', emp, q });
  for (const emp of all) if (emp.permit) items.push({ id: `p:${emp.id}:${emp.permit.key}:${emp.permit.more}`, kind: 'permit', emp, permit: emp.permit });
  for (const m of meetings) {
    if (m.plan?.status !== 'draft') continue;
    const dirty = Boolean(planEdits.get(m.id)?.dirty && planEdits.get(m.id).key === m.plan.key);
    items.push({ id: `m:${m.id}:${m.plan.key}:${dirty}`, kind: 'plan', m, dirty });
  }
  for (const emp of all) for (const card of emp.cards ?? []) if (!card.seen && card.isError) items.push({ id: `c:${emp.id}:${card.id}`, kind: 'error', emp, card });
  return items;
}

/** A meeting's proposal waiting for approval: who would get which job, with approve and dismiss right there. */
function urgentPlanRow({ m, dirty }) {
  const row = el('div', 'urgRow plan');
  const who = el('button', 'urgWho', '📌 회의 배정안');
  who.title = '회의 창에서 배정안을 열어 고칩니다';
  who.addEventListener('click', () => showMeeting(m.id));
  const body = el('div', 'urgBody');
  const items = m.plan.items ?? [];
  body.append(el('div', 'urgNote', `회의 "${m.topic}" · ${items.length ? `할 일 ${items.length}건 승인 대기` : '배정안을 만들지 못함'}`));
  body.append(el('div', 'urgText', items.length ? items.map((item) => `${item.name}: ${item.todo}`).join('\n') : m.plan.note ?? ''));
  if (dirty) body.append(el('div', 'urgNote', '회의 창에서 고치는 중입니다. 고친 내용은 회의 창에서 승인하세요.'));
  const acts = el('div', 'urgActs');
  const act = (label, className, run) => {
    const btn = el('button', className, label);
    btn.addEventListener('click', async () => { btn.disabled = true; if (!(await run())) btn.disabled = false; });
    acts.append(btn);
  };
  act(items.length ? '고치기' : '직접 입력', '', async () => { showMeeting(m.id); });
  act('배정 안 함', 'danger', async () => { const out = await api('planDismiss', { id: m.id, key: m.plan.key }); if (out) dropEdit(m.id); return out; });
  if (items.length && !dirty) act('승인하고 보내기', 'primary', () => approvePlan(m, items.map(({ empId, todo, done }) => ({ empId, todo, done }))));
  row.append(who, body, acts);
  return row;
}

function urgentRow({ kind, emp, q, permit, card, m, dirty }) {
  if (kind === 'plan') return urgentPlanRow({ m, dirty });
  const row = el('div', `urgRow ${kind}`);
  const who = el('button', 'urgWho', { question: `❓ ${emp.name}의 질문`, permit: `🙋 ${emp.name} 승인 요청`, error: `⚠️ ${emp.name} 오류` }[kind]);
  who.title = '이 직원의 대화창을 엽니다';
  who.addEventListener('click', () => showEmp(emp.id));
  const body = el('div', 'urgBody');
  const acts = el('div', 'urgActs');
  const act = (label, className, run) => {
    const btn = el('button', className, label);
    btn.addEventListener('click', async () => { btn.disabled = true; if (!(await run())) btn.disabled = false; });
    acts.append(btn);
    return btn;
  };
  if (kind === 'question') {
    if (q.from && q.from !== '나') body.append(el('div', 'urgNote', `${q.from}의 요청을 처리하다가 묻습니다`));
    body.append(el('div', 'urgText', q.question));
    const answer = (text) => api('answer', { id: emp.id, key: q.key, text });
    const form = el('form', 'urgAnswer');
    for (const option of q.options ?? []) {
      const pick = el('button', 'primary', option);
      pick.type = 'button';
      pick.addEventListener('click', async () => { pick.disabled = true; if (!(await answer(option))) pick.disabled = false; });
      form.append(pick);
    }
    const input = el('input');
    input.placeholder = q.options?.length ? '직접 써서 답하기' : '답을 쓰세요 (Enter 전송)';
    input.maxLength = 4000;
    input.autocomplete = 'off';
    const send = el('button', q.options?.length ? '' : 'primary', '답하기');
    form.append(input, send);
    // A failed send keeps what was typed.
    form.addEventListener('submit', (ev) => { ev.preventDefault(); sendTyped(input, answer); });
    // The Enter that finishes a Korean syllable must not send the answer half-typed.
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && (ev.isComposing || ev.keyCode === 229)) ev.preventDefault(); });
    body.append(form);
  } else if (kind === 'permit') {
    body.append(el('div', 'urgText', `${permit.label}${permit.more ? ` (외 ${permit.more}건)` : ''}`));
    if (permit.detail && permit.detail !== permit.label) body.append(el('pre', 'urgDetail', permit.detail));
    const reply = (allow, always = false) => api('permit', { id: emp.id, key: permit.key, allow, always });
    act('거부', 'danger', () => reply(false));
    act('이번 작업 동안 모두 허용', '', () => reply(true, true)).title = '이 작업이 끝날 때까지 묻지 않고 허용합니다';
    act('허용', 'primary', () => reply(true));
  } else {
    body.append(el('div', 'urgText', card.result || card.text));
    if (card.result && card.text) body.append(el('div', 'urgNote', `지시: ${card.text}`));
    act('대화 열기', '', async () => {
      showEmp(emp.id);
      document.querySelector(`#log [data-card="${card.id}"]`)?.scrollIntoView({ block: 'center' });
    });
    act('확인', 'primary', () => api('cardSeen', { id: emp.id, card: card.id })).title = '확인했으니 여기서 치웁니다';
  }
  row.append(who, body, acts);
  return row;
}

/** Rows already on screen, by item: a row is built once, so an answer being typed survives every refresh. */
const urgentRows = new Map();
function renderUrgent() {
  const items = urgentItems();
  const list = $('#urgentList');
  $('#urgent').hidden = !items.length;
  const live = new Set(items.map((item) => item.id));
  for (const [id, node] of urgentRows) if (!live.has(id)) { node.remove(); urgentRows.delete(id); }
  items.forEach((item, i) => {
    if (!urgentRows.has(item.id)) urgentRows.set(item.id, urgentRow(item));
    const node = urgentRows.get(item.id);
    // Moving a node drops the focus of an input inside it, so a row already in its place is left alone.
    if (list.children[i] !== node) list.insertBefore(node, list.children[i] ?? null);
  });
  const count = (kind) => items.filter((item) => item.kind === kind).length;
  const parts = [['question', '질문'], ['permit', '승인 대기'], ['plan', '배정안'], ['error', '오류']].filter(([kind]) => count(kind)).map(([kind, name]) => `${name} ${count(kind)}`);
  $('#urgentHead').textContent = `🚨 지금 내 답이 필요한 일 ${items.length}건 · ${parts.join(' · ')}`;
}

function renderTodo() {
  renderUrgent();
  const items = todoItems();
  const btn = $('#todoBtn');
  btn.textContent = `확인 필요 ${items.length}`;
  btn.classList.toggle('has', items.length > 0);
  const rows = items.map((item) => {
    const row = el('div', 'todoRow');
    const open = el('button', 'todoOpen');
    open.append(el('span', 'todoWho', item.who), el('span', 'todoWhat', item.text));
    open.addEventListener('click', () => { $('#todoList').hidden = true; item.open(); });
    const ok = el('button', '', '확인');
    ok.addEventListener('click', item.seen);
    row.append(open, ok);
    return row;
  });
  if (!rows.length) rows.push(el('div', 'todoEmpty', '지금 확인할 것이 없습니다.'));
  if (items.length) {
    const foot = el('div', 'todoFoot');
    const all = el('button', '', '모두 확인');
    // One by one: an employee's unseen error stays in the urgent strip until it is dealt with there.
    all.addEventListener('click', () => items.forEach((item) => item.seen()));
    foot.append(all);
    rows.push(foot);
  }
  $('#todoList').replaceChildren(...rows);
  renderWork();
}

/**
 * The work panel at the top right: the user's own instructions, one row each, in three sections: waiting
 * (queued), working (running now) and to check (finished, not yet looked at). Same rule as "확인 필요": only
 * jobs from the user, and "확인" here is the same `cardSeen`. Questions, approvals and errors stay in the urgent strip.
 */
const WORK_SECTIONS = [['wait', '작업 전'], ['busy', '작업 중'], ['check', '확인 전'], ['recent', '방금 끝남']];
/** How long a job a colleague handed over stays in the panel after it ends. Nobody has to confirm it; it just leaves. */
const WORK_RECENT_MS = 5 * 60000;
let workFolds = stored('office.workFolds', {});
/** Below this office width the panel would cover too much of the office, so it shrinks to one line of counts. */
const WORK_MIN_VIEW = 1000;
const doneCards = (emp) => (emp.cards ?? []).filter((card) => !card.seen && !card.isError && !boardOf(card));
const firstLine = (text) => String(text ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
const stamp = (t) => {
  const d = new Date(t);
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};
const ago = (t) => {
  const min = Math.max(0, Math.floor((Date.now() - t) / 60000));
  return min < 60 ? `${min}m` : `${Math.floor(min / 60)}h ${min % 60}m`;
};
/** The state mark at the start of a row and a section: running spins, paused waits for the user, done is checked. */
const workIcon = (state) => {
  const icon = el('span', `workIcon ${state}`);
  icon.setAttribute('aria-hidden', 'true');
  return icon;
};
/**
 * A job shown in the work panel: the user's own, or one a colleague handed over. Meeting turns are not rows
 * (the running meeting gets one line for all of them), and a compaction is a row only while it runs.
 */
const workFrom = (from) => (from === '나' ? '' : from && from !== '회의' && from !== '압축' ? from : null);
/** The note that a handed-out job has come back: a turn of a few seconds, not work a colleague asked for. */
const isResultNote = (card) => /^📨 .+의 결과 #\d+/.test(card.text ?? '');
/** Jobs a colleague handed over that ended a moment ago. They were never the user's to confirm. */
const recentPeerCards = (emp) => (emp.cards ?? []).filter((card) => workFrom(card.from) && Date.now() - card.t < WORK_RECENT_MS && !isResultNote(card));
function workRow(emp, { kind, icon, title, meta, state, since, onSeen, by }) {
  const row = el('div', `workRow ${kind}`);
  row.append(workIcon(icon));
  const main = el('div', 'workMain');
  main.append(el('div', 'workTitle', title || '(내용 없음)'));
  const tags = el('div', 'workTags');
  // A colleague's request reads "requester → worker" in a tag of its own colour, so it never passes for the user's.
  const who = el('span', `workTag${by ? ' peer' : ''}`, by ? `${by} → ${emp.name}` : emp.name);
  if (by) who.title = `동료 요청: ${by}이(가) ${emp.name}에게 맡긴 일`;
  else who.style.color = scene.SHIRT[emp.look.shirt % scene.SHIRT.length];
  tags.append(who);
  const team = teams.get(emp.teamId);
  if (team) tags.append(el('span', 'workTag', teamTitle(team)));
  main.append(tags, el('div', 'workMeta', meta));
  const side = el('div', 'workSide');
  if (onSeen) {
    const ok = el('button', '', '확인');
    ok.title = '확인했으니 치웁니다';
    ok.addEventListener('click', (ev) => { ev.stopPropagation(); onSeen(); });
    side.append(ok);
  }
  side.append(el('div', `workState ${icon}`, since ? `${state} ${ago(since)}` : state));
  row.append(main, side);
  row.addEventListener('click', () => showEmp(emp.id));
  return row;
}
function renderWork() {
  const rows = { wait: [], busy: [], check: [], recent: [] };
  for (const emp of emps.values()) {
    const doingBy = workFrom(emp.doing?.from);
    if (emp.status === 'working' && emp.doing?.from === '압축') {
      rows.busy.push(workRow(emp, { kind: 'busy', icon: 'spin', title: '🗜 대화 압축 중', meta: `지금까지의 대화를 요약으로 바꾸는 중, 작업자 ${emp.name}`, state: '하는 중', since: emp.startedAt }));
    } else if (emp.status === 'working' && doingBy !== null) {
      const paused = Boolean(emp.permit || emp.questions?.length);
      const state = emp.permit ? '승인을 기다리는 중' : emp.questions?.length ? '답을 기다리는 중' : '하는 중';
      rows.busy.push(workRow(emp, { kind: 'busy', icon: paused ? 'pause' : 'spin', by: doingBy, title: emp.doing.title || firstLine(emp.doing.text), meta: `${doingBy ? `의뢰 ${doingBy}` : `보낸 ${emp.startedAt ? stamp(emp.startedAt) : '-'}`}, 결과 없음, 작업자 ${emp.name}`, state, since: emp.startedAt }));
    }
    (emp.waiting ?? []).forEach((job, i) => {
      const by = workFrom(job.from);
      if (by === null) return;
      rows.wait.push(workRow(emp, { kind: 'wait', icon: 'wait', by, title: job.title || firstLine(job.text), meta: `${by ? `의뢰 ${by}, ` : ''}${emp.name}의 대기열 ${i + 1}번째`, state: emp.status === 'working' ? '앞의 일이 끝나면 시작' : '곧 시작' }));
    });
    for (const card of doneCards(emp).reverse()) {
      const files = card.files.length + card.more;
      const result = firstLine(card.result) || '결과 없음';
      rows.check.push(workRow(emp, {
        kind: 'check', icon: 'done', title: card.title || firstLine(card.text),
        meta: `보낸 ${stamp(card.t - (card.ms ?? 0))}, 결과: ${result}${files ? `, 바뀐 파일 ${files}개` : ''}, 작업자 ${emp.name}`,
        state: '완료', since: card.t, onSeen: () => api('cardSeen', { id: emp.id, card: card.id }),
      }));
    }
    for (const card of recentPeerCards(emp).reverse()) {
      rows.recent.push(workRow(emp, {
        kind: 'recent', icon: 'done', by: card.from, title: card.title || firstLine(card.text),
        meta: `의뢰 ${card.from}, 결과: ${firstLine(card.result) || '결과 없음'}, 작업자 ${emp.name}`,
        state: card.stopped ? '중지됨' : card.isError ? '실패' : '끝남', since: card.t,
      }));
    }
  }
  // Only sections that hold something are shown; with nothing at all the panel goes away.
  const sections = WORK_SECTIONS.filter(([key]) => rows[key].length).map(([key, label]) => {
    const section = el('div', `workSection${workFolds[key] ? ' folded' : ''}`);
    const head = el('button', 'workHead');
    head.type = 'button';
    head.title = workFolds[key] ? '펼치기' : '접기';
    head.append(workIcon({ wait: 'wait', busy: 'spin', check: 'done', recent: 'done' }[key]), el('span', 'workLabel', label), el('span', 'workCount', String(rows[key].length)), el('span', 'workFold', workFolds[key] ? '▸' : '▾'));
    head.addEventListener('click', () => { workFolds = { ...workFolds, [key]: !workFolds[key] }; remember('office.workFolds', workFolds); renderWork(); });
    section.append(head);
    if (!workFolds[key]) section.append(...rows[key]);
    return section;
  });
  // The running meeting is one line, whoever's turn it is.
  const live = meeting ? el('button', 'workMeet', `🗣 회의 중 · ${meeting.topic}`) : null;
  if (live) {
    live.type = 'button';
    live.title = '회의 보기';
    live.addEventListener('click', () => showMeeting(meeting?.id));
  }
  const mini = $('#view').clientWidth < WORK_MIN_VIEW;
  if (mini) {
    // Too narrow for the rows: the three counts the user watches, plus what else is going on.
    const counts = [['wait', '작업 전'], ['busy', '작업 중'], ['check', '확인 전']].map(([key, label]) => `${label} ${rows[key].length}`);
    if (rows.recent.length) counts.push(`방금 끝남 ${rows.recent.length}`);
    if (meeting) counts.push('🗣 회의 중');
    const line = el('div', 'workMini', counts.join(' · '));
    line.title = '화면이 좁아 요약만 보입니다. 대화창 경계를 끌어 사무실을 넓히면 목록이 나옵니다.';
    $('#workList').replaceChildren(line);
  } else {
    $('#workList').replaceChildren(...(live ? [live] : []), ...sections);
  }
  $('#workPanel').classList.toggle('mini', mini);
  $('#workPanel').hidden = !sections.length && !live;
}
// The minutes move on without any event from the server.
setInterval(renderWork, 30000);
// The office gets wider or narrower with the window and with the conversation panel's edge being dragged.
new ResizeObserver(renderWork).observe($('#view'));

function logNode(entry, emp) {
  if (entry.kind === 'card') return cardNode(emp, entry.text);
  if (!rowCache.has(entry)) rowCache.set(entry, buildLogNode(entry, emp));
  return rowCache.get(entry);
}

/** A small picture of a sent image; a click shows it large. */
function thumb(name) {
  const img = el('img', 'thumb');
  img.src = `/uploads/${encodeURIComponent(name)}`;
  img.alt = '보낸 이미지';
  img.loading = 'lazy';
  img.addEventListener('click', () => { $('#imgBig').src = img.src; $('#imgDlg').showModal(); });
  return img;
}

function buildLogNode(entry, emp) {
  const time = new Date(entry.t).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
  const fromPeer = entry.kind === 'user' && entry.from !== '나';
  // A question asked mid-work looks like any other exchange, with a label saying it did not interrupt the job.
  const shape = { aside: 'user aside', asideReply: 'say aside', answer: 'user answer' }[entry.kind] ?? entry.kind;
  const row = el('div', `entry ${shape}${fromPeer ? ' peer' : ''}`);
  const sender = entry.from === '회의' ? `회의 진행 · ${time}` : `동료 ${entry.from}의 요청 · ${time}`;
  const who = {
    user: fromPeer ? sender : `나 · ${time}`,
    aside: `나 · 일하는 중에 덧붙임 · ${time}`,
    asideReply: `⚡ 하던 일을 멈추지 않고 답함 · ${time}`,
    warn: `⚠️ 도구 실패 · 다른 방법으로 계속 진행 · ${time}`,
    ask: `${entry.from}에게 요청 · ${time}`,
    reply: `${entry.from}의 답 · ${time}`,
    permit: `승인 요청 · ${time}`,
    question: `❓ 사용자에게 질문 · 답을 기다리며 멈춤 · ${time}`,
    answer: `나 · 질문에 답함 · ${time}`,
  }[entry.kind];
  if (who) row.append(el('div', `who${['asideReply', 'warn', 'question'].includes(entry.kind) ? ' left' : ''}`, who));
  const body = el('div', 'text');
  const rich = ['say', 'reply', 'asideReply'].includes(entry.kind);
  const fill = (text) => { if (rich) body.replaceChildren(...richText(text)); else body.textContent = text; };
  fill(entry.text);
  row.append(body);
  if (Array.isArray(entry.images) && entry.images.length) {
    const strip = el('div', 'thumbs');
    for (const name of entry.images) strip.append(thumb(name));
    row.append(strip);
  }
  if (Array.isArray(entry.files) && entry.files.length) {
    const strip = el('div', 'fileChips');
    for (const file of entry.files) if (typeof file === 'string') strip.append(fileChip(file));
    row.append(strip);
  }
  if (entry.cut) {
    row.append(cutNote(`✂️ 잘림 · 전체 ${entry.cut.toLocaleString('ko-KR')}자 중 앞 ${entry.text.length.toLocaleString('ko-KR')}자만 표시`, async () => {
      const out = await api('fullText', { id: emp.id, n: entry.n });
      if (out) fill(out.text);
      return Boolean(out);
    }));
  } else if (entry.cut === undefined && entry.text.length === 6000) {
    // Written before whole texts were kept: the log itself stopped at the limit. A newer entry of exactly
    // this length carries `cut: 0`, so it is not mistaken for one.
    row.append(cutNote('✂️ 잘림 · 이전 기록이라 전체 원문은 보관되어 있지 않습니다'));
  }
  return row;
}

function renderEmpPanel() {
  const emp = selectedEmp();
  if (!emp) return;
  const team = teams.get(emp.teamId);
  $('#dName').textContent = emp.name;
  $('#dRole').textContent = [team ? teamTitle(team) : '', emp.role].filter(Boolean).join(' · ');
  $('#dCwd').textContent = emp.cwd;
  $('#dCwd').title = emp.cwd;
  const queued = emp.queued ? ` · 대기 ${emp.queued}건` : '';
  $('#dMeta').textContent = `${modelLabel(emp)}${emp.effort ? ` · ${EFFORT_TEXT[emp.effort]}` : ''} · ${MODE_TEXT[emp.mode] ?? emp.mode} · 완료 ${emp.jobs ?? 0}건 · 누적 $${(emp.cost ?? 0).toFixed(2)}`;
  $('#dCtx').replaceChildren(ctxGauge(emp, true));
  const timer = emp.status === 'working' && emp.startedAt ? ` · ⏱ ${elapsedText(emp.startedAt)}` : '';
  const steps = emp.status === 'working' && emp.steps?.total ? ` · ${emp.steps.done}/${emp.steps.total}단계` : '';
  const working = emp.status === 'working';
  const whose = !working || !emp.doing || emp.doing.from === '나' ? STATUS_TEXT[emp.status]
    : emp.doing.from === '회의' ? '회의 발언 중' : `${emp.doing.from}의 요청 처리 중`;
  // Long silence is normal while thinking; showing how long lets the user tell "busy" from "stuck".
  const seen = chars.get(emp.id)?.lastSeen ?? emp.lastEventAt;
  const quiet = working && !emp.permit && !emp.questions?.length && seen && Date.now() - seen > 45000 ? ` · 마지막 활동 ${elapsedText(seen)} 전` : '';
  const edit = emp.pendingEdit ? ' · ⚙️ 설정 변경 예약됨' : '';
  $('#dStatus').textContent = `${whose}${timer}${steps}${emp.activity.label ? ` · ${emp.activity.label}` : ''}${quiet}${queued}${edit}`;
  renderWaiting(emp);
  $('#askNowBtn').hidden = !working;
  $('#cmdText').placeholder = working
    ? '일하는 중 · 보내기는 끝난 뒤 처리, 지금 묻기는 하던 일에 바로 반영'
    : '업무 지시 (Enter 전송)';
  $('#dStatus').style.color = scene.STATUS_COLOR[emp.status];
  $('#stopBtn').disabled = emp.status !== 'working' && !emp.queued;
  $('#permitBox').hidden = !emp.permit;
  if (emp.permit) {
    $('#permitText').textContent = `${emp.name} 님이 허락을 기다립니다: ${emp.permit.label}${emp.permit.more ? ` (외 ${emp.permit.more}건)` : ''}`;
    $('#permitDetail').textContent = emp.permit.detail;
    $('#permitBox').dataset.key = emp.permit.key;
  }
}

/** Instructions that have not started yet, so a message sent mid-work never looks ignored. */
function renderWaiting(emp) {
  const box = $('#waitBox');
  const waiting = emp.waiting ?? [];
  box.hidden = !waiting.length;
  if (box.hidden) return;
  const rows = waiting.map((job) => {
    const row = el('div', 'waitRow');
    const mine = job.from === '나';
    row.append(el('span', 'waitText', `⏳ ${mine ? '' : `${job.from === '회의' ? '회의 발언' : `${job.from}의 요청`} · `}${job.text}`));
    if (mine) {
      const now = el('button', 'primary', '⚡ 지금 묻기');
      now.title = '이 지시를 따로 기다리게 하지 않고 지금 하던 일에 바로 덧붙입니다';
      now.addEventListener('click', () => api('askNow', { id: emp.id, n: job.n }));
      const cancel = el('button', '', '취소');
      cancel.addEventListener('click', () => api('unqueue', { id: emp.id, n: job.n }));
      row.append(now, cancel);
    }
    return row;
  });
  if (waiting.length) rows.unshift(el('div', 'waitHead', `예약된 지시 ${waiting.length}건 · 지금 하는 일이 끝나면 차례대로 처리합니다`));
  box.replaceChildren(...rows);
}

const meetingById = (id) => (meeting?.id === id ? meeting : meetings.find((m) => m.id === id));

function renderMeetingPanel() {
  renderPlan();
  if (focus.kind !== 'meeting') return;
  const m = meetingById(focus.id);
  const history = $('#mHistory');
  const all = [...(meeting ? [meeting] : []), ...meetings];
  history.replaceChildren(...all.map((item) => {
    const when = new Date(item.startedAt).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    return new Option(`${item === meeting ? '● 진행 중' : when} · ${item.topic}`, item.id);
  }));
  history.hidden = all.length < 2;
  $('#mStop').hidden = !meeting || m !== meeting;
  $('#mNew').disabled = Boolean(meeting) || emps.size < 2;
  const box = $('#mLog');
  const form = $('#mSay');
  form.hidden = !m;
  if (!m) {
    $('#mTopic').textContent = '회의';
    $('#mMeta').textContent = '아직 회의가 없습니다. "새 회의"로 직원들을 모아 한 주제로 토론시켜 보세요.';
    box.replaceChildren();
    return;
  }
  // One box, two jobs: speak in the running meeting, or reopen a finished one with a new instruction.
  const live = m === meeting;
  const blocked = live ? m.status !== 'running' : Boolean(meeting);
  $('#mSayText').disabled = blocked;
  $('#mSayBtn').disabled = blocked;
  $('#mSayBtn').textContent = live ? '말하기' : '이어서 회의';
  $('#mSayText').placeholder = live
    ? (blocked ? '회의록을 쓰는 중입니다. 끝나면 이어서 지시할 수 있습니다.' : '회의에 말하기 · 방향을 바꾸거나 추가로 요구하세요 (Enter 전송)')
    : (blocked ? '다른 회의가 진행 중입니다.' : '추가 지시를 쓰면 이 회의를 이어서 진행합니다 (Enter 전송)');
  history.value = m.id;
  $('#mTopic').textContent = m.topic;
  const speaker = emps.get(m.speakerId)?.name;
  const state = {
    running: `진행 중 · ${Math.min(m.round, m.rounds)}/${m.rounds} 라운드${speaker ? ` · ${speaker} 발언 준비 중` : ''}`,
    summarizing: `회의록 작성 중${speaker ? ` · ${speaker}` : ''}`,
    done: `종료 · ${new Date(m.endedAt ?? m.startedAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}`,
  }[m.status];
  $('#mMeta').textContent = `${m.names.join(', ')} · ${state}`;
  const pinned = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const rows = m.turns.map((turn) => {
    const row = el('div', turn.user ? 'entry user' : 'entry say');
    row.append(el('div', turn.user ? 'who' : 'who left', `${turn.name} · ${turn.round}라운드`));
    const body = el('div', 'text');
    body.append(...richText(turn.text));
    row.append(body);
    if (turn.cut) row.append(cutNote(`✂️ 잘림 · 전체 ${turn.cut.toLocaleString('ko-KR')}자 중 앞부분만 표시 · 전체는 ${turn.name}의 대화창에 있습니다`));
    return row;
  });
  if (m.minutes) {
    const row = el('div', 'entry minutes');
    row.append(el('div', 'who left', m.status === 'done' ? '📝 회의록' : '📝 지난 회의록 · 이어서 진행 중이며 끝나면 새로 씁니다'));
    const body = el('div', 'text');
    body.append(...richText(m.minutes));
    row.append(body);
    if (m.minutesCut) row.append(cutNote(`✂️ 잘림 · 전체 ${m.minutesCut.toLocaleString('ko-KR')}자 중 앞부분만 표시 · 전체는 회의록을 쓴 직원의 대화창에 있습니다`));
    rows.push(row);
  }
  if (m.note) rows.push(Object.assign(el('div', 'entry sys'), { textContent: m.note }));
  // The meeting cannot move on while a participant waits for the user; say who, so it does not look stuck.
  if (live) {
    for (const emp of m.ids.map((id) => emps.get(id)).filter(Boolean)) {
      const why = emp.questions?.length ? '사용자의 답을 기다리는 중' : emp.permit ? '사용자의 승인을 기다리는 중' : '';
      if (why) rows.push(Object.assign(el('div', 'entry sys waitingUser'), { textContent: `⏳ ${emp.name} 직원이 ${why}입니다. 화면 위쪽에서 처리해 주세요.` }));
    }
  }
  box.replaceChildren(...rows);
  if (pinned) box.scrollTop = box.scrollHeight;
}

function renderLog() {
  const emp = selectedEmp();
  const box = $('#log');
  box.replaceChildren(...(emp ? emp.log.map((entry) => logNode(entry, emp)) : []));
  if (emp && replyDrafts.has(emp.id)) box.append(draftNode(replyDrafts.get(emp.id)));
  box.scrollTop = box.scrollHeight;
}

/**
 * The reply being written, by employee id. Shown as plain text at the end of the chat, so an unfinished code
 * block or list cannot break the layout; the finished message takes its place, formatted.
 */
const replyDrafts = new Map();
const draftRow = el('div', 'entry say draft');
draftRow.append(el('div', 'who left', '✍️ 쓰는 중'), el('div', 'text'));
function draftNode(text) {
  draftRow.lastElementChild.textContent = text;
  return draftRow;
}

/** A confirmation under the team memo that survives the panel refreshes that follow the action. */
let teamNote = { text: '', until: 0 };
function showTeamNote(text) {
  teamNote = { text, until: Date.now() + 6000 };
  $('#tMemoState').textContent = text;
}

/** Refreshes the team panel. The memo box is only overwritten when the user has no unsaved edit. */
function renderTeamPanel() {
  const team = selectedTeam();
  if (!team) return;
  const members = membersOf(team.id);
  $('#tName').textContent = teamTitle(team);
  $('#tSwatch').style.background = team.color;
  $('#tMembers').textContent = members.length ? members.map((m) => `${m.name}${m.role ? `(${m.role})` : ''}`).join(', ') : '팀원이 없습니다';
  $('#tCwd').textContent = team.cwd;
  $('#tCwd').title = team.cwd;
  $('#tDelete').hidden = members.length > 0;
  if (!memoDirty) {
    $('#tMemo').value = team.memo;
    memoBase = team.memo;
    $('#tMemoState').textContent = Date.now() < teamNote.until ? teamNote.text : '';
  } else if (team.memo !== memoBase) {
    $('#tMemoState').textContent = '팀원이 메모를 추가했습니다. 저장하면 함께 보존됩니다.';
  }
  renderMemoTab();
}

/** Shows the team memo either as written (markdown rendered) or as the text being edited. */
function renderMemoTab() {
  for (const btn of $('#tMemoTabs').children) btn.classList.toggle('on', btn.dataset.tab === memoTab);
  $('#tMemo').hidden = memoTab !== 'edit';
  $('#tMemoView').hidden = memoTab !== 'view';
  if (memoTab !== 'view') return;
  const text = $('#tMemo').value;
  // The panel refreshes whenever an employee does anything; redrawing the same memo would drop a text selection.
  if (memoShown === text && $('#tMemoView').childElementCount) return;
  memoShown = text;
  $('#tMemoView').replaceChildren(...(text.trim() ? richText(text) : [el('div', 'todoEmpty', '아직 메모가 없습니다. "편집"에서 적어 보세요.')]));
}

function renderPanel() {
  $('#detail').hidden = focus.kind !== 'emp';
  $('#teamPanel').hidden = focus.kind !== 'team';
  $('#noSel').hidden = focus.kind !== 'none';
  $('#meetPanel').hidden = focus.kind !== 'meeting';
  renderEmpPanel();
  renderTeamPanel();
  renderMeetingPanel();
}

function setFocus(next) {
  const input = $('#cmdText');
  stopMic();
  if (focus.kind === 'emp') drafts.set(focus.id, input.value);
  focus = next;
  input.value = next.kind === 'emp' ? drafts.get(next.id) ?? '' : '';
  renderAttached();
  memoDirty = false;
  renderRoster();
  renderPanel();
}

function showEmp(id) {
  setFocus(id && emps.has(id) ? { kind: 'emp', id } : { kind: 'none', id: null });
  unread.delete(focus.id);
  renderRoster();
  renderLog();
  if (focus.kind === 'emp') $('#cmdText').focus();
}

function showTeam(id) {
  const fresh = focus.kind !== 'team' || focus.id !== id;
  if (fresh) memoTab = teams.get(id)?.memo.trim() ? 'view' : 'edit';
  setFocus(teams.has(id) ? { kind: 'team', id } : { kind: 'none', id: null });
}

function showMeeting(id) {
  setFocus({ kind: 'meeting', id: id ?? meeting?.id ?? meetings[0]?.id ?? null });
}

function openMeetingDialog() {
  $('#mtTopic').value = '';
  const list = $('#mtPeople');
  list.replaceChildren(...[...emps.values()].map((emp) => {
    const label = el('label', 'check');
    const boxNode = Object.assign(el('input'), { type: 'checkbox', value: emp.id, checked: true });
    label.append(boxNode, el('span', '', `${emp.name}${emp.role ? ` · ${emp.role}` : ''}`), el('span', 'chipModel', modelLabel(emp)));
    return label;
  }));
  $('#mtHost').replaceChildren(new Option('첫 참석자 (기본)', ''), ...[...emps.values()].map((emp) => new Option(`${emp.name}${emp.role ? ` · ${emp.role}` : ''}`, emp.id)));
  $('#meetDlg').showModal();
  $('#mtTopic').focus();
}

const source = new EventSource('/events');
const on = (name, fn) => source.addEventListener(name, (ev) => fn(JSON.parse(ev.data)));
source.onopen = () => { $('#conn').textContent = '● 연결됨'; $('#conn').className = 'ok'; };
source.onerror = () => { $('#conn').textContent = '● 서버 연결 끊김'; $('#conn').className = 'bad'; };

let loadedBuild = null;

on('snapshot', (snap) => {
  // The page reloads itself when the app was updated, so an open tab never keeps running old code.
  if (loadedBuild !== null && snap.build !== loadedBuild) { location.reload(); return; }
  loadedBuild = snap.build;
  defaults = snap.defaults;
  common = snap.common ?? common;
  takeNotes(snap.notes);
  usage = snap.usage ?? usage;
  newsTalk = usableTalk(snap.talk);
  renderNews();
  renderUsage();
  $('#commonBtn').classList.toggle('set', Boolean(common.text));
  emps.clear();
  teams.clear();
  chars.clear();
  for (const team of snap.teams) teams.set(team.id, team);
  for (const emp of snap.emps) emps.set(emp.id, emp);
  for (const emp of emps.values()) chars.set(emp.id, newChar(emp, false));
  meeting = snap.meeting;
  meetings = snap.meetings ?? [];
  // Edits kept from before a reload apply only to the proposal they were made on.
  for (const [id, edit] of [...planEdits]) {
    const m = meetings.find((item) => item.id === id);
    if (!m || m.plan?.status === 'approved' || (m.plan?.key ?? null) !== edit.key) dropEdit(id);
  }
  if (focus.kind === 'meeting') showMeeting(meetingById(focus.id) ? focus.id : null);
  else if (focus.kind === 'team' && teams.has(focus.id)) showTeam(focus.id);
  else showEmp(focus.kind === 'emp' && emps.has(focus.id) ? focus.id : snap.emps[0]?.id ?? null);
});
/** Tokens used inside the office, by local day and employee. */
let usage = { days: {} };
/** 999, 9.5K, 707K, 1.07M */
const tokens = (n) => (n >= 999500 ? `${(n / 1e6).toFixed(2)}M` : n >= 9950 ? `${Math.round(n / 1e3)}K` : n >= 1000 ? `${(n / 1e3).toFixed(1)}K` : String(Math.round(n)));
const dayKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
/** The Monday that starts the current week, as a day key. */
function weekStart() {
  const date = new Date();
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return dayKey(date);
}
const USAGE_PARTS = ['in', 'out', 'cacheWrite', 'cacheRead', 'cost'];
/** Sums the rows of the days that pass `keep`, as one total or per employee. */
function usageSum(keep, perEmp = false) {
  const out = perEmp ? new Map() : { in: 0, out: 0, cacheWrite: 0, cacheRead: 0, cost: 0 };
  for (const [day, rows] of Object.entries(usage.days ?? {})) {
    if (!keep(day)) continue;
    for (const [id, row] of Object.entries(rows)) {
      const into = perEmp ? out.get(id) ?? out.set(id, { name: row.name, in: 0, out: 0, cacheWrite: 0, cacheRead: 0, cost: 0 }).get(id) : out;
      if (perEmp) into.name = emps.get(id)?.name ?? row.name;
      for (const part of USAGE_PARTS) into[part] += Number(row[part]) || 0;
    }
  }
  return out;
}
const usageTotal = (row) => row.in + row.out + row.cacheWrite + row.cacheRead;
/** Usage filled in from old conversation files has tokens but no cost. */
const money = (cost) => (cost > 0 ? `$${cost.toFixed(2)}` : '-');
const USAGE_FALLBACK = ['#7c9cff', '#f2a65a', '#6fcf97', '#e07a9b', '#b38bfa', '#5ec4d6'];
/** One section of horizontal bars. Each row is { label, value, note, color }. */
function usageBars(title, rows) {
  const box = el('div', 'usageSec');
  box.append(el('div', 'usageTitle', title));
  if (!rows.length) box.append(el('div', 'usageNone', '아직 기록이 없습니다.'));
  const top = Math.max(1, ...rows.map((row) => row.value));
  for (const row of rows) {
    const line = el('div', 'usageRow');
    const track = el('div', 'usageTrack');
    const bar = el('div', 'usageBar');
    bar.style.width = `${row.value ? Math.max(1.5, (row.value / top) * 100) : 0}%`;
    bar.style.background = row.color;
    track.append(bar);
    const label = el('span', 'usageLabel', row.label);
    label.title = row.label;
    line.append(label, track, el('span', 'usageNum', tokens(row.value)), el('span', 'usageNote', row.note));
    box.append(line);
  }
  return box;
}
function renderUsage() {
  const now = new Date();
  const today = dayKey(now);
  const monday = weekStart();
  const inWeek = (day) => day >= monday && day <= today;
  const todaySum = usageSum((day) => day === today);
  const weekSum = usageSum(inWeek);
  $('#usageBtn').textContent = `⚡ 오늘 ${tokens(usageTotal(todaySum))} · 주 ${tokens(usageTotal(weekSum))}`;
  if (!$('#usageDlg').open) return;
  const stat = (name, sum) => {
    const box = el('div', 'usageStat');
    box.append(el('span', 'usageStatName', name), el('b', '', tokens(usageTotal(sum))), el('span', 'usageStatCost', money(sum.cost)));
    return box;
  };
  const stats = el('div', 'usageStats');
  stats.append(stat('오늘', todaySum), stat('이번 주', weekSum));
  const todayBy = usageSum((day) => day === today, true);
  // Someone who was let go is left out of the list; what they used stays in the totals and the daily bars,
  // because it was really spent. The small-talk run is not an employee but is a cost of its own, so it stays.
  const byId = [...usageSum(inWeek, true).entries()];
  const here = byId.filter(([id]) => emps.has(id) || id === 'smalltalk');
  const gone = byId.length - here.length;
  const people = here.sort((a, b) => usageTotal(b[1]) - usageTotal(a[1])).map(([id, row], i) => {
    const emp = emps.get(id);
    const mine = todayBy.get(id);
    return { label: row.name, value: usageTotal(row), note: `오늘 ${tokens(mine ? usageTotal(mine) : 0)} · ${money(row.cost)}`, color: emp ? scene.SHIRT[emp.look.shirt % scene.SHIRT.length] : USAGE_FALLBACK[i % USAGE_FALLBACK.length] };
  });
  const days = [];
  for (let back = 6; back >= 0; back -= 1) {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
    const sum = usageSum((key) => key === dayKey(date));
    days.push({ label: `${date.getMonth() + 1}/${date.getDate()} (${'일월화수목금토'[date.getDay()]})`, value: usageTotal(sum), note: money(sum.cost), color: back ? '#6b6880' : 'var(--accent)' });
  }
  const left = gone ? [el('p', 'hint', `해고한 직원 ${gone}명이 쓴 양은 목록에서 빼고 합계와 일별에만 넣었습니다.`)] : [];
  $('#usageBody').replaceChildren(stats, usageBars('직원별 · 이번 주', people), ...left, usageBars('일별 · 최근 7일', days));
}
$('#usageBtn').addEventListener('click', () => { $('#usageDlg').showModal(); renderUsage(); });
$('#usageClose').addEventListener('click', () => $('#usageDlg').close());
on('talk', (next) => { newsTalk = usableTalk(next); renderNews(); });
on('usage', (next) => { usage = next; renderUsage(); });
// The day and the week roll over without any event.
setInterval(renderUsage, 60000);
on('common', (next) => {
  common = next;
  $('#commonBtn').classList.toggle('set', Boolean(common.text));
  if ($('#commonDlg').open) renderCommonDlg();
});
on('hired', (emp) => {
  emps.set(emp.id, emp);
  chars.set(emp.id, newChar(emp, true));
  sound.play('hire');
  showEmp(emp.id);
});
on('emote', ({ id, kind }) => {
  const c = chars.get(id);
  if (!c) return;
  c.emote = { kind, until: Date.now() + EMOTE_MS };
  sound.play('emote');
});
on('permit', () => sound.play('permit'));
on('question', () => sound.play('permit'));
on('meeting', ({ current, ended }) => {
  if (current && !meeting) { sound.play('meeting'); addFeed(null, 'meeting', `🗣️ 회의 시작: ${shortText(current.topic, 40)}`); }
  meeting = current;
  // A continued meeting leaves the history while it runs and returns with its new minutes.
  if (current) meetings = meetings.filter((m) => m.id !== current.id);
  if (ended) {
    addFeed(null, 'meeting', `🗣️ 회의 끝: ${shortText(ended.topic, 40)}`);
    meetings = trimMeetings([ended, ...meetings.filter((m) => m.id !== ended.id)]);
    boardUntil = Date.now() + 60000;
    sound.play('done');
  }
  renderRoster();
  renderPanel();
});
on('plan', ({ id, plan }) => {
  const m = meetings.find((item) => item.id === id);
  if (!m) return;
  m.plan = plan;
  // Edits made to a proposal that has since been approved or dropped somewhere else no longer apply.
  if (planEdits.has(id) && planEdits.get(id).key !== (plan?.key ?? null)) dropEdit(id);
  renderTodo();
  renderMeetingPanel();
});
on('emp', (next) => {
  const emp = emps.get(next.id);
  if (!emp) return;
  Object.assign(emp, next);
  const c = chars.get(next.id);
  if (next.activity.kind !== 'collab') c.ask = '';
  c.lastSeen = Math.max(c.lastSeen ?? 0, next.lastEventAt ?? 0);
  renderRoster();
  renderPanel();
});
on('team', (team) => {
  teams.set(team.id, team);
  renderRoster();
  renderPanel();
});
on('teamGone', ({ id }) => {
  teams.delete(id);
  if (focus.kind === 'team' && focus.id === id) showEmp(null);
  else renderRoster();
});
on('log', ({ id, entry }) => {
  const emp = emps.get(id);
  if (!emp) return;
  emp.log.push(entry);
  feedLog(id, entry);
  const dropped = emp.log.length > LOG_LIMIT ? emp.log.shift() : null;
  if (dropped && focus.kind === 'emp' && id === focus.id) $('#log').firstElementChild?.remove();
  const c = chars.get(id);
  c.lastSeen = Date.now();
  if (entry.kind === 'say' || entry.kind === 'asideReply') c.say = { text: plainSpeech(entry.text), until: Date.now() + SAY_MS };
  if (entry.kind === 'ask') c.ask = plainSpeech(entry.text);
  if (entry.kind === 'reveal') {
    c.reveal = { text: entry.from, until: Date.now() + REVEAL_MS };
    sound.play('reveal');
  }
  if (focus.kind !== 'emp' || id !== focus.id) return;
  const box = $('#log');
  const pinned = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  box.append(logNode(entry, emp));
  // A draft still open stays the last line.
  if (replyDrafts.has(id)) box.append(draftRow);
  if (pinned) box.scrollTop = box.scrollHeight;
});
on('draft', ({ id, text }) => {
  if (text) replyDrafts.set(id, text); else replyDrafts.delete(id);
  if (focus.kind !== 'emp' || id !== focus.id) return;
  const box = $('#log');
  const pinned = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  if (text) box.append(draftNode(text)); else draftRow.remove();
  if (pinned) box.scrollTop = box.scrollHeight;
});
on('cards', ({ id, cards }) => {
  const emp = emps.get(id);
  if (!emp) return;
  emp.cards = cards;
  renderTodo();
  renderPlan();
  if (focus.kind !== 'emp' || id !== focus.id) return;
  for (const node of document.querySelectorAll('#log .entry.card')) node.replaceWith(cardNode(emp, node.dataset.card));
});
on('done', ({ id, isError, from }) => {
  const c = chars.get(id);
  if (!c) return;
  // The job's card has already arrived, so its file count is known.
  const card = emps.get(id).cards?.at(-1);
  const files = card ? card.files.length + card.more : 0;
  addFeed(id, 'done', `${isError ? '❌ 오류로 끝남' : '✅ 완료'}${files ? ` · 파일 ${files}개` : ''}`);
  // Only work the user asked for is celebrated; a meeting turn or a colleague's question is just part of the flow.
  if (from !== '나') { if (isError) sound.play('error'); return; }
  if (!isError) c.cheer = 1;
  sound.play(isError ? 'error' : 'done');
  if (focus.kind !== 'emp' || id !== focus.id) unread.add(id);
  renderRoster();
});
on('gone', ({ id }) => {
  const emp = emps.get(id);
  if (!emp) return;
  leaving.push({ c: chars.get(id), look: emp.look, name: emp.name, alpha: 1 });
  emps.delete(id);
  chars.delete(id);
  if (focus.kind === 'emp' && focus.id === id) showEmp(null);
  else { renderRoster(); renderPanel(); }
  drafts.delete(id);
});

/**
 * Sends what is typed in `input` and clears it only once the server has accepted it. A failed send leaves
 * the text where it is; a second Enter while one is on its way is ignored so nothing is sent twice.
 */
async function sendTyped(input, send, to = '') {
  const text = input.value.trim();
  // `to` is who the text goes to when one box serves several (the instruction box serves every employee):
  // a send still on its way to one of them must not swallow an Enter meant for another.
  const busy = sending.get(input) ?? sending.set(input, new Set()).get(input);
  if (!text || busy.has(to)) return null;
  busy.add(to);
  try {
    const out = await send(text);
    if (out && input.value.trim() === text) input.value = '';
    return out;
  } finally {
    busy.delete(to);
  }
}
const sending = new WeakMap();

/** If the user moved to another employee while a send was on its way, the sent text is still that employee's draft: drop it. */
async function sentTo(id, text, request) {
  const out = await request;
  if (out && drafts.get(id)?.trim() === text) drafts.delete(id);
  return out;
}

/** Images waiting to go with the next instruction: employee id → [file name]. Already kept by the server. */
const attached = new Map();
/** Other files waiting to go with the next instruction: employee id → [{ file, size }], `file` being "<id>/<name>". */
const attachedFiles = new Map();
const FILE_MAX = 5;
const FILE_BYTES = 10 * 1024 * 1024;
const FILE_ICON = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M11.5 2.5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7z"/><path d="M11.5 2.5V7H16"/></svg>';
const sizeText = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`);
/** A file shown by name: in the box under the instruction (with a remove button) or in the conversation. */
function fileChip(file, size, onDrop) {
  const chip = el('span', 'fileChip');
  chip.insertAdjacentHTML('afterbegin', FILE_ICON);
  const name = file.slice(file.indexOf('/') + 1);
  chip.append(el('span', 'fileName', name));
  chip.title = name;
  if (size) chip.append(el('span', 'fileSize', sizeText(size)));
  if (onDrop) {
    const drop = el('button', 'attachDrop', '×');
    drop.type = 'button';
    drop.title = '첨부 빼기';
    drop.addEventListener('click', onDrop);
    chip.append(drop);
  }
  return chip;
}
const ATTACH_MAX = 4;
const ATTACH_BYTES = 5 * 1024 * 1024;
let attachBusy = 0;
function renderAttached() {
  const box = $('#cmdFiles');
  const files = focus.kind === 'emp' ? attached.get(focus.id) ?? [] : [];
  const docs = focus.kind === 'emp' ? attachedFiles.get(focus.id) ?? [] : [];
  box.hidden = !files.length && !docs.length && !attachBusy;
  box.replaceChildren(...docs.map((doc) => fileChip(doc.file, doc.size, () => {
    attachedFiles.set(focus.id, (attachedFiles.get(focus.id) ?? []).filter((one) => one !== doc));
    renderAttached();
  })), ...files.map((name) => {
    const item = el('span', 'attachItem');
    const drop = el('button', 'attachDrop', '×');
    drop.type = 'button';
    drop.title = '첨부 빼기';
    drop.addEventListener('click', () => { attached.set(focus.id, (attached.get(focus.id) ?? []).filter((one) => one !== name)); renderAttached(); });
    item.append(thumb(name), drop);
    return item;
  }), ...(attachBusy ? [el('span', 'attachWait', '올리는 중…')] : []));
}
/** Sends picked, pasted or dropped images to the server and lines them up for the employee in view. */
async function attachFiles(list) {
  if (focus.kind !== 'emp') return;
  const { id } = focus;
  for (const file of list) {
    if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type)) { toast('png, jpg, gif, webp 이미지만 보낼 수 있습니다.'); continue; }
    if (file.size > ATTACH_BYTES) { toast(`"${file.name}"은 5MB를 넘어 첨부하지 못했습니다.`); continue; }
    if ((attached.get(id) ?? []).length + attachBusy >= ATTACH_MAX) { toast(`이미지는 한 번에 ${ATTACH_MAX}장까지 보낼 수 있습니다.`); break; }
    attachBusy += 1;
    renderAttached();
    const data = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
      reader.onerror = () => resolve('');
      reader.readAsDataURL(file);
    });
    const out = data ? await api('upload', { data }) : null;
    attachBusy -= 1;
    if (out?.file) attached.set(id, [...(attached.get(id) ?? []), out.file]);
    renderAttached();
  }
}
/** Sends picked or dropped non-image files to the server and lines them up for the employee in view. */
async function attachDocs(list) {
  if (focus.kind !== 'emp') return;
  const { id } = focus;
  for (const file of list) {
    if (file.size > FILE_BYTES) { toast(`"${file.name}"은 10MB를 넘어 첨부하지 못했습니다.`); continue; }
    if ((attachedFiles.get(id) ?? []).length >= FILE_MAX) { toast(`파일은 한 번에 ${FILE_MAX}개까지 보낼 수 있습니다.`); break; }
    attachBusy += 1;
    renderAttached();
    const data = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
      reader.onerror = () => resolve('');
      reader.readAsDataURL(file);
    });
    const out = data ? await api('uploadFile', { data, name: file.name }) : null;
    attachBusy -= 1;
    if (out?.file) attachedFiles.set(id, [...(attachedFiles.get(id) ?? []), { file: out.file, size: out.size }]);
    renderAttached();
  }
}
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
/** Pictures go as images the employee sees; everything else as files it opens. */
function attachAny(list) {
  attachFiles(list.filter((file) => IMAGE_TYPES.includes(file.type)));
  attachDocs(list.filter((file) => !IMAGE_TYPES.includes(file.type)));
}
$('#attachBtn').addEventListener('click', () => $('#attachInput').click());
$('#attachInput').addEventListener('change', (ev) => { attachFiles([...ev.target.files]); ev.target.value = ''; });
$('#fileBtn').addEventListener('click', () => $('#fileInput').click());
$('#fileInput').addEventListener('change', (ev) => { attachDocs([...ev.target.files]); ev.target.value = ''; });
$('#cmdText').addEventListener('paste', (ev) => {
  const files = [...(ev.clipboardData?.files ?? [])].filter((file) => file.type.startsWith('image/'));
  if (!files.length) return;
  ev.preventDefault();
  attachFiles(files);
});
for (const name of ['dragover', 'drop']) {
  $('#detail').addEventListener(name, (ev) => {
    if (![...(ev.dataTransfer?.types ?? [])].includes('Files')) return;
    ev.preventDefault();
    if (name === 'drop') attachAny([...ev.dataTransfer.files]);
  });
}
$('#imgDlg').addEventListener('click', () => $('#imgDlg').close());

/**
 * Speaking an instruction: the browser's own speech recognition writes what is heard into the instruction box,
 * after whatever was already typed. Nothing is sent until Enter, so a misheard word can be fixed first.
 * `mic` is the listening session; results from one that was stopped or left behind are ignored.
 */
const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
function stopMic() {
  if (!mic) return;
  const { rec } = mic;
  mic = null;
  $('#micBtn').classList.remove('on');
  try { rec.abort(); } catch { /* it had already ended */ }
}
function startMic() {
  if (focus.kind !== 'emp') return;
  const input = $('#cmdText');
  const rec = new Recognition();
  const session = { rec, id: focus.id, base: input.value && !/\s$/.test(input.value) ? `${input.value} ` : input.value };
  rec.lang = 'ko-KR';
  rec.continuous = true;
  rec.interimResults = true;
  rec.onresult = (ev) => {
    if (mic !== session) return;
    input.value = session.base + [...ev.results].map((result) => result[0].transcript).join('');
    input.scrollTop = input.scrollHeight;
  };
  rec.onerror = (ev) => {
    if (mic !== session) return;
    if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') toast('마이크를 쓸 수 없습니다. 브라우저의 마이크 권한을 허용해 주세요.');
    else if (ev.error === 'audio-capture') toast('마이크를 찾지 못했습니다.');
    else if (ev.error === 'network') toast('음성 인식 서비스에 연결하지 못했습니다.');
  };
  rec.onend = () => { if (mic === session) stopMic(); };
  mic = session;
  $('#micBtn').classList.add('on');
  try { rec.start(); } catch { stopMic(); toast('음성 인식을 시작하지 못했습니다.'); }
}
if (Recognition) {
  $('#micBtn').hidden = false;
  $('#micBtn').addEventListener('click', () => {
    if (mic) { stopMic(); $('#cmdText').focus(); } else startMic();
  });
  // Sending what was heard ends the listening, so late results cannot refill the emptied box.
  $('#cmd').addEventListener('submit', stopMic, true);
  $('#askNowBtn').addEventListener('click', stopMic, true);
}

let imageSending = false;
$('#cmd').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (focus.kind !== 'emp' || attachBusy) return;
  const { id } = focus;
  const images = attached.get(id) ?? [];
  const docs = attachedFiles.get(id) ?? [];
  const files = docs.map((doc) => doc.file);
  const input = $('#cmdText');
  let out;
  if (!input.value.trim() && (images.length || files.length)) {
    // Attachments alone are an instruction too.
    if (imageSending) return;
    imageSending = true;
    out = await api('command', { id, text: '', images, files });
    imageSending = false;
  } else {
    out = await sendTyped(input, (text) => sentTo(id, text, api('command', { id, text, images, files })), id);
  }
  if (out && (images.length || files.length)) {
    attached.set(id, (attached.get(id) ?? []).filter((name) => !images.includes(name)));
    attachedFiles.set(id, (attachedFiles.get(id) ?? []).filter((doc) => !docs.includes(doc)));
    renderAttached();
  }
});
$('#askNowBtn').addEventListener('click', () => {
  const input = $('#cmdText');
  if (!input.value.trim() || focus.kind !== 'emp') { input.focus(); return; }
  const { id } = focus;
  sendTyped(input, (text) => sentTo(id, text, api('askNow', { id, text })), id);
});
$('#cmdText').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
    ev.preventDefault();
    $('#cmd').requestSubmit();
  }
});
$('#stopBtn').addEventListener('click', () => api('stop', { id: focus.id }));
$('#compactBtn').addEventListener('click', () => {
  const emp = selectedEmp();
  if (!emp || !confirm(`${emp.name}의 지금까지 대화를 요약으로 바꿉니다. 하던 일의 맥락은 요약으로 남고, 이후 매 턴 읽는 양이 줄어듭니다. 압축할까요?`)) return;
  api('compact', { id: emp.id });
});
$('#resetBtn').addEventListener('click', () => {
  const emp = selectedEmp();
  if (!emp || !confirm(`${emp.name}은(는) 이전 대화를 잊습니다. 화면의 대화 기록과 결과 카드는 남습니다. 공통 지침과 팀 메모는 다시 받습니다. 새 대화를 시작할까요?`)) return;
  api('resetChat', { id: emp.id });
});
$('#editBtn').addEventListener('click', () => {
  const emp = selectedEmp();
  if (!emp) return;
  // The same choices as at hire; a change already waiting is what the form shows.
  const now = emp.pendingEdit ?? emp;
  // Copies the groups too; the choices are the page's own fixed markup.
  $('#eModel').innerHTML = $('#hModel').innerHTML;
  $('#eEffort').innerHTML = $('#hEffort').innerHTML;
  $('#eMode').replaceChildren(...[...$('#hMode').options].map((o) => new Option(o.text, o.value)));
  $('#eName').textContent = emp.name;
  $('#eRole').value = now.role ?? '';
  $('#eModel').value = now.model ?? '';
  $('#eEffort').value = now.effort ?? '';
  $('#eMode').value = now.mode;
  $('#eNote').textContent = emp.status === 'working'
    ? `지금 하는 일은 끊지 않습니다. 저장하면 그 일이 끝난 뒤에 적용됩니다.${emp.pendingEdit ? ' 이미 예약한 변경이 있습니다. 원래 값으로 되돌려 저장하면 예약이 취소됩니다.' : ''}`
    : '저장하면 바로 적용됩니다. 이전 대화는 그대로 이어집니다.';
  $('#editDlg').dataset.id = emp.id;
  $('#editDlg').showModal();
});
$('#eCancel').addEventListener('click', () => $('#editDlg').close());
$('#editForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const out = await api('update', { id: $('#editDlg').dataset.id, role: $('#eRole').value, model: $('#eModel').value, effort: $('#eEffort').value, mode: $('#eMode').value });
  if (out) $('#editDlg').close();
});
$('#fireBtn').addEventListener('click', () => {
  const emp = selectedEmp();
  if (!emp) return;
  $('#fireName').textContent = emp.name;
  $('#fireDlg').showModal();
});
$('#fireYes').addEventListener('click', () => { api('fire', { id: focus.id }); $('#fireDlg').close(); });
$('#fireNo').addEventListener('click', () => $('#fireDlg').close());

$('#tMemoTabs').addEventListener('click', (ev) => {
  const tab = ev.target.dataset?.tab;
  if (!tab) return;
  memoTab = tab;
  renderMemoTab();
  if (tab === 'edit') $('#tMemo').focus();
});

function renderCommonDlg() {
  const tab = $('#commonDlg').dataset.tab ?? 'edit';
  for (const btn of $('#commonTabs').children) btn.classList.toggle('on', btn.dataset.tab === tab);
  const text = $('#commonText').value;
  $('#commonText').hidden = tab !== 'edit';
  $('#commonView').hidden = tab !== 'view';
  if (tab === 'view') $('#commonView').replaceChildren(...(text.trim() ? richText(text) : [el('div', 'todoEmpty', '내용이 없습니다. 저장하면 공통 지침이 없어집니다.')]));
  const length = text.trim().length;
  const stale = Number($('#commonDlg').dataset.rev) !== common.rev;
  $('#commonState').className = length > COMMON_LIMIT || stale ? 'over' : '';
  $('#commonState').textContent = stale ? '이 창을 연 뒤에 다른 곳에서 공통 지침이 바뀌었습니다. 입력한 내용을 복사해 두고 창을 다시 열어 주세요.'
    : `${length.toLocaleString('ko-KR')} / ${COMMON_LIMIT.toLocaleString('ko-KR')}자${length > COMMON_LIMIT ? ' · 너무 깁니다' : ''}`;
}
$('#commonBtn').addEventListener('click', () => {
  $('#commonText').value = common.text;
  Object.assign($('#commonDlg').dataset, { rev: common.rev, tab: 'edit' });
  renderCommonDlg();
  $('#commonDlg').showModal();
});
$('#commonTabs').addEventListener('click', (ev) => {
  if (!ev.target.dataset?.tab) return;
  $('#commonDlg').dataset.tab = ev.target.dataset.tab;
  renderCommonDlg();
});
$('#commonText').addEventListener('input', renderCommonDlg);
$('#commonCancel').addEventListener('click', () => $('#commonDlg').close());
$('#commonForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  // On any failure the dialog stays open with the text as typed.
  const out = await api('commonSave', { text: $('#commonText').value, base: Number($('#commonDlg').dataset.rev) });
  if (out) $('#commonDlg').close();
});

/**
 * The notepad: one free text, saved about a second after typing stops and kept on the server. `notesBase` is
 * the save this screen last had; a save from another tab while this one has unsaved typing stops saving here
 * until the notepad is opened again, so neither text is lost silently.
 */
let notesBase = 0;
let notesSaved = '';
let notesTimer = null;
let notesStale = false;
let notesLatest = { text: '', rev: 0 };
const clock = (t) => new Date(t).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
function showNotesState(text, over = false) {
  $('#notesState').textContent = text;
  $('#notesState').className = over ? 'over' : '';
}
function takeNotes(next) {
  if (!next) return;
  notesLatest = next;
  if (next.rev === notesBase) return;
  const typing = notesTimer || $('#notesText').value !== notesSaved;
  if (typing && next.text !== $('#notesText').value) {
    notesStale = true;
    showNotesState('다른 곳에서 메모장이 바뀌었습니다. 입력한 내용을 복사해 두고 메모장을 다시 열어 주세요.', true);
    return;
  }
  notesBase = next.rev;
  notesSaved = next.text;
  $('#notesText').value = next.text;
  showNotesState(next.rev ? `마지막 저장 ${clock(next.rev)}` : '');
}
async function saveNotes() {
  clearTimeout(notesTimer);
  notesTimer = null;
  const text = $('#notesText').value;
  if (notesStale || text === notesSaved) return;
  showNotesState('저장 중…');
  const out = await api('notesSave', { text, base: notesBase });
  if (!out) { notesStale = true; showNotesState('저장하지 못했습니다. 입력한 내용을 복사해 두고 메모장을 다시 열어 주세요.', true); return; }
  notesBase = out.rev;
  notesSaved = text;
  if (!notesTimer) showNotesState(`마지막 저장 ${clock(out.rev)}`);
}
$('#notesText').addEventListener('input', () => {
  if (notesStale) return;
  clearTimeout(notesTimer);
  notesTimer = setTimeout(saveNotes, 1000);
  showNotesState('입력 중…');
});
function closeNotes() {
  saveNotes();
  $('#notesDlg').close();
  $('#notesBtn').classList.remove('on');
}
$('#notesBtn').addEventListener('click', () => {
  if ($('#notesDlg').open) { closeNotes(); return; }
  // Reopening after a clash starts again from what the server has now.
  if (notesStale) {
    notesStale = false;
    notesBase = notesLatest.rev;
    notesSaved = notesLatest.text;
    $('#notesText').value = notesLatest.text;
    showNotesState(notesLatest.rev ? `마지막 저장 ${clock(notesLatest.rev)}` : '');
  }
  $('#notesDlg').show();
  $('#notesBtn').classList.add('on');
  $('#notesText').focus();
});
$('#notesClose').addEventListener('click', closeNotes);
on('notes', takeNotes);

/**
 * Where the notepad sits and how big it is. It is dragged by its title and resized from its corner, and the
 * box is kept in this browser (not on the server), so it comes back the same after a reload.
 */
const NOTES_BOX_KEY = 'office.notesBox';
let notesBox = stored(NOTES_BOX_KEY, null);
if (!notesBox || !['left', 'top', 'width', 'height'].every((k) => Number.isFinite(notesBox[k]))) notesBox = null;
function keepNotesBox() {
  const dlg = $('#notesDlg');
  if (!dlg.open) return;
  const r = dlg.getBoundingClientRect();
  notesBox = { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  remember(NOTES_BOX_KEY, notesBox);
}
/** Puts the notepad at `box`, pulled back inside the window so its title can always be reached. */
function placeNotes(box) {
  const dlg = $('#notesDlg');
  if (!box || !dlg.open) return;
  const width = Math.min(box.width, innerWidth);
  const height = Math.min(box.height, innerHeight);
  dlg.style.width = `${width}px`;
  dlg.style.height = `${height}px`;
  dlg.style.left = `${Math.max(0, Math.min(box.left, innerWidth - width))}px`;
  dlg.style.top = `${Math.max(0, Math.min(box.top, innerHeight - height))}px`;
}
$('#notesBtn').addEventListener('click', () => placeNotes(notesBox));
addEventListener('resize', () => placeNotes(notesBox));
new ResizeObserver(keepNotesBox).observe($('#notesDlg'));
{
  const grip = $('#notesDlg h2');
  let from = null;
  grip.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    const r = $('#notesDlg').getBoundingClientRect();
    from = { x: ev.clientX - r.left, y: ev.clientY - r.top, width: r.width, height: r.height };
    grip.setPointerCapture(ev.pointerId);
    ev.preventDefault();
  });
  grip.addEventListener('pointermove', (ev) => {
    if (from) placeNotes({ left: ev.clientX - from.x, top: ev.clientY - from.y, width: from.width, height: from.height });
  });
  const drop = () => { if (from) { from = null; keepNotesBox(); } };
  grip.addEventListener('pointerup', drop);
  grip.addEventListener('pointercancel', drop);
}

$('#tMemo').addEventListener('input', () => {
  memoDirty = true;
  $('#tMemoState').textContent = '저장하지 않은 변경이 있습니다.';
});
$('#tSave').addEventListener('click', async () => {
  const team = selectedTeam();
  if (!team) return;
  const out = await api('teamMemo', { id: team.id, memo: $('#tMemo').value, base: memoBase });
  if (!out) {
    $('#tMemoState').textContent = '저장하지 못했습니다. 입력한 내용은 그대로 두었습니다.';
    return;
  }
  memoDirty = false;
  renderTeamPanel();
  showTeamNote('저장했습니다. 다음 지시부터 팀원에게 전달됩니다.');
});
$('#tDelete').addEventListener('click', () => api('teamDelete', { id: focus.id }));
$('#tCmd').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const team = selectedTeam();
  if (!team) return;
  const out = await sendTyped($('#tCmdText'), (text) => api('teamCommand', { id: team.id, text }));
  if (out) showTeamNote(`팀원 ${out.count}명에게 지시했습니다.`);
});
$('#tCmdText').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
    ev.preventDefault();
    $('#tCmd').requestSubmit();
  }
});

$('#todoBtn').addEventListener('click', (ev) => {
  ev.stopPropagation();
  $('#todoList').hidden = !$('#todoList').hidden;
});
$('#todoList').addEventListener('click', (ev) => ev.stopPropagation());
document.addEventListener('click', () => { $('#todoList').hidden = true; });
$('#diffClose').addEventListener('click', () => $('#diffDlg').close());

const answerPermit = (allow, always = false) => api('permit', { id: focus.id, key: $('#permitBox').dataset.key, allow, always });
$('#permitAllow').addEventListener('click', () => answerPermit(true));
$('#permitAlways').addEventListener('click', () => answerPermit(true, true));
$('#permitDeny').addEventListener('click', () => answerPermit(false));

$('#meetBtn').addEventListener('click', () => (meeting || meetings.length ? showMeeting(meeting?.id) : openMeetingDialog()));
$('#mNew').addEventListener('click', openMeetingDialog);
$('#mStop').addEventListener('click', () => api('meetingStop'));
$('#mHistory').addEventListener('change', (ev) => showMeeting(ev.target.value));
$('#mSay').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const m = meetingById(focus.id);
  if (!m) return;
  await sendTyped($('#mSayText'), (text) => (m === meeting ? api('meetingSay', { text }) : api('meetingContinue', { id: m.id, text, rounds: 1 })));
});
$('#mSayText').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
    ev.preventDefault();
    $('#mSay').requestSubmit();
  }
});
$('#mtCancel').addEventListener('click', () => $('#meetDlg').close());
$('#redoCancel').addEventListener('click', () => $('#redoDlg').close());
$('#redoForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const { meeting: id, item } = $('#redoDlg').dataset;
  // On any failure the dialog stays open with the text as typed.
  const out = await sendTyped($('#redoText'), (text) => api('taskRedo', { id, item, text }));
  if (out) $('#redoDlg').close();
});
$('#meetForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const ids = [...document.querySelectorAll('#mtPeople input:checked')].map((node) => node.value);
  const out = await api('meetingStart', { ids, topic: $('#mtTopic').value, rounds: Number($('#mtRounds').value), research: $('#mtResearch').checked, host: $('#mtHost').value });
  if (!out) return;
  $('#meetDlg').close();
  showMeeting(out.id);
});

const soundButton = $('#soundBtn');
const showSoundState = () => {
  soundButton.textContent = sound.isOn() ? '🔊' : '🔇';
  soundButton.title = sound.isOn() ? '소리 끄기' : '소리 켜기';
};
soundButton.addEventListener('click', () => { sound.toggle(); showSoundState(); });
showSoundState();

/** The elapsed-time readout in the side panel ticks once a second while the employee works. */
setInterval(() => { if (selectedEmp()?.status === 'working') renderEmpPanel(); }, 1000);

/** Keeps the hire form consistent with the chosen team: a team fixes the folder. */
function syncHireForm() {
  const choice = $('#hTeam').value;
  const team = teams.get(choice);
  $('#hTeamNameWrap').hidden = choice !== NEW_TEAM;
  $('#hTeamName').required = choice === NEW_TEAM;
  $('#hCwdLabel').textContent = choice === NEW_TEAM ? '팀 프로젝트 폴더' : '작업 폴더';
  if (team) $('#hCwd').value = team.cwd;
  $('#hCwd').readOnly = Boolean(team);
  $('#hPick').disabled = Boolean(team);
  const editors = team ? membersOf(team.id).filter((m) => m.mode !== 'readonly') : [];
  const warn = editors.length > 0 && $('#hMode').value !== 'readonly';
  $('#hWarn').hidden = !warn;
  if (warn) $('#hWarn').textContent = `${editors.map((m) => m.name).join(', ')}이(가) 이미 이 폴더의 파일을 수정할 수 있습니다. 두 명이 같은 파일을 동시에 고치면 서로 덮어쓸 수 있으니, QA나 리뷰 담당은 "읽기 전용"을 권합니다.`;
}

function openHire() {
  $('#hName').value = '';
  $('#hRole').value = '';
  $('#hTeamName').value = '';
  $('#hCwd').value = defaults.cwd ?? '';
  const select = $('#hTeam');
  select.replaceChildren(
    new Option('팀 없음 (개인)', ''),
    ...[...teams.values()].map((t) => new Option(`${teamTitle(t)}에 합류`, t.id)),
    new Option('+ 새 팀 만들기', NEW_TEAM),
  );
  select.value = focus.kind === 'team' ? focus.id : selectedEmp()?.teamId ?? '';
  syncHireForm();
  $('#hireDlg').showModal();
  $('#hName').focus();
}
$('#hTeam').addEventListener('change', syncHireForm);
$('#hMode').addEventListener('change', syncHireForm);
$('#hireBtn').addEventListener('click', openHire);
$('#emptyHire').addEventListener('click', openHire);
$('#hCancel').addEventListener('click', () => $('#hireDlg').close());
$('#hPick').addEventListener('click', async () => {
  const button = $('#hPick');
  button.disabled = true;
  button.textContent = '선택 창 열림…';
  const out = await api('pickFolder');
  button.disabled = Boolean(teams.get($('#hTeam').value));
  button.textContent = '찾기';
  if (out?.path) $('#hCwd').value = out.path;
});
$('#hireForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const choice = $('#hTeam').value;
  const out = await api('hire', {
    name: $('#hName').value, role: $('#hRole').value, cwd: $('#hCwd').value, model: $('#hModel').value, effort: $('#hEffort').value, mode: $('#hMode').value,
    teamId: teams.has(choice) ? choice : '', teamName: choice === NEW_TEAM ? $('#hTeamName').value : '',
  });
  if (!out) return;
  defaults.cwd = $('#hCwd').value;
  $('#hireDlg').close();
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !document.querySelector('dialog[open]') && !memoDirty) showEmp(null);
});

requestAnimationFrame(frame);
