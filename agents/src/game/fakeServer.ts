// A small stand-in for a turn-clock OHOL server over TCP, for the fault-injection harness (tools/fault-inject.ts): real
// Agents log in to it with the real Connection, play on its map, and the TurnCoordinator drives its game clock through
// the ClockPort it implements. It speaks just enough of the protocol (SN, LOGIN, ACCEPTED, MC, PU, FX, PS; MOVE, SAY,
// KA; other commands get their player's PU back unchanged).
//
// The game clock runs at `speed` game s per wall s while below the target and holds there, like turn-clock.patch.
// Food drops one pip every FOOD_S game seconds; a player at 0 dies of hunger. Players outlive their connections (a
// reconnect with the same email gets the same body back, as the stock server does). Faults: drop() closes one
// player's socket; crash() stops the process (sockets closed, players gone from memory); restart() brings it back from
// a save, like player-saves.patch (save() = a periodic or exit save; DIE ends a restored player at any age; restored
// players never reconnected die after maxWaitMs); stall() makes the clock report running without ever reaching the
// target; jump() moves its wall clock on (a host suspend); refuseLogins() turns one email's logins away for a while
// (a slot that is slow to log back in); kill() starves one player at once.

import net from "node:net";
import { deflateSync } from "node:zlib";
import type { ClockPort, ClockReading } from "../turnclock.ts";

export interface FakeServerPlayer {
  id: number;
  email: string;
  x: number;
  y: number;
  food: number;
  cap: number;
  held: number;
  /** game time of the next food pip lost */
  nextFoodAt: number;
  /** age at bornGame */
  age0: number;
  bornGame: number;
  alive: boolean;
  deathReason?: string;
  doneSeq: number;
}

export interface FakeServerOptions {
  /** false emulates an older server which also answers REJECTED for an absent reconnect body. */
  reportMissingReconnect?: boolean;
  port?: number;
  /** game s per wall s while the clock runs */
  speed?: number;
  gameTime?: number;
  /** game s per food pip */
  foodS?: number;
  food?: number;
  /** restored players who don't reconnect within this many wall ms die (mtsPlayerSavesMaxWaitSeconds; 0 = never) */
  maxWaitMs?: number;
  /** a new player's age (default 14) */
  age?: number;
}

/** a saved world: what player-saves.patch keeps (players, game time) */
export interface FakeSave {
  gameTime: number;
  players: FakeServerPlayer[];
  nextId: number;
}

export class FakeOholServer implements ClockPort {
  port = 0;
  gameTime: number;
  target: number | null = null;
  speed: number;
  foodS: number;
  food0: number;
  /** players created (births) */
  created = 0;
  /** player saves that failed (reported with the clock, as zz-save-failures.patch does once above 0) */
  saveFailures = 0;
  /** commands received, by verb (KA excluded) */
  commands: { t: number; email: string; verb: string; gameTime: number }[] = [];
  readonly targets: number[] = [];
  players = new Map<number, FakeServerPlayer>();
  private socks = new Map<number, net.Socket>();
  private server: net.Server | null = null;
  private nextId = 1;
  private at = Date.now();
  private wallOffset = 0;
  private stalled = false;
  private up = false;
  private timer: NodeJS.Timeout | null = null;
  /** ids restored from a save in this process (DIE ends them), and those still waiting for their email */
  private restored = new Set<number>();
  private awaiting = new Set<number>();
  private restoredAt = 0;
  /** email -> wall ms until which its logins are turned away */
  private refused = new Map<string, number>();

  constructor(private o: FakeServerOptions = {}) {
    this.gameTime = o.gameTime ?? 1000;
    this.speed = o.speed ?? 24;
    this.foodS = o.foodS ?? 30;
    this.food0 = o.food ?? 20;
  }

  private wall() {
    return Date.now() + this.wallOffset;
  }

  async start(): Promise<number> {
    this.server = net.createServer((sock) => this.accept(sock));
    await new Promise<void>((resolve) => this.server!.listen(this.o.port ?? this.port ?? 0, "127.0.0.1", resolve));
    this.port = (this.server.address() as net.AddressInfo).port;
    this.up = true;
    this.at = this.wall();
    this.timer = setInterval(() => this.advance(), 10);
    this.timer.unref();
    return this.port;
  }

  /** the process dies: every socket closes, nothing in memory survives (the clock file keeps the game time) */
  async crash() {
    this.advance();
    this.up = false;
    if (this.timer) clearInterval(this.timer);
    for (const s of this.socks.values()) s.destroy();
    this.socks.clear();
    this.players = new Map();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = null;
  }

  /** a save as player-saves.patch writes it (the living players and the game time) */
  save(): FakeSave {
    this.advance();
    return { gameTime: this.gameTime, nextId: this.nextId, players: [...this.players.values()].filter((p) => p.alive).map((p) => ({ ...p })) };
  }

  /**
   * Boot again from a save: its players come back disconnected, waiting for their emails. The game clock continues
   * from where it was (mtsClockGame.txt), boots paused and ignores the old target; timestamps of the restored players
   * are shifted so the downtime doesn't age or starve them (mtsPlayerSavesPauseDowntime).
   */
  async restart(save: FakeSave) {
    const shift = this.gameTime - save.gameTime;
    this.players = new Map(save.players.map((p) => [p.id, { ...p, nextFoodAt: p.nextFoodAt + shift, bornGame: p.bornGame + shift }]));
    this.restored = new Set(save.players.map((p) => p.id));
    this.awaiting = new Set(this.restored);
    this.restoredAt = Date.now();
    this.nextId = Math.max(this.nextId, save.nextId);
    this.target = null;
    this.stalled = false;
    await this.start();
  }

  /**
   * Boot again without a save (playerSaves.txt missing, or saves off): nobody comes back, and player ids start from the
   * beginning again (server/run.sh wipes settings/, nextPlayerID.ini with it). The game clock continues from where it
   * was (mtsClockGame.txt) and boots paused.
   */
  async bootFresh() {
    this.players = new Map();
    this.restored = new Set();
    this.awaiting = new Set();
    this.nextId = 1;
    this.target = null;
    this.stalled = false;
    await this.start();
  }

  /** close one player's socket (the player stays in the world) */
  drop(email: string): boolean {
    for (const [id, s] of this.socks) {
      if (this.players.get(id)?.email === email) {
        s.destroy();
        this.socks.delete(id);
        return true;
      }
    }
    return false;
  }

  /** turn this email's logins away (REJECTED, then the socket closes) for `ms` wall ms */
  refuseLogins(email: string, ms: number) {
    this.refused.set(email, Date.now() + ms);
  }

  /** this player starves now (a death, e.g. before a kill -9 rolls it back) */
  kill(id: number) {
    const p = this.players.get(id);
    if (!p || !p.alive) return;
    this.advance();
    p.food = 0;
    this.die(p, "reason_hunger");
  }

  /** the clock reports running but never reaches the target (true), or works again (false) */
  stall(on: boolean) {
    this.advance();
    this.stalled = on;
  }

  /** the wall clock jumps (host suspend): a running clock catches up at once, up to the target */
  jump(ms: number) {
    this.wallOffset += ms;
  }

  /** connected players */
  connected(): number[] {
    return [...this.socks.keys()];
  }

  // --- ClockPort

  read(): ClockReading | null {
    if (!this.up) return null;
    this.advance();
    return { gameTime: this.gameTime, paused: !this.stalled && (this.target == null || this.gameTime >= this.target), ...(this.saveFailures > 0 ? { saveFailures: this.saveFailures } : {}) };
  }

  writeTarget(t: number) {
    if (!this.up) throw new Error("server down");
    this.advance();
    this.target = t;
    this.targets.push(t);
  }

  // --- game

  private advance() {
    const now = this.wall();
    if (this.up && !this.stalled && this.target != null && this.gameTime < this.target) {
      this.gameTime = Math.min(this.target, this.gameTime + ((now - this.at) / 1000) * this.speed);
    }
    this.at = now;
    if (!this.up) return;
    // restored players never reconnected die after maxWaitMs (wall), as mtsPlayerSavesMaxWaitSeconds
    if (this.o.maxWaitMs && this.awaiting.size && Date.now() - this.restoredAt > this.o.maxWaitMs) {
      for (const id of this.awaiting) {
        const p = this.players.get(id);
        if (p?.alive) this.die(p, "reason_disconnected");
      }
      this.awaiting.clear();
    }
    for (const p of this.players.values()) {
      if (!p.alive) continue;
      let changed = false;
      while (p.alive && this.gameTime >= p.nextFoodAt) {
        p.food--;
        p.nextFoodAt += this.foodS;
        changed = true;
        if (p.food <= 0) this.die(p, "reason_hunger");
      }
      if (changed && p.alive) this.sendTo(p.id, this.fx(p));
    }
  }

  private die(p: FakeServerPlayer, reason: string) {
    p.alive = false;
    p.deathReason = reason;
    this.broadcast(`PU\n${this.puLine(p, true)}\n#`);
  }

  ageOf(p: FakeServerPlayer): number {
    return p.age0 + (this.gameTime - p.bornGame) / 60;
  }

  private puLine(p: FakeServerPlayer, dead = false): string {
    const xy = dead ? "X X" : `${p.x} ${p.y}`;
    return `${p.id} 19 0 0 0 0 ${p.held} 0 0 0 0 0.5 ${p.doneSeq} 0 ${xy} ${this.ageOf(p).toFixed(3)} 60 3.75 0;0;0;0;0;0 0 0 -1 0 0${dead ? ` ${p.deathReason}` : ""}`;
  }

  private fx(p: FakeServerPlayer): string {
    return `FX\n${p.food} ${p.cap} 0 0 3.75 -1 0 0\n#`;
  }

  private mc(cx: number, cy: number, r = 12): Buffer {
    const w = 2 * r + 1;
    const raw = Buffer.from(Array.from({ length: w * w }, () => "0:0:0").join(" "), "latin1");
    const comp = deflateSync(raw);
    return Buffer.concat([Buffer.from(`MC\n${w} ${w} ${cx - r} ${cy - r}\n${raw.length} ${comp.length}\n#`, "latin1"), comp]);
  }

  private sendTo(id: number, msg: string | Buffer) {
    const s = this.socks.get(id);
    if (s && !s.destroyed) s.write(msg);
  }

  private broadcast(msg: string) {
    for (const s of this.socks.values()) if (!s.destroyed) s.write(msg);
  }

  private accept(sock: net.Socket) {
    sock.setNoDelay(true);
    let buf = "";
    let me: FakeServerPlayer | null = null;
    sock.on("error", () => {});
    sock.on("close", () => {
      if (me && this.socks.get(me.id) === sock) this.socks.delete(me.id);
    });
    sock.write("SN\n0/0\nchallenge\n1\n#");
    sock.on("data", (chunk) => {
      buf += chunk.toString("latin1");
      for (;;) {
        const i = buf.indexOf("#");
        if (i < 0) break;
        const msg = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!msg) continue;
        if (!me) {
          const [cmd, , email] = msg.split(/\s+/);
          if (cmd !== "LOGIN" && cmd !== "RLOGIN" && cmd !== "RLOGIN_STATUS") continue;
          // a login turned away: the server answers REJECTED and closes (as the stock server does)
          if ((this.refused.get(email) ?? 0) > Date.now()) {
            sock.end("REJECTED\n#");
            return;
          }
          // The native server authenticates first. A reconnect with no body then gets the terminal result.
          if (cmd !== "LOGIN" && ![...this.players.values()].some((x) => x.alive && x.email === email)) {
            const result = cmd === "RLOGIN_STATUS" && this.o.reportMissingReconnect !== false ? "NO_RECONNECT_BODY" : "REJECTED";
            sock.end(`ACCEPTED\n#${result}\n#`);
            return;
          }
          me = this.login(email, sock);
          continue;
        }
        this.command(me, msg);
      }
    });
  }

  private login(email: string, sock: net.Socket): FakeServerPlayer {
    this.advance();
    let p = [...this.players.values()].find((x) => x.alive && x.email === email);
    if (!p) {
      const id = this.nextId++;
      p = { id, email, x: 3 * id, y: 0, food: this.food0, cap: 20, held: 0, nextFoodAt: this.gameTime + this.foodS, age0: this.o.age ?? 14, bornGame: this.gameTime, alive: true, doneSeq: 0 };
      this.players.set(id, p);
      this.created++;
    }
    this.socks.get(p.id)?.destroy();
    this.socks.set(p.id, sock);
    this.awaiting.delete(p.id);
    sock.write("ACCEPTED\n#");
    sock.write(this.mc(p.x, p.y));
    const others = [...this.players.values()].filter((x) => x.alive && x !== p);
    sock.write(`PU\n${[...others, p].map((x) => this.puLine(x)).join("\n")}\n#`);
    sock.write(this.fx(p));
    return p;
  }

  private command(p: FakeServerPlayer, msg: string) {
    const [verb, ...a] = msg.split(/\s+/);
    if (verb === "KA") return;
    this.advance();
    this.commands.push({ t: Date.now(), email: p.email, verb, gameTime: this.gameTime });
    if (!p.alive) return;
    if (verb === "MOVE") {
      const n = a.map(Number);
      const seq = Number(a[2].slice(1));
      const d = n.slice(3);
      if (d.length >= 2) {
        p.x = n[0] + d[d.length - 2];
        p.y = n[1] + d[d.length - 1];
      }
      p.doneSeq = seq;
      return this.broadcast(`PU\n${this.puLine(p)}\n#`);
    }
    if (verb === "SAY") return this.broadcast(`PS\n${p.id}/0 ${a.slice(2).join(" ")}\n#`);
    // DIE: a restored player may end itself at any age (player-saves.patch); others: a baby's SIDS only (none here)
    if (verb === "DIE") {
      if (this.restored.delete(p.id)) this.die(p, "reason_disconnected");
      return;
    }
    this.sendTo(p.id, `PU\n${this.puLine(p)}\n#`);
  }
}

/** playerSaves.txt as player-saves.patch writes it (only what the agents read: "P <email> <id> ..." lines) */
export function playerSavesText(save: FakeSave): string {
  const esc = (e: string) => e.replace(/[\x00-\x20%\x7f-\xff]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
  return [`MTSPLAYERSAVE 1 ${Date.now() / 1000} ${save.gameTime} ${save.nextId} ${save.players.length}`, ...save.players.map((p) => `P ${esc(p.email)} ${p.id} 19 -`), "END", ""].join("\n");
}
