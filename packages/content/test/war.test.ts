import { describe, expect, it } from "vitest";
import {
  CAPITAL, aiWarChance, endWarIn, citiesOf, cityProdMod, declareWar, migrateState, newGame, nextTurn, resolveAction, resolveEvent,
  resolveWarPrep, startTurn, suggestPlays, surrender, warPrepCard, type GameState,
} from "@guul/engine";
import { content } from "../src";

const atAction = (tweak?: (s: GameState) => void): GameState => {
  const s: GameState = { ...startTurn(newGame("arkandal", 11), content), phase: "action", ap: 3 };
  tweak?.(s);
  return s;
};
/** 성공할 때까지 시드를 바꿔 가며 전쟁 준비 (판정은 rng 로 확정되므로) */
function prepUntil(s: GameState, target: number, want: (fin: number) => boolean) {
  for (let seed = 1; seed < 400; seed++) {
    const r = resolveWarPrep({ ...s, rng: seed }, target);
    if (want(r.outcome.final)) return r;
  }
  throw new Error("원하는 판정값을 찾지 못함");
}

describe("전쟁", () => {
  it("준비 카드는 우리 세력을 뺀 두 세력", () => {
    expect(warPrepCard(atAction()).choices.map((c) => c.target)).toEqual(["iruth", "voodoo"]);
  });
  it("같은 상대로 연속 2번 성공하면 선포 가능, 80 이상이면 한 번에", () => {
    const one = prepUntil(atAction(), 0, (f) => f >= 40 && f < 80).state;
    expect(one.warPrep).toEqual({ target: "iruth", stacks: 1 });
    expect(one.warReady).toBeNull();
    const two = prepUntil({ ...one, ap: 2 }, 0, (f) => f >= 40 && f < 80).state;
    expect(two.warReady).toBe("iruth");
    const big = prepUntil(atAction(), 1, (f) => f >= 80).state;
    expect(big.warReady).toBe("voodoo");
  });
  it("다른 행동을 하면 연속 준비가 끊기고, 계절을 넘겨도 유지된다", () => {
    const one = prepUntil(atAction(), 0, (f) => f >= 40 && f < 80).state;
    expect(resolveAction(one, content, "conscript", 1).state.warPrep).toBeNull();
    const next = nextTurn({ ...one, phase: "end" }, content);
    expect(next.warPrep).toEqual({ target: "iruth", stacks: 1 });
  });
  it("준비 중이면 추천 칸에 늘 전쟁 준비가, 선포 가능하면 선전포고가 맨 앞에", () => {
    const one = prepUntil(atAction(), 0, (f) => f >= 40 && f < 80).state;
    expect(suggestPlays(one, content).some((p) => p.kind === "warprep")).toBe(true);
    const ready = { ...one, warPrep: null, warReady: "iruth" as const };
    expect(suggestPlays(ready, content)[0]).toMatchObject({ kind: "declare", id: "iruth" });
  });
  it("선포하면 다음 계절 사건은 전쟁 카드 2장 + 역병 사건 1장", () => {
    const w = declareWar(atAction((s) => { s.warReady = "iruth"; }));
    expect(w.war).toMatchObject({ enemy: "iruth", front: 50, byUs: true });
    const n = nextTurn({ ...w, phase: "end" }, content);
    expect(n.events.length).toBe(3);
    expect(n.events.filter((c) => c.id.startsWith("war-")).length).toBe(2);
    expect(n.events.filter((c) => !c.id.startsWith("war-")).length).toBe(1);
  });
  it("전선 100이면 수도 점령 승리: 적 수도 포함 도시 절반과 자원을 얻는다", () => {
    let s = declareWar(atAction((x) => { x.warReady = "iruth"; }));
    s = nextTurn({ ...s, phase: "end" }, content);
    s = { ...s, phase: "event", war: { ...s.war!, front: 99 } };
    const idx = s.events.findIndex((c) => c.id.startsWith("war-") && c.choices.some((ch) => (ch.war?.front ?? 0) > 0));
    expect(idx).toBeGreaterThanOrEqual(0);
    s = { ...s, eventIdx: idx };
    const ci = s.events[idx]!.choices.findIndex((ch) => (ch.war?.front ?? 0) > 0);
    let won: GameState | null = null;
    for (let seed = 1; seed < 300 && !won; seed++) { const r = resolveEvent({ ...s, rng: seed }, ci); if (r.state.lastWar) won = r.state; }
    expect(won!.war).toBeNull();
    expect(won!.lastWar).toMatchObject({ enemy: "iruth", win: true, how: "capital" });
    expect(won!.cities[CAPITAL.iruth]).toBe("arkandal");
    expect(citiesOf(won!, "arkandal").length).toBe(5 + 3); // 비수도 3곳 중 절반(올림 2) + 수도
    expect(won!.res.silver).toBeGreaterThan(s.res.silver);
    expect(cityProdMod(won!)).toBeCloseTo(1.12);
  });
  it("스스로 항복하면 자원·도시를 1/3만 내준다", () => {
    const s = declareWar(atAction((x) => { x.warReady = "iruth"; x.res.silver = 90; }));
    const l = surrender(s);
    expect(l.war).toBeNull();
    expect(l.lastWar).toMatchObject({ win: false, how: "surrender", voluntary: true });
    expect(l.res.silver).toBe(60);
    expect(citiesOf(l, "arkandal").length).toBe(5 - 2); // 비수도 4곳 × 1/3 올림 = 2
    expect(l.truce.iruth).toBe(l.turn + 4);
  });
  it("타 세력 선포: 질서·민심 ≤ 50 이고 관계 ≤ 30 일 때만", () => {
    const calm = atAction((s) => { s.turn = 5; s.rel.iruth = 10; });
    expect(aiWarChance(calm, "iruth")).toBe(0);
    const shaky = atAction((s) => { s.turn = 5; s.rel.iruth = 10; s.gauges.order = 40; });
    expect(aiWarChance(shaky, "iruth")).toBeGreaterThan(0.2);
    expect(aiWarChance({ ...shaky, rel: { iruth: 45 } }, "iruth")).toBe(0);
  });
  it("예전 저장에는 전쟁 필드가 채워진다", () => {
    const old = JSON.parse(JSON.stringify(newGame("iruth", 1))) as Record<string, unknown>;
    delete old.cities; delete old.war; delete old.truce; delete old.warPrep; delete old.warReady; delete old.lastWar;
    const m = migrateState(old);
    expect(citiesOf(m, "iruth").length).toBe(4);
    expect(m.war).toBeNull();
  });
  it("우리 군주가 포박되면 즉시 \"패배의 댓가\" 엔딩, 수도 함락·항복은 게임이 이어진다", () => {
    const base = declareWar(atAction((x) => { x.warReady = "iruth"; }));
    const ruler = structuredClone(base); endWarIn(ruler, false, "ruler", false);
    expect(ruler.ended?.id).toBe("d-war-price");
    expect(ruler.phase).toBe("over");
    const cap = structuredClone(base); endWarIn(cap, false, "capital", false);
    expect(cap.ended).toBeNull();
    expect(surrender(base).ended).toBeNull();
  });
  it("도시 10곳을 차지하면 즉시 \"정복왕\" 승리", () => {
    const s = declareWar(atAction((x) => { x.warReady = "voodoo"; x.cities.frost = "arkandal"; x.cities.hibern = "arkandal"; }));
    endWarIn(s, true, "capital", false); // 부두교 비수도 3곳 중 2곳 + 수도 → 7 + 3 = 10
    expect(citiesOf(s, "arkandal").length).toBeGreaterThanOrEqual(10);
    expect(s.ended?.id).toBe("v-conqueror");
  });
});

import { NPCS, WAR_PRESSURE_ID, WAR_RAID_ID, canWarAct, npcVisit, raidCost, resolveWarAction, warActionCard } from "@guul/engine";
describe("전시 행동", () => {
  const atWar = (army: number, silver = 50) => ({ ...declareWar(atAction((x) => { x.warReady = "iruth"; })), res: { ...atAction().res, army, silver } }) as GameState;
  it("습격 비용은 병력의 15% (0.5~1.5), 남는 병력이 0.5 미만이면 막힌다", () => {
    expect(raidCost(atWar(3))).toBe(0.5);
    expect(raidCost(atWar(20))).toBe(1.5);
    expect(canWarAct(atWar(3), WAR_RAID_ID)).toBe(true);
    expect(canWarAct(atWar(0.8), WAR_RAID_ID)).toBe(false);
    expect(() => resolveWarAction(atWar(0.8), WAR_RAID_ID, 0)).toThrow("병력이 부족합니다");
    expect(suggestPlays(atWar(0.8), content).some((p) => p.id === WAR_RAID_ID)).toBe(false);
  });
  it("압박은 실링 12가 있어야 한다", () => {
    expect(canWarAct(atWar(5, 5), WAR_PRESSURE_ID)).toBe(false);
    expect(canWarAct(atWar(5, 30), WAR_PRESSURE_ID)).toBe(true);
  });
});

describe("결과 문장 — 사건 카드 밖의 선택지", () => {
  const ok = (o?: { great: string; success: string; weak: string; partial: string; fail: string }) => !!o && [o.great, o.success, o.weak, o.partial, o.fail].every((t) => t.endsWith("."));
  it("전시 행동·적국 NPC·연말 알현 NPC·유물 모두 다섯 문장이 있다", () => {
    const s = atAction();
    for (const id of [WAR_RAID_ID, WAR_PRESSURE_ID]) for (const c of warActionCard(s, id).choices) expect(ok(c.outcomes), id).toBe(true);
    const missing: string[] = [];
    // 연말(4의 배수 턴)마다 다른 NPC 가 오도록 시드를 바꿔 가며 모든 NPC·소속 분기를 훑음
    for (const f of ["arkandal", "iruth", "voodoo"] as const) for (let seed = 1; seed < 120; seed++) {
      const base = { ...newGame(f, seed), turn: 4, phase: "end" as const };
      for (const st of [base, { ...base, war: { enemy: NPCS.find((n) => n.faction !== f)!.faction, front: 50, hunt: 0, weary: 0, enemyWeary: 0, since: 1, byUs: true } }]) {
        const v = npcVisit(st as GameState); if (!v) continue;
        v.card.choices.forEach((c) => { if (!ok(c.outcomes)) missing.push(`${v.npc.id}:${c.label}`); });
      }
    }
    for (const r of content.relics ?? []) if (!ok(r.choice.outcomes)) missing.push(`relic:${r.id}`);
    expect([...new Set(missing)]).toEqual([]);
  });
});

import { AI_CLASH_CHANCE, aiBorderClashIn, createRng as rngOf, endTurn, enemyPush } from "@guul/engine";
describe("적의 움직임", () => {
  it("전시엔 계절이 끝날 때 적 공세로 전선이 2~12 밀린다 (병력이 많을수록 덜)", () => {
    const w = declareWar(atAction((x) => { x.warReady = "iruth"; }));
    const before = w.war!.front;
    const after = endTurn(w, content);
    expect(after.war!.front).toBeLessThan(before);
    expect(after.endReport.some((l) => l.startsWith("⚔") && l.includes("공세"))).toBe(true);
    const weak = { ...w, res: { ...w.res, army: 0.5 } }, strong = { ...w, res: { ...w.res, army: 30 } };
    expect(enemyPush(weak, 0.5)).toBeGreaterThan(enemyPush(strong, 0.5));
    expect(enemyPush(strong, 0)).toBeGreaterThanOrEqual(2);
    expect(enemyPush(weak, 1)).toBeLessThanOrEqual(12);
  });
  it("AI 두 세력끼리 가끔 국경 도시를 빼앗는다 — 플레이어 도시는 그대로", () => {
    expect(AI_CLASH_CHANCE).toBeGreaterThan(0);
    let hit: string | null = null, s: GameState = atAction();
    for (let seed = 1; seed < 500 && !hit; seed++) { s = atAction(); hit = aiBorderClashIn(s, rngOf(seed)); }
    expect(hit).toMatch(/빼앗았습니다$/);
    expect(citiesOf(s, "arkandal").length).toBe(5);
    expect(citiesOf(s, "iruth").length + citiesOf(s, "voodoo").length).toBe(8);
    expect(citiesOf(s, "iruth").length).not.toBe(4);
  });
});

import { ENEMY_DEFENSE_FLOOR, GHOUL_DISCIPLINE, enemyArmy, warPower } from "@guul/engine";
describe("전투력", () => {
  it("부두교 구울은 일부만 전투력으로 셈", () => {
    const v = newGame("voodoo", 1);
    expect(warPower(v)).toBeCloseTo(v.res.army * GHOUL_DISCIPLINE);
    expect(warPower(newGame("arkandal", 1))).toBe(newGame("arkandal", 1).res.army);
  });
  it("병력이 적은 나라도 방어 하한과 도시 수만큼 버틴다", () => {
    const s = declareWar(atAction((x) => { x.warReady = "iruth"; }));
    expect(enemyArmy(s)).toBeGreaterThanOrEqual(ENEMY_DEFENSE_FLOOR);
    expect(enemyArmy(s, "voodoo")).toBeGreaterThan(0);
  });
});
