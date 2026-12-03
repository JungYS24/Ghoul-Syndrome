// 밸런스 시뮬레이션: 세력당 N회 자동 플레이. 승률 목표 30~45%.
// 휴리스틱 정책(그럭저럭 합리적인 플레이어)으로 돌립니다. 완벽한 플레이가 아닙니다.
import {
  actionsFor, createRng, decreeById, enactBlocker, enactDecree, endTurn, newGame, nextTurn, openEvents, resolveAction, resolveEvent, startTurn,
  ci, canAfford, isDifficulty, foodUseOf, preyUse, type ActionDef, type Choice, type FactionId, type GameState, type Rng,
  FACTIONS, WAR_PRESSURE_ID, WAR_RAID_ID, canPrepWar, canWarAct, declareWar, enemyArmy, warPower, resolveWarAction, resolveWarPrep, surrender, warPrepCard,
} from "../packages/engine/src/index";

// SIM_WAR=0 이면 봇이 전쟁을 하지 않음 (기본: 전쟁을 씀 — 준비·선포·전시 행동·항복)
const WAR = process.env.SIM_WAR !== "0";
import { content } from "../packages/content/src/index";

function pickChoice(s: GameState, choices: Choice[], rng: Rng): number {
  // 감당 가능한 선택지 중, 간단한 점수로 고름
  const idxs = choices.map((_, i) => i).filter((i) => canAfford(s, choices[i]!));
  const pool = idxs.length ? idxs : choices.map((_, i) => i);
  // 70% 확률로 "감염/진노를 덜 키우는" 선택지 선호
  if (rng.next() < 0.7) {
    let best = pool[0]!, bestScore = -1e9;
    for (const i of pool) {
      const e = choices[i]!.effects;
      let sc = 0;
      sc -= (e.infection ?? 0) * 1.2 + (e.wrath ?? 0) * 0.8;
      sc += (e.research ?? 0) + (e.wall ?? 0) + (e.food ?? 0) * 0.2 + (e.silver ?? 0) * 0.1;
      if (s.faction === "voodoo") {
        sc += (e.target ?? 0) + (e.neutral ?? 0);
        if (s.gauges.faith < 45) sc += (e.faith ?? 0) * 2;   // 신앙 낮으면 신앙 올리는 선택지
        if (s.gauges.control < 45) sc += (e.control ?? 0) * 1.5;
        sc -= (e.stealth && e.stealth < 0 && s.gauges.stealth < 35) ? -e.stealth * 1.2 : 0;
      }
      const w = choices[i]!.war;
      if (w && s.war) sc += (w.front ?? 0) * 0.6 + (w.hunt ?? 0) * 0.5 + (w.enemyWeary ?? 0) * 0.4 - (w.weary ?? 0) * 0.4;
      if (choices[i]!.warPeace && s.war) sc += s.war.weary >= 60 ? 30 : -20;
      sc += rng.next() * 4;
      if (sc > bestScore) { bestScore = sc; best = i; }
    }
    return best;
  }
  return pool[Math.floor(rng.next() * pool.length)]!;
}

function chooseAction(s: GameState, acts: ActionDef[], rng: Rng): ActionDef {
  const by = (id: string) => acts.find((a) => a.id === id);
  const need: string[] = [];
  const inf = s.infection[s.faction];
  if (s.faction !== "voodoo") {
    if (s.res.food < foodUseOf(s) * 3) need.push("trade");
    if (inf > 52) need.push("quarantine", "quarantine_iru");
    if (s.wrath > 60) need.push("ritual");
    if (s.faction === "arkandal") need.push("wall", "quarantine", "research");
    if (s.faction === "iruth") need.push("research", "research", "quarantine_iru", "trade");
    need.push("ritual", "diplomacy");
  } else {
    if (s.gauges.faith < 40) need.push("ritual", "ritual");
    if (s.res.prey < preyUse(s.res.army) * 3) need.push("ritual");
    if (s.gauges.control < 45) need.push("ritual");
    if (s.gauges.stealth < 30) need.push("conceal", "conceal");
    // 확산 행동 위주
    need.push("spread_envoy", "spread_smuggle", "spread_liberate", "spread_envoy", "spread_smuggle");
  }
  for (const id of need) { const a = by(id); if (a) return a; }
  return acts[Math.floor(rng.next() * acts.length)]!;
}

// 법령: 세력별 선호 순서로 최대 2개까지 공포 (행동권 2개 이상 남았을 때만)
const DECREE_PREF: Record<FactionId, string[]> = {
  arkandal: ["ark-border-pyre", "ark-curfew"],
  iruth: ["iru-quarantine-fee", "iru-ice-barrier"],
  voodoo: ["vdo-ghoul-leash", "vdo-ash-tithe"],
};
// SIM_DECREES=id,id 로 선호 목록을 덮어써 법령별 효과를 잴 수 있습니다 (빈 값이면 법령을 쓰지 않음).
const OVERRIDE = process.env.SIM_DECREES;
const ONLY = process.env.SIM_FACTION as FactionId | undefined;
// SIM_DIFFICULTY=brutal 로 어려움 승률을 잴 수 있습니다 (기본은 base).
const DIFF = isDifficulty(process.env.SIM_DIFFICULTY) ? process.env.SIM_DIFFICULTY : "base";
function maybeEnact(s: GameState): GameState {
  if (s.turn < 2 || s.ap < 2 || s.decrees.length >= 2) return s;
  const pref = OVERRIDE !== undefined ? OVERRIDE.split(",").filter(Boolean) : DECREE_PREF[s.faction];
  for (const id of pref) {
    const d = decreeById(content, id);
    if (d && !enactBlocker(s, d)) return enactDecree(s, content, id);
  }
  return s;
}

function pickTarget(s: GameState): "arkandal" | "iruth" | "neutral" {
  // CI = (아르칸달 + 아이루스 + 중립지)/3 → 가장 낮은 지역을 올림
  const cand: ("arkandal" | "iruth" | "neutral")[] = ["arkandal", "iruth", "neutral"];
  return cand.reduce((lo, r) => (s.infection[r] < s.infection[lo] ? r : lo), cand[0]);
}

/** 전쟁 정책: 병력이 넉넉하거나 관계가 나쁘면 가장 약한 이웃과 전쟁 준비, 선포 가능하면 선포, 전시엔 습격·압박, 위험하면 항복 */
function warStep(s: GameState, rng: Rng): GameState | null {
  if (!WAR) return null;
  if (s.war) {
    const w = s.war;
    if (w.hunt <= -70 || w.weary >= 90 || w.front <= 12) return surrender(s); // 군주 포박·완패 전에 손을 듦
    if (s.ap <= 0) return null;
    if (canWarAct(s, WAR_RAID_ID) && warPower(s) >= enemyArmy(s) && rng.next() < 0.5) return resolveWarAction(s, WAR_RAID_ID, 0).state;
    if (canWarAct(s, WAR_PRESSURE_ID) && s.res.silver >= 30 && rng.next() < 0.5) return resolveWarAction(s, WAR_PRESSURE_ID, 0).state;
    return null;
  }
  if (s.warReady) return declareWar(s);
  if (s.turn < 6 || !canPrepWar(s)) return null;
  const strong = s.res.army >= FACTIONS[s.faction].res.army * 1.2;
  const rs = Object.values(s.rel).filter((v): v is number => typeof v === "number");
  const hostile = rs.some((v) => v <= 30);
  if (!s.warPrep && !(strong || hostile)) return null;
  if (!s.warPrep && rng.next() > 0.35) return null;
  const card = warPrepCard(s);
  // 전투력이 이길 만한 상대 중 가장 약한 쪽, 준비 중이면 같은 상대. 이길 상대가 없으면 준비하지 않음
  let bi = -1;
  card.choices.forEach((c, i) => { if (warPower(s) >= enemyArmy(s, c.target!) * 1.1 && (bi < 0 || enemyArmy(s, c.target!) < enemyArmy(s, card.choices[bi]!.target!))) bi = i; });
  if (bi < 0 && !s.warPrep) return null;
  bi = Math.max(0, bi);
  if (s.warPrep) bi = Math.max(0, card.choices.findIndex((c) => c.target === s.warPrep!.target));
  return resolveWarPrep(s, bi).state;
}

interface WarStats { declaredByUs: number; declaredOnUs: number; wins: Record<string, number>; losses: Record<string, number>; lengths: number[] }
const stats: WarStats = { declaredByUs: 0, declaredOnUs: 0, wins: {}, losses: {}, lengths: [] };
const tracker = (a: GameState, b: GameState) => {
  if (!a.war && b.war) { if (b.war.byUs) stats.declaredByUs++; else stats.declaredOnUs++; }
  if (a.war && !b.war && b.lastWar) {
    const k = b.lastWar.how + (b.lastWar.voluntary ? "(자진)" : "");
    const bag = b.lastWar.win ? stats.wins : stats.losses;
    bag[k] = (bag[k] ?? 0) + 1;
    stats.lengths.push(b.lastWar.turn - a.war.since + 1);
  }
};

function playOne(f: FactionId, seed: number): { result: string; turn: number; score: number } {
  let s = startTurn(newGame(f, seed, { difficulty: DIFF }), content);
  const rng = createRng((seed * 2654435761) >>> 0);
  let guard = 0, prev = s;
  while (!s.ended && guard++ < 1000) {
    tracker(prev, s); prev = s;
    if (s.phase === "start") { s = openEvents(s); continue; }
    if (s.phase === "event") {
      const card = s.events[s.eventIdx]!;
      s = resolveEvent(s, pickChoice(s, card.choices, rng)).state;
      continue;
    }
    if (s.phase === "action") {
      if (s.faction === "voodoo") s = { ...s, target: pickTarget(s) };
      const ws = warStep(s, rng);
      if (ws) { s = ws; continue; }
      s = maybeEnact(s);
      if (s.ap > 0) {
        const acts = actionsFor(s, content);
        const a = chooseAction(s, acts, rng);
        s = resolveAction(s, content, a.id, pickChoice(s, a.card.choices, rng)).state;
      } else s = endTurn(s, content);
      continue;
    }
    if (s.phase === "end") { s = nextTurn(s, content); continue; }
    break;
  }
  tracker(prev, s);
  const e = s.ended;
  const result = !e ? "미결(오류)" : e.type === "victory" ? "승리" : e.type === "survive" ? `생존 ${e.grade}` : `패배:${e.title}`;
  return { result, turn: s.turn, score: e?.score ?? 0 };
}

const N = Number(process.argv[2] ?? 1000);
const factions: FactionId[] = ONLY ? [ONLY] : ["arkandal", "iruth", "voodoo"];
console.log(`세력당 ${N}회 자동 플레이 (휴리스틱 정책, 난이도 ${DIFF}${WAR ? ", 전쟁 사용" : ", 전쟁 안 함"})\n`);
for (const f of factions) {
  const tally: Record<string, number> = {};
  let win = 0, totalTurn = 0;
  for (let i = 0; i < N; i++) {
    const r = playOne(f, i * 7919 + 101);
    tally[r.result] = (tally[r.result] ?? 0) + 1;
    totalTurn += r.turn;
    if (r.result === "승리") win++;
  }
  const sorted = Object.entries(tally).sort((a, b) => b[1] - a[1]);
  console.log(`[${f}] 승리 ${(win / N * 100).toFixed(1)}% · 평균 ${(totalTurn / N).toFixed(1)}턴`);
  if (WAR) {
    const L = stats.lengths, avg = L.length ? (L.reduce((a, b) => a + b, 0) / L.length).toFixed(1) : "-";
    console.log(`   전쟁: 우리가 선포 ${stats.declaredByUs} · 적이 선포 ${stats.declaredOnUs} · 평균 ${avg}계절 · 승 ${JSON.stringify(stats.wins)} · 패 ${JSON.stringify(stats.losses)}`);
    stats.declaredByUs = 0; stats.declaredOnUs = 0; stats.wins = {}; stats.losses = {}; stats.lengths = [];
  }
  for (const [k, v] of sorted) console.log(`   ${String(v).padStart(4)}  ${(v / N * 100).toFixed(1).padStart(5)}%  ${k}`);
  console.log();
}
