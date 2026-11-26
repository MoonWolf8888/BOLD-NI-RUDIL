import { useEffect, useMemo, useRef, useState } from "react";
import { PHOTOS, type PhotoEntry } from "../config";
import { audio } from "../audio";

const padN = (n: number) => String(n).padStart(2, "0");
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

/* one player move: the punch. Windup → active → recover. */
const PUNCH = { windup: 110, active: 130, recover: 240, range: 110, dmg: 6 };
/* the CPU may still use a heavier swing for variety */
const HEAVY = { windup: 190, active: 150, recover: 380, range: 125, dmg: 11 };
const CPU_SPECIAL = { windup: 260, active: 220, recover: 420, range: 175, dmg: 16 };
const FRAMES = { light: PUNCH, heavy: HEAVY, special: CPU_SPECIAL } as const;
type Atk = keyof typeof FRAMES;

const ULTIMATE_HITS = 8;      // landed punches that charge the ultimate
const ULTIMATE_DMG = 40;
const ULTIMATE_RANGE = 250;
const ROUND_SECONDS = 60;
const SPEED = 300;
const JUMP_V = 640;
const GRAVITY = 1900;
const BOSS_HP = 160;

function FightPortrait({ p, fill }: { p: PhotoEntry; fill?: boolean }) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => { setFailed(false); setLoaded(false); }, [p.src]);
  if (failed) {
    return (
      <div className={`fight-missing ${fill ? "fight-missing-fill" : ""}`}>
        <svg viewBox="0 0 120 160" aria-hidden>
          <circle cx="60" cy="43" r="25" fill="none" stroke="currentColor" strokeWidth="2" />
          <path d="M17 145c3-45 20-65 43-65s40 20 43 65" fill="none" stroke="currentColor" strokeWidth="2" />
        </svg>
        <strong>{padN(p.n)}</strong>
        <span>NO SIGNAL</span>
      </div>
    );
  }
  return (
    <img src={p.src} alt={p.alt} draggable={false} loading="eager" onLoad={() => setLoaded(true)} onError={() => setFailed(true)}
      className={loaded ? "fight-img is-loaded" : "fight-img"}
      style={{ objectFit: p.fit, objectPosition: p.fit === "cover" ? "50% 28%" : "center" }} />
  );
}

interface FighterState {
  x: number; y: number; vy: number; crouch: boolean; block: boolean;
  atk: Atk | null; atkT0: number; hitDone: boolean; hitFlashUntil: number;
  hp: number; maxHp: number; meter: number; dmgMul: number;
}
type Phase = "vs" | "fight" | "roundend" | "champion" | "gameover";

export function FightView({ player, fighters = PHOTOS, onExit }: { player: number; fighters?: PhotoEntry[]; onExit: () => void }) {
  const p1 = fighters[player];

  /* the run: three random opponents, then the strongest remaining photo as boss */
  const [runId, setRunId] = useState(0);
  const opponents = useMemo(() => {
    const others = fighters.map((_, i) => i).filter((i) => i !== player);
    const shuffled = [...others].sort(() => Math.random() - 0.5);
    const boss = others.length ? others.reduce((a, b) =>
      fighters[a].stats.reduce((s, v) => s + v, 0) >= fighters[b].stats.reduce((s, v) => s + v, 0) ? a : b) : 0;
    const regular = shuffled.filter((i) => i !== boss).slice(0, 3);
    return [...regular, boss];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [player, runId]);

  const [round, setRound] = useState(1); // 1..4, 4 = boss
  const [phase, setPhase] = useState<Phase>("vs");
  const [dialogue, setDialogue] = useState("ROUND 1");
  const [ui, setUi] = useState({ pHp: 100, eHpFrac: 100, ultPct: 0, ultState: "locked" as "locked" | "ready" | "used", time: ROUND_SECONDS, combo: 0, round });
  const [result, setResult] = useState<"win" | "lose" | "draw" | null>(null);
  const [assist, setAssist] = useState(true);
  const assistRef = useRef(true);
  assistRef.current = assist;

  const arenaRef = useRef<HTMLDivElement>(null);
  const input = useRef({ left: false, right: false, crouch: false, block: false, jumpQueued: false });
  const d = useRef({
    P: { x: 0.24, y: 0, vy: 0, crouch: false, block: false, atk: null as Atk | null, atkT0: 0, hitDone: true, hitFlashUntil: 0, hp: 100, maxHp: 100, meter: 0, dmgMul: 1 } as FighterState,
    E: { x: 0.76, y: 0, vy: 0, crouch: false, block: false, atk: null as Atk | null, atkT0: 0, hitDone: true, hitFlashUntil: 0, hp: 100, maxHp: 100, meter: 0, dmgMul: 1 } as FighterState,
    combo: 0, maxCombo: 0, punches: 0, over: false,
    ultT0: 0, ultHit: false, ultUsed: false,
    numbers: [] as { id: number; side: "p" | "e"; val: number; born: number; blocked?: boolean }[],
    nextId: 1, shake: 0, fightStart: 0,
    aiDir: 0 as -1 | 0 | 1, aiNextAt: 0, aiBlockUntil: 0,
  });
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const roundRef = useRef(round);
  roundRef.current = round;

  const isBoss = round === 4;
  const p2 = fighters[opponents[Math.min(round, 4) - 1]];

  /* ── VS intro for each round ── */
  useEffect(() => {
    if (phase !== "vs") return;
    setDialogue(`ROUND ${round}${isBoss ? " — BOSS" : ""}`);
    const t1 = window.setTimeout(() => setDialogue("READY?"), 1150);
    const t2 = window.setTimeout(() => setDialogue("FIGHT!"), 1750);
    const t3 = window.setTimeout(() => {
      const r = d.current, now = performance.now();
      r.fightStart = now; r.aiNextAt = now + 1500;
      setPhase("fight"); audio.sfx("unlock");
    }, 2350);
    return () => { clearTimeout(t1); clearTimeout(t2); clearTimeout(t3); };
  }, [phase, round, isBoss, player]);

  const setupRound = (n: number) => {
    const r = d.current, now = performance.now();
    const boss = n === 4;
    r.P = { x: 0.24, y: 0, vy: 0, crouch: false, block: false, atk: null, atkT0: 0, hitDone: true, hitFlashUntil: 0, hp: 100, maxHp: 100, meter: 0, dmgMul: 1 };
    r.E = { x: 0.76, y: 0, vy: 0, crouch: false, block: false, atk: null, atkT0: 0, hitDone: true, hitFlashUntil: 0, hp: boss ? BOSS_HP : 100, maxHp: boss ? BOSS_HP : 100, meter: 0, dmgMul: boss ? 1.5 : 1 };
    r.combo = 0; r.over = false; r.ultT0 = 0; r.ultHit = false; r.ultUsed = false; r.numbers = []; r.shake = 0; r.aiDir = 0;
    r.fightStart = now; r.aiNextAt = now + 1500;
    setRound(n); setResult(null); setPhase("vs");
    setUi((u) => ({ ...u, pHp: 100, eHpFrac: 100, time: ROUND_SECONDS, combo: 0, round: n, ultPct: Math.min(100, (r.punches / ULTIMATE_HITS) * 100), ultState: r.ultUsed ? "used" : r.punches >= ULTIMATE_HITS ? "ready" : "locked" }));
  };

  const startRun = () => { setRunId((r) => r + 1); d.current.punches = 0; d.current.maxCombo = 0; setupRound(1); };

  const endRound = (res: "win" | "lose" | "draw") => {
    const r = d.current;
    if (r.over) return;
    r.over = true;
    setResult(res);
    if (res === "win" && roundRef.current >= 4) setPhase("champion");
    else if (res === "lose") setPhase("gameover");
    else setPhase("roundend");
    audio.sfx(res === "lose" ? "lose" : "win");
    // auto-advance a cleared round
    if (res === "win" && roundRef.current < 4) {
      window.setTimeout(() => { if (phaseRef.current === "roundend") setupRound(roundRef.current + 1); }, 2600);
    }
  };

  const punch = () => {
    const r = d.current, now = performance.now();
    if (phaseRef.current !== "fight" || r.over) return;
    const P = r.P;
    if (P.atk || P.block || (r.ultT0 && now - r.ultT0 < 900)) return;
    P.atk = "light"; P.atkT0 = now; P.hitDone = false;
    audio.sfx("move");
  };

  const ultimate = () => {
    const r = d.current, now = performance.now();
    if (phaseRef.current !== "fight" || r.over) return;
    if (r.punches < ULTIMATE_HITS || r.ultT0) { audio.sfx("error"); return; }
    if (r.P.atk || r.P.block) return;
    r.ultT0 = now; r.ultHit = false; r.ultUsed = true;
    audio.sfx("unlock");
  };

  /* ── input ── */
  useEffect(() => {
    const inp = input.current;
    const KEYMAP: Record<string, "left" | "right" | "crouch" | "block" | "jump" | "punch" | "ultimate"> = {
      arrowleft: "left", arrowright: "right", arrowdown: "crouch", arrowup: "jump",
      z: "punch", x: "ultimate", c: "ultimate", v: "block",
      a: "left", d: "right", s: "crouch", w: "jump", " ": "jump",
      shift: "block", j: "punch", enter: "punch", l: "ultimate", f: "ultimate", u: "block", i: "block", k: "punch",
    };
    const down = (e: KeyboardEvent) => {
      const k = KEYMAP[e.key.toLowerCase()];
      if (!k) return;
      e.preventDefault();
      if (k === "jump") inp.jumpQueued = true;
      else if (k === "punch" || k === "ultimate") { if (!e.repeat) (k === "punch" ? punch : ultimate)(); }
      else inp[k] = true;
    };
    const up = (e: KeyboardEvent) => {
      const k = KEYMAP[e.key.toLowerCase()];
      if (k && k !== "jump" && k !== "punch" && k !== "ultimate") inp[k as "left" | "right" | "crouch" | "block"] = false;
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => { window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); };
  });

  const bindHold = (key: "left" | "right" | "crouch" | "block") => ({
    onPointerDown: (e: React.PointerEvent) => { e.preventDefault(); try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ } input.current[key] = true; },
    onPointerUp: () => { input.current[key] = false; },
    onPointerCancel: () => { input.current[key] = false; },
    onPointerLeave: () => { input.current[key] = false; },
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
  });
  const bindTap = (fn: () => void) => ({
    onPointerDown: (e: React.PointerEvent) => { e.preventDefault(); fn(); },
    onClick: () => fn(),
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
  });
  const tapJump = {
    onPointerDown: (e: React.PointerEvent) => { e.preventDefault(); input.current.jumpQueued = true; },
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
  };

  /* ── simulation ── */
  useEffect(() => {
    let raf = 0, last = performance.now();
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      const r = d.current, inp = input.current;
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (phaseRef.current !== "fight" || r.over) return;

      const arenaW = arenaRef.current?.clientWidth || 900;
      const minGap = 95 / arenaW;
      const P = r.P, E = r.E;
      const ultActive = r.ultT0 && now - r.ultT0 < 900;
      const busy = (f: FighterState) => !!f.atk || f.block || (f === P && !!ultActive);

      /* magnetism: attacks drift toward the opponent so spacing is forgiving */
      for (const [a, v] of [[P, E], [E, P]] as const) {
        if (a.atk) {
          const age = now - a.atkT0, F = FRAMES[a.atk];
          if (age < F.windup + F.active) a.x += Math.sign(v.x - a.x) * 170 * dt / arenaW;
        }
      }
      if (ultActive) P.x += Math.sign(E.x - P.x) * 320 * dt / arenaW;

      /* player movement */
      if (!busy(P)) {
        if (inp.left) P.x -= SPEED * dt / arenaW;
        if (inp.right) P.x += SPEED * dt / arenaW;
        P.crouch = inp.crouch;
      } else P.crouch = false;
      const autoBlock = assistRef.current && !!E.atk && (now - E.atkT0) < FRAMES[E.atk].windup + 60 && Math.abs(P.x - E.x) * arenaW < 190;
      P.block = !P.atk && !ultActive && (inp.block || autoBlock);
      if (inp.jumpQueued) { if (P.y === 0 && !P.atk && !P.block && !ultActive) P.vy = JUMP_V; inp.jumpQueued = false; }

      /* CPU AI — the boss hits harder and thinks faster */
      const boss = roundRef.current === 4;
      const dist = Math.abs(P.x - E.x) * arenaW;
      const aiPace = boss ? 300 : 460;
      const startCpuAtk = (kind: Atk) => { E.atk = kind; E.atkT0 = now; E.hitDone = false; audio.sfx("move"); };
      if (now >= r.aiNextAt && !E.atk) {
        r.aiNextAt = now + aiPace + Math.random() * (boss ? 500 : 750);
        if (dist > 150) { r.aiDir = P.x > E.x ? 1 : -1; if (Math.random() < (boss ? 0.2 : 0.12) && E.y === 0) E.vy = JUMP_V; }
        else {
          const roll = Math.random();
          if (roll < (boss ? 0.22 : 0.14) && E.meter >= 50) { E.meter -= 50; startCpuAtk("special"); }
          else if (roll < 0.55) startCpuAtk("light");
          else if (roll < (boss ? 0.9 : 0.8)) startCpuAtk("heavy");
          else if (roll < 0.94) r.aiBlockUntil = now + 550;
          else r.aiDir = P.x > E.x ? -1 : 1;
        }
      }
      if (!E.atk) {
        if (now < r.aiBlockUntil) { E.block = true; E.crouch = false; }
        else {
          E.block = false;
          E.x += r.aiDir * SPEED * (boss ? 0.85 : 0.72) * dt / arenaW;
          if (Math.abs(P.x - E.x) < minGap + 40 / arenaW && r.aiDir !== 0) r.aiDir = 0;
        }
      } else r.aiDir = 0;

      P.x = clamp(P.x, 0.05, 0.95);
      E.x = clamp(E.x, 0.05, 0.95);
      if (Math.abs(P.x - E.x) < minGap) {
        const mid = (P.x + E.x) / 2;
        if (P.x < E.x) { P.x = mid - minGap / 2; E.x = mid + minGap / 2; } else { P.x = mid + minGap / 2; E.x = mid - minGap / 2; }
      }
      for (const f of [P, E]) {
        if (f.vy !== 0 || f.y > 0) { f.y += f.vy * dt; f.vy -= GRAVITY * dt; if (f.y <= 0) { f.y = 0; f.vy = 0; } }
      }

      /* the punch resolves during its active window */
      const resolve = (a: FighterState, v: FighterState, atkSide: "P" | "E") => {
        if (!a.atk) return;
        const age = now - a.atkT0, F = FRAMES[a.atk];
        if (age > F.windup + F.active + F.recover) { a.atk = null; return; }
        if (a.hitDone || age < F.windup) return;
        if (age >= F.windup + F.active) { a.hitDone = true; return; }
        const gap = Math.abs(a.x - v.x) * arenaW;
        if (gap <= F.range + 40) {
          a.hitDone = true;
          const attackerMul = atkSide === "E" ? E.dmgMul : 1;
          let dmg = Math.round(F.dmg * attackerMul);
          let blocked = false;
          if (v.block && v.y === 0) { blocked = true; dmg = Math.max(1, Math.round(dmg * 0.18)); }
          if (atkSide === "P" && !blocked) { r.punches++; r.combo++; r.maxCombo = Math.max(r.maxCombo, r.combo); dmg = Math.round(dmg * (1 + Math.min(r.combo, 6) * 0.08)); }
          if (atkSide === "E" && !blocked) r.combo = 0;
          v.hp = Math.max(0, v.hp - dmg);
          v.hitFlashUntil = now + 160;
          if (atkSide === "P") E.meter = Math.min(100, E.meter + 6);
          r.shake = blocked ? 0.4 : 0.6;
          r.numbers.push({ id: r.nextId++, side: atkSide === "P" ? "e" : "p", val: dmg, born: now, blocked });
          audio.sfx("hit");
          if (v.hp <= 0) endRound(atkSide === "P" ? "win" : "lose");
        } else a.hitDone = true;
      };
      resolve(P, E, "P");
      resolve(E, P, "E");

      /* the ultimate: a cinematic haymaker */
      if (r.ultT0) {
        const age = now - r.ultT0;
        if (!r.ultHit && age >= 350) {
          r.ultHit = true;
          const gap = Math.abs(P.x - E.x) * arenaW;
          if (gap <= ULTIMATE_RANGE + 60) {
            let dmg = ULTIMATE_DMG;
            if (E.block && E.y === 0) dmg = Math.max(2, Math.round(dmg * 0.2));
            E.hp = Math.max(0, E.hp - dmg);
            E.hitFlashUntil = now + 400;
            r.shake = 1.6;
            r.numbers.push({ id: r.nextId++, side: "e", val: dmg, born: now, blocked: E.block });
            audio.sfx("pop");
            if (E.hp <= 0) endRound("win");
          }
        }
        if (age >= 900) r.ultT0 = 0;
      }

      const remain = Math.max(0, ROUND_SECONDS - (now - r.fightStart) / 1000);
      if (remain <= 0 && !r.over) endRound(P.hp === E.hp ? "draw" : P.hp > E.hp ? "win" : "lose");

      r.shake *= 0.9;
      r.numbers = r.numbers.filter((n) => now - n.born <= 680);
      setUi({
        pHp: P.hp, eHpFrac: (E.hp / E.maxHp) * 100,
        ultPct: Math.min(100, (r.punches / ULTIMATE_HITS) * 100),
        ultState: r.ultUsed ? "used" : r.punches >= ULTIMATE_HITS ? "ready" : "locked",
        time: Math.ceil(remain), combo: r.combo, round,
      });
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  /* tiny debug hook for the automated tests */
  useEffect(() => {
    (window as unknown as { __fight?: unknown }).__fight = {
      state: d,
      hurtEnemy: (n: number) => { d.current.E.hp = Math.max(0, d.current.E.hp - n); },
      heal: () => { d.current.P.hp = d.current.P.maxHp; },
    };
    return () => { delete (window as unknown as { __fight?: unknown }).__fight; };
  }, []);

  const r = d.current, P = r.P, E = r.E;
  const now = performance.now();
  const showVs = phase === "vs";
  const ultActive = r.ultT0 && now - r.ultT0 < 900;

  const pose = (f: FighterState, side: "left" | "right") => {
    let extra = "";
    if (f.atk) {
      const age = now - f.atkT0, F = FRAMES[f.atk];
      const t = clamp((age - F.windup) / (F.active + F.recover), 0, 1);
      if (age >= F.windup && age <= F.windup + F.active + F.recover) extra = `translateX(${(side === "left" ? 1 : -1) * Math.sin(t * Math.PI) * 46}px)`;
    }
    if (f === P && ultActive) extra = `translateX(${Math.sign(E.x - P.x) * 70}px) scale(1.12)`;
    const squash = f.crouch && f.y === 0 ? "scaleY(0.76)" : "";
    return `translateX(-50%) translateY(${-f.y}px) ${extra} ${squash}`;
  };
  const flash = (f: FighterState) => now < f.hitFlashUntil;

  return (
    <div
      className="fight-screen"
      data-meter={Math.round(ui.ultPct)}
      data-combo={r.combo}
      data-assist={assist ? "on" : "off"}
      data-round={round}
      data-punches={r.punches}
      data-ultimate={ui.ultState}
      data-left={input.current.left || undefined}
      data-right={input.current.right || undefined}
    >
      {/* VS intro */}
      {showVs && (
        <div className="fight-vs">
          <div className="fight-vs-panel fight-vs-left">
            <FightPortrait p={p1} fill />
            <div className="fight-vs-copy"><span>PLAYER 1</span><strong>{p1.title}</strong><em>{p1.role}</em></div>
          </div>
          <div className="fight-vs-right-wrap" aria-hidden><div className="fight-vs-mark">VS</div></div>
          <div className="fight-vs-panel fight-vs-right">
            <FightPortrait p={p2} fill />
            <div className="fight-vs-copy"><span>{isBoss ? "BOSS" : "CPU"} · ROUND {round}/4</span><strong>{p2.title}</strong><em>{p2.role}</em></div>
          </div>
          <div className="fight-vs-dialogue">{dialogue}</div>
        </div>
      )}

      {/* HUD */}
      {!showVs && (
        <div className="fight-hud">
          <div className="fight-side">
            <span className="fight-name" style={{ color: p1.accent }}>{p1.title} · ROUND {round}/4</span>
            <div className="hp-track"><div className="hp-fill" style={{ width: `${ui.pHp}%`, background: p1.accent }} /></div>
          </div>
          <div className="fight-mid">
            <span className="fight-timer" aria-label="Round timer">{ui.time}</span>
            <em>VS</em>
          </div>
          <div className="fight-side fight-side-right">
            <span className="fight-name" style={{ color: p2.accent }}>{isBoss ? "👑 " : ""}{p2.title}</span>
            <div className="hp-track hp-track-right"><div className="hp-fill" style={{ width: `${ui.eHpFrac}%`, background: p2.accent, marginLeft: "auto" }} /></div>
          </div>
        </div>
      )}

      {/* arena */}
      {!showVs && (
        <div ref={arenaRef} className={`fight-arena ${isBoss && phase !== "roundend" ? "fight-arena-boss" : ""}`} style={{ transform: `translate(${(Math.random() - 0.5) * r.shake * 9}px, ${(Math.random() - 0.5) * r.shake * 7}px)` }}>
          <div className="fight-backdrop" aria-hidden />
          <div className="fight-floor" aria-hidden />
          <div className="fight-spot" aria-hidden />

          <div
            className={`fight-fighter fight-fighter-left ${flash(E) ? "fight-hit" : ""} ${result === "win" ? "fight-dead" : ""} ${isBoss ? "fight-boss" : ""}`}
            data-fighter="e" data-x={E.x.toFixed(3)} data-y={Math.round(E.y)} data-block={E.block || undefined}
            style={{ left: `${E.x * 100}%`, transform: pose(E, "right") }}
          >
            <FightPortrait p={p2} />
            {isBoss && <span className="boss-aura" aria-hidden />}
            {E.block && <span className="fight-shield" aria-hidden />}
            <span className="fight-ground-shadow" aria-hidden />
          </div>

          <div
            className={`fight-fighter fight-fighter-right ${flash(P) ? "fight-hit" : ""} ${result === "lose" ? "fight-dead" : ""}`}
            data-fighter="p" data-x={P.x.toFixed(3)} data-y={Math.round(P.y)} data-crouch={P.crouch || undefined} data-block={P.block || undefined}
            style={{ left: `${P.x * 100}%`, transform: pose(P, "left") }}
          >
            <FightPortrait p={p1} />
            {P.block && <span className="fight-shield" aria-hidden />}
            <span className="fight-ground-shadow" aria-hidden />
          </div>

          {r.numbers.map((n) => (
            <span key={n.id} className={`fight-dmg ${n.side === "p" ? "fight-dmg-p" : "fight-dmg-e"}`}>{n.blocked ? `${n.val} BLOCK` : `-${n.val}`}</span>
          ))}
          {ui.combo >= 2 && <div className="fight-combo">{ui.combo} HIT COMBO!</div>}

          {ultActive && (
            <>
              <div className="fight-ult-flash" aria-hidden />
              <div className="fight-ult-splash" aria-hidden>ULTIMATE!</div>
            </>
          )}

          {phase === "fight" && dialogue === "FIGHT!" && <div className="fight-fight-splash">FIGHT!</div>}

          {/* round end / champion / game over */}
          {(phase === "roundend" || phase === "champion" || phase === "gameover") && (
            <div className="fight-end">
              {phase === "roundend" && result === "win" && (
                <>
                  <div className="fight-ko">ROUND {round} CLEAR!</div>
                  <div className="fight-end-title">NEXT: {fighters[opponents[Math.min(round, 4)]]?.title}</div>
                  <div className="fight-end-quote">{isBoss ? "" : `Round ${round + 1} of 4 — ${round + 1 === 4 ? "the boss awaits…" : "keep going."}`}</div>
                  <div className="fight-end-actions">
                    <button className="btn btn-gold" autoFocus onClick={() => setupRound(round + 1)}>NEXT ROUND ►</button>
                    <button className="btn" onClick={onExit}>QUIT</button>
                  </div>
                </>
              )}
              {phase === "champion" && (
                <>
                  <div className="fight-ko">CHAMPION!</div>
                  <div className="fight-end-title">{p1.title} BEAT THE GAME</div>
                  <div className="fight-end-quote">{r.punches} punches landed · best combo {r.maxCombo} · boss defeated on round 4.</div>
                  <div className="fight-end-actions">
                    <button className="btn btn-gold" autoFocus onClick={startRun}>PLAY AGAIN</button>
                    <button className="btn" onClick={onExit}>BACK TO SELECT</button>
                  </div>
                </>
              )}
              {phase === "gameover" && (
                <>
                  <div className="fight-ko">K.O.</div>
                  <div className="fight-end-title">GAME OVER — ROUND {round}</div>
                  <div className="fight-end-quote">{p2.title} wins this round. The arcade gives you another run.</div>
                  <div className="fight-end-actions">
                    <button className="btn btn-gold" autoFocus onClick={startRun}>TRY AGAIN</button>
                    <button className="btn" onClick={onExit}>BACK TO SELECT</button>
                  </div>
                </>
              )}
              {phase === "roundend" && result === "draw" && (
                <>
                  <div className="fight-end-title">DRAW</div>
                  <div className="fight-end-quote">Run it back.</div>
                  <div className="fight-end-actions">
                    <button className="btn btn-gold" autoFocus onClick={() => setupRound(round)}>REFIGHT</button>
                    <button className="btn" onClick={onExit}>QUIT</button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* controls */}
      {phase === "fight" && (
        <>
          <div className="fight-controls">
            <div className="dpad" role="group" aria-label="Movement controls">
              <button className="dpad-btn dpad-left" aria-label="Move left" {...bindHold("left")}>◀</button>
              <button className="dpad-btn dpad-up" aria-label="Jump" {...tapJump}>▲</button>
              <button className="dpad-btn dpad-right" aria-label="Move right" {...bindHold("right")}>▶</button>
              <button className="dpad-btn dpad-down" aria-label="Crouch" {...bindHold("crouch")}>▼</button>
            </div>
            <div className="fight-meter" title={`Land ${ULTIMATE_HITS} punches to charge your ultimate`}>
              <span>ULTIMATE</span>
              <div className="fight-meter-track"><span className={`fight-meter-fill ${ui.ultState === "ready" ? "is-ready" : ""}`} style={{ width: `${ui.ultPct}%` }} /></div>
              <b>{ui.ultState === "ready" ? "READY!" : `${Math.min(r.punches, ULTIMATE_HITS)}/${ULTIMATE_HITS}`}</b>
            </div>
            <div className="fight-actions">
              <button className={`fight-assist ${assist ? "on" : ""}`} onClick={() => setAssist((a) => !a)} aria-pressed={assist} aria-label="Toggle assist mode">ASSIST {assist ? "ON" : "OFF"}</button>
              <button className="fight-btn fight-btn-block" aria-label="Block" {...bindHold("block")}><kbd>V</kbd><i>BLOCK</i></button>
              <button className="fight-btn fight-btn-light" aria-label="Light attack" {...bindTap(punch)}><kbd>Z</kbd><i>POWER PUNCH</i></button>
              <button className={`fight-btn fight-btn-ult ${ui.ultState !== "ready" ? "is-locked" : ""}`} aria-label="Ultimate attack" {...bindTap(ultimate)}><kbd>C</kbd><i>ULTIMATE</i></button>
              <button className="fight-flee" onClick={onExit} aria-label="Exit the match">✕</button>
            </div>
          </div>
          <div className="fight-hint">← → move · ↑ jump · ↓ crouch · Z punch · C ultimate (after {ULTIMATE_HITS} hits) · V block — rounds 1–3, then the BOSS</div>
        </>
      )}
    </div>
  );
}
