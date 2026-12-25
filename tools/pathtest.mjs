import * as scene from '../public/scene.js';
const emps = new Map();
for (let d = 0; d < 8; d += 1) emps.set('e' + d, { id: 'e' + d, desk: d, status: 'idle', activity: { kind: 'idle' }, idleSince: Date.now(), resting: false, meetingSeat: null });
const now = Date.now();
const goals = [];
for (const emp of emps.values()) {
  const base = { ...emp };
  const seat = scene.goalFor({ ...base, status: 'working', activity: { kind: 'think' } }, emps, now);
  const variants = {
    bed: { ...base, resting: true },
    meet: { ...base, meetingSeat: emp.desk },
    read: { ...base, status: 'working', activity: { kind: 'read' } },
    web: { ...base, status: 'working', activity: { kind: 'web' } },
    shell: { ...base, status: 'working', activity: { kind: 'shell' } },
    collab: { ...base, status: 'working', activity: { kind: 'collab', target: 'e' + ((emp.desk + 3) % 8) } },
  };
  for (const [name, v] of Object.entries(variants)) goals.push([`desk${emp.desk}->${name}`, seat, scene.goalFor(v, emps, now)]);
  const seen = new Set();
  for (let k = 0; k < 400; k += 1) {
    const g = scene.goalFor(base, emps, now + k * 45000);
    if (g.tag && !seen.has(g.tag)) { seen.add(g.tag); goals.push([`desk${emp.desk}->${g.tag}`, seat, g]); }
  }
  if (emp.desk === 0) console.log('leisure tags seen for desk0:', [...seen].join(','));
}
let bad = 0;
const adjacent = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y) === 1;
for (const [name, from, to] of goals) {
  for (const [a, b] of [[from, to], [to, from]]) {
    const path = scene.findPath({ x: a.x, y: a.y }, { x: b.x, y: b.y });
    let prev = a; let ok = path.length > 0 || (a.x === b.x && a.y === b.y);
    for (const p of path) { if (!adjacent(prev, p)) ok = false; prev = p; }
    if (!ok) { bad += 1; console.log('NO PATH', name, JSON.stringify(a), JSON.stringify(b)); }
  }
}
console.log(`checked ${goals.length * 2} routes, broken ${bad}`);
