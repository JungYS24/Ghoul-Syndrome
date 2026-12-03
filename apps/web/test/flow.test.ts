// 스토어 흐름 테스트 — 화면 없이 실제 스토어 동작으로 한 판을 따라갑니다 (IndexedDB 는 흉내).
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = new Map<string, unknown>();
vi.mock("idb-keyval", () => ({
  get: vi.fn(async (k: string) => db.get(k)),
  set: vi.fn(async (k: string, v: unknown) => { db.set(k, v); }),
  del: vi.fn(async (k: string) => { db.delete(k); }),
}));

import { useGame } from "../src/store/store";
const st = () => useGame.getState();

describe("한 판 흐름 (스토어)", () => {
  beforeEach(() => { db.clear(); st().toTitle(); });

  it("시작 → 사건 판정(주사위·결과 문장) → 행동 단계 추천 4칸", () => {
    st().start("arkandal", 7);
    expect(st().screen).toBe("game");
    expect(st().realtime).toBe(true);
    st().rtGoEvents();
    expect(st().state!.phase).toBe("event");
    st().rtEvent(0);
    const roll = st().rtRoll!;
    expect(roll.outcome.final).toBeGreaterThan(0);
    expect(roll.line).toMatch(/\.$/);
    expect(st().rtLog.at(-1)!.detail).toBe(roll.line);
    st().clearRoll();
    // 남은 사건은 넘김
    for (let i = 0; i < 10 && st().state!.phase === "event"; i++) st().rtSkip();
    expect(st().state!.phase).toBe("action");
  });

  it("선전포고 알림 → 항복 알림, 사건 기록이 저장된다", () => {
    st().start("iruth", 11);
    useGame.setState({ state: { ...st().state!, phase: "action", warReady: "arkandal" } });
    st().declareWar();
    expect(st().state!.war?.enemy).toBe("arkandal");
    expect(st().rtNotice?.tone).toBe("war");
    st().clearNotice();
    st().surrenderWar();
    expect(st().state!.war).toBeNull();
    expect(st().rtNotice).toMatchObject({ tone: "lose" });
    expect(st().state!.lastWar).toMatchObject({ voluntary: true, win: false });
    const saved = db.get("guul-log-v1") as { text: string }[];
    expect(saved.some((e) => e.text.includes("선전포고"))).toBe(true);
  });

  it("이어하기는 저장된 사건 기록을 되살린다", async () => {
    st().start("voodoo", 3);
    st().rtPushLog("시험 기록");
    st().toTitle();
    await st().continueSave();
    expect(st().rtLog.map((e) => e.text)).toContain("시험 기록");
    expect(st().rtLog.at(-1)!.text).toContain("다시 통치를 이어 갑니다");
  });
});
