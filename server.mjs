import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync, existsSync, statSync, mkdirSync, rmSync, renameSync, copyFileSync, realpathSync, openSync, readSync, closeSync, cpSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import { join, dirname, basename, relative, isAbsolute, sep, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, tmpdir } from 'node:os';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(ROOT, 'public');
const DATA = join(ROOT, 'data');
const STORE = join(DATA, 'office.json');
const LOGS = join(DATA, 'logs.json');
const PORT = Number(process.env.OFFICE_PORT) || 4317;
const ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const MAX_DESKS = 8;
const LOG_LIMIT = 300;
const MEETINGS = join(DATA, 'meetings.json');
/** Instructions in progress or waiting, kept only so a restart can say what it cut off. */
const PENDING = join(DATA, 'pending.json');
/** Result cards: what each finished job did, kept per employee so they survive a restart. */
const CARDS = join(DATA, 'cards.json');
/** Whole texts of conversation entries too long for the log, so "show all" has something to show. */
const FULL = join(DATA, 'fulltext.json');
const LOG_TEXT = 6000;
const FULL_ONE = 300000;
const FULL_BUDGET = 2000000;
const TURN_TEXT = 3000;
/**
 * One guideline for every employee, set by the user. `rev` names the save (the time it was made, 0 for
 * "never saved"), so each employee can tell whether theirs is current. A time never repeats, even when a
 * damaged file is set aside and the guideline is written again from nothing.
 */
const COMMON = join(DATA, 'common.json');
/** The user's own notepad: one free text and `rev`, the time of its last save, so two open tabs cannot overwrite each other. */
const NOTES = join(DATA, 'notes.json');
/** Tokens used inside the office: day (local date) → employee id → { name, in, out, cacheRead, cacheWrite, cost }. */
const USAGE = join(DATA, 'usage.json');
const USAGE_DAYS = 120;
/** Images the user sent to an employee. A conversation entry only names the files (`images`). */
const UPLOADS = join(DATA, 'uploads');
const UPLOAD_BYTES = 5 * 1024 * 1024;
const UPLOAD_MAX = 4;
const UPLOAD_NAME = /^[a-f0-9]{16}\.(png|jpg|gif|webp)$/;
/**
 * Other files the user sent: `uploads/files/<16 hex>/<original name>`, so the employee sees the real name and
 * extension. The employee is given the path and opens the file itself; the folder is added to every
 * employee's readable directories.
 */
const FILES = join(UPLOADS, 'files');
const FILE_BYTES = 10 * 1024 * 1024;
const FILE_MAX = 5;
const FILE_REF = /^[a-f0-9]{16}\/[^\\/:*?"<>|\x00-\x1f]{1,120}$/;
/** A file name made safe to keep: no folders, no characters Windows refuses, at most 120 characters. */
const safeFileName = (name) => String(name ?? '').split(/[\\/]/).pop().replace(/[:*?"<>|\x00-\x1f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120) || 'file';
/** Extension → media type, and how a file of that kind starts. */
const UPLOAD_KINDS = {
  png: ['image/png', (b) => b.readUInt32BE(0) === 0x89504e47],
  jpg: ['image/jpeg', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  gif: ['image/gif', (b) => b.toString('latin1', 0, 4) === 'GIF8'],
  webp: ['image/webp', (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'],
};
/** The day's small talk, made once a day from the news: { day, tries, issues: [{ title, source, published, security, sensitive, flagged, lines, summary?, url? }] }. */
const SMALLTALK = join(DATA, 'smalltalk.json');
/** One run takes about 70 to 90 seconds when all goes well, so the limit leaves room for a slow one. */
const TALK_TIMEOUT_MS = 240000;
/** Runs made back to back for a day. */
const TALK_TRIES = 2;
/** A day still without any issue after those gets another run this often, up to this many runs in all. */
const TALK_RETRY_MS = 60 * 60000;
const TALK_TRIES_DAY = 6;
const TALK_CHECK_MS = 10 * 60000;
/** A line longer than this does not fit a speech bubble. */
const TALK_LINE = 60;
/** A day's talk is complete with this many recent issues, one of them security news. */
const TALK_ENOUGH = 3;
/** What a colleague says back to news nobody should chat about lightly. Never written by the model. */
const TALK_NEUTRAL = ['아, 저도 들었어요. 마음이 안 좋네요.', '그러게요, 더 큰 일 없어야 할 텐데요.', '저도 봤어요. 안타까운 소식이에요.'];
/** Only these get the fixed answer; hacking, leaks and trials are talked about plainly. */
const TALK_SENSITIVE = /사망|숨져|숨진|숨졌|별세|심정지|중태|흉기|피습|재난|참사|지진|산불|붕괴|침몰|추락|테러|전쟁|공습|살인|살해|피살|자살|실종/;
const TALK_SECURITY = /해킹|유출|취약점|랜섬|피싱|악성|보안|침해|디도스|DDoS/i;
/** News older than this many days is used only when there is not enough; security news gets longer. */
const TALK_DAYS = 3;
const TALK_DAYS_SECURITY = 7;
/** What the runs of today have found so far, before choosing. Not saved. */
let talkFound = [];
/** Why each run for the day added nothing, in order; written to the note when the day ends up empty. */
let talkWhy = [];
/** When the last run started; 0 after a start, so an empty day is tried at once. */
let talkTriedAt = 0;
let talk = { day: '', tries: 0, issues: [] };
let talkProc = null;
let usage = { days: {} };
const COMMON_LIMIT = 4000;
let common = { text: '', rev: 0 };
const NOTES_LIMIT = 20000;
let notes = { text: '', rev: 0 };
const CARD_LIMIT = 30;
const CARD_FILES = 40;
const DIFF_LIMIT = 200000;
/**
 * The file viewer. What a card's file can be shown as is decided by its extension alone: [kind, Content-Type].
 * html, image and pdf are sent as bytes from /preview/<employee>/<card>/<n>; md and text come back as text.
 */
const PREVIEW_TYPES = {
  md: ['md', 'text/markdown; charset=utf-8'], markdown: ['md', 'text/markdown; charset=utf-8'],
  html: ['html', 'text/html; charset=utf-8'], htm: ['html', 'text/html; charset=utf-8'],
  png: ['image', 'image/png'], jpg: ['image', 'image/jpeg'], jpeg: ['image', 'image/jpeg'], gif: ['image', 'image/gif'],
  webp: ['image', 'image/webp'], svg: ['image', 'image/svg+xml'],
  pdf: ['pdf', 'application/pdf'],
};
const TEXT_EXTS = new Set(['txt', 'log', 'json', 'csv', 'tsv', 'xml', 'yaml', 'yml', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'css', 'scss',
  'py', 'ps1', 'psm1', 'sh', 'bat', 'cmd', 'sql', 'ini', 'toml', 'cfg', 'conf', 'env', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'go', 'rs',
  'rb', 'php', 'swift', 'lua', 'r', 'vue', 'svelte', 'gitignore', 'dockerfile', 'makefile', 'diff', 'patch']);
const PREVIEW_TEXT_LIMIT = 500000;
const PREVIEW_BYTES = 30 * 1024 * 1024;
/**
 * Every response a preview sends is a sandbox of its own: a page opened straight from this address still
 * cannot act as the office (no same-origin), so it cannot call /api or read /events. HTML may run its
 * scripts inside that sandbox; images, SVG included, run none.
 */
const PREVIEW_CSP = { html: "sandbox allow-scripts; frame-ancestors 'self'", image: "sandbox; frame-ancestors 'self'", pdf: "sandbox; frame-ancestors 'self'" };
/** The office may not be shown inside another site's page, where a hidden copy could be lined up under a click. */
const NO_FRAME = { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" };
/** The first bytes of a file, without reading the rest. */
function headBytes(path, size) {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(size);
    return buf.subarray(0, readSync(fd, buf, 0, size, 0));
  } finally { closeSync(fd); }
}
/** How a file can be shown: by extension, and a file with an unknown one as text when its start holds no NUL. */
function previewKind(abs) {
  const ext = basename(abs).toLowerCase().split('.').pop();
  if (PREVIEW_TYPES[ext]) return PREVIEW_TYPES[ext][0];
  if (TEXT_EXTS.has(ext)) return 'text';
  try { return headBytes(abs, 8192).includes(0) ? 'none' : 'text'; } catch { return 'none'; }
}
/** The file at position `n` of a card, or nothing. Never a path from outside. */
const cardFile = (e, cardId, n) => (Number.isInteger(n) && n >= 0 ? e?.cards.find((c) => c.id === cardId)?.files[n] : undefined);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const MEETING_HISTORY = 20;
const MEETING_SEATS = 8;
const PERMIT_TIMEOUT_MS = 5 * 60 * 1000;
const EMOTIONS = ['joy', 'sad', 'angry', 'surprise', 'love', 'laugh'];
const OFFICE_TOOLS = ['ask_user', 'ask_colleague', 'assign_colleague', 'reveal_together', 'go_to_sleep', 'express', 'list_colleagues', 'team_memo_read', 'team_memo_append'].map((t) => `mcp__office__${t}`).join(',');
/** A question to the user waits for as long as the user takes; only these sizes are limited. */
const QUESTION_TEXT = 2000;
const QUESTION_OPTIONS = 4;
const OPTION_TEXT = 120;
const ANSWER_TEXT = 4000;
const QUESTIONS_EACH = 3;
/**
 * What an employee is told about the office beyond its first introduction. A conversation that started
 * before a line was added hears it once with its next instruction; `INTRO_REV` counts those additions.
 */
const INTRO_REV = 2;
const ASSIGN_GUIDE = 'ask_colleague는 동료가 끝낼 때까지 너를 기다리게 한다. 여러 동료에게 동시에 일을 시키거나 기다리는 동안 다른 일을 해야 하면 mcp__office__assign_colleague(인자: name, message)를 써라. '
  + '접수 번호만 받고 바로 돌아오며, 동료가 끝내면 결과가 "[동료 OO의 결과 #번호]"라는 새 지시로 온다. 누가 무슨 일을 하고 일이 몇 건 밀려 있는지는 list_colleagues로 본다. ';
const ASK_USER_GUIDE = '사용자의 결정이 필요하면 추측하지 말고 mcp__office__ask_user(인자: question=질문, options=고를 수 있는 답 0~4개)로 물어라. '
  + '되돌리기 어려운 작업을 하기 직전, 요구가 애매해 해석에 따라 결과가 크게 달라질 때가 그렇다. 호출하면 사용자가 답할 때까지 작업이 멈추고, 답이 도구 결과로 돌아오면 이어서 하면 된다. '
  + '스스로 정해도 되는 사소한 것은 묻지 마라. ask_user는 물을 때만 쓰고, 보고나 최종 답은 평소처럼 말로 하라. 내장 AskUserQuestion 도구는 이 사무실에서 쓸 수 없으니 ask_user만 써라. ';
/** After a meeting: how many jobs one plan may hand out, and how often the user may send one back. */
const PLAN_ITEMS = 20;
const TASK_REDO = 5;
const TODO_TEXT = 2000;
const DONE_TEXT = 1000;
/** How many jobs colleagues may leave waiting with one employee through assign_colleague. The user's own instructions are not counted. */
const ASSIGN_WAITING = 3;
/** Ticket numbers for assigned jobs. Starting from the clock keeps them from repeating after a restart. */
let assignSeq = Math.floor(Date.now() / 1000) % 100000;
const MEMO_LIMIT = 20000;
const MEMO_PROMPT_LIMIT = 4000;
const TEAM_COLORS = ['#3fbfbf', '#e86a92', '#f2b134', '#58b368', '#b07cd8', '#4f9dde'];
/**
 * Office permission level → Claude Code flags. Every level forwards anything that needs approval to the
 * office screen. Read-only pre-approves only the colleague tools: Claude Code itself reads inside the work
 * folder without asking, and asks before reading outside it or going to the web. Pre-approving Read or
 * WebFetch here would lift that limit (a document that fools the employee could then send any file out).
 */
const MODES = {
  auto: { flag: 'auto', allow: OFFICE_TOOLS },
  acceptEdits: { flag: 'acceptEdits', allow: OFFICE_TOOLS },
  readonly: { flag: 'manual', allow: OFFICE_TOOLS },
};
/** Aliases follow the newest version; full names pin one. Each was tried with this Claude Code before being listed. */
const MODELS = new Set(['', 'fable', 'opus', 'sonnet', 'haiku', 'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-mythos-5-2', 'claude-mythos-5-1', 'claude-fable-5-1', 'claude-fable-5', 'claude-opus-5', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-haiku-4-5']);
/** Claude Code's `--effort`: how long the model thinks. Empty leaves Claude Code's own default. It accepts any word silently, so only these pass. */
const EFFORTS = new Set(['', 'low', 'medium', 'high', 'xhigh', 'max']);

const IS_WIN = process.platform === 'win32';
/**
 * How every Claude Code process is started. On macOS it leads its own process group so killTree can signal
 * the whole group; on Windows a detached process would open a console window, so it stays hidden instead.
 */
const CHILD = IS_WIN ? { windowsHide: true } : { detached: true };

const nativeExe = join(homedir(), '.local', 'bin', IS_WIN ? 'claude.exe' : 'claude');
/**
 * A program's full path, found on PATH. Programs that run inside an employee's work folder are always started
 * by full path: on Windows a bare name is looked up in that folder first, so a folder someone else prepared
 * could hold its own `git.exe` or `claude.exe`. Entries of PATH that are not absolute are skipped for the same reason.
 */
function findOnPath(name) {
  for (const dir of String(process.env.PATH ?? '').split(IS_WIN ? ';' : ':')) {
    if (!dir || !isAbsolute(dir)) continue;
    const full = join(dir, name);
    try { if (statSync(full).isFile()) return full; } catch { /* not here */ }
  }
  return '';
}
/** When nothing is found the path points at nothing, so starting it fails cleanly instead of falling back to a bare name. */
const MISSING = join(ROOT, 'data', 'not-installed');
const CLAUDE = process.env.CLAUDE_EXE || (existsSync(nativeExe) ? nativeExe : findOnPath(IS_WIN ? 'claude.exe' : 'claude') || MISSING);
const GIT = IS_WIN
  ? findOnPath('git.exe') || [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')]
    .filter(Boolean).map((base) => join(base, 'Git', 'cmd', 'git.exe')).find((full) => existsSync(full)) || MISSING
  : '/usr/bin/git';

mkdirSync(DATA, { recursive: true });

/** @type {Map<string, any>} */
const emps = new Map();
/** Team = one project folder + one shared memo. @type {Map<string, {id:string,name:string,cwd:string,color:string,memo:string}>} */
const teams = new Map();
const clients = new Set();
let logSeq = 0;
/** The meeting in progress, if any, and finished ones (newest first). */
let meeting = null;
let meetings = [];

/** A crash halfway through a write must not leave a truncated file: write beside it, then swap it in. */
function writeJson(file, text) {
  writeFileSync(`${file}.tmp`, text);
  for (let tries = 0; ; tries += 1) {
    try { renameSync(`${file}.tmp`, file); return; } catch (err) {
      // On Windows a sync client (OneDrive) or virus scanner can hold the file for a moment, and the swap fails.
      if (!IS_WIN || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      if (tries >= 5) { writeFileSync(file, text); rmSync(`${file}.tmp`, { force: true }); return; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

const backupName = (file) => `${file}.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;

/**
 * Reads a data file. A file that cannot be used is moved aside as a timestamped .bak, never deleted,
 * and the office starts without it: the next save writes a fresh file and the damaged one stays recoverable.
 */
function readData(file, fallback, isValid) {
  if (!existsSync(file)) return fallback;
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (!isValid(value)) throw new Error('예상한 형식이 아닙니다');
    return value;
  } catch (err) {
    const backup = backupName(file);
    renameSync(file, backup);
    console.warn(`[경고] ${basename(file)} 을(를) 읽지 못했습니다 (${err.message}). 이 파일 없이 시작합니다. 원본은 ${backup} 에 보존했습니다.`);
    return fallback;
  }
}

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** office.json is either the old bare list of employees or { teams, emps }. */
function isStore(value) {
  const rows = Array.isArray(value) ? value : value?.emps;
  const teamRows = Array.isArray(value) ? [] : value?.teams ?? [];
  return Array.isArray(rows) && rows.every((row) => isRecord(row) && typeof row.id === 'string')
    && Array.isArray(teamRows) && teamRows.every((team) => isRecord(team) && typeof team.id === 'string');
}

function load() {
  meetings = readData(MEETINGS, [], Array.isArray);
  // A job handed out after a meeting that was waiting or running when the office stopped did not finish.
  let tasksCut = false;
  for (const m of meetings) {
    for (const item of planItems(m)) {
      if (!taskOpen(item)) continue;
      item.state = 'interrupted';
      tasksCut = true;
    }
    if (tasksCut) reportPlan(m);
  }
  if (tasksCut) saveMeetings();
  const hadStore = existsSync(STORE);
  const stored = readData(STORE, null, isStore);
  if (hadStore && !stored && existsSync(LOGS)) {
    // The staff list was unreadable, so the next log save would drop everyone's conversations. Keep a copy first.
    const backup = backupName(LOGS);
    copyFileSync(LOGS, backup);
    console.warn(`[경고] 직원 명단을 읽지 못해 대화 기록도 ${backup} 에 따로 보존했습니다.`);
  }
  const logs = readData(LOGS, {}, isRecord);
  const pending = readData(PENDING, {}, isRecord);
  const cards = readData(CARDS, {}, isRecord);
  const full = readData(FULL, {}, isRecord);
  talk = readData(SMALLTALK, talk, (v) => isRecord(v) && typeof v.day === 'string' && Number.isInteger(v.tries) && Array.isArray(v.issues) && v.issues.every(isRecord));
  // Talk saved in an older shape cannot be spoken any more, so that day is made again.
  talk.issues = talk.issues.filter((i) => Array.isArray(i.lines) && i.lines.length >= 2 && i.lines.every((l) => typeof l === 'string'));
  // A day saved without any issue gets one more attempt each time the office starts.
  if (!talk.issues.length) talk.tries = Math.min(talk.tries, TALK_TRIES - 1);
  usage = readData(USAGE, usage, (v) => isRecord(v) && isRecord(v.days) && Object.values(v.days).every((day) => isRecord(day) && Object.values(day).every(isRecord)));
  // The text goes into every employee's start-up arguments, so one grown by hand past the limit is not used.
  common = readData(COMMON, common, (v) => isRecord(v) && typeof v.text === 'string' && v.text.length <= COMMON_LIMIT && Number.isInteger(v.rev));
  notes = readData(NOTES, notes, (v) => isRecord(v) && typeof v.text === 'string' && v.text.length <= NOTES_LIMIT && Number.isInteger(v.rev));
  if (!stored) return;
  const { teams: savedTeams = [], emps: savedEmps } = Array.isArray(stored) ? { emps: stored } : stored;
  for (const team of savedTeams) teams.set(team.id, team);
  if (!usage.backfilled) {
    backfillUsage(usage, savedEmps);
    writeJson(USAGE, JSON.stringify(usage));
  }
  for (const saved of savedEmps) {
    emps.set(saved.id, { role: '', jobs: 0, cost: 0, teamId: null, actualModel: '', ...saved, effort: EFFORTS.has(saved.effort ?? '') ? saved.effort ?? '' : '', ctx: validCtx(saved.ctx), ...freshRuntime(), log: Array.isArray(logs[saved.id]) ? logs[saved.id] : [],
      // A card whose file check was cut off by the restart keeps what it had.
      cards: (Array.isArray(cards[saved.id]) ? cards[saved.id] : []).filter(isRecord).map((card) => ({ ...card, files: Array.isArray(card.files) ? card.files : [], checking: false })) });
    emps.get(saved.id).idleSince = emps.get(saved.id).log.at(-1)?.t ?? Date.now();
  }
  logSeq = Math.max(0, ...[...emps.values()].flatMap((e) => e.log.map((l) => l.n)));
  for (const e of emps.values()) {
    const kept = new Set(e.log.map((l) => l.n));
    for (const [n, text] of Object.entries(isRecord(full[e.id]) ? full[e.id] : {})) if (kept.has(Number(n)) && typeof text === 'string') e.full.set(Number(n), text);
  }
  // Nothing is re-run after a restart; the conversation only says what was cut off so the user can decide.
  let cut = false;
  const lost = [];
  for (const e of emps.values()) {
    for (const job of Array.isArray(pending[e.id]) ? pending[e.id] : []) {
      const whose = job.from && job.from !== '나' ? ` (${job.from}의 요청)` : '';
      const asked = (Array.isArray(job.asking) ? job.asking : []).map((question) => `"${String(question).slice(0, 160)}"`).join(', ');
      addLog(e, 'err', `재시작으로 중단됨${whose}: ${job.doing ? '진행 중이던 일' : '대기 중이던 지시'} "${String(job.text ?? '').slice(0, 160)}". `
        + `${asked ? `답을 기다리던 질문 ${asked}도 닫혔습니다. ` : ''}필요하면 다시 지시하세요.`);
      // The user's own instruction also leaves an unseen error card, so it shows at the top of the screen
      // without opening this conversation.
      if (typeof job.by === 'string' && emps.has(job.by) && job.by !== e.id) lost.push({ by: job.by, name: e.name, n: job.n, text: String(job.text ?? '') });
      if (job.from !== '나') continue;
      const card = {
        id: randomBytes(4).toString('hex'), t: Date.now(), from: '나', text: String(job.text ?? '').slice(0, 300),
        result: `재시작으로 중단됨: ${job.doing ? '진행 중이던 일' : '시작하지 못한 지시'}입니다. 필요하면 다시 지시하세요.`,
        ms: 0, files: [], more: 0, failed: [], isError: true, stopped: false, seen: false, checking: false,
      };
      e.cards.push(card);
      if (e.cards.length > CARD_LIMIT) e.cards.splice(0, e.cards.length - CARD_LIMIT);
      addLog(e, 'card', card.id);
      cut = true;
    }
  }
  if (cut) saveCards();
  savePending();
  // Whoever assigned a job that the restart cut off hears about it, or they would wait for a result that never comes.
  if (lost.length) {
    setTimeout(() => {
      // One notice per assigner, however many of their jobs were cut off.
      for (const by of new Set(lost.map((job) => job.by))) {
        const boss = emps.get(by);
        const mine = lost.filter((job) => job.by === by);
        if (!boss) continue;
        enqueue(boss, {
          from: '사무실', text: `📨 맡긴 일 ${mine.length}건이 재시작으로 중단됨: ${mine.map((job) => `${job.name} #${job.n}`).join(', ')}`,
          prompt: `[맡긴 일 중단됨]\n서버가 재시작되어 네가 assign_colleague로 맡긴 아래 일은 끝나지 못했고 결과도 오지 않는다.\n${mine.map((job) => `- ${job.name} #${job.n}: ${job.text}`).join('\n')}\n\n아직 필요한 일만 assign_colleague로 다시 맡겨라. 필요 없으면 아무 도구도 쓰지 말고 한 줄로만 답하라.`,
        });
      }
    }, 1000);
  }
  // A settings change that was waiting for a job to end: the restart ended that job, so it applies now.
  for (const saved of savedEmps) {
    const edit = saved.pendingEdit;
    if (isRecord(edit) && typeof edit.role === 'string' && edit.role.length <= 40 && MODELS.has(edit.model) && Object.hasOwn(MODES, edit.mode) && EFFORTS.has(edit.effort ?? '')) {
      applyEdit(emps.get(saved.id), { role: edit.role, model: edit.model, mode: edit.mode, effort: edit.effort ?? '' });
    }
  }
}

function freshRuntime() {
  return {
    proc: null, buf: '', queue: [], current: null, waitingOn: null,
    helpers: new Map(), log: [], status: 'idle', activity: { kind: 'idle', label: '' }, memoSeen: null, idleSince: Date.now(),
    permits: [], questions: [], autoAllow: false, cards: [], full: new Map(), work: null, pendingEdit: null, startedAt: null, steps: null, doneTasks: new Set(), meetingSeat: null,
  };
}

function save() {
  const rows = [...emps.values()].map(({ id, name, role, cwd, model, actualModel, mode, teamId, sessionId, started, desk, look, token, cost, jobs }) =>
    ({ id, name, role, cwd, model, actualModel, mode, teamId, sessionId, started, desk, look, token, cost, jobs }));
  // `effort` only when one was chosen, so a file without it reads as Claude Code's default.
  // Present only while a settings change is still on its way: one held until the running job ends, and
  // the role the employee has not yet been told has changed.
  for (const row of rows) {
    const e = emps.get(row.id);
    if (e.pendingEdit) row.pendingEdit = e.pendingEdit;
    // The last measured size of the conversation, so the gauge shows it again after a restart.
    if (e.ctx) row.ctx = e.ctx;
    if (e.effort) row.effort = e.effort;
    // Which save of the common guideline this employee has been given, and whether it had any text.
    if (isRecord(e.common)) row.common = e.common;
    if (typeof e.roleBefore === 'string') row.roleBefore = e.roleBefore;
    // How much of the office's standing guidance this conversation has been given.
    if (e.intro) row.intro = e.intro;
  }
  writeJson(STORE, JSON.stringify({ teams: [...teams.values()], emps: rows }, null, 2));
}

let logTimer = null;
function saveLogsNow() {
  clearTimeout(logTimer);
  logTimer = null;
  writeJson(LOGS, JSON.stringify(Object.fromEntries([...emps.values()].map((e) => [e.id, e.log]))));
  if (!fullDirty) return;
  fullDirty = false;
  writeJson(FULL, JSON.stringify(Object.fromEntries([...emps.values()].filter((e) => e.full.size).map((e) => [e.id, Object.fromEntries(e.full)]))));
}

let fullDirty = false;
/** Keeps the whole text of a cut entry. Each employee has a budget; the oldest whole texts go first. */
function keepFull(e, n, text) {
  e.full.set(n, text.slice(0, FULL_ONE));
  let total = 0;
  for (const kept of e.full.values()) total += kept.length;
  for (const [old, kept] of e.full) {
    if (total <= FULL_BUDGET || old === n) break;
    e.full.delete(old);
    total -= kept.length;
  }
  fullDirty = true;
}
function saveLogsSoon() {
  logTimer ??= setTimeout(saveLogsNow, 1500);
}

function saveCards() {
  writeJson(CARDS, JSON.stringify(Object.fromEntries([...emps.values()].filter((e) => e.cards.length).map((e) => [e.id, e.cards]))));
}
const pushCards = (e) => broadcast('cards', { id: e.id, cards: e.cards });

const localDay = (date = new Date()) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
/**
 * Fills in what the employees used before the office started counting, from the conversation files Claude Code keeps
 * (~/.claude/projects/<folder>/<session>.jsonl and its subagents). Runs once, before any employee process starts, so
 * every message in those files is older than anything counted from here on. A day the office already counted in part
 * is in the files in full, so each number becomes the larger of the two rather than their sum. Costs are left alone.
 */
function backfillUsage(into, list, root = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')) {
  const dayOf = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  for (const emp of list) {
    if (!emp?.started || typeof emp.sessionId !== 'string' || typeof emp.cwd !== 'string') continue;
    const base = join(root, emp.cwd.replace(/[^a-zA-Z0-9]/g, '-'), emp.sessionId);
    const files = [`${base}.jsonl`];
    try {
      for (const name of readdirSync(join(base, 'subagents'))) if (name.endsWith('.jsonl')) files.push(join(base, 'subagents', name));
    } catch { /* no subagents */ }
    // One reply is written as several lines with the same id; the last one has the final counts.
    const replies = new Map();
    for (const file of files) {
      let text = '';
      try { text = readFileSync(file, 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line.includes('"usage"')) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        const used = row?.message?.usage;
        const at = new Date(row?.timestamp);
        if (row.type !== 'assistant' || !isRecord(used) || Number.isNaN(at.getTime())) continue;
        replies.set(row.message.id ?? row.uuid, { day: dayOf(at), used });
      }
    }
    const days = {};
    const count = (value) => (Number.isFinite(value) && value > 0 ? value : 0);
    for (const { day, used } of replies.values()) {
      const sum = (days[day] ??= { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 });
      sum.in += count(used.input_tokens);
      sum.out += count(used.output_tokens);
      sum.cacheRead += count(used.cache_read_input_tokens);
      sum.cacheWrite += count(used.cache_creation_input_tokens);
    }
    for (const [day, sum] of Object.entries(days)) {
      const row = ((into.days[day] ??= {})[emp.id] ??= { name: emp.name, in: 0, out: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
      for (const part of Object.keys(sum)) row[part] = Math.max(count(row[part]), sum[part]);
    }
  }
  into.backfilled = new Date().toISOString();
}
let usageTimer = null;
function saveUsageNow() {
  if (!usageTimer) return;
  clearTimeout(usageTimer);
  usageTimer = null;
  writeJson(USAGE, JSON.stringify(usage));
}
/** Adds what one finished turn used to today's row of that employee. `used` is the `usage` object Claude Code reports. */
function addUsage(e, used, cost) {
  const count = (value) => (Number.isFinite(value) && value > 0 ? value : 0);
  const day = (usage.days[localDay()] ??= {});
  const row = (day[e.id] ??= { name: e.name, in: 0, out: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
  row.name = e.name;
  row.in = count(row.in) + count(used?.input_tokens);
  row.out = count(row.out) + count(used?.output_tokens);
  row.cacheRead = count(row.cacheRead) + count(used?.cache_read_input_tokens);
  row.cacheWrite = count(row.cacheWrite) + count(used?.cache_creation_input_tokens);
  row.cost = count(row.cost) + count(cost);
  // Only the most recent days are kept.
  const kept = Object.keys(usage.days).sort().slice(-USAGE_DAYS);
  if (kept.length < Object.keys(usage.days).length) usage.days = Object.fromEntries(kept.map((key) => [key, usage.days[key]]));
  usageTimer ??= setTimeout(saveUsageNow, 1500);
  broadcast('usage', usage);
}

/** Turns what the model answered into candidates: [{ fresh, security, days, issue }]. Anything that does not fit is dropped, not repaired. */
function readTalk(text, today = localDay()) {
  /** How many days before today a YYYY-MM-DD date is; NaN when it is not a date. */
  const age = (day) => (/^\d{4}-\d{2}-\d{2}$/.test(day) ? Math.round((new Date(`${today}T00:00:00`) - new Date(`${day}T00:00:00`)) / 86400000) : NaN);
  // The answer often carries words and source links around the list, so the list is the longest piece from the
  // first "[" that reads as JSON, not everything up to the last "]".
  const from = text.indexOf('[');
  let rows = null;
  for (let to = text.lastIndexOf(']'); from >= 0 && to > from && !rows; to = text.lastIndexOf(']', to - 1)) {
    try { rows = JSON.parse(text.slice(from, to + 1)); } catch { /* try a shorter piece */ }
  }
  if (!Array.isArray(rows)) return [];
  const line = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
  const found = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const title = line(row.title).slice(0, 80);
    const lines = (Array.isArray(row.lines) ? row.lines : []).map(line).slice(0, 4);
    if (!title || lines.length < 4 || lines.some((one) => !one || one.length > TALK_LINE)) continue;
    const source = line(row.source).slice(0, 40);
    const published = line(row.published).slice(0, 20);
    const summary = line(row.summary).slice(0, 300);
    // Only a web address becomes a link on the screen.
    const url = /^https?:\/\/\S+$/.test(line(row.url)) ? line(row.url).slice(0, 500) : '';
    const days = age(published);
    const security = row.security === true || TALK_SECURITY.test(`${title} ${lines[0]}`);
    const sensitive = TALK_SENSITIVE.test(`${title} ${lines.join(' ')}`);
    const fresh = Boolean(source) && days >= -1 && days <= (security ? TALK_DAYS_SECURITY : TALK_DAYS);
    found.push({ fresh, security, days, issue: {
      title, source, published, security, sensitive, flagged: row.sensitive === true,
      ...(summary ? { summary } : {}), ...(url ? { url } : {}),
      // Sad news is only brought up and answered with a fixed line.
      lines: sensitive ? [lines[0], TALK_NEUTRAL[found.length % TALK_NEUTRAL.length]] : lines,
    } });
  }
  return found;
}

/**
 * Picks the day's issues from everything found. Recent ones come first; when they are too few or none is
 * security news, the most recent of the rest fill in. `enough` says whether the recent ones sufficed.
 */
function chooseTalk(found) {
  const fresh = found.filter((one) => one.fresh);
  const enough = fresh.length >= TALK_ENOUGH && fresh.some((one) => one.security);
  let chosen = fresh;
  if (!enough) {
    const rest = found.filter((one) => !one.fresh).sort((a, b) => (Number.isNaN(a.days) ? Infinity : a.days) - (Number.isNaN(b.days) ? Infinity : b.days));
    chosen = [...fresh, ...rest.slice(0, Math.max(0, TALK_ENOUGH - fresh.length))];
    const security = rest.find((one) => one.security);
    if (security && !chosen.some((one) => one.security)) chosen.push(security);
  }
  // The security issue is never the one cut off by the limit.
  chosen = [...chosen.filter((one) => one.security).slice(0, 1), ...chosen.filter((one, i) => !(one.security && chosen.findIndex((o) => o.security) === i))];
  return { enough, issues: chosen.slice(0, 5).map((one) => one.issue) };
}

/**
 * Makes the day's small talk when the stored one is from another day. One short run of Claude Code on its own,
 * outside every employee's conversation, with web search as its only tool. While it runs or after it fails the
 * office simply keeps its stock lines. A run that fails, or finds too few recent issues or no security news, is
 * followed by one more. A day that still has no issue at all is tried again every hour, a few times at most,
 * so that one bad moment after midnight does not leave the whole day without news.
 */
function ensureTalk() {
  if (shuttingDown || talkProc) return;
  const today = localDay();
  if (talk.day !== today) {
    talk = { day: today, tries: 0, issues: [] };
    talkFound = [];
    talkWhy = [];
    broadcast('talk', talk.issues);
  }
  if (talk.issues.length || talk.tries >= TALK_TRIES_DAY) return;
  if (talk.tries >= TALK_TRIES && Date.now() - talkTriedAt < TALK_RETRY_MS) return;
  talk.tries += 1;
  talkTriedAt = Date.now();
  writeJson(SMALLTALK, JSON.stringify(talk));
  const prompt = `오늘은 ${today}이다. 웹 검색으로 최근 며칠 사이(되도록 오늘이나 어제) 한국에서 화제가 된 이슈 3~5개를 골라라. 보안 뉴스(해킹, 정보 유출, 취약점 등)를 반드시 1개 넣고, 나머지 2~4개는 분야를 가리지 말고(정치, 연예, 예능, 스포츠, 경제 등) 지금 가장 화제인 것으로 골라라. 검색은 5번 이내로 끝내고, 찾은 것 가운데 가장 최근 것으로 반드시 3개 이상 대본을 만들어라. 조건을 다 채우지 못해도 빼지 말고 넣어라. 되묻지 마라. `
    + '이것으로 사무실 동료 둘이 지나가다 나누는 잡담 대본을 만든다. 이슈마다 다음을 써라.\n'
    + '- title: 무슨 일인지 30자 이내\n- source: 기사를 낸 언론사 이름\n- published: 기사 발행일. 반드시 YYYY-MM-DD 형식으로 쓴다. 날짜를 확인하지 못했으면 빈 문자열로 두되 그 이슈를 빼지는 마라. 되도록 일반 이슈는 3일, 보안 뉴스는 7일 안의 기사를 고르고, 모자라면 더 오래된 것이라도 가장 최근 것으로 채운다.\n- security: 보안 뉴스면 true, 아니면 false\n'
    + '- summary: 기사 내용을 2~3문장, 150자 이내로 요약한다. 기사에 있는 사실만 쓴다.\n'
    + '- url: 그 기사의 주소(https://로 시작). 검색 결과에서 실제로 본 주소만 쓰고, 없으면 빈 문자열로 둔다.\n'
    + '- sensitive: 사망, 재난, 참사처럼 가볍게 말하면 안 되는 일이면 true, 아니면 false\n'
    + '- lines: 동료 A와 B가 번갈아 하는 대사 4줄의 배열 [A, B, A, B]. 네 줄이 한 대화로 자연스럽게 이어져야 한다.\n'
    + '  1번째(A): 이슈를 꺼낸다. 누가, 무엇을, 왜 했는지가 들어가서 이 줄만 읽어도 무슨 일인지 알 수 있어야 한다.\n'
    + '  2번째(B): 그 말에 대한 반응이나 궁금한 점을 묻는다.\n'
    + '  3번째(A): 2번째에 답하면서 기사에 있는 구체적인 사실(숫자, 배경, 이유) 하나를 덧붙인다.\n'
    + '  4번째(B): 대화를 마무리하는 한마디.\n'
    + '  각 줄은 40자 안팎(50자를 넘기지 마라), 직장 동료끼리 쓰는 존댓말 구어체. 피해가 있는 일(해킹, 유출, 재판 등)은 농담 없이 사실 위주로 담담하게 말한다. '
    + '발행일을 확인하지 못한 이슈는 "~라던데요", "~했대요"처럼 단정하지 않는 말투로 쓴다.\n'
    + '정치적으로 편들지 말고, 사람이나 집단을 깎아내리지 말고, 기사에 없는 내용을 지어내지 마라. '
    + '설명 없이 JSON 배열 하나만 출력하라: [{"title":"","source":"","published":"","security":false,"summary":"","url":"","sensitive":false,"lines":["","","",""]}]';
  const args = ['-p', '--output-format', 'json', '--model', 'haiku', '--no-session-persistence',
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--tools', 'WebSearch', '--allowedTools', 'WebSearch'];
  const proc = spawn(CLAUDE, args, { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'], ...CHILD });
  talkProc = proc;
  let out = '';
  let err = '';
  let timedOut = false;
  const tryNo = talk.tries;
  proc.stdout.setEncoding('utf8').on('data', (chunk) => { out += chunk; });
  proc.stderr.setEncoding('utf8').on('data', (chunk) => { err = (err + chunk).slice(-300); });
  proc.stdin.on('error', () => {});
  proc.stdin.end(prompt);
  const timer = setTimeout(() => { timedOut = true; killTree(proc); }, TALK_TIMEOUT_MS);
  let settled = false;
  const settle = (code, signal) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    talkProc = null;
    if (shuttingDown) return;
    let answer = '';
    // Why this run added nothing, kept so that an empty day can be explained afterwards.
    let why = '';
    const brief = (text) => String(text).replace(/\s+/g, ' ').trim().slice(0, 300);
    try {
      const result = JSON.parse(out.trim().split('\n').pop());
      addUsage({ id: 'smalltalk', name: '잡담 준비' }, result.usage, result.total_cost_usd);
      answer = String(result.result ?? '');
      if (result.is_error) why = `오류 응답(${result.subtype ?? '종류 모름'}): ${brief(answer)}`;
      else {
        const known = new Set(talkFound.map((one) => one.issue.title));
        const read = readTalk(answer);
        talkFound.push(...read.filter((one) => !known.has(one.issue.title)));
        if (!read.length) why = `답에서 쓸 수 있는 대본을 찾지 못함: ${brief(answer) || '(빈 답)'}`;
      }
    } catch {
      if (timedOut) why = `${TALK_TIMEOUT_MS / 1000}초 안에 끝나지 않아 중단함`;
      else if (code instanceof Error) why = `claude를 실행하지 못함: ${brief(code.message)}`;
      else why = `결과를 읽지 못함(종료 코드 ${code ?? '없음'}${signal ? `, ${signal}` : ''}): ${brief(err || out) || '(출력 없음)'}`;
    }
    if (why) {
      talkWhy.push(`${tryNo}차 ${new Date().toLocaleTimeString('ko-KR', { hour12: false })} ${why}`);
      console.warn(`[잡담 준비] ${talkWhy.at(-1)}`);
    }
    // The day may have turned while it ran; the next check starts over for the new day.
    if (talk.day !== today) return;
    const { enough, issues } = chooseTalk(talkFound);
    // Too few recent issues or no security news: one more run, and then the two results together have to do.
    if (!enough && talk.tries < TALK_TRIES) {
      ensureTalk();
      return;
    }
    if (!issues.length) {
      talk.note = (talkWhy.join('\n') || answer).slice(0, 1500);
      writeJson(SMALLTALK, JSON.stringify(talk));
      return;
    }
    delete talk.note;
    talk.issues = issues;
    writeJson(SMALLTALK, JSON.stringify(talk));
    broadcast('talk', talk.issues);
  };
  proc.on('error', settle);
  proc.on('close', settle);
}

let shuttingDown = false;
let pendingSaved = '';
/** Records who is working on or waiting with which instruction. Written only when that changes. */
function savePending() {
  if (shuttingDown) return;
  const rows = {};
  for (const e of emps.values()) {
    const jobs = [...(e.current ? [{ ...e.current, doing: true }] : []), ...e.queue]
      // `by` and `n` say which colleague assigned the job, so a restart can tell that colleague it was cut off.
      .map(({ from, text, doing, assigned }) => ({ from, text: String(text ?? '').slice(0, 300), doing: Boolean(doing), ...(assigned ? { by: assigned.by, n: assigned.n } : {}) }));
    // A question the job is waiting on, so a restart can say that it was closed too.
    if (e.current && e.questions.length) jobs[0].asking = e.questions.map((q) => q.question.slice(0, 160));
    if (jobs.length) rows[e.id] = jobs;
  }
  const text = JSON.stringify(rows);
  if (text === pendingSaved) return;
  pendingSaved = text;
  writeJson(PENDING, text);
}

const view = (e) => ({
  id: e.id, name: e.name, role: e.role, jobs: e.jobs, cwd: e.cwd, model: e.model, actualModel: e.actualModel, effort: e.effort ?? '', ctx: e.ctx ?? null, mode: e.mode, teamId: e.teamId, desk: e.desk, look: e.look,
  status: e.status, activity: e.activity, helpers: [...e.helpers.values()], queued: e.queue.length, cost: e.cost, idleSince: e.idleSince, resting: Boolean(e.resting),
  startedAt: e.startedAt, steps: e.steps, meetingSeat: e.meetingSeat, lastEventAt: e.lastEventAt ?? null,
  doing: e.current ? { from: e.current.from, text: String(e.current.text ?? "").slice(0, 160), ...(e.current.title ? { title: e.current.title } : {}) } : null,
  waiting: e.queue.map((job) => ({ n: job.n, from: job.from, text: String(job.text ?? "").slice(0, 300), ...(job.title ? { title: job.title } : {}) })),
  pendingEdit: e.pendingEdit ? { role: e.pendingEdit.role, model: e.pendingEdit.model, mode: e.pendingEdit.mode } : null,
  questions: e.questions.map(({ key, question, options, t, from }) => ({ key, question, options, t, from })),
  permit: e.permits[0] ? { key: e.permits[0].requestId, label: e.permits[0].label, detail: e.permits[0].detail, more: e.permits.length - 1 } : null,
});

function broadcast(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(frame);
}

/** Every change to an employee's work or queue ends here, so this is also where the pending list is kept current. */
const pushEmp = (e) => { savePending(); broadcast('emp', view(e)); };
const pushTeam = (team) => broadcast('team', team);

function addLog(e, kind, text, from, more) {
  const whole = String(text);
  const entry = { n: ++logSeq, t: Date.now(), kind, text: whole.slice(0, LOG_TEXT), from, ...more };
  if (whole.length > LOG_TEXT) {
    // `cut` is the original length; its presence tells the screen there is more to show.
    entry.cut = whole.length;
    keepFull(e, entry.n, whole);
  } else if (whole.length === LOG_TEXT) {
    // Exactly at the limit and complete. Entries from before whole texts were kept have no `cut` at all,
    // which is how the screen tells a complete one from an old one that lost its end.
    entry.cut = 0;
  }
  e.log.push(entry);
  if (e.log.length > LOG_LIMIT && e.full.delete(e.log.shift().n)) fullDirty = true;
  broadcast('log', { id: e.id, entry });
  saveLogsSoon();
}

function setActivity(e, kind, label = '', target) {
  e.activity = { kind, label, target };
  pushEmp(e);
}

const TOOL_KIND = {
  Edit: 'edit', Write: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit',
  Read: 'read', Grep: 'read', Glob: 'read',
  Bash: 'shell', PowerShell: 'shell',
  WebSearch: 'web', WebFetch: 'web',
  Agent: 'agent', Task: 'agent',
  mcp__office__ask_colleague: 'collab',
  mcp__office__reveal_together: 'collab',
  mcp__office__assign_colleague: 'collab',
};

const EXTRA_LABEL = {
  mcp__office__ask_user: '❓ 사용자에게 질문',
  mcp__office__list_colleagues: '👥 동료 목록 확인',
  mcp__office__go_to_sleep: '🛏️ 자러 갈 준비',
  mcp__office__express: '🎭 감정 표현',
  mcp__office__team_memo_read: '📋 팀 메모 읽기',
  mcp__office__team_memo_append: '📋 팀 메모에 기록',
  TodoWrite: '📝 할 일 정리', TaskCreate: '📝 할 일 정리', TaskUpdate: '📝 할 일 갱신',
  ToolSearch: '🔎 도구 찾기', Skill: '📚 스킬 불러오기',
};

function toolLabel(name, input = {}) {
  const short = (s, n = 60) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n);
  switch (TOOL_KIND[name]) {
    case 'edit': return `✏️ ${basename(String(input.file_path ?? input.notebook_path ?? '파일'))} 수정`;
    case 'read': return name === 'Read' ? `📖 ${basename(String(input.file_path ?? ''))} 읽기` : `🔎 ${short(input.pattern, 40)} 검색`;
    case 'shell': return `🖥️ ${short(input.description || input.command)}`;
    case 'web': return `🌐 ${short(input.query || input.url)}`;
    case 'agent': return `🤝 ${short(input.description || '도우미 호출')}`;
    case 'collab': return `💬 ${short(input.name, 20)}에게 요청`;
    default: return EXTRA_LABEL[name] ?? `🔧 ${name.replace(/^mcp__/, '').replace(/__/g, ' · ')}`;
  }
}

function systemPrompt(e) {
  const team = teams.get(e.teamId);
  const teamPart = team
    ? `너는 "${team.name}" 팀 소속이고 팀원들과 같은 프로젝트 폴더에서 일한다. 팀 공유 메모가 바뀌면 지시와 함께 전달된다. `
      + '결정 사항, 진행 상황, 다른 팀원이 알아야 할 내용은 mcp__office__team_memo_append(인자: text=남길 내용)로 한두 줄씩 남겨라. '
      + '전체 메모는 mcp__office__team_memo_read로 읽는다. 같은 폴더를 팀원이 동시에 고칠 수 있으니 파일을 수정하기 직전에 최신 내용을 다시 읽어라. '
    : '';
  return `너는 가상 사무실의 직원 "${e.name}"이다. ${e.role ? `네 직무는 "${e.role}"이다. ` : ''}${teamPart}다른 직원들도 각자 독립된 Claude Code 세션이다. `
    + '동료의 작업 폴더에 있는 정보나 동료의 도움이 필요하면 mcp__office__list_colleagues로 동료 목록을 보고 '
    + 'mcp__office__ask_colleague로 요청할 수 있다(인자: name=동료 이름, message=요청 내용). 동료에게 요청할 때는 필요한 맥락을 모두 메시지에 담아라. '
    + ASSIGN_GUIDE
    + '가위바위보처럼 서로의 선택을 미리 보면 안 되는 놀이나 내기는 ask_colleague로 하지 말고 반드시 mcp__office__reveal_together(인자: name=동료 이름, topic=무엇을 하는지, my_choice=내 선택)를 써라. '
    + '그러면 둘의 선택이 사무실 화면에 동시에 공개된다. 공개 뒤에는 결과를 판정해 ask_colleague로 동료에게 알리고 동료의 반응을 들은 다음, 두 사람의 선택과 결과, 각자의 반응을 사용자에게 보고하라. '
    + '사용자가 자러 가라, 쉬어라, 들어가라고 하면 mcp__office__go_to_sleep을 호출하라. 그러면 이번 답을 마친 뒤 숙소 침대로 가서 잔다. '
    + `놀이에서 이기거나 졌을 때, 칭찬이나 지적을 받았을 때, 크게 놀라거나 웃긴 일이 있을 때처럼 감정이 분명한 순간에는 mcp__office__express(인자: emotion=${EMOTIONS.join('|')})로 사무실 화면의 네 캐릭터에 감정을 표현하라. 평범한 업무 중에는 쓰지 마라. `
    + ASK_USER_GUIDE
    + '사용자는 사무실 화면의 채팅창으로 네 답을 읽으니 최종 답은 간결하게 써라.'
    + (common.text ? `\n\n사용자가 모든 직원에게 정한 공통 지침이다. 항상 따르라:\n${common.text}` : '');
}

/**
 * A resumed conversation keeps the introduction it started with, so whatever changed since then (role,
 * common guideline) is stated once at the top of the employee's next instruction, whoever that
 * instruction comes from. Returns the text and what to write down once the employee has really read it:
 * a process that dies before reading its input must be told again next time.
 */
/**
 * How full an employee's conversation is: `used` is what the latest top-level reply read (input + cache read +
 * cache write of that one message, not the turn's total, which counts every tool round again), `max` the
 * context window Claude Code reports in `result.modelUsage`. `stale` marks a value from before a compaction,
 * until the next reply measures again. Null until something was measured.
 */
const validCtx = (v) => (isRecord(v) && Number.isFinite(v.used) && (v.max === null || Number.isFinite(v.max)) ? { used: v.used, max: v.max, at: Number(v.at) || 0, ...(v.stale ? { stale: true } : {}) } : null);
function noteContext(e, usage) {
  const used = (usage?.input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0);
  if (used > 0) e.ctx = { used, max: e.ctx?.max ?? null, at: Date.now() };
}
/** Why an employee cannot start over or compact right now: anything that would be cut short. */
function busyWhy(e) {
  return [e.current ? '진행 중인 일이 있습니다' : '', e.queue.length ? `대기 중인 지시가 ${e.queue.length}건 있습니다` : '', e.questions.length ? '답을 기다리는 질문이 있습니다' : '',
    e.permits.length ? '승인을 기다리고 있습니다' : '', e.meetingSeat != null ? '회의에 참석 중입니다' : '', e.closing ? '이전 프로세스가 끝나기를 기다리는 중입니다' : ''].filter(Boolean);
}
/**
 * Ends an idle employee's process so the next instruction starts a new one. Two processes must never hold the
 * same conversation, so that instruction waits until this one is gone (`closing`).
 */
function retireProc(e) {
  const proc = e.proc;
  e.proc = null;
  if (!proc) return;
  e.closing = proc;
  proc.once('close', () => {
    if (e.closing !== proc) return;
    e.closing = null;
    if (emps.has(e.id)) runNext(e);
  });
  killTree(proc);
  // killTree forces the process down after 3 seconds. Should its end still never be reported, the
  // employee must not stay unable to take instructions for good.
  setTimeout(() => {
    if (e.closing !== proc) return;
    e.closing = null;
    if (!emps.has(e.id)) return;
    addLog(e, 'warn', '이전 프로세스가 끝났다는 신호가 10초 동안 오지 않아 기다리지 않고 진행합니다.');
    runNext(e);
  }, CLOSE_WAIT_MS).unref();
}

function notices(e) {
  let text = '';
  const told = {};
  if (typeof e.roleBefore === 'string') {
    const shown = (role) => (role ? `"${role}"` : '(없음)');
    if (e.roleBefore !== e.role) {
      text += `[설정 변경 안내] 사용자가 네 직무를 ${shown(e.roleBefore)}에서 ${shown(e.role)}(으)로 바꿨다. `
        + '지금부터 이 직무로 일하라. 대화 처음의 소개에 적힌 예전 직무는 더 이상 맞지 않다.\n\n';
    }
    told.role = e.role;
  }
  const seen = isRecord(e.common) ? e.common : { rev: 0, has: false };
  if (seen.rev !== common.rev) {
    told.common = { rev: common.rev, has: Boolean(common.text) };
    text += commonNotice(seen);
  }
  if ((e.intro ?? 0) < INTRO_REV) {
    told.intro = INTRO_REV;
    text += `[새 기능 안내] ${[(e.intro ?? 0) < 1 ? ASK_USER_GUIDE : '', ASSIGN_GUIDE].join('').trim()}\n\n`;
  }
  return { text, told };
}

/** The employee has answered, so the notices sent with this instruction arrived. */
function noticesRead(e) {
  const told = e.telling;
  if (!told) return;
  e.telling = null;
  // A role changed again since is still news; only the one that was announced is settled.
  if ('role' in told && told.role === e.role) e.roleBefore = null;
  if (told.common) e.common = told.common;
  if (told.intro) e.intro = told.intro;
  if ('role' in told || told.common || told.intro) save();
}

function commonNotice(seen) {
  if (common.text) return `[공통 지침 안내] 사용자가 모든 직원에게 적용되는 공통 지침을 ${seen.has ? '바꿨다. 이전 공통 지침은 버리고' : '정했다.'} 지금부터 아래 지침을 항상 따르라.\n${common.text}\n\n`;
  return seen.has ? '[공통 지침 안내] 사용자가 공통 지침을 삭제했다. 이전에 받은 공통 지침은 더 이상 따르지 않아도 된다.\n\n' : '';
}

function ensureProc(e) {
  if (e.proc) return;
  // A conversation that starts now reads the current guideline in its introduction.
  if (!e.started) {
    e.common = { rev: common.rev, has: Boolean(common.text) };
    e.intro = INTRO_REV;
  }
  const mcpFile = join(DATA, `mcp-${e.id}.json`);
  writeFileSync(mcpFile, JSON.stringify({
    // A colleague's answer can take hours; without the long timeout Claude Code drops a silent call after 5 minutes.
    mcpServers: { office: { type: 'http', url: `http://127.0.0.1:${PORT}/mcp/${e.token}`, timeout: 24 * 60 * 60 * 1000 } },
  }));
  const args = [
    '-p', '--verbose', '--output-format', 'stream-json', '--input-format', 'stream-json',
    // Text arrives piece by piece as it is written (`stream_event`), so the chat can show it growing.
    '--include-partial-messages',
    '--permission-mode', MODES[e.mode].flag,
    '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio',
    '--mcp-config', mcpFile, '--allowedTools', MODES[e.mode].allow,
    // Questions to the user go through the office's own ask_user, which waits without a time limit and
    // keeps the question and its answer in the conversation.
    '--disallowedTools', 'AskUserQuestion',
    // Files the user attached are kept here and named in the instruction.
    '--add-dir', FILES,
    '--append-system-prompt', systemPrompt(e), '--name', e.name,
    e.started ? '--resume' : '--session-id', e.sessionId,
  ];
  if (e.model) args.push('--model', e.model);
  if (e.effort) args.push('--effort', e.effort);
  // --add-dir needs the folder to exist before the first file is ever sent.
  mkdirSync(FILES, { recursive: true });
  const proc = spawn(CLAUDE, args, {
    cwd: e.cwd, stdio: ['pipe', 'pipe', 'pipe'], ...CHILD,
    // The to-do tools are off by default in headless sessions; the step progress on screen is read from them.
    env: { ...process.env, MCP_TOOL_TIMEOUT: String(24 * 60 * 60 * 1000), CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' },
  });
  e.proc = proc;
  e.buf = '';
  e.procCost = 0;
  e.procReady = false;
  e.procResumed = e.started;
  let stderr = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    e.buf += chunk;
    let i;
    while ((i = e.buf.indexOf('\n')) >= 0) {
      const line = e.buf.slice(0, i).trim();
      e.buf = e.buf.slice(i + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      onStreamEvent(e, ev);
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
  proc.stdin.on('error', () => {});
  proc.on('error', (err) => { stderr += `\n${err.message}`; });
  proc.on('close', (code) => {
    if (e.proc !== proc) return;
    e.proc = null;
    if (!e.current || shuttingDown) return;
    if (recoverLostSession(e, stderr)) return;
    const reason = e.stopping ? '작업을 중지했습니다.' : `세션이 종료되었습니다 (코드 ${code}). ${stderr.trim()}`;
    addLog(e, e.stopping ? 'sys' : 'err', reason);
    finish(e, reason, !e.stopping);
  });
}

/**
 * Claude Code reports a pruned or missing transcript as "No conversation found". Only then is the saved
 * session id worthless, so only then restart the same job in a fresh session. Any other startup failure
 * keeps the id, because the conversation may still exist. Returns true when it took over.
 */
function recoverLostSession(e, detail) {
  if (!e.procResumed || e.procReady || e.stopping || !e.current || e.current.retried) return false;
  if (!/No conversation found/i.test(String(detail))) return false;
  const job = { ...e.current, retried: true };
  e.proc = null;
  e.current = null;
  e.started = false;
  e.sessionId = randomUUID();
  e.memoSeen = null;
  save();
  addLog(e, 'err', '이전 대화 기록을 불러오지 못해 새 대화로 시작합니다. 이전 맥락은 이어지지 않습니다.');
  e.queue.unshift(job);
  runNext(e, true);
  return true;
}

const writeControl = (e, response) => e.proc?.stdin.write(`${JSON.stringify({ type: 'control_response', response })}\n`);

/** Answers one approval request and drops it from the waiting list. */
function answerPermit(e, permit, allow, message) {
  if (!allow) e.resumeActivity = null;
  clearTimeout(permit.timer);
  e.permits = e.permits.filter((p) => p !== permit);
  if (!allow) e.answeredDenial = true;
  writeControl(e, {
    subtype: 'success', request_id: permit.requestId,
    response: allow ? { behavior: 'allow', updatedInput: permit.input } : { behavior: 'deny', message },
  });
}

/** After an answer: keep asking while more requests or questions wait, otherwise go back to work. */
function afterPermit(e) {
  if (!e.current) return;
  if (e.permits.length) setActivity(e, 'ask', `🙋 승인 요청: ${e.permits[0].label}`);
  else if (e.questions.length) setActivity(e, 'ask', `❓ 질문: ${oneLine(e.questions[0].question).slice(0, 60)}`);
  else setActivity(e, e.resumeActivity?.kind ?? 'think', e.resumeActivity?.label ?? '', e.resumeActivity?.target);
}

/** Claude Code asks the host before running something its permission level does not cover. Every request gets an answer. */
function onControlRequest(e, ev) {
  const req = ev.request ?? {};
  if (req.subtype !== 'can_use_tool') {
    writeControl(e, { subtype: 'error', request_id: ev.request_id, error: `지원하지 않는 요청: ${req.subtype}` });
    return;
  }
  const input = req.input ?? {};
  const permit = {
    requestId: ev.request_id, input, label: toolLabel(req.tool_name, input),
    detail: String(input.command ?? input.file_path ?? input.url ?? input.query ?? req.description ?? req.tool_name).slice(0, 600),
  };
  if (req.tool_name === 'AskUserQuestion') {
    // Approving it would answer the question with nothing. It is switched off at start-up; should it
    // arrive anyway, the employee is pointed at the office's own tool.
    writeControl(e, { subtype: 'success', request_id: ev.request_id, response: { behavior: 'deny', message: '이 사무실에서는 AskUserQuestion을 쓸 수 없습니다. 사용자에게 물으려면 mcp__office__ask_user를 쓰세요.' } });
    return;
  }
  // "Allow everything for this job" covers permissions, never something only the user can answer.
  if (e.autoAllow && !req.requires_user_interaction) { answerPermit(e, permit, true); return; }
  // Once approved, the screen goes back to the tool that was waiting, not to "thinking".
  if (!e.permits.length) e.resumeActivity = e.questions.length ? null : e.activity;
  permit.timer = setTimeout(() => {
    if (!e.permits.includes(permit)) return;
    answerPermit(e, permit, false, '사용자가 5분 동안 응답하지 않아 거부되었습니다. 이 작업 없이 할 수 있는 만큼 진행하고, 무엇이 필요했는지 보고하세요.');
    addLog(e, 'sys', `응답이 없어 거부했습니다: ${permit.label}`);
    afterPermit(e);
  }, PERMIT_TIMEOUT_MS);
  e.permits.push(permit);
  addLog(e, 'permit', `${permit.label}\n${permit.detail}`);
  broadcast('permit', { id: e.id });
  afterPermit(e);
}

function dropPermits(e) {
  for (const permit of e.permits) clearTimeout(permit.timer);
  e.permits = [];
}

/** Takes one waiting question off the list and hands its tool call the result. False when it was already closed. */
function settleQuestion(e, q, result) {
  if (!e.questions.includes(q)) return false;
  e.questions = e.questions.filter((other) => other !== q);
  q.resolve(result);
  return true;
}

/** Closes every question the employee is waiting on, and says so in the conversation. */
function dropQuestions(e, why) {
  for (const q of [...e.questions]) {
    settleQuestion(e, q, { text: '답을 받지 못하고 질문이 닫혔습니다.', isError: true });
    addLog(e, 'sys', `${why} 답을 기다리던 질문을 닫았습니다: "${q.question.slice(0, 160)}"`);
  }
}

/**
 * ask_user: shows the question on the office screen and waits for the user, however long that takes.
 * Only an answer, a stop, or the employee's own process giving up the call ends the wait.
 */
function askUser(e, args, signal) {
  const job = e.current;
  if (!job) return { text: '진행 중인 작업이 없어 사용자에게 물을 수 없습니다.', isError: true };
  if (job.from === '회의') return { text: '회의 발언 중에는 ask_user를 쓸 수 없습니다. 회의가 멈추기 때문입니다. 사용자에게 묻고 싶은 것은 발언에 담으세요.', isError: true };
  const question = String(args.question ?? '').trim().slice(0, QUESTION_TEXT);
  if (!question) return { text: 'question 인자에 물을 내용을 넣으세요.', isError: true };
  if (e.questions.length >= QUESTIONS_EACH) return { text: '이미 답을 기다리는 질문이 여러 개 있습니다. 필요한 것을 한 질문에 모아 하나씩 물으세요.', isError: true };
  const options = [...new Set((Array.isArray(args.options) ? args.options : []).map((option) => String(option ?? '').trim().slice(0, OPTION_TEXT)).filter(Boolean))].slice(0, QUESTION_OPTIONS);
  // The caller gave up before the office got this far: showing the question would leave it without an asker.
  if (signal?.aborted) return { text: '질문이 닫혔습니다.', isError: true };
  return new Promise((resolve) => {
    const q = { key: randomBytes(4).toString('hex'), question, options, t: Date.now(), from: job.from, resolve };
    e.questions.push(q);
    addLog(e, 'question', options.length ? `${question}\n${options.map((option) => `· ${option}`).join('\n')}` : question);
    broadcast('question', { id: e.id });
    // The employee's process dropped the call (it was stopped, or it crashed): nobody is waiting any more.
    signal?.addEventListener('abort', () => {
      if (!settleQuestion(e, q, { text: '질문이 닫혔습니다.', isError: true })) return;
      addLog(e, 'sys', `직원 쪽에서 호출이 끊겨 질문을 닫았습니다: "${question.slice(0, 160)}"`);
      afterQuestion(e);
    }, { once: true });
    afterPermit(e);
  });
}

function afterQuestion(e) {
  if (!e.current) return;
  if (e.permits.length || e.questions.length) afterPermit(e);
  else setActivity(e, 'think');
}

/** Step progress from the to-do tools Claude Code uses to plan longer jobs. */
function trackSteps(e, name, input = {}) {
  if (name === 'TodoWrite' && Array.isArray(input.todos)) {
    e.steps = { done: input.todos.filter((todo) => todo.status === 'completed').length, total: input.todos.length };
  } else if (name === 'TaskCreate') {
    e.steps = { done: e.steps?.done ?? 0, total: (e.steps?.total ?? 0) + 1 };
  } else if (name === 'TaskUpdate' && input.status === 'completed' && e.steps && !e.doneTasks.has(String(input.taskId))) {
    e.doneTasks.add(String(input.taskId));
    e.steps = { done: Math.min(e.steps.total, e.steps.done + 1), total: e.steps.total };
  }
}

const run = (cmd, args, cwd) => new Promise((resolve) => {
  execFile(cmd, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024 },
    (err, out) => resolve({ ok: !err, out: String(out ?? ''), tooBig: err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }));
});
/**
 * Looking must never get in an employee's way: without optional locks a status check cannot hold index.lock
 * while the employee runs git add or commit. File names are taken literally, so `*` or `[` in one matches only itself.
 */
/**
 * A work folder may come from someone else, and git settings inside a folder can name programs for git to run.
 * These switch off the ones a setting on the command line can switch off; `safeForGit` covers the rest.
 * A folder that is itself shaped like a bare repository is not treated as one.
 */
const GIT_GUARD = ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${MISSING}`, '-c', 'core.pager=cat', '-c', 'diff.external=',
  '-c', 'log.showSignature=false', '-c', 'safe.bareRepository=explicit'];
/** Settings git offers no switch for: a content filter runs its program whenever git compares a file. */
const GIT_RUNS_PROGRAM = /^(filter\..*\.(clean|smudge|process)|diff\..*\.(command|textconv)|core\.gitproxy|core\.sshcommand)$/i;
/** False when the folder's own git settings (not the user's) name such a program; the office then leaves git alone there. Reading settings runs nothing. */
async function safeForGit(cwd) {
  const listed = await run(GIT, [...GIT_GUARD, 'config', '--list', '--show-scope', '--name-only', '-z'], cwd);
  if (!listed.ok) return true; // not a git folder, or no git: the command itself will say so
  const parts = listed.out.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if ((parts[i] === 'local' || parts[i] === 'worktree') && GIT_RUNS_PROGRAM.test(parts[i + 1])) return false;
  }
  return true;
}
const git = async (cwd, ...args) => (await safeForGit(cwd))
  ? run(GIT, [...GIT_GUARD, '--no-optional-locks', '--literal-pathspecs', ...args], cwd)
  : { ok: false, out: '', unsafe: true };
const realPath = (path) => { try { return realpathSync(path); } catch { return path; } };
const changedAt = (path) => { try { return statSync(path).mtimeMs; } catch { return 0; } };

/** The folder's git state, or null when it is not a git folder (or git is too slow to answer). `status` maps absolute path → status code. */
async function gitState(cwd) {
  const top = await git(cwd, 'rev-parse', '--show-toplevel');
  if (!top.ok) return null;
  const root = top.out.trim();
  const listed = await git(root, 'status', '--porcelain', '-z', '--untracked-files=all');
  if (!listed.ok) return null;
  const status = new Map();
  const parts = listed.out.split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i].length < 4) continue;
    status.set(join(root, parts[i].slice(3)), parts[i].slice(0, 2));
    if (/[RC]/.test(parts[i].slice(0, 2))) i += 1; // a rename is followed by the old name
  }
  const head = await git(root, 'rev-parse', 'HEAD');
  return { root, head: head.ok ? head.out.trim() : '', status };
}

/** Notes what a tool call touches, for the result card: edited files and which call each result belongs to. */
function trackWork(e, block, isHelper) {
  if (!e.work) return;
  const path = block.input?.file_path ?? block.input?.notebook_path;
  if (EDIT_TOOLS.has(block.name) && typeof path === 'string' && path) e.work.files.add(resolvePath(e.cwd, path));
  if (!isHelper) e.work.calls.set(block.id, toolLabel(block.name, block.input));
  if (!isHelper && TOOL_KIND[block.name] === 'read') e.work.probes.add(block.id);
}

const oneLine = (text) => (String(text ?? '').split('\n').map((line) => line.replace(/^[\s#>*-]+/, '').replace(/[*`]/g, '').trim()).find(Boolean) ?? '').slice(0, 200);
/** Paths inside the work folder are shown relative to it; others keep their full path with the home folder shortened. */
function shownPath(e, abs) {
  const rel = relative(realPath(e.cwd), abs);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
  return abs.startsWith(`${homedir()}${sep}`) ? `~${abs.slice(homedir().length)}` : abs;
}

/**
 * Leaves a result card when a job ends. Files the edit tools touched are known at once; files changed
 * another way (a shell command, a commit) are added a moment later by comparing the folder's git state
 * with the one taken when the job started.
 */
function addCard(e, job, work, { text, isError, stopped, startedAt }) {
  const rows = (paths) => paths.map(([abs, via]) => ({ path: shownPath(e, abs), abs, via }));
  const touched = new Map([...(work?.files ?? [])].map((path) => [realPath(path), 'tool']));
  const card = {
    id: randomBytes(4).toString('hex'), t: Date.now(), from: job.from, text: String(job.text ?? '').slice(0, 300),
    result: stopped ? '중지했습니다.' : oneLine(text), ms: startedAt ? Date.now() - startedAt : 0,
    files: rows([...touched]).slice(0, CARD_FILES), more: Math.max(0, touched.size - CARD_FILES),
    failed: [...new Set(work?.failed ?? [])].slice(0, 10), ...(work?.missed ? { missed: work.missed } : {}), isError: Boolean(isError), stopped: Boolean(stopped),
    // Only the user's own instructions wait for the user to look at them.
    seen: job.from !== '나' || Boolean(stopped), checking: Boolean(work),
    // A job handed out after a meeting: the screen lists these under their meeting, not one by one.
    ...(job.task ? { task: { meeting: job.task.meeting } } : {}),
    ...(job.title ? { title: job.title } : {}),
  };
  // A title still being made lands on the card when it arrives.
  job.card = card;
  e.cards.push(card);
  if (e.cards.length > CARD_LIMIT) e.cards.splice(0, e.cards.length - CARD_LIMIT);
  saveCards();
  pushCards(e);
  addLog(e, 'card', card.id);
  if (!work) return;
  (async () => {
    const before = await work.git;
    const after = before && await gitState(e.cwd);
    if (after) {
      card.root = after.root;
      if (before.head) card.base = before.head;
      const add = (path) => { if (!touched.has(path)) touched.set(path, 'git'); };
      for (const [path, code] of after.status) if (before.status.get(path) !== code || changedAt(path) >= startedAt) add(path);
      for (const path of before.status.keys()) if (!after.status.has(path)) add(path);
      if (before.head && after.head && before.head !== after.head) {
        const names = await git(after.root, 'diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', before.head, after.head);
        for (const name of names.out.split('\0').filter(Boolean)) add(join(after.root, name));
      }
    }
    card.files = rows([...touched]).slice(0, CARD_FILES);
    card.more = Math.max(0, touched.size - CARD_FILES);
  })().catch((err) => console.error(err)).finally(() => {
    card.checking = false;
    if (!emps.has(e.id) || !e.cards.includes(card)) return;
    saveCards();
    pushCards(e);
  });
}

/** How often the growing reply is sent to the screen at most. */
const DRAFT_MS = 150;
/**
 * The reply an employee is writing right now, sent to the screen as `draft` events and never saved. It ends
 * when the finished message arrives (and becomes a `say` entry) or when the job ends.
 */
function growDraft(e, text) {
  e.draft = (e.draft ?? '') + text;
  e.draftTimer ??= setTimeout(() => {
    e.draftTimer = null;
    broadcast('draft', { id: e.id, text: e.draft });
  }, DRAFT_MS);
}
function clearDraft(e) {
  clearTimeout(e.draftTimer);
  e.draftTimer = null;
  if (!e.draft) return;
  e.draft = '';
  broadcast('draft', { id: e.id, text: '' });
}

function onStreamEvent(e, ev) {
  e.lastEventAt = Date.now();
  if (ev.type === 'stream_event') {
    // Only the employee's own words; a helper agent's text is not part of the conversation.
    const delta = ev.event?.type === 'content_block_delta' ? ev.event.delta : null;
    if (!ev.parent_tool_use_id && delta?.type === 'text_delta' && typeof delta.text === 'string') growDraft(e, delta.text);
    return;
  }
  if (ev.type === 'control_request') { onControlRequest(e, ev); return; }
  if (ev.type === 'control_cancel_request') {
    const permit = e.permits.find((p) => p.requestId === ev.request_id);
    if (permit) { clearTimeout(permit.timer); e.permits = e.permits.filter((p) => p !== permit); afterPermit(e); }
    return;
  }
  if (ev.type === 'system' && ev.subtype === 'compact_boundary') {
    // pre_tokens matches the measured size; post_tokens leaves out the system prompt and tools, so the real
    // size after compaction is only known from the next reply.
    const meta = ev.compact_metadata ?? {};
    e.compacted = { pre: Number(meta.pre_tokens) || e.ctx?.used || 0, post: Number(meta.post_tokens) || 0 };
    return;
  }
  if (ev.type === 'system' && ev.subtype === 'init') {
    // Words slipped in at the end of a turn started one more: the job goes on until that one ends too.
    if (e.settle) {
      clearTimeout(e.settle);
      e.settle = null;
      setActivity(e, 'think');
    }
    e.procReady = true;
    const model = typeof ev.model === 'string' ? ev.model : e.actualModel;
    if (!e.started || model !== e.actualModel) {
      e.started = true;
      e.actualModel = model;
      save();
      pushEmp(e);
    }
    return;
  }
  const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
  if (ev.type === 'assistant') {
    if (!ev.parent_tool_use_id) noteContext(e, ev.message?.usage);
    noticesRead(e);
    const parent = ev.parent_tool_use_id;
    for (const b of blocks) {
      if (parent) {
        if (b.type === 'tool_use') trackWork(e, b, true);
        if (b.type === 'tool_use' && e.helpers.has(parent)) {
          e.helpers.set(parent, toolLabel(b.name, b.input));
          pushEmp(e);
        }
      } else if (b.type === 'thinking') {
        setActivity(e, 'think');
      } else if (b.type === 'text') {
        // The finished message replaces the growing one; the draft goes first so the screen never shows both.
        clearDraft(e);
        if (b.text.trim()) addLog(e, 'say', b.text);
      } else if (b.type === 'tool_use') {
        const kind = TOOL_KIND[b.name] ?? 'other';
        const label = toolLabel(b.name, b.input);
        if (kind === 'agent') e.helpers.set(b.id, label);
        trackSteps(e, b.name, b.input);
        trackWork(e, b, false);
        // A question to the user is its own conversation entry, written when the office receives it.
        if (kind === 'collab' || b.name === 'mcp__office__express' || b.name === 'mcp__office__ask_user') continue;
        addLog(e, 'tool', label);
        setActivity(e, kind, label);
      }
    }
    return;
  }
  if (ev.type === 'user' && !ev.parent_tool_use_id) {
    for (const b of blocks) {
      if (b.type !== 'tool_result') continue;
      e.helpers.delete(b.tool_use_id);
      // A call cut off by the user's own stop is not a failure worth a line.
      if (b.is_error && !e.stopping && !/^(Permission to use|사용자가 )/.test(typeof b.content === 'string' ? b.content : '')) {
        const text = typeof b.content === 'string' ? b.content : (b.content ?? []).map((c) => c.text ?? '').join(' ');
        // A failed tool call is not a failed job: the employee reads the message and carries on.
        addLog(e, 'warn', text.split('\n')[0].slice(0, 240));
        // Looking for a file that is not there is how an employee finds its way, not something that went wrong.
        if (e.work?.probes.has(b.tool_use_id)) e.work.missed += 1;
        else e.work?.failed.push(e.work.calls.get(b.tool_use_id) ?? text.split('\n')[0].slice(0, 80));
      }
    }
    if (!e.waitingOn && !e.permits.length && !e.questions.length) setActivity(e, 'think');
    return;
  }
  if (ev.type === 'result') {
    if (ev.is_error && recoverLostSession(e, [ev.result, ...(ev.errors ?? [])].join(' '))) return;
    const spent = typeof ev.total_cost_usd === 'number' ? Math.max(0, ev.total_cost_usd - e.procCost) : 0;
    if (typeof ev.total_cost_usd === 'number') {
      e.cost += spent;
      e.procCost = ev.total_cost_usd;
    }
    // The reported cost runs on for the life of the process; the token counts are this turn's own.
    addUsage(e, ev.usage, spent);
    const ctxWindow = Object.values(ev.modelUsage ?? {}).map((m) => m?.contextWindow).find(Number.isFinite);
    if (ctxWindow && e.ctx) e.ctx.max = ctxWindow;
    const denied = (ev.permission_denials ?? []).map((d) => d.tool_name);
    // Denials the user (or the approval timeout) decided are already in the log.
    if (denied.length && !e.answeredDenial) addLog(e, 'err', `권한이 없어 실행하지 못한 도구: ${[...new Set(denied)].join(', ')}`);
    if (ev.is_error) addLog(e, 'err', String(ev.result ?? ev.errors?.join(' ') ?? ev.subtype));
    else noticesRead(e);
    if (e.steered && !ev.is_error) {
      // A message from "지금 묻기" may have arrived after the last step: wait a moment for the turn it starts.
      e.steered = false;
      const text = String(ev.result ?? '');
      e.settle = setTimeout(() => { e.settle = null; if (e.current) finish(e, text, false); }, STEER_SETTLE_MS);
      return;
    }
    finish(e, String(ev.result ?? ''), Boolean(ev.is_error));
  }
}

function finish(e, text, isError) {
  clearDraft(e);
  clearTimeout(e.settle);
  e.settle = null;
  e.steered = false;
  const job = e.current;
  const stopped = e.stopping;
  const { startedAt, work } = e;
  e.work = null;
  e.current = null;
  // Still set when the job ended without a word from the employee: those notices go out again next time.
  e.telling = null;
  e.stopping = false;
  e.helpers.clear();
  dropPermits(e);
  dropQuestions(e, '작업이 끝나');
  e.autoAllow = false;
  e.startedAt = null;
  e.steps = null;
  e.idleSince = Date.now();
  e.status = isError ? 'error' : 'idle';
  e.activity = { kind: 'idle', label: '' };
  job?.resolve?.({ text, isError, stopped });
  if (job?.compact && emps.has(e.id)) {
    const done = e.compacted;
    e.compacted = null;
    const k = (n) => `${Math.round(n / 1000)}k`;
    if (done && !isError && !stopped) {
      // The summary replaced the conversation, so guidance given mid-conversation goes out again with the next instruction.
      e.memoSeen = null;
      e.common = { rev: -1, has: false };
      if (e.ctx) e.ctx = { ...e.ctx, stale: true };
      addLog(e, 'sys', `대화를 압축했습니다 · ${k(done.pre)} → 요약 ${k(done.post)} (지시문·도구 설명 제외, 실제 크기는 다음 지시 때 갱신)`);
    } else addLog(e, stopped ? 'sys' : 'warn', stopped ? '대화 압축을 중지했습니다.' : `대화를 압축하지 못했습니다. ${oneLine(text)}`);
    save();
    pushEmp(e);
    runNext(e);
    return;
  }
  if (job && emps.has(e.id)) {
    if (!isError) e.jobs += 1;
    save();
    // A meeting turn is part of the meeting's own record, not a job to review.
    if (job.from !== '회의') addCard(e, job, work, { text, isError, stopped, startedAt });
    if (!stopped) broadcast('done', { id: e.id, isError, from: job.from });
  }
  // A job handed out after a meeting reports back to that meeting's board, with the card that holds the details.
  if (job?.task) setTask(job.task, { state: stopped ? 'stopped' : isError ? 'failed' : 'done', result: stopped ? '' : oneLine(text), cardId: emps.has(e.id) ? e.cards.at(-1)?.id ?? null : null });
  // A settings change asked for mid-job waited for this moment, so the job was not cut short.
  if (e.pendingEdit && emps.has(e.id)) applyEdit(e, e.pendingEdit);
  pushEmp(e);
  runNext(e);
}

/** Prefixes the team memo when it changed since this employee last received it. */
function withTeamMemo(e, prompt) {
  const team = teams.get(e.teamId);
  const memo = team?.memo.trim() ?? '';
  if (!memo || memo === e.memoSeen) return prompt;
  e.memoSeen = memo;
  const shown = memo.length > MEMO_PROMPT_LIMIT ? `(앞부분 생략)\n${memo.slice(-MEMO_PROMPT_LIMIT)}` : memo;
  return `[팀 "${team.name}" 공유 메모 - 최신]\n${shown}\n\n[지시]\n${prompt}`;
}

function runNext(e, isRetry = false) {
  if (e.current || e.closing || !e.queue.length) return;
  e.current = e.queue.shift();
  // A colleague's request only wakes a resting employee for that one job; the user's own instruction ends the rest.
  if (e.current.from === '나') e.resting = false;
  e.status = 'working';
  e.activity = { kind: 'think', label: '' };
  e.startedAt = Date.now();
  e.lastEventAt = Date.now();
  e.answeredDenial = false;
  // A meeting turn leaves no card, so its folder state is not worth looking up.
  if (e.current.compact) {
    // "/compact" is a command only when it is the whole message: no notices, no team memo, no log entry, no card.
    e.work = null;
    e.steps = null;
    e.activity = { kind: 'think', label: '🗜 대화 압축 중' };
    pushEmp(e);
    ensureProc(e);
    if (!e.current) return;
    e.proc.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: '/compact' } })}\n`);
    return;
  }
  e.work = { files: new Set(), calls: new Map(), failed: [], probes: new Set(), missed: 0, git: e.current.from === '회의' ? Promise.resolve(null) : gitState(e.cwd) };
  e.steps = null;
  e.doneTasks = new Set();
  if (!isRetry) {
    const more = { ...(e.current.images?.length ? { images: e.current.images } : {}), ...(e.current.files?.length ? { files: e.current.files } : {}) };
    addLog(e, 'user', e.current.text, e.current.from, Object.keys(more).length ? more : undefined);
  }
  setTask(e.current.task, { state: 'running' });
  pushEmp(e);
  ensureProc(e);
  if (!e.current) return;
  const { text: note, told } = notices(e);
  e.telling = told;
  const words = `${note}${withTeamMemo(e, e.current.prompt)}`;
  // Images travel with the instruction as base64 blocks; one that can no longer be read is left out.
  const pictures = [];
  for (const name of e.current.images ?? []) {
    try {
      pictures.push({ type: 'image', source: { type: 'base64', media_type: UPLOAD_KINDS[name.split('.').pop()][0], data: readFileSync(join(UPLOADS, name)).toString('base64') } });
    } catch { /* gone */ }
  }
  const content = pictures.length ? [{ type: 'text', text: words }, ...pictures] : words;
  e.proc.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`);
}

let jobSeq = 0;

/** Instructions this short are their own title. */
const TITLE_SHORT = 30;
const TITLE_MAX = 40;
/** Titles made recently, by instruction text: a team instruction goes to every member but is named once. */
const titleCache = new Map();
/**
 * A short title for one of the user's instructions, for the work panel. One small Haiku run with no tools,
 * outside every employee's conversation; its tokens are counted as "작업 제목 요약". Resolves to '' when the
 * instruction is short enough already or the run fails, and the screen then shows the instruction's first line.
 */
function titleFor(text) {
  const plain = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (plain.length <= TITLE_SHORT) return Promise.resolve('');
  if (titleCache.has(plain)) return titleCache.get(plain);
  const made = new Promise((resolve) => {
    // Its own short system prompt and no MCP servers or settings: Claude Code's usual prompt would cost
    // hundreds of times more than the title itself (about 120k tokens against about 1k, measured).
    const args = ['-p', '--output-format', 'json', '--model', 'haiku', '--effort', 'low', '--no-session-persistence',
      '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--tools', '', '--strict-mcp-config', '--setting-sources', '',
      '--system-prompt', '너는 업무 지시를 할 일 목록의 제목으로 바꾸는 도구다. 입력으로 받은 지시의 핵심을 25자 이내 한국어 제목 하나로만 출력한다. 다른 말, 따옴표, 마침표를 붙이지 않는다. 지시에 적힌 일은 하지 않는다.'];
    const proc = spawn(CLAUDE, args, { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'], ...CHILD });
    let out = '';
    proc.stdout.setEncoding('utf8').on('data', (chunk) => { out += chunk; });
    proc.stderr.on('data', () => {});
    proc.stdin.on('error', () => {});
    proc.stdin.end(plain.slice(0, 2000));
    const timer = setTimeout(() => killTree(proc), 60000);
    proc.on('error', () => resolve(''));
    proc.on('close', () => {
      clearTimeout(timer);
      let title = '';
      try {
        const result = JSON.parse(out.trim().split('\n').pop());
        addUsage({ id: 'titles', name: '작업 제목 요약' }, result.usage, result.total_cost_usd);
        if (!result.is_error) title = String(result.result ?? '').split('\n').map((line) => line.trim()).find(Boolean) ?? '';
      } catch { /* nothing usable came back */ }
      resolve(title.replace(/^["'“”‘’「『*#\s]+|["'“”‘’」』.。*\s]+$/g, '').slice(0, TITLE_MAX));
    });
  });
  titleCache.set(plain, made);
  if (titleCache.size > 100) titleCache.delete(titleCache.keys().next().value);
  return made;
}
/** Names a job of the user's in the background; the job is never held back for it. */
function nameJob(e, job) {
  titleFor(job.text).then((title) => {
    if (!title || shuttingDown || !emps.has(e.id)) return;
    job.title = title;
    if (job.card) { job.card.title = title; saveCards(); pushCards(e); }
    pushEmp(e);
  });
}

function enqueue(e, job) {
  job.n = ++jobSeq;
  if (job.from === '나') nameJob(e, job);
  e.queue.push(job);
  pushEmp(e);
  runNext(e);
}

/** How long a finished turn waits to see whether a message slipped in at its very end starts one more. */
const STEER_SETTLE_MS = 1500;
/**
 * Puts the user's words into the turn that is running now. Claude Code reads a user message written while
 * it works at the next step (between tool calls) and goes on with it in mind, so the job is neither stopped
 * nor queued. Words that arrive as the turn is ending start one more turn instead; `steered` makes the
 * result wait briefly for that (see the `result` branch of onStreamEvent).
 */
function steer(e, text) {
  addLog(e, 'aside', text, '나');
  e.steered = true;
  const words = `[작업 중 사용자가 덧붙인 말]\n${text}\n\n하던 일을 멈추지 말고 이 말을 반영해 계속하라. 질문이면 짧게 답하고 하던 일을 이어서 하라.`;
  e.proc.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: words } })}\n`);
  pushEmp(e);
}

/**
 * Ends a Claude Code process together with everything it started (shell commands, subagents).
 * Windows: taskkill /T ends the tree. macOS: each one is spawned detached, so it leads its own process group
 * and the group can be signalled as a whole.
 */
function killTree(proc) {
  if (!proc?.pid) return;
  if (IS_WIN) { execFile('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {}); return; }
  const signal = (name) => {
    try { process.kill(-proc.pid, name); } catch { try { proc.kill(name); } catch { /* already gone */ } }
  };
  signal('SIGTERM');
  const force = setTimeout(() => signal('SIGKILL'), 3000);
  force.unref();
  proc.once('close', () => clearTimeout(force));
}

const TASK_RESULT = { waiting: '대기 중', running: '진행 중', done: '완료', failed: '실패', stopped: '중지됨', interrupted: '재시작으로 중단됨' };
const CLOSE_WAIT_MS = 10000;
const MODE_NAME = { auto: '자동', acceptEdits: '파일 수정만 허용', readonly: '읽기 전용' };
const EFFORT_NAME = { '': '기본값', low: '낮음', medium: '중간', high: '높음', xhigh: '엑스트라', max: '최대' };
const editText = (e, edit) => [
  edit.role !== e.role ? `직무 "${e.role || '없음'}" → "${edit.role || '없음'}"` : '',
  edit.model !== e.model ? `모델 ${e.model || '기본값'} → ${edit.model || '기본값'}` : '',
  edit.mode !== e.mode ? `권한 ${MODE_NAME[e.mode]} → ${MODE_NAME[edit.mode]}` : '',
  edit.effort !== (e.effort ?? '') ? `노력 ${EFFORT_NAME[e.effort ?? '']} → ${EFFORT_NAME[edit.effort]}` : '',
].filter(Boolean).join(', ');

/**
 * Changes role, model and permission level in place. They are all start-up arguments of the Claude Code
 * process, so the idle process is ended and the next instruction starts a new one that resumes the same
 * conversation. Only called while the employee has no job running.
 */
function applyEdit(e, edit) {
  const what = editText(e, edit);
  if (edit.model !== e.model) e.actualModel = '';
  // A resumed conversation keeps the introduction it started with, so the new role in the start-up
  // arguments alone does not reach the employee. The next instruction says it in so many words.
  // `roleBefore` remembers the role the employee still believes in; however many changes follow, the
  // notice is written when the next instruction goes out and names the role in force then.
  if (edit.role !== e.role && e.started && typeof e.roleBefore !== 'string') e.roleBefore = e.role;
  Object.assign(e, { role: edit.role, model: edit.model, mode: edit.mode, effort: edit.effort });
  e.pendingEdit = null;
  retireProc(e);
  save();
  addLog(e, 'sys', `설정을 바꿨습니다: ${what}. 이전 대화는 그대로 이어집니다.`);
  pushEmp(e);
}

function killProc(e) {
  killTree(e.proc);
}

function stopWork(e) {
  dropPermits(e);
  dropQuestions(e, '중지됨 ·');
  for (const job of e.queue.splice(0)) {
    job.resolve?.({ text: '요청이 취소되었습니다.', isError: true });
    setTask(job.task, { state: 'stopped', result: '시작하기 전에 취소되었습니다.' });
  }
  if (e.current) { e.stopping = true; killProc(e); } else pushEmp(e);
}

function blockedOn(start, targetId) {
  for (let cur = start, hops = 0; cur && hops < 16; hops += 1) {
    if (cur.id === targetId) return true;
    cur = cur.waitingOn ? emps.get(cur.waitingOn) : null;
  }
  return false;
}

const MCP_TOOLS = [
  {
    name: 'ask_user',
    description: '사용자에게 직접 묻고 답이 올 때까지 기다린다. 되돌리기 어려운 작업을 하기 직전이나, 요구가 애매해 사용자의 결정이 필요할 때 쓴다. 질문은 사무실 화면에 바로 뜨고 사용자의 답이 결과로 돌아온다. 사용자는 선택지 중 하나를 고르거나 직접 써서 답한다. 묻는 데만 쓴다: 결과 보고나 최종 답을 여기에 넣지 않는다.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '물을 내용. 사용자는 네 작업 과정을 보지 않았으니 무엇을 왜 묻는지 이 글만으로 알 수 있게 쓴다.' },
        options: { type: 'array', items: { type: 'string' }, maxItems: QUESTION_OPTIONS, description: '고를 수 있는 답 0~4개(선택). 비우면 사용자가 직접 써서 답한다.' },
      },
      required: ['question'],
    },
  },
  {
    name: 'list_colleagues',
    description: '사무실의 다른 직원(각자 독립된 Claude Code 세션) 목록과 작업 폴더, 현재 상태를 본다.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'ask_colleague',
    description: '동료 직원에게 질문이나 작업을 요청하고, 동료가 끝낼 때까지 기다렸다가 답을 받는다. 동료는 자기 작업 폴더에서 일한다.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '동료 이름 (list_colleagues에 나온 그대로)' },
        message: { type: 'string', description: '요청 내용. 동료는 네 대화를 모르니 필요한 맥락을 모두 포함한다.' },
      },
      required: ['name', 'message'],
    },
  },
  {
    name: 'assign_colleague',
    description: '동료에게 일을 맡기고 기다리지 않고 바로 돌아온다. 접수 번호를 받고, 동료가 끝내면 결과가 "[동료 OO의 결과 #번호]"라는 새 지시로 나에게 온다. 여러 동료에게 동시에 일을 시키거나, 답을 기다리는 동안 다른 일을 해야 할 때 쓴다. 답을 받아야만 다음으로 갈 수 있으면 ask_colleague를 쓴다.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '동료 이름 (list_colleagues에 나온 그대로)' },
        message: { type: 'string', description: '맡길 일. 동료는 네 대화를 모르니 필요한 맥락을 모두 포함한다.' },
      },
      required: ['name', 'message'],
    },
  },
  {
    name: 'reveal_together',
    description: '가위바위보, 동전 맞히기처럼 서로의 선택을 미리 보면 안 되는 놀이나 내기에 쓴다. 내 선택을 숨긴 채 동료의 선택을 받고, 둘의 선택을 사무실 화면에 동시에 공개한 뒤 동료의 선택을 돌려준다.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '동료 이름 (list_colleagues에 나온 그대로)' },
        topic: { type: 'string', description: '무엇을 하는지와 고를 수 있는 선택지. 예: 가위바위보 (가위, 바위, 보 중 하나)' },
        my_choice: { type: 'string', description: '내 선택. 동료에게는 공개 전까지 보이지 않는다.' },
      },
      required: ['name', 'topic', 'my_choice'],
    },
  },
  {
    name: 'express',
    description: '사무실 화면의 내 캐릭터로 감정을 표현한다. 놀이에서 이기거나 졌을 때, 칭찬이나 지적을 받았을 때처럼 감정이 분명한 순간에만 쓴다.',
    inputSchema: {
      type: 'object',
      properties: { emotion: { type: 'string', enum: EMOTIONS, description: 'joy=기쁨·승리, sad=아쉬움·패배, angry=화남, surprise=놀람, love=고마움·애정, laugh=웃김' } },
      required: ['emotion'],
    },
  },
  {
    name: 'go_to_sleep',
    description: '사용자가 자러 가라거나 쉬라고 했을 때 호출한다. 이번 답을 마치면 숙소 침대로 가서 잔다. 다음 지시를 받으면 일어난다.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'team_memo_read',
    description: '내 팀의 공유 메모 전체를 읽는다. 팀의 목표, 결정 사항, 진행 상황이 적혀 있다.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'team_memo_append',
    description: '내 팀의 공유 메모 끝에 한두 줄을 덧붙인다. 작성자와 시각은 자동으로 붙는다. 팀원과 사용자가 모두 본다.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: '남길 내용. 결정 사항, 진행 상황, 인계할 내용을 짧게.' } },
      required: ['text'],
    },
  },
];

const REVEAL_HOLD_MS = 5000;

/** Collects the colleague's choice while the caller's stays hidden, then shows both on screen at the same moment. */
async function revealTogether(e, target, args) {
  const topic = String(args.topic ?? '').trim().slice(0, 200) || '동시에 내기';
  const mine = String(args.my_choice ?? '').trim().slice(0, 60);
  if (!mine) return { text: 'my_choice 인자에 내 선택을 넣으세요.', isError: true };
  e.waitingOn = target.id;
  setActivity(e, 'collab', `🎲 ${target.name}와(과) 동시에 내기`, target.id);
  addLog(e, 'ask', `🎲 ${topic}: 선택을 정했어요. 하나, 둘, 셋 하면 같이 내요!`, target.name);
  const reply = await new Promise((resolve) => enqueue(target, {
    text: `🎲 ${topic}: 동시에 내기`, from: e.name, resolve,
    prompt: `[동료 "${e.name}"와(과) 동시에 내기]\n${topic}\n${e.name}은(는) 이미 선택을 정했고, 네가 답하기 전에는 서로의 선택을 볼 수 없다. 이 내기는 이미 진행 중이니 reveal_together를 포함해 어떤 도구도 호출하지 마라. 네 선택만 한 단어로 답하라. 설명이나 괄호, 다른 말은 붙이지 마라.`,
  }));
  e.waitingOn = null;
  if (reply.isError || !emps.has(target.id)) {
    if (e.current) setActivity(e, 'think');
    return { text: `${target.name}의 선택을 받지 못했습니다. ${reply.text}`, isError: true };
  }
  const theirs = reply.text.trim().split(/[\n(（.!]/)[0].replace(/[*`"']/g, '').trim().slice(0, 30) || '(무응답)';
  const summary = `🎲 ${topic}\n${e.name}: ${mine}\n${target.name}: ${theirs}`;
  addLog(e, 'reveal', summary, mine);
  addLog(target, 'reveal', summary, theirs);
  await new Promise((resolve) => setTimeout(resolve, REVEAL_HOLD_MS));
  if (e.current) setActivity(e, 'think');
  return { text: `둘의 선택이 화면에 동시에 공개되었습니다. 내 선택: ${mine} / ${target.name}의 선택: ${theirs}. 결과를 판정하고, ask_colleague로 ${target.name}에게 먼저 express로 네 감정을 표현하고(이겼으면 joy, 졌으면 sad, 비겼으면 surprise나 laugh), 결과와 네 반응 한마디를 전하고 ${target.name}의 반응을 들은 뒤, 두 사람의 선택과 결과, 너와 ${target.name} 각자의 반응을 사용자에게 보고하세요.` };
}

/**
 * Leaves a job with a colleague and returns at once. When the colleague ends it, the result goes into the
 * assigner's queue as an instruction of its own. That instruction is an ordinary one, so its own end
 * reports to nobody: results never bounce back and forth.
 */
function assignColleague(e, target, message) {
  if (!message) return { text: 'message 인자에 맡길 일을 넣으세요.', isError: true };
  const waiting = target.queue.filter((job) => job.assigned).length;
  if (waiting >= ASSIGN_WAITING) {
    return { text: `대기 가득: ${target.name}에게는 동료가 맡긴 일이 이미 ${waiting}건 밀려 있어 맡기지 못했습니다. 나중에 다시 맡기세요.`, isError: true };
  }
  const n = (assignSeq += 1);
  addLog(e, 'ask', `📨 맡김 #${n} (기다리지 않음)\n${message}`, target.name);
  const busy = target.current || target.queue.length;
  enqueue(target, {
    text: message, from: e.name, assigned: { by: e.id, n },
    prompt: `[동료 "${e.name}"이(가) 맡긴 일 #${n}]\n${message}\n\n${e.name}은(는) 기다리지 않고 다른 일을 하고 있다. 네 최종 답이 결과로 ${e.name}에게 자동으로 전달되니, 결과를 최종 답에 간결하게 담아라.`,
    resolve: (reply) => {
      if (!emps.has(e.id)) return;
      const state = reply.stopped ? '중지됨' : reply.isError ? '실패' : '완료';
      enqueue(e, {
        from: target.name, text: `📨 ${target.name}의 결과 #${n} (${state}): ${oneLine(reply.text)}`,
        prompt: `[동료 "${target.name}"의 결과 #${n}] (${state})\n맡긴 일: ${message.slice(0, 300)}\n\n결과:\n${reply.text}\n\n`
          + '이것은 네가 assign_colleague로 맡긴 일의 결과 알림이다. 다음에 할 일이 있을 때만 움직이고, 없으면 도구를 쓰지 말고 한두 줄로만 정리하라.',
      });
    },
  });
  return { text: `접수 번호 #${n}. ${target.name}에게 맡겼습니다${busy ? ' (지금 다른 일을 하고 있어 그 뒤에 시작합니다)' : ''}. 기다리지 말고 다른 일을 하세요. 끝나면 결과가 "[동료 ${target.name}의 결과 #${n}]" 지시로 옵니다.` };
}

async function callTool(e, name, args = {}, signal) {
  if (name === 'ask_user') return askUser(e, args, signal);
  if (name === 'list_colleagues') {
    const teamOf = (o) => (teams.get(o.teamId) ? `${teams.get(o.teamId).name}${o.teamId === e.teamId ? ' (같은 팀)' : ''}` : '없음');
    const others = [...emps.values()].filter((o) => o.id !== e.id)
      .map((o) => `- ${o.name} | 팀: ${teamOf(o)} | 직무: ${o.role || '없음'} | 폴더: ${o.cwd} | `
        + `${o.current ? `작업 중(${o.current.from === '나' ? '사용자 지시' : `${o.current.from}의 요청`}: ${oneLine(o.current.text).slice(0, 80)})` : '대기 중'} | 밀린 일 ${o.queue.length}건`);
    return { text: others.length ? others.join('\n') : '지금 사무실에 다른 직원이 없습니다.' };
  }
  if (name === 'express') {
    if (!EMOTIONS.includes(args.emotion)) return { text: `emotion은 ${EMOTIONS.join(', ')} 중 하나여야 합니다.`, isError: true };
    broadcast('emote', { id: e.id, kind: args.emotion });
    return { text: '화면에 표현했습니다.' };
  }
  if (name === 'go_to_sleep') {
    e.resting = true;
    return { text: '알겠습니다. 이번 답을 마치면 숙소로 가서 잡니다. 사용자에게 짧게 인사하고 답을 마치세요.' };
  }
  if (name === 'ask_colleague' || name === 'reveal_together' || name === 'assign_colleague') {
    const wanted = String(args.name ?? '').trim().toLowerCase();
    const target = [...emps.values()].find((o) => o.id !== e.id && o.name.toLowerCase() === wanted);
    if (!target) return { text: `"${args.name}"라는 동료가 없습니다. list_colleagues로 이름을 확인하세요.`, isError: true };
    if (name === 'assign_colleague') return assignColleague(e, target, String(args.message ?? '').trim());
    if (blockedOn(target, e.id)) return { text: `${target.name}은(는) 지금 당신의 답을 기다리는 중이라 요청을 받을 수 없습니다.`, isError: true };
    if (name === 'reveal_together') return revealTogether(e, target, args);
    e.waitingOn = target.id;
    setActivity(e, 'collab', `💬 ${target.name}에게 요청`, target.id);
    const message = String(args.message ?? '');
    addLog(e, 'ask', message, target.name);
    const reply = await new Promise((resolve) => enqueue(target, {
      text: message, from: e.name, resolve,
      prompt: `[동료 "${e.name}"의 요청]\n${message}`,
    }));
    e.waitingOn = null;
    addLog(e, 'reply', reply.text, target.name);
    if (e.current) setActivity(e, 'think');
    return reply;
  }
  if (name === 'team_memo_read' || name === 'team_memo_append') {
    const team = teams.get(e.teamId);
    if (!team) return { text: '팀에 속해 있지 않아 팀 메모가 없습니다.', isError: true };
    if (name === 'team_memo_read') return { text: team.memo.trim() || '(팀 메모가 비어 있습니다.)' };
    const text = String(args.text ?? '').trim().slice(0, 1000);
    if (!text) return { text: 'text 인자에 남길 내용을 넣으세요.', isError: true };
    if (team.memo.length + text.length > MEMO_LIMIT) return { text: '팀 메모가 가득 찼습니다. 사용자에게 메모 정리를 요청하세요.', isError: true };
    const wasUpToDate = e.memoSeen === team.memo.trim();
    const stamp = new Date().toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    team.memo = `${team.memo.trimEnd()}\n- [${stamp} ${e.name}] ${text}`.trimStart() + '\n';
    if (wasUpToDate) e.memoSeen = team.memo.trim();
    save();
    pushTeam(team);
    return { text: '팀 메모에 기록했습니다.' };
  }
  return { text: `알 수 없는 도구: ${name}`, isError: true };
}

async function rpc(e, msg, signal) {
  const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize': return ok({
      protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'office', version: '1.0.0' },
    });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: MCP_TOOLS });
    case 'tools/call': {
      const out = await callTool(e, msg.params?.name, msg.params?.arguments, signal);
      return ok({ content: [{ type: 'text', text: out.text }], isError: Boolean(out.isError) });
    }
    default: return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } };
  }
}

async function handleMcp(req, res, e) {
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
  const body = await readJson(req);
  const requests = (Array.isArray(body) ? body : [body]).filter((m) => m && m.method && m.id !== undefined);
  if (!requests.length) { res.writeHead(202).end(); return; }
  if (requests.some((m) => m.method === 'tools/call')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    // Tells a waiting tool that the caller has gone. Also fires after a normal end, when nothing waits any more.
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    // Claude Code aborts a tool call that shows no progress for 5 minutes, so a long wait reports progress.
    let tick = 0;
    const beat = setInterval(() => {
      res.write(': keepalive\n\n');
      tick += 1;
      for (const m of requests) {
        const progressToken = m.params?._meta?.progressToken;
        if (progressToken === undefined) continue;
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: tick, message: '답을 기다리는 중' } })}\n\n`);
      }
    }, 15000);
    for (const m of requests) res.write(`event: message\ndata: ${JSON.stringify(await rpc(e, m, gone.signal))}\n\n`);
    clearInterval(beat);
    res.end();
    return;
  }
  const out = await Promise.all(requests.map((m) => rpc(e, m)));
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(Array.isArray(body) ? out : out[0]));
}

function readJson(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { raw += c; if (raw.length > limit) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (err) { reject(err); } });
    req.on('error', reject);
  });
}

class UserError extends Error {}

/** Stored memos end with exactly one newline (or are empty), so an append always extends the previous text. */
const normalizeMemo = (memo) => (memo.trim() ? `${memo.trimEnd()}\n` : '');

/**
 * The admin panel: the development routine without a command window. Every action is fixed; nothing the
 * browser sends becomes a command, a path or an argument.
 *
 * The development copy is `<ROOT>-dev` when it is a git folder, or OFFICE_DEV_DIR. The copy itself has no
 * copy of its own, so it can never deploy anywhere.
 */
const DEV_DIR = (() => {
  const dir = process.env.OFFICE_DEV_DIR ? resolvePath(process.env.OFFICE_DEV_DIR) : `${ROOT}-dev`;
  return dir !== ROOT && existsSync(join(dir, '.git')) && existsSync(join(dir, 'server.mjs')) ? dir : '';
})();
const DEV_PORT = PORT + 1;
/** Started by start.command / start.bat, which run the office again when it ends with this code. */
const SUPERVISED = process.env.OFFICE_SUPERVISED === '1';
const RESTART_CODE = 75;
/** Like `run`, for steps that may take longer than a status check (checks, pull). */
const runLong = (cmd, args, cwd, timeout = 120000) => new Promise((resolve) => {
  execFile(cmd, args, { cwd, encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 },
    (err, out, errOut) => resolve({ ok: !err, out: `${String(out ?? '')}${String(errOut ?? '')}`.trim() }));
});
const gitLong = (cwd, ...args) => runLong(GIT, [...GIT_GUARD, ...args], cwd);
/** The development server this office started, and the last lines it printed. */
let devProc = null;
let devOut = [];
/** The last check of the development copy, with the state it was run on: deploying needs a pass of the current state. */
let lastCheck = null;
const DEV_CHECKS = [
  ['server.mjs', ['--check', 'server.mjs']],
  ['public/office.js', ['--check', 'public/office.js']],
  ['public/scene.js', ['--check', 'public/scene.js']],
  ['public/sound.js', ['--check', 'public/sound.js']],
  ['tools/pathtest.mjs', ['tools/pathtest.mjs']],
];
/** Whether some office answers on a port (the development one, started here or elsewhere). */
const answers = (port) => new Promise((resolve) => {
  const req = http.get({ host: '127.0.0.1', port, path: '/style.css', timeout: 1500, headers: { Host: `127.0.0.1:${port}` } }, (res) => { res.resume(); resolve(res.statusCode === 200); });
  req.on('error', () => resolve(false));
  req.on('timeout', () => { req.destroy(); resolve(false); });
});
/** Who would lose work if the office restarted now. */
function busyList() {
  const busy = [];
  for (const e of emps.values()) {
    const why = [e.current ? '일하는 중' : '', e.queue.length ? `대기 ${e.queue.length}건` : '', e.questions.length ? '질문 대기' : '', e.permits.length ? '승인 대기' : ''].filter(Boolean);
    if (why.length) busy.push(`${e.name}: ${why.join(', ')}`);
  }
  if (meeting) busy.push(`회의 진행 중: ${meeting.topic}`);
  return busy;
}
/** The state of both repositories as the panel shows it and as deploying checks it. */
async function repoState() {
  const head = async (dir) => { const r = await git(dir, 'rev-parse', 'HEAD'); return r.ok ? r.out.trim() : ''; };
  const prod = { head: await head(ROOT), dirty: (await git(ROOT, 'status', '--short')).out.trim() };
  if (!DEV_DIR) return { prod, dev: null };
  const branch = (await git(DEV_DIR, 'rev-parse', '--abbrev-ref', 'HEAD')).out.trim();
  const dev = { dir: DEV_DIR, branch, head: await head(DEV_DIR), dirty: (await git(DEV_DIR, 'status', '--short')).out.trim(), commits: [], fastForward: false };
  // The office's HEAD came from the copy, so the copy knows it; when it does not, the two have parted.
  if (prod.head && (await git(DEV_DIR, 'cat-file', '-e', `${prod.head}^{commit}`)).ok) {
    dev.fastForward = (await git(DEV_DIR, 'merge-base', '--is-ancestor', prod.head, 'HEAD')).ok;
    if (dev.fastForward) dev.commits = (await git(DEV_DIR, 'log', '--oneline', '--no-decorate', `${prod.head}..HEAD`)).out.trim().split('\n').filter(Boolean);
  }
  return { prod, dev };
}
const backupPrefix = `${basename(ROOT)}-data-backup-`;
function dirSize(dir) {
  let total = 0;
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, name.name);
    total += name.isDirectory() ? dirSize(path) : statSync(path).size;
  }
  return total;
}
function backupList() {
  const parent = dirname(ROOT);
  return readdirSync(parent, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith(backupPrefix))
    .map((d) => { const path = join(parent, d.name); let size = 0; try { size = dirSize(path); } catch { /* unreadable: shown as 0 */ } return { name: d.name, size, t: statSync(path).mtimeMs }; })
    .sort((a, b) => b.t - a.t);
}
/** Copies data/ beside the office after writing out everything still held in memory. */
function backupData() {
  saveLogsNow();
  saveUsageNow();
  save();
  saveCards();
  const d = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const name = `${backupPrefix}${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
  cpSync(DATA, join(dirname(ROOT), name), { recursive: true, errorOnExist: true, force: false });
  return name;
}
/** Ends this office so the launcher starts it again; the answer to the request goes out first. */
function restartSoon() {
  setTimeout(() => shutdown(RESTART_CODE), 500);
}
const notRestartable = () => (!SUPERVISED ? 'start.command(윈도우는 start.bat)으로 띄운 사무실만 다시 시작할 수 있습니다. 지금은 node server.mjs로 직접 띄워져 있습니다.' : '');

const api = {
  /** Everything the admin panel shows. */
  async adminStatus() {
    const repos = await repoState();
    const devRunning = Boolean(devProc) || (DEV_DIR ? await answers(DEV_PORT) : false);
    return {
      port: PORT, supervised: SUPERVISED, restartBlock: notRestartable(), busy: busyList(),
      dev: DEV_DIR ? { dir: DEV_DIR, port: DEV_PORT, state: devProc ? 'mine' : devRunning ? 'outside' : 'off', out: devOut.slice(-12) } : null,
      repos, check: lastCheck, backups: backupList().slice(0, 10),
    };
  },
  adminDevStart() {
    if (!DEV_DIR) throw new UserError('개발 사본이 없습니다.');
    if (devProc) return {};
    devOut = [];
    const env = { ...process.env, OFFICE_PORT: String(DEV_PORT) };
    for (const key of ['OFFICE_OPEN', 'OFFICE_SUPERVISED', 'OFFICE_DEV_DIR']) delete env[key];
    const proc = spawn(process.execPath, ['server.mjs'], { cwd: DEV_DIR, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...(IS_WIN ? {} : { detached: true }) });
    devProc = proc;
    const keep = (chunk) => { devOut.push(...String(chunk).split(/\r?\n/).filter(Boolean)); devOut = devOut.slice(-40); };
    proc.stdout.setEncoding('utf8').on('data', keep);
    proc.stderr.setEncoding('utf8').on('data', keep);
    proc.on('error', (err) => keep(err.message));
    proc.on('close', (code) => { if (devProc === proc) devProc = null; keep(`(종료 코드 ${code})`); });
    return {};
  },
  adminDevStop() {
    if (!devProc) throw new UserError('이 사무실이 띄운 개발 서버가 없습니다.');
    killTree(devProc);
    return {};
  },
  /** The development copy's syntax checks and path test. */
  async adminCheck() {
    if (!DEV_DIR) throw new UserError('개발 사본이 없습니다.');
    const state = await repoState();
    const items = [];
    for (const [name, args] of DEV_CHECKS) {
      const r = await runLong(process.execPath, args, DEV_DIR, 60000);
      items.push({ name, ok: r.ok, out: r.out.slice(-2000) });
    }
    lastCheck = { at: Date.now(), head: state.dev.head, dirty: state.dev.dirty, ok: items.every((i) => i.ok), items };
    return lastCheck;
  },
  adminBackup() {
    return { name: backupData(), backups: backupList().slice(0, 10) };
  },
  /**
   * Brings the development copy's commits into this office and restarts it: backup, fast-forward pull,
   * restart, stopping at the first step that fails. `prodHead` and `devHead` are what the screen showed;
   * if either has moved since, nothing happens.
   */
  async adminApply({ prodHead, devHead }) {
    if (!DEV_DIR) throw new UserError('개발 사본이 없습니다.');
    const block = notRestartable();
    if (block) throw new UserError(block);
    const { prod, dev } = await repoState();
    if (prodHead !== prod.head || devHead !== dev.head) throw new UserError('화면을 연 뒤에 저장소가 바뀌었습니다. 새로고침한 뒤 다시 확인하세요.');
    const why = [
      !lastCheck || lastCheck.head !== dev.head || lastCheck.dirty !== dev.dirty ? '지금 개발 사본 상태로 검사를 돌리지 않았습니다' : !lastCheck.ok ? '검사에 실패한 항목이 있습니다' : '',
      dev.dirty ? '개발 사본에 커밋하지 않은 변경이 있습니다' : '',
      prod.dirty ? '운영 폴더에 커밋하지 않은 변경이 있습니다' : '',
      !dev.fastForward ? '운영 폴더가 개발 사본에서 갈라져 있어 그대로 가져올 수 없습니다(fast-forward 불가)' : '',
      !dev.commits.length ? '가져올 커밋이 없습니다' : '',
      ...busyList().map((b) => `작업 중: ${b}`),
    ].filter(Boolean);
    if (why.length) throw new UserError(`반영하지 않았습니다.\n- ${why.join('\n- ')}`);
    const backup = backupData();
    const pulled = await gitLong(ROOT, 'pull', '--ff-only', DEV_DIR, dev.branch);
    if (!pulled.ok) throw new UserError(`data는 ${backup}에 백업했지만 가져오기에 실패해 재시작하지 않았습니다.\n${pulled.out.slice(-1500)}`);
    restartSoon();
    return { backup, pulled: pulled.out.slice(-1500), commits: dev.commits };
  },
  /** Restarts this office when nobody would lose work by it. */
  adminRestart() {
    const block = notRestartable();
    if (block) throw new UserError(block);
    const busy = busyList();
    if (busy.length) throw new UserError(`지금 다시 시작하면 끊기는 일이 있습니다.\n- ${busy.join('\n- ')}`);
    restartSoon();
    return {};
  },
  hire({ name, role, cwd, model = '', effort = '', mode = 'auto', teamId = '', teamName = '' }) {
    name = String(name ?? '').trim().slice(0, 16);
    role = String(role ?? '').trim().slice(0, 40);
    teamName = String(teamName ?? '').trim().slice(0, 20);
    const joining = teamId ? teams.get(teamId) : null;
    if (teamId && !joining) throw new UserError('팀을 찾을 수 없습니다.');
    cwd = joining ? joining.cwd : cleanPath(cwd);
    if (!name) throw new UserError('이름을 입력하세요.');
    if ([...emps.values()].some((o) => o.name.toLowerCase() === name.toLowerCase())) throw new UserError('같은 이름의 직원이 이미 있습니다.');
    if (!cwd || !existsSync(cwd) || !statSync(cwd).isDirectory()) throw new UserError('작업 폴더를 찾을 수 없습니다.');
    if (!Object.hasOwn(MODES, mode) || !MODELS.has(model)) throw new UserError('모델 또는 권한 모드가 올바르지 않습니다.');
    if (!EFFORTS.has(effort)) throw new UserError('고를 수 없는 노력 수준입니다.');
    cwd = resolvePath(cwd);
    if (teamName && [...teams.values()].some((t) => t.name.toLowerCase() === teamName.toLowerCase())) throw new UserError('같은 이름의 팀이 이미 있습니다.');
    const used = new Set([...emps.values()].map((o) => o.desk));
    const desk = [...Array(MAX_DESKS).keys()].find((d) => !used.has(d));
    if (desk === undefined) throw new UserError(`책상이 꽉 찼습니다 (최대 ${MAX_DESKS}명).`);
    let team = joining;
    if (!team && teamName) {
      team = { id: randomBytes(4).toString('hex'), name: teamName, cwd, color: TEAM_COLORS[teams.size % TEAM_COLORS.length], memo: '' };
      teams.set(team.id, team);
      pushTeam(team);
    }
    const rnd = (n) => Math.floor(Math.random() * n);
    const e = {
      id: randomBytes(4).toString('hex'), name, role, cwd, model, actualModel: '', effort, mode, desk, cost: 0, jobs: 0, teamId: team?.id ?? null,
      sessionId: randomUUID(), started: false, token: randomBytes(16).toString('hex'),
      look: { skin: rnd(4), hair: rnd(6), style: rnd(4), shirt: desk, glasses: rnd(4) === 0 },
      ...freshRuntime(),
    };
    emps.set(e.id, e);
    save();
    broadcast('hired', { ...view(e), log: [], cards: [] });
    addLog(e, 'sys', `${name} 출근!`);
    return { id: e.id };
  },
  command({ id, text, images, files }) {
    const e = need(id);
    text = String(text ?? '').trim();
    images = Array.isArray(images) ? images : [];
    files = Array.isArray(files) ? files : [];
    if (files.length > FILE_MAX) throw new UserError(`파일은 한 번에 ${FILE_MAX}개까지 보낼 수 있습니다.`);
    if (!files.every((ref) => typeof ref === 'string' && FILE_REF.test(ref) && existsSync(join(FILES, ref)))) throw new UserError('첨부한 파일을 찾을 수 없습니다. 다시 첨부하세요.');
    if (images.length > UPLOAD_MAX) throw new UserError(`이미지는 한 번에 ${UPLOAD_MAX}장까지 보낼 수 있습니다.`);
    if (!images.every((name) => typeof name === 'string' && UPLOAD_NAME.test(name) && existsSync(join(UPLOADS, name)))) throw new UserError('첨부한 이미지를 찾을 수 없습니다. 다시 첨부하세요.');
    if (!text && !images.length && !files.length) throw new UserError('명령을 입력하세요.');
    // Attached files reach the employee as paths to open; the conversation shows their names.
    const fileNote = files.length ? `\n\n[첨부 파일]\n${files.map((ref) => `- ${join(FILES, ref)}`).join('\n')}\n필요하면 Read 도구로 열어 확인하라.` : '';
    const fallback = images.length ? '첨부한 이미지를 확인하라.' : '첨부한 파일을 확인하라.';
    enqueue(e, {
      text: text || (images.length ? '(이미지 첨부)' : '(파일 첨부)'), prompt: `${text || fallback}${fileNote}`, from: '나',
      ...(images.length ? { images } : {}), ...(files.length ? { files } : {}),
    });
    return {};
  },
  /** Keeps one image the user is about to send. `data` is the file in base64. */
  upload({ data }) {
    if (typeof data !== 'string' || data.length > UPLOAD_BYTES * 1.4) throw new UserError('이미지는 장당 5MB까지 보낼 수 있습니다.');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > UPLOAD_BYTES) throw new UserError('이미지는 장당 5MB까지 보낼 수 있습니다.');
    const kind = bytes.length >= 12 && Object.keys(UPLOAD_KINDS).find((ext) => UPLOAD_KINDS[ext][1](bytes));
    if (!kind) throw new UserError('png, jpg, gif, webp 이미지만 보낼 수 있습니다.');
    mkdirSync(UPLOADS, { recursive: true });
    const file = `${randomBytes(8).toString('hex')}.${kind}`;
    writeFileSync(join(UPLOADS, file), bytes);
    return { file };
  },
  /** Keeps one non-image file the user is about to send. `data` is the file in base64, `name` its original name. */
  uploadFile({ data, name }) {
    if (typeof data !== 'string' || data.length > FILE_BYTES * 1.4) throw new UserError('파일은 하나에 10MB까지 보낼 수 있습니다.');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > FILE_BYTES) throw new UserError('파일은 하나에 10MB까지 보낼 수 있습니다.');
    const ref = `${randomBytes(8).toString('hex')}/${safeFileName(name)}`;
    mkdirSync(join(FILES, ref, '..'), { recursive: true });
    writeFileSync(join(FILES, ref), bytes);
    return { file: ref, size: bytes.length };
  },
  /** Answers a question at once from a throwaway copy of the session. A waiting instruction (`n`) is taken out of the queue and asked instead. */
  askNow({ id, n, text }) {
    const e = need(id);
    const job = n === undefined ? null : e.queue.find((item) => item.n === n && item.from === '나');
    if (n !== undefined && !job) throw new UserError('이미 처리가 시작되었거나 없는 지시입니다.');
    const words = String(job?.text ?? text ?? '').trim();
    if (!words) throw new UserError('할 말을 입력하세요.');
    if (!e.current || !e.proc || e.closing) throw new UserError('지금 하고 있는 일이 없습니다. 보내기로 지시하세요.');
    if (e.current.from === '회의') throw new UserError('회의 발언 중에는 끼워 넣을 수 없습니다. 보내기로 예약하세요.');
    if (job) e.queue.splice(e.queue.indexOf(job), 1);
    if (job) setTask(job.task, { state: 'stopped', result: '할 일로 따로 하지 않고 "지금 묻기"로 하던 일에 끼워 넣었습니다.' });
    steer(e, words);
    return {};
  },
  /**
   * Starts the employee over: a new session, so it forgets the conversation. The chat log and result cards on
   * screen stay; the guideline and team memo are given again with the next instruction. Only when idle.
   */
  resetChat({ id }) {
    const e = need(id);
    const busy = busyWhy(e);
    if (busy.length) throw new UserError(`지금은 새 대화를 시작할 수 없습니다: ${busy.join(', ')}.`);
    retireProc(e);
    // The same reset recoverLostSession does; old notices about a role change are moot in a new conversation.
    e.sessionId = randomUUID();
    e.started = false;
    e.memoSeen = null;
    e.roleBefore = null;
    e.ctx = null;
    save();
    addLog(e, 'sys', '새 대화를 시작했습니다. 이전 맥락은 이어지지 않습니다.');
    pushEmp(e);
    return {};
  },
  /** Asks Claude Code to summarise the conversation (/compact) so later turns read less. Only when idle. */
  compact({ id }) {
    const e = need(id);
    const busy = busyWhy(e);
    if (busy.length) throw new UserError(`지금은 압축할 수 없습니다: ${busy.join(', ')}.`);
    if (!e.started) throw new UserError('아직 대화가 없어 압축할 것이 없습니다.');
    enqueue(e, { compact: true, from: '압축', text: '대화 압축', prompt: '/compact' });
    return {};
  },
  /** Withdraws one of the user's own waiting instructions. */
  unqueue({ id, n }) {
    const e = need(id);
    const job = e.queue.find((item) => item.n === n && item.from === '나');
    if (!job) throw new UserError('이미 처리가 시작되었거나 없는 지시입니다.');
    e.queue.splice(e.queue.indexOf(job), 1);
    setTask(job.task, { state: 'stopped', result: '시작하기 전에 취소되었습니다.' });
    pushEmp(e);
    return {};
  },
  stop({ id }) { stopWork(need(id)); return {}; },
  /**
   * Changes an employee's role, model or permission level without dismissing them. While a job is running
   * (or waiting for approval) the change is held and applied when that job ends.
   */
  update({ id, role, model, mode, effort }) {
    const e = need(id);
    if (typeof role !== 'string' || typeof model !== 'string' || typeof mode !== 'string') throw new UserError('직무, 모델, 권한을 모두 보내야 합니다.');
    role = role.trim();
    if (role.length > 40) throw new UserError('직무는 40자까지 쓸 수 있습니다.');
    if (!MODELS.has(model)) throw new UserError('고를 수 없는 모델입니다.');
    if (!Object.hasOwn(MODES, mode)) throw new UserError('고를 수 없는 권한입니다.');
    // A screen from before effort could be chosen sends none: the current one stays.
    effort ??= e.effort ?? '';
    if (!EFFORTS.has(effort)) throw new UserError('고를 수 없는 노력 수준입니다.');
    const edit = { role, model, mode, effort };
    if (!editText(e, edit)) {
      if (e.pendingEdit) { e.pendingEdit = null; save(); addLog(e, 'sys', '예약한 설정 변경을 취소했습니다.'); pushEmp(e); }
      return { applied: false, changed: false };
    }
    if (e.current) {
      e.pendingEdit = edit;
      save();
      addLog(e, 'sys', `설정 변경을 예약했습니다: ${editText(e, edit)}. 지금 하는 일이 끝나면 적용합니다.`);
      pushEmp(e);
      return { applied: false, changed: true };
    }
    applyEdit(e, edit);
    return { applied: true, changed: true };
  },
  /**
   * Saves the guideline every employee follows. `base` is the save the editor started from, so two open
   * editors cannot silently overwrite each other.
   */
  commonSave({ text, base }) {
    if (typeof text !== 'string') throw new UserError('공통 지침 내용을 보내야 합니다.');
    text = text.trim();
    if (text.length > COMMON_LIMIT) throw new UserError(`공통 지침은 ${COMMON_LIMIT}자까지 쓸 수 있습니다(지금 ${text.length}자). 모든 지시에 함께 읽히는 글이라 짧게 유지해야 합니다.`);
    if (base !== common.rev) throw new UserError('공통 지침이 다른 곳에서 먼저 바뀌어 저장하지 못했습니다. 입력한 내용을 복사해 둔 뒤 창을 다시 열어 주세요.');
    if (text === common.text) return { rev: common.rev, changed: false };
    common = { text, rev: Math.max(Date.now(), common.rev + 1) };
    writeJson(COMMON, JSON.stringify(common, null, 2));
    broadcast('common', common);
    return { rev: common.rev, changed: true };
  },
  /** Saves the notepad. `base` is the save the screen last had, as with the guideline. */
  notesSave({ text, base }) {
    if (typeof text !== 'string') throw new UserError('메모 내용을 보내야 합니다.');
    if (text.length > NOTES_LIMIT) throw new UserError(`메모장은 ${NOTES_LIMIT}자까지 쓸 수 있습니다(지금 ${text.length}자).`);
    if (base !== notes.rev) throw new UserError('메모장이 다른 곳에서 먼저 바뀌어 저장하지 못했습니다. 입력한 내용을 복사해 둔 뒤 메모장을 다시 열어 주세요.');
    if (text === notes.text) return { rev: notes.rev };
    notes = { text, rev: Math.max(Date.now(), notes.rev + 1) };
    writeJson(NOTES, JSON.stringify(notes));
    broadcast('notes', notes);
    return { rev: notes.rev };
  },
  /** The whole text of a conversation entry the log had to cut. */
  fullText({ id, n }) {
    const text = need(id).full.get(n);
    if (text === undefined) throw new UserError('이 글의 전체 원문은 보관되어 있지 않습니다. 보관 한도를 넘어 지워졌거나 이전 버전에서 남긴 기록입니다.');
    return { text };
  },
  /** Marks result cards as looked at: one card, or all of an employee's when `card` is left out. */
  cardSeen({ id, card }) {
    const e = need(id);
    const fresh = e.cards.filter((c) => !c.seen && (card === undefined || c.id === card));
    if (!fresh.length) return {};
    for (const c of fresh) c.seen = true;
    saveCards();
    pushCards(e);
    return {};
  },
  /**
   * One file a card lists, for the viewer. Like `diff`, the file is named by the card and its position only.
   * md and text come back as text; html, images and pdf get a /preview address (html also its source).
   */
  preview({ id, card, file }) {
    const e = need(id);
    const entry = cardFile(e, card, file);
    if (!entry) throw new UserError('이 작업에 기록된 파일이 아닙니다.');
    const path = String(entry.path ?? '');
    const none = (note, size = 0) => ({ path, kind: 'none', size, note });
    if (typeof entry.abs !== 'string' || !isAbsolute(entry.abs)) return none('이 카드에는 파일 위치가 기록되어 있지 않습니다.');
    if (!existsSync(entry.abs)) return none('파일이 지금은 없습니다. 지워졌거나 다른 곳으로 옮겨졌을 수 있습니다.');
    const stat = statSync(entry.abs);
    if (!stat.isFile()) return none('파일이 아니라 폴더입니다.');
    const kind = previewKind(entry.abs);
    const size = stat.size;
    if (kind === 'none') return none(`미리보기를 지원하지 않는 형식입니다(.${basename(entry.abs).split('.').pop()}). 탐색기에서 열어 주세요.`, size);
    const url = `/preview/${e.id}/${card}/${file}`;
    const readText = () => {
      // Enough bytes for the character limit even in a multi-byte script, and never the whole of a huge file.
      const buf = headBytes(entry.abs, Math.min(size, PREVIEW_TEXT_LIMIT * 4));
      const text = buf.toString('utf8');
      return { text: text.slice(0, PREVIEW_TEXT_LIMIT), truncated: text.length > PREVIEW_TEXT_LIMIT || buf.length < size };
    };
    if (kind === 'md' || kind === 'text') return { path, kind, size, ...readText() };
    if (size > PREVIEW_BYTES) return none(`파일이 ${Math.round(size / 1048576)}MB로 너무 커서 미리보기할 수 없습니다(${PREVIEW_BYTES / 1048576}MB까지). 탐색기에서 열어 주세요.`, size);
    return { path, kind, size, url, ...(kind === 'html' ? readText() : {}) };
  },
  /**
   * The diff of one file a card lists. The file is named by its position in the card, never by a path
   * from the browser, so this cannot be used to read anything a job did not record.
   */
  async diff({ id, card, file }) {
    const found = need(id).cards.find((c) => c.id === card);
    const entry = Number.isInteger(file) ? found?.files[file] : undefined;
    if (!entry) throw new UserError('이 작업에 기록된 파일이 아닙니다.');
    const none = (why) => ({ path: String(entry.path ?? ''), note: `diff 없음: ${why}` });
    if (typeof entry.abs !== 'string' || !isAbsolute(entry.abs)) return none('이 카드에는 파일 위치가 기록되어 있지 않습니다.');
    const dir = dirname(entry.abs);
    if (!existsSync(dir)) return none('파일이 있던 폴더가 지금은 없습니다.');
    const top = await git(dir, 'rev-parse', '--show-toplevel');
    if (top.unsafe) return none('이 폴더의 git 설정이 다른 프로그램을 실행하게 되어 있어, 안전을 위해 git을 쓰지 않았습니다.');
    if (!top.ok) return none('git으로 관리하지 않는 폴더라서 바뀐 내용을 비교할 수 없습니다.');
    const name = basename(entry.abs);
    const sinceStart = Boolean(found.base) && found.root === top.out.trim();
    let out = await git(dir, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', sinceStart ? found.base : 'HEAD', '--', name);
    if (!out.ok) out = await git(dir, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--', name); // a folder with no commit yet
    let text = out.out;
    let tooBig = out.tooBig;
    if (!tooBig && !text.trim() && existsSync(entry.abs) && !(await git(dir, 'ls-files', '--error-unmatch', '--', name)).ok) {
      // A new file git does not track yet: show it whole. This form of diff exits with 1 when there is a difference.
      const whole = await git(dir, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-index', '--', '/dev/null', name);
      text = whole.out;
      tooBig = whole.tooBig;
    }
    if (tooBig) return none('바뀐 내용이 너무 커서 여기에 표시할 수 없습니다. 터미널에서 git diff로 확인하세요.');
    if (!text.trim()) return none('비교 기준과 지금 내용이 같습니다. 되돌렸거나 git이 무시하는 파일일 수 있습니다.');
    return {
      path: entry.path, text: text.slice(0, DIFF_LIMIT), truncated: text.length > DIFF_LIMIT,
      note: sinceStart ? '이 작업을 시작할 때의 커밋과 지금 파일을 비교한 내용입니다.' : '마지막 커밋과 지금 파일을 비교한 내용입니다.',
    };
  },
  /**
   * Answers the approval request the employee is showing. `always` also approves the rest of this job.
   * `key` names the request the user was looking at: if it timed out or was withdrawn meanwhile, the
   * answer must not land on the next request, which the user has not seen yet.
   */
  permit({ id, key, allow, always }) {
    const e = need(id);
    const permit = e.permits[0];
    if (!permit) throw new UserError('대기 중인 승인 요청이 없습니다. 이미 처리되었거나 시간이 지나 거부되었습니다.');
    if (key !== permit.requestId) throw new UserError('보고 있던 승인 요청은 이미 끝났습니다. 지금 표시된 요청을 확인하고 다시 선택하세요.');
    if (allow && always) {
      e.autoAllow = true;
      for (const waiting of [...e.permits]) answerPermit(e, waiting, true);
      addLog(e, 'sys', `허용했습니다 (이번 작업이 끝날 때까지 모두 허용): ${permit.label}`);
    } else {
      answerPermit(e, permit, Boolean(allow), '사용자가 이 작업을 허용하지 않았습니다. 다른 방법을 찾거나, 이 작업 없이 할 수 있는 만큼 진행하고 보고하세요.');
      addLog(e, 'sys', `${allow ? '허용했습니다' : '거부했습니다'}: ${permit.label}`);
    }
    afterPermit(e);
    return {};
  },
  /**
   * Answers a question an employee asked with ask_user. `key` names the question the user was looking
   * at, so an answer can never land on a different one.
   */
  answer({ id, key, text }) {
    const e = need(id);
    const q = e.questions.find((item) => item.key === key);
    if (!q) throw new UserError('이 질문은 이미 닫혔습니다. 이미 답했거나 작업이 중지되었습니다.');
    if (typeof text !== 'string' || !text.trim()) throw new UserError('답을 입력하세요.');
    text = text.trim();
    if (text.length > ANSWER_TEXT) throw new UserError(`답은 ${ANSWER_TEXT}자까지 쓸 수 있습니다(지금 ${text.length}자).`);
    settleQuestion(e, q, { text: `사용자의 답: ${text}` });
    addLog(e, 'answer', text, '나');
    afterQuestion(e);
    return {};
  },
  /** The same instruction to every member of a team. */
  teamCommand({ id, text }) {
    if (!teams.has(id)) throw new UserError('팀을 찾을 수 없습니다.');
    text = String(text ?? '').trim();
    if (!text) throw new UserError('지시 내용을 입력하세요.');
    const members = [...emps.values()].filter((e) => e.teamId === id);
    if (!members.length) throw new UserError('팀원이 없습니다.');
    for (const e of members) enqueue(e, { text, prompt: text, from: '나' });
    return { count: members.length };
  },
  /** The user speaks in the running meeting; everyone who talks after this hears it first. */
  meetingSay({ text }) {
    if (!meeting) throw new UserError('진행 중인 회의가 없습니다.');
    text = String(text ?? '').trim().slice(0, 2000);
    if (!text) throw new UserError('할 말을 입력하세요.');
    if (meeting.status !== 'running') throw new UserError('회의록을 쓰는 중입니다. 끝난 뒤에 "이어서 회의"로 지시하세요.');
    meeting.turns.push({ name: '나', text, round: meeting.round, user: true });
    meeting.userSpoke = true;
    pushMeeting();
    return {};
  },
  /** Reopens a finished meeting with a new instruction: same people, earlier minutes carried over, new minutes at the end. */
  meetingContinue({ id, text, rounds }) {
    if (meeting) throw new UserError('이미 진행 중인 회의가 있습니다.');
    const old = meetings.find((item) => item.id === id);
    if (!old) throw new UserError('회의를 찾을 수 없습니다.');
    text = String(text ?? '').trim().slice(0, 2000);
    if (!text) throw new UserError('추가로 지시할 내용을 입력하세요.');
    const people = old.ids.map((empId) => emps.get(empId)).filter(Boolean);
    if (people.length < 2) throw new UserError('이 회의의 참석자가 두 명 이상 남아 있지 않습니다.');
    // The continued meeting ends with a new proposal, which would take the board away from jobs still under way.
    if (planItems(old).some(taskOpen)) throw new UserError('이 회의에서 배정한 할 일이 아직 진행 중입니다. 모두 끝난 뒤에 이어서 회의하세요.');
    const recap = old.plan?.status === 'approved' ? planItems(old).map((item) => `- ${item.name}: ${item.todo} → ${TASK_RESULT[item.state] ?? item.state}${item.result ? ` (${item.result})` : ''}`).join('\n') : '';
    const more = Math.min(3, Math.max(1, Number(rounds) || 1));
    const lastRound = old.turns.at(-1)?.round ?? old.rounds;
    const m = {
      ...old, ids: people.map((e) => e.id), names: people.map((e) => e.name), turns: [...old.turns],
      from: old.turns.length, round: lastRound + 1, rounds: lastRound + more, research: old.research ?? true,
      status: 'running', speakerId: null, endedAt: null, note: '', stopped: false,
      // The earlier proposal goes; what came of it is told to the meeting, and a new one follows the new minutes.
      plan: undefined, taskRecap: recap.slice(0, 4000),
    };
    m.turns.push({ name: '나', text, round: m.round, user: true });
    meetings = meetings.filter((item) => item.id !== id);
    openMeeting(m);
    return { id: m.id };
  },
  meetingStart({ ids, topic, rounds, research = true, host }) {
    if (meeting) throw new UserError('이미 진행 중인 회의가 있습니다.');
    topic = String(topic ?? '').trim().slice(0, 300);
    if (!topic) throw new UserError('회의 주제를 입력하세요.');
    const people = [...new Set(Array.isArray(ids) ? ids : [])].map((id) => emps.get(id)).filter(Boolean);
    if (people.length < 2) throw new UserError('회의에는 두 명 이상이 필요합니다.');
    if (people.length > MEETING_SEATS) throw new UserError(`회의는 최대 ${MEETING_SEATS}명까지 참석할 수 있습니다.`);
    openMeeting({
      id: randomBytes(4).toString('hex'), topic, rounds: Math.min(3, Math.max(1, Number(rounds) || 2)), round: 1, from: 0,
      ids: people.map((e) => e.id), names: people.map((e) => e.name), speakerId: null, turns: [], minutes: '',
      research: Boolean(research), status: 'running', startedAt: Date.now(), endedAt: null, stopped: false,
      // Who writes the minutes and proposes the jobs. The first participant unless the user chose one.
      hostId: people.some((e) => e.id === host) ? host : people[0].id,
    });
    return { id: meeting.id };
  },
  /**
   * Approves a meeting's plan as the user left it and hands every item to its employee. `items` is the
   * list as edited on screen; `key` is the proposal it started from (null when entered by hand).
   */
  planApprove({ id, key = null, items }) {
    const m = meetings.find((item) => item.id === id);
    if (!m) throw new UserError('끝난 회의를 찾을 수 없습니다.');
    if (m.plan?.status === 'approved') throw new UserError('이 회의의 할 일은 이미 배정했습니다. 더 시킬 일은 "재지시"나 "이어서 회의"로 하세요.');
    if ((m.plan?.key ?? null) !== key) throw new UserError('배정안이 다른 곳에서 바뀌었습니다. 회의 창을 다시 열어 확인하세요.');
    if (!Array.isArray(items) || !items.length) throw new UserError('배정할 일이 없습니다. 한 건 이상 입력하세요.');
    if (items.length > PLAN_ITEMS) throw new UserError(`한 번에 ${PLAN_ITEMS}건까지 배정할 수 있습니다(지금 ${items.length}건).`);
    const rows = items.map((row, i) => {
      const e = emps.get(row?.empId);
      const todo = typeof row?.todo === 'string' ? row.todo.trim() : '';
      const done = typeof row?.done === 'string' ? row.done.trim() : '';
      if (!e) throw new UserError(`${i + 1}번째 줄의 담당 직원을 찾을 수 없습니다.`);
      if (!todo) throw new UserError(`${i + 1}번째 줄(${e.name})의 할 일이 비어 있습니다.`);
      if (todo.length > TODO_TEXT || done.length > DONE_TEXT) throw new UserError(`${i + 1}번째 줄이 너무 깁니다(할 일 ${TODO_TEXT}자, 완료 기준 ${DONE_TEXT}자까지).`);
      return { id: randomBytes(4).toString('hex'), empId: e.id, name: e.name, todo, done, state: 'waiting', result: '', cardId: null, redo: 0, run: 0 };
    });
    m.plan = { key: randomBytes(4).toString('hex'), status: 'approved', items: rows, approvedAt: Date.now() };
    for (const item of rows) sendTask(m, item);
    saveMeetings();
    broadcast('plan', { id: m.id, plan: m.plan });
    return { count: rows.length };
  },
  /** Drops a proposal without handing anything out. */
  planDismiss({ id, key }) {
    const m = meetings.find((item) => item.id === id);
    if (!m || m.plan?.status !== 'draft' || m.plan.key !== key) throw new UserError('이 배정안은 이미 처리되었습니다.');
    m.plan = { key: randomBytes(4).toString('hex'), status: 'dismissed' };
    saveMeetings();
    broadcast('plan', { id: m.id, plan: m.plan });
    return {};
  },
  /** Marks the "all jobs ended" report of a plan as looked at. */
  planSeen({ id }) {
    const m = meetings.find((item) => item.id === id);
    if (!m?.plan?.report) throw new UserError('확인할 보고가 없습니다.');
    m.plan.report.seen = true;
    // Looking at the report is looking at its jobs: their cards stop waiting too. Errors stay until dealt with.
    for (const e of emps.values()) {
      const fresh = e.cards.filter((card) => card.task?.meeting === id && !card.seen && !card.isError);
      if (!fresh.length) continue;
      for (const card of fresh) card.seen = true;
      pushCards(e);
    }
    saveCards();
    saveMeetings();
    broadcast('plan', { id: m.id, plan: m.plan });
    return {};
  },
  /** Sends one finished plan item back to its employee with the user's follow-up. Only the user does this, a limited number of times. */
  taskRedo({ id, item: itemId, text }) {
    const m = meetings.find((row) => row.id === id);
    const item = m?.plan?.status === 'approved' ? planItems(m).find((row) => row.id === itemId) : null;
    if (!item) throw new UserError('할 일을 찾을 수 없습니다.');
    if (taskOpen(item)) throw new UserError('아직 진행 중인 할 일입니다. 끝난 뒤에 재지시하세요.');
    if (!emps.has(item.empId)) throw new UserError(`${item.name} 직원이 더 이상 없어 재지시할 수 없습니다.`);
    if ((item.redo ?? 0) >= TASK_REDO) throw new UserError(`한 가지 할 일은 ${TASK_REDO}번까지 재지시할 수 있습니다. 더 필요하면 그 직원에게 직접 지시하세요.`);
    text = typeof text === 'string' ? text.trim() : '';
    if (!text) throw new UserError('재지시할 내용을 입력하세요.');
    if (text.length > TODO_TEXT) throw new UserError(`재지시는 ${TODO_TEXT}자까지 쓸 수 있습니다(지금 ${text.length}자).`);
    item.redo = (item.redo ?? 0) + 1;
    m.plan.report = null;
    sendTask(m, item, text);
    saveMeetings();
    broadcast('plan', { id: m.id, plan: m.plan });
    return {};
  },
  meetingStop() {
    if (!meeting) throw new UserError('진행 중인 회의가 없습니다.');
    meeting.stopped = true;
    endMeeting(meeting, '사용자가 회의를 종료했습니다.');
    return {};
  },
  /** Saves the user's memo edit. Lines employees appended since `base` was loaded are kept. */
  teamMemo({ id, memo, base }) {
    const team = teams.get(id);
    if (!team) throw new UserError('팀을 찾을 수 없습니다.');
    memo = normalizeMemo(String(memo ?? '').slice(0, MEMO_LIMIT));
    base = String(base ?? '');
    if (!team.memo.startsWith(base)) throw new UserError('메모가 다른 곳에서 수정되어 저장하지 못했습니다. 입력한 내용을 복사해 둔 뒤 팀 메모를 다시 열어 주세요.');
    team.memo = memo + team.memo.slice(base.length);
    save();
    pushTeam(team);
    return {};
  },
  teamDelete({ id }) {
    if (!teams.has(id)) throw new UserError('팀을 찾을 수 없습니다.');
    if ([...emps.values()].some((e) => e.teamId === id)) throw new UserError('팀원이 남아 있는 팀은 삭제할 수 없습니다.');
    teams.delete(id);
    save();
    broadcast('teamGone', { id });
    return {};
  },
  fire({ id }) {
    const e = need(id);
    stopWork(e);
    killProc(e);
    emps.delete(e.id);
    rmSync(join(DATA, `mcp-${e.id}.json`), { force: true });
    save();
    savePending();
    saveCards();
    fullDirty = true;
    saveLogsSoon();
    broadcast('gone', { id: e.id });
    return {};
  },
  pickFolder() {
    if (IS_WIN) return pickFolderWindows();
    if (pickerOpen) throw new UserError('폴더 선택 창이 이미 열려 있습니다. Dock이나 다른 창 뒤에 있는지 확인하세요.');
    // The native macOS folder dialog. Cancelling makes osascript exit with an error, which reads as "no path".
    const script = [
      'tell application "System Events" to activate',
      'tell application "System Events" to set picked to choose folder with prompt "직원의 작업 폴더 선택"',
      'POSIX path of picked',
    ];
    pickerOpen = true;
    return new Promise((resolve) => execFile('/usr/bin/osascript', script.flatMap((line) => ['-e', line]),
      { encoding: 'utf8' }, (_err, out) => {
        pickerOpen = false;
        const path = String(out ?? '').trim();
        resolve({ path: path.length > 1 ? path.replace(/\/$/, '') : path });
      }));
  },
};

let pickerOpen = false;

/** The Windows folder dialog, shown in front of the browser through a hidden topmost window. */
function pickFolderWindows() {
  const script = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; '
    + '$d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description="직원의 작업 폴더 선택"; '
    + '$w=New-Object System.Windows.Forms.Form; $w.TopMost=$true; $w.ShowInTaskbar=$false; $w.FormBorderStyle="None"; '
    + '$w.Opacity=0; $w.StartPosition="CenterScreen"; $w.Show(); $w.Activate(); '
    + 'if($d.ShowDialog($w) -eq "OK"){ $d.SelectedPath }';
  if (pickerOpen) throw new UserError('폴더 선택 창이 이미 열려 있습니다. 작업 표시줄에서 "폴더 찾아보기" 창을 확인하세요.');
  pickerOpen = true;
  return new Promise((resolve) => execFile('powershell', ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-Command', script],
    { encoding: 'utf8', windowsHide: true }, (_err, out) => { pickerOpen = false; resolve({ path: String(out ?? '').trim() }); }));
}

/**
 * Accepts a folder the way people give one: quoted, `~/...` (or `~\...` on Windows), or on a Mac dragged in
 * from Finder with escaped spaces. On Windows a backslash is the separator, never an escape.
 */
function cleanPath(input) {
  let path = String(input ?? '').trim();
  const quoted = /^(["'])(.*)\1$/.exec(path);
  if (quoted) path = quoted[2];
  else if (!IS_WIN && !existsSync(path)) path = path.replace(/\\(.)/g, '$1');
  if (path === '~' || path.startsWith('~/') || (IS_WIN && path.startsWith('~\\'))) path = join(homedir(), path.slice(1));
  return path;
}

const meetingView = ({ stopped, userSpoke, taskRecap, ...shown }) => shown;
const saveMeetings = () => writeJson(MEETINGS, JSON.stringify(meetings));

/**
 * After a meeting its host proposes who does what. The proposal (`plan`, an optional field of the meeting)
 * is only a draft until the user approves it; nothing reaches an employee before that. Once approved each
 * item is one instruction in that employee's queue, and the item follows it: waiting, running, done,
 * failed, stopped, or interrupted by a restart.
 */
const planItems = (m) => (isRecord(m?.plan) && Array.isArray(m.plan.items) ? m.plan.items.filter(isRecord) : []);
const taskOpen = (item) => item.state === 'waiting' || item.state === 'running';
/** A meeting whose proposal still waits for the user, or whose jobs are still under way, is not history yet. */
const planPending = (m) => m.plan?.status === 'draft' || planItems(m).some(taskOpen);
/** Keeps the newest finished meetings. One the user still has to act on stays however old it is, and does not use up a place. */
function trimMeetings(list) {
  let plain = 0;
  return list.filter((m) => planPending(m) || (plain += 1) <= MEETING_HISTORY);
}

/** When the last job of a plan ends, the plan gets a report for the user to look at. */
function reportPlan(m) {
  if (m.plan?.status !== 'approved' || m.plan.report || planItems(m).some(taskOpen)) return;
  m.plan.report = { t: Date.now(), seen: false };
}

/** Updates the plan item a job belongs to. `ref` is the job's `task`; a job without one is not a plan item. */
function setTask(ref, change) {
  if (!ref) return;
  const m = meetings.find((item) => item.id === ref.meeting);
  const item = planItems(m).find((row) => row.id === ref.item);
  // The meeting has left the history, or the item was sent out again since: this job no longer speaks for it.
  if (!item || item.run !== ref.run) return;
  Object.assign(item, change);
  reportPlan(m);
  saveMeetings();
  broadcast('plan', { id: m.id, plan: m.plan });
}

const draftPlan = (items, note = '', raw = '') => ({ key: randomBytes(4).toString('hex'), status: 'draft', items, note, ...(raw ? { raw: raw.slice(0, 1500) } : {}) });

/**
 * Takes the host's task list off the end of the minutes. A list that cannot be used as written (not the
 * agreed format, or a name nobody in the office has) makes no proposal at all: the user is told why and
 * can enter the jobs by hand. Returns the minutes without the list, and the plan (null when there is nothing to do).
 */
function readPlan(text) {
  // The closing fence may be missing, and words may follow the list inside or after the block (a sign-off
  // the common guideline asks for, say). Only what lies between the first [ and the last ] of the block is read.
  const block = /```tasks[^\n]*\n([\s\S]*?)(?:```|$)/i.exec(text);
  if (!block) return { minutes: text, plan: draftPlan([], '회의록에 할 일 목록이 들어 있지 않아 배정안을 만들지 못했습니다. 필요하면 아래에서 직접 입력하세요.') };
  const minutes = `${text.slice(0, block.index)}${text.slice(block.index + block[0].length)}`.trim();
  const broken = (why) => ({ minutes, plan: draftPlan([], `${why} 배정안을 만들지 않았습니다. 아래 원문을 참고해 직접 입력하세요.`, block[1].trim()) });
  let rows;
  const [open, close] = [block[1].indexOf('['), block[1].lastIndexOf(']')];
  try { rows = JSON.parse(open >= 0 && close > open ? block[1].slice(open, close + 1) : block[1]); } catch { return broken('진행자가 낸 할 일 목록의 형식이 깨져 있습니다.'); }
  if (!Array.isArray(rows)) return broken('진행자가 낸 할 일 목록이 목록 형식이 아닙니다.');
  if (!rows.length) return { minutes, plan: null };
  if (rows.length > PLAN_ITEMS) return broken(`진행자가 할 일을 ${rows.length}건 냈는데 한 번에 ${PLAN_ITEMS}건까지만 배정할 수 있습니다.`);
  const items = [];
  for (const row of rows) {
    if (!isRecord(row) || typeof row.who !== 'string' || typeof row.todo !== 'string' || !row.todo.trim()) return broken('진행자가 낸 할 일 목록에 담당이나 할 일이 빠진 줄이 있습니다.');
    const who = [...emps.values()].find((e) => e.name.toLowerCase() === row.who.trim().toLowerCase());
    if (!who) return broken(`진행자가 사무실에 없는 이름 "${row.who.slice(0, 40)}"에게 일을 맡겼습니다.`);
    items.push({ empId: who.id, name: who.name, todo: row.todo.trim().slice(0, TODO_TEXT), done: typeof row.done === 'string' ? row.done.trim().slice(0, DONE_TEXT) : '' });
  }
  return { minutes, plan: draftPlan(items) };
}

/** Puts one plan item into its employee's queue. Every sending gets a new `run`, so an older job cannot change the item. */
function sendTask(m, item, follow = '') {
  const e = emps.get(item.empId);
  item.run = (item.run ?? 0) + 1;
  Object.assign(item, { state: 'waiting', result: '', cardId: null });
  const about = `할 일: ${item.todo}\n완료 기준: ${item.done || '(따로 정하지 않음)'}`;
  // The conversation shows this line; a long topic is cut so the job itself stays readable.
  const topic = m.topic.length > 40 ? `${m.topic.slice(0, 40)}…` : m.topic;
  enqueue(e, {
    from: '나', task: { meeting: m.id, item: item.id, run: item.run },
    text: follow ? `📌 회의 "${topic}"의 할 일 재지시: ${follow}\n(원래 할 일: ${item.todo})` : `📌 회의 "${topic}"의 할 일: ${item.todo}${item.done ? `\n완료 기준: ${item.done}` : ''}`,
    prompt: follow
      ? `[회의 "${m.topic}"에서 맡은 할 일에 대한 사용자의 후속 지시]\n원래 ${about}\n\n후속 지시: ${follow}\n\n후속 지시를 수행하고 결과를 간결하게 보고하라.`
      : `[회의 "${m.topic}"에서 정해져 사용자가 승인한 네 할 일]\n회의록:\n${String(m.minutes ?? '').slice(0, 2000) || '(회의록 없음)'}\n\n네 ${about}\n\n`
        + '이 일을 수행하고, 완료 기준을 채웠는지와 함께 결과를 간결하게 보고하라. 다른 직원에게 새 일을 배정하지는 마라(필요한 것을 ask_colleague로 묻는 것은 된다).',
  });
}
const pushMeeting = () => broadcast('meeting', { current: meeting ? meetingView(meeting) : null });

/** Hands one participant the floor and waits for what they say. */
function meetingTurn(m, e, label, prompt) {
  return new Promise((resolve) => enqueue(e, { text: label, from: '회의', prompt, resolve }));
}

const turnLines = (turns) => turns.map((turn) => `- ${turn.user ? '사용자(회의를 연 사람)' : turn.name}: ${turn.text}`).join('\n');
const MEETING_MAX_ROUNDS = 8;

/**
 * Round-robin discussion, then the first participant writes the minutes. `m.from` is the index of the first
 * turn of this sitting: 0 for a new meeting, later when a finished meeting is continued. What the user says
 * mid-meeting is a turn like any other, and a remark in the last round buys one more round to answer it.
 */
async function runMeeting(m) {
  const present = () => m.ids.map((id) => emps.get(id)).filter(Boolean);
  const heard = new Map();
  const earlier = (m.from && m.minutes ? `지난 회의의 회의록:\n${m.minutes}\n\n` : '') + (m.taskRecap ? `지난 회의 뒤에 배정한 할 일과 그 결과:\n${m.taskRecap}\n\n` : '');
  const howToSpeak = m.research
    ? '근거가 필요하면 웹 검색 같은 조사 도구로 사실을 확인하고, 찾은 구체적인 정보(이름, 수치, 출처)를 발언에 담아라. 파일을 만들거나 고치지는 마라. 조사한 내용이 있으면 6문장까지 써도 된다. 발언만 출력하라.'
    : '도구는 쓰지 말고 발언만 출력하라.';
  for (; m.round <= m.rounds && !m.stopped; m.round += 1) {
    m.userSpoke = false;
    for (const e of present()) {
      if (m.stopped) return;
      if (!emps.has(e.id)) continue;
      m.speakerId = e.id;
      pushMeeting();
      // Counted before the turn starts, so what the user says while this person is thinking is heard next time.
      const upTo = m.turns.length;
      const fresh = m.turns.slice(heard.get(e.id) ?? m.from, upTo).filter((turn) => turn.user || turn.name !== e.name);
      const reply = await meetingTurn(m, e, `🗣️ 회의 "${m.topic}" 발언 차례 (${m.round}/${m.rounds})`,
        `[회의] 주제: ${m.topic}\n참석자: ${m.names.join(', ')}\n진행: ${m.round}/${m.rounds} 라운드\n\n`
        + `${heard.has(e.id) ? '' : earlier}`
        + `${fresh.length ? `네 지난 발언 이후 나온 발언:\n${turnLines(fresh)}` : '네가 첫 발언자다.'}\n\n`
        + `네 차례다. ${e.role ? `"${e.role}" 직무의 관점에서 ` : ''}앞선 발언에 동의하거나 반박하며 네 의견을 2~4문장으로 말하라. `
        + '사용자의 발언이 있으면 그 요구를 가장 먼저 따르라. '
        + `${m.round === m.rounds ? '마지막 라운드이니 결론에 가까운 입장을 내라. ' : ''}${howToSpeak}`);
      if (m.stopped) return;
      heard.set(e.id, upTo);
      if (reply.isError || reply.stopped || !reply.text.trim()) continue;
      const said = reply.text.trim();
      m.turns.push({ name: e.name, text: said.slice(0, TURN_TEXT), round: m.round, ...(said.length > TURN_TEXT ? { cut: said.length } : {}) });
      pushMeeting();
    }
    if (m.round === m.rounds && m.userSpoke && m.rounds < MEETING_MAX_ROUNDS) m.rounds += 1;
  }
  if (m.stopped) return;
  m.round = m.rounds;
  let why = '';
  const writer = present().find((e) => e.id === m.hostId) ?? present()[0];
  if (writer && m.turns.length > m.from) {
    m.status = 'summarizing';
    m.speakerId = writer.id;
    pushMeeting();
    const reply = await meetingTurn(m, writer, `📝 회의 "${m.topic}" 회의록 작성`,
      `[회의록 작성] 주제: ${m.topic}\n참석자: ${m.names.join(', ')}\n\n${earlier}${m.from ? '이어서 한 회의의 발언' : '전체 발언'}:\n${turnLines(m.turns.slice(m.from))}\n\n`
      + `위 회의의 회의록을 써라. ${m.from ? '지난 회의록에서 여전히 유효한 내용과 이번에 새로 정한 내용을 합쳐 하나로 써라. ' : ''}`
      + '결론(1~2문장), 합의한 점, 의견이 갈린 점, 다음 할 일 순서로 짧게 정리하라. 조사로 찾은 구체적인 정보(이름, 수치, 출처)는 빠뜨리지 마라. 사용자의 요구가 있었으면 그것에 답했는지 밝혀라. 도구는 쓰지 말고 회의록만 출력하라.\n\n'
      + '회의록 맨 끝에는 이 회의의 결과로 직원들이 해야 할 일을 아래 형식의 코드 블록 하나로 덧붙여라. 사용자가 보고 승인하면 각 직원에게 그대로 지시로 전달된다. '
      + `who에는 다음 이름 중 하나를 글자 그대로 쓴다: ${[...emps.values()].map((e) => e.name).join(', ')}. todo는 그 직원이 이 글만 읽고 바로 시작할 수 있게 구체적으로, done은 끝났다고 볼 수 있는 기준을 쓴다. `
      + `한 사람에게 여러 줄을 줘도 되고 모두 ${PLAN_ITEMS}줄까지다. 시킬 일이 없으면 빈 목록 []을 쓴다.\n`
      + '```tasks\n[{"who":"이름","todo":"할 일","done":"완료 기준"}]\n```');
    if (m.stopped) return;
    if (!reply.isError && !reply.stopped) {
      const { minutes, plan } = readPlan(reply.text.trim());
      m.minutes = minutes.slice(0, LOG_TEXT);
      m.minutesCut = minutes.length > LOG_TEXT ? minutes.length : undefined;
      m.plan = plan ?? undefined;
      // No proposal is a possible outcome, so it is said in so many words: otherwise it looks like something was lost.
      if (!plan) why = '진행자가 이번 회의에서는 직원에게 시킬 일이 없다고 냈습니다. 필요하면 아래에서 직접 배정하세요.';
    } else {
      why = `진행자가 회의록을 쓰지 못해${m.from ? ' 지난 회의록이 그대로 남았고' : ''} 할 일 배정안도 없습니다. 필요하면 아래에서 직접 배정하거나 이어서 회의하세요.`;
    }
  }
  endMeeting(m, m.turns.length > m.from ? why : '발언한 참석자가 없어 회의를 마쳤습니다.');
}

/** Seats the participants and starts the discussion loop. */
function openMeeting(m) {
  meeting = m;
  m.ids.map((id) => emps.get(id)).filter(Boolean).forEach((e, seat) => { e.meetingSeat = seat; pushEmp(e); });
  pushMeeting();
  runMeeting(m).catch((err) => { console.error(err); endMeeting(m, '회의 진행 중 오류가 발생했습니다.'); });
}

/** Frees the seats and files the meeting in the history. Safe to call twice. */
function endMeeting(m, note) {
  if (meeting !== m) return;
  m.status = 'done';
  m.endedAt = Date.now();
  m.speakerId = null;
  if (note) m.note = note;
  meeting = null;
  for (const id of m.ids) {
    const e = emps.get(id);
    if (!e) continue;
    e.meetingSeat = null;
    pushEmp(e);
  }
  meetings = trimMeetings([meetingView(m), ...meetings]);
  saveMeetings();
  broadcast('meeting', { current: null, ended: meetingView(m) });
}

function need(id) {
  const e = emps.get(id);
  if (!e) throw new UserError('직원을 찾을 수 없습니다.');
  return e;
}

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/office.js': ['office.js', 'text/javascript; charset=utf-8'],
  '/scene.js': ['scene.js', 'text/javascript; charset=utf-8'],
  '/sound.js': ['sound.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

const server = http.createServer(async (req, res) => {
  try {
    if (!HOSTS.has(req.headers.host ?? '')) { res.writeHead(403).end(); return; }
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname.startsWith('/mcp/')) {
      const token = url.pathname.slice(5);
      const e = [...emps.values()].find((o) => o.token === token);
      if (!e || req.headers.origin) { res.writeHead(403).end(); return; }
      await handleMcp(req, res, e);
      return;
    }
    if (req.headers.origin && !ORIGINS.has(req.headers.origin)) { res.writeHead(403).end(); return; }

    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`event: snapshot\ndata: ${JSON.stringify({
        emps: [...emps.values()].map((e) => ({ ...view(e), log: e.log, cards: e.cards })),
        teams: [...teams.values()],
        meeting: meeting ? meetingView(meeting) : null,
        meetings,
        common,
        notes,
        usage,
        talk: talk.day === localDay() ? talk.issues : [],
        defaults: { cwd: [...emps.values()].at(-1)?.cwd ?? homedir(), maxDesks: MAX_DESKS },
        build: Math.max(...Object.values(STATIC).map(([name]) => statSync(join(PUBLIC, name)).mtimeMs)),
      })}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      const handler = api[url.pathname.slice(5)];
      const isJson = (req.headers['content-type'] ?? '').startsWith('application/json');
      if (!handler || !isJson || !ORIGINS.has(req.headers.origin ?? '')) { res.writeHead(403).end(); return; }
      try {
        const out = await handler(await readJson(req, handler === api.upload ? UPLOAD_BYTES * 1.5 : handler === api.uploadFile ? FILE_BYTES * 1.5 : undefined));
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out));
      } catch (err) {
        if (!(err instanceof UserError)) throw err;
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: err.message }));
      }
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/preview/')) {
      // /preview/<employee>/<card>/<n>: the bytes of html, an image or a pdf a card lists. No path in the address.
      const [, , empId, cardId, n] = url.pathname.split('/');
      const entry = /^\d+$/.test(n ?? '') ? cardFile(emps.get(empId), cardId, Number(n)) : undefined;
      const abs = typeof entry?.abs === 'string' && isAbsolute(entry.abs) ? entry.abs : '';
      const type = abs && PREVIEW_TYPES[basename(abs).toLowerCase().split('.').pop()];
      const stat = type && ['html', 'image', 'pdf'].includes(type[0]) && existsSync(abs) ? statSync(abs) : null;
      if (!stat?.isFile() || stat.size > PREVIEW_BYTES) { res.writeHead(404).end(); return; }
      res.writeHead(200, {
        'Content-Type': type[1], 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
        'Content-Security-Policy': PREVIEW_CSP[type[0]], 'Referrer-Policy': 'no-referrer',
      }).end(readFileSync(abs));
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/uploads/')) {
      const name = url.pathname.slice(9);
      if (!UPLOAD_NAME.test(name) || !existsSync(join(UPLOADS, name))) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': UPLOAD_KINDS[name.split('.').pop()][0], 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', ...NO_FRAME }).end(readFileSync(join(UPLOADS, name)));
      return;
    }
    const file = req.method === 'GET' && STATIC[url.pathname];
    if (!file) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': file[1], 'Cache-Control': 'no-store', ...NO_FRAME }).end(readFileSync(join(PUBLIC, file[0])));
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: '서버 오류가 발생했습니다.' }));
  }
});

server.requestTimeout = 0;
server.headersTimeout = 0;
setInterval(() => { for (const res of clients) res.write(': beat\n\n'); }, 20000).unref();

/** Writes what the delayed log save still holds, then stops. Work in progress stays in pending.json for the restart notice. */
/** Ends the office. `code` RESTART_CODE asks start.command to start it again. */
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try { saveLogsNow(); saveUsageNow(); save(); } catch (err) { console.error(err); }
  for (const e of emps.values()) killProc(e);
  killTree(talkProc);
  killTree(devProc);
  setTimeout(() => process.exit(typeof code === 'number' ? code : 0), 300);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => shutdown(0));

const URL_HOME = `http://127.0.0.1:${PORT}`;
function openBrowser() {
  if (process.env.OFFICE_OPEN !== '1') return;
  if (IS_WIN) spawn('cmd', ['/c', 'start', '', URL_HOME], { stdio: 'ignore', detached: true, windowsHide: true }).unref();
  else spawn('/usr/bin/open', [URL_HOME], { stdio: 'ignore', detached: true }).unref();
}

let listenTries = 0;
server.on('error', (err) => {
  if (err.code !== 'EADDRINUSE') throw err;
  // Started again by the launcher right after a restart: the old one may still be letting go of the port.
  if (SUPERVISED && process.env.OFFICE_RESTARTED === '1' && listenTries < 20) {
    listenTries += 1;
    setTimeout(() => server.listen(PORT, '127.0.0.1'), 500);
    return;
  }
  console.log(`Agent Office가 이미 실행 중입니다. ${URL_HOME} 을 엽니다.`);
  openBrowser();
  setTimeout(() => process.exit(0), 500);
});

load();
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Agent Office 실행 중: ${URL_HOME}`);
  console.log('이 창을 닫으면 사무실이 종료됩니다.');
  openBrowser();
  ensureTalk();
  setInterval(ensureTalk, TALK_CHECK_MS).unref();
});
