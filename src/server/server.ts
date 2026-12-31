/**
 * FRONTLINE: SUPPLY — authoritative online server (Node + ws).
 *
 * One WebSocket endpoint carries everything: email auth (scrypt-hashed,
 * see accounts.ts), Google sign-in (ID tokens verified in google.ts),
 * guest entry, public matchmaking, private rooms with codes, and
 * in-match commands. Every game intent is validated here and applied
 * through the shared engine — clients are never trusted.
 *
 * The module is transport-thin on purpose: createFrontlineServer() builds
 * an http.Server + WebSocketServer pair that tests can bind to an
 * ephemeral port, and index.ts is the production entry point.
 */
import { createServer, type Server as HttpServer } from "node:http";
import { randomInt } from "node:crypto";
import { dirname, join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { TECH_IDS } from "../shared/types.js";
import type {
  AccountRole,
  ClientMessage,
  GameCommand,
  ServerMessage,
} from "../shared/protocol.js";
import { AccountStore } from "./accounts.js";
import {
  createGoogleVerifier,
  resolveGoogleClientId,
  type GoogleVerifier,
} from "./google.js";
import { Room } from "./room.js";
import { StatsStore } from "./stats.js";

export interface FrontlineServerOptions {
  /** Where the account JSON file lives. */
  accountsFile: string;
  /** Where the lifetime player counters persist. Defaults to
   *  `stats.json` in the same directory as the accounts file. */
  statsFile?: string;
  /** Google OAuth client id that ID tokens are checked against (aud).
   *  Defaults to the GOOGLE_CLIENT_ID env var, then the built-in
   *  placeholder in google.ts. */
  googleClientId?: string;
  /** Injectable Google ID-token verifier (tests substitute a fake).
   *  Defaults to the real tokeninfo-backed verifier. */
  googleVerifier?: GoogleVerifier;
  /** Match length override in ticks (tests / quick games). */
  matchTicks?: number;
  /** Public queue: start this long after the 2nd human queues. */
  publicStartDelayMs?: number;
  /** Public queue: a lone player still gets a (bot-filled) match after
   *  this long, so nobody queues forever. */
  publicSoloWaitMs?: number;
  /** Public queue: start at once when this many humans are waiting. */
  publicMaxHumans?: number;
}

/** The public player counters served at GET /stats — numbers only,
 *  never any personal data. */
export interface StatsSnapshot {
  /** Registered accounts that exist. */
  accounts: number;
  /** Online matches started with at least one human (lifetime). */
  matchesPlayed: number;
  /** Of those, matches that included at least one guest (lifetime). */
  guestMatches: number;
  /** Humans connected right now (registered + guests, queued or in a
   *  match). Memory-only: resets with the process, by design. */
  onlineNow: number;
  /** Matches running right now that contain a human. */
  liveMatches: number;
}

export interface FrontlineServer {
  httpServer: HttpServer;
  accounts: AccountStore;
  listen(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
  activeRooms(): number;
  queuedHumans(): number;
  /** The same numbers GET /stats serves. */
  stats(): StatsSnapshot;
}

interface Conn {
  ws: WebSocket;
  /** Authenticated account email; null for guests / not yet identified. */
  email: string | null;
  name: string;
  role: AccountRole;
  identified: boolean;
  room: Room | null;
  seatId: number;
  pendingRoom: PendingRoom | null;
  /** Rolling command timestamps for rate limiting. */
  cmdTimes: number[];
}

interface PendingRoom {
  code: string;
  host: Conn;
  members: Conn[];
}

const ROOM_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const MAX_CMD_PER_SECOND = 40;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}
function asString(v: unknown, max: number): string | null {
  return typeof v === "string" && v.length <= max ? v : null;
}
function asInt(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : null;
}
function asNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Structural validation of a game intent; semantics are the engine's job. */
function parseCommand(raw: unknown): GameCommand | null {
  if (!isRecord(raw)) return null;
  const kind = raw["kind"];
  const sector = () => asInt(raw["sector"]);
  const from = () => asInt(raw["from"]);
  const to = () => asInt(raw["to"]);
  const pct = () => asNum(raw["pct"]);
  switch (kind) {
    case "dispatch": {
      const f = from(); const t = to(); const p = pct();
      return f !== null && t !== null && p !== null ? { kind, from: f, to: t, pct: p } : null;
    }
    case "para": {
      const f = from(); const t = to(); const p = pct();
      return f !== null && t !== null && p !== null ? { kind, from: f, to: t, pct: p } : null;
    }
    case "buildBunker": {
      const s = sector();
      return s !== null ? { kind, sector: s } : null;
    }
    case "buildDepot": {
      const s = sector();
      return s !== null ? { kind, sector: s } : null;
    }
    case "buyTech": {
      const tech = raw["tech"];
      return typeof tech === "string" && (TECH_IDS as readonly string[]).includes(tech)
        ? { kind, tech: tech as GameCommand extends { tech: infer T } ? T : never }
        : null;
    }
    case "shield":
      return { kind };
    case "proposePact": {
      const t = to();
      return t !== null ? { kind, to: t } : null;
    }
    case "acceptPact": {
      const f = from();
      return f !== null ? { kind, from: f } : null;
    }
    case "declinePact": {
      const f = from();
      return f !== null ? { kind, from: f } : null;
    }
    case "breakPact": {
      const o = asInt(raw["other"]);
      return o !== null ? { kind, other: o } : null;
    }
    default:
      return null;
  }
}

export function createFrontlineServer(options: FrontlineServerOptions): FrontlineServer {
  // Lifetime counters persist next to the accounts file; every new
  // account (any provider) bumps the registered count the moment it is
  // created, and the boot reconciliation covers accounts that predate
  // the stats file.
  const stats = new StatsStore(
    options.statsFile ?? join(dirname(options.accountsFile), "stats.json"),
  );
  const accounts = new AccountStore(options.accountsFile, {
    onAccountCreated: () => stats.recordAccountCreated(),
  });
  stats.reconcileAccounts(accounts.size);
  const googleVerifier =
    options.googleVerifier ??
    createGoogleVerifier(resolveGoogleClientId(options.googleClientId));
  const startDelayMs = options.publicStartDelayMs ?? 4000;
  const soloWaitMs = options.publicSoloWaitMs ?? 12000;
  const maxHumans = options.publicMaxHumans ?? 10;

  const httpServer = createServer((req, res) => {
    if (req.url === "/" || req.url === "/health") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("FRONTLINE: SUPPLY server OK\n");
    } else if (req.url === "/stats") {
      // Public player counters for the lobby's live stats line. Numbers
      // only — no names, no emails, nothing personal — so a wildcard
      // CORS origin is safe and lets the game page (another origin)
      // read them.
      res.writeHead(200, {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(statsSnapshot()));
    } else {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found\n");
    }
  });
  const wss = new WebSocketServer({ server: httpServer });

  const conns = new Set<Conn>();
  const queue: Conn[] = [];
  let queueTimer: ReturnType<typeof setTimeout> | null = null;
  const rooms = new Set<Room>();
  const pendingRooms = new Map<string, PendingRoom>();
  /** Per-room delivery: playerId → connection currently holding the seat. */
  const roomSenders = new Map<Room, Map<number, Conn>>();

  function send(conn: Conn, msg: ServerMessage): void {
    if (conn.ws.readyState === conn.ws.OPEN) conn.ws.send(JSON.stringify(msg));
  }

  /** Persisted lifetime counters + the live memory-only numbers. */
  function statsSnapshot(): StatsSnapshot {
    const persisted = stats.snapshot();
    let onlineNow = 0;
    for (const conn of conns) if (conn.identified) onlineNow += 1;
    return {
      accounts: persisted.accountsRegistered,
      matchesPlayed: persisted.matchesPlayed,
      guestMatches: persisted.guestMatches,
      onlineNow,
      // Rooms only ever exist because humans started them.
      liveMatches: rooms.size,
    };
  }

  function makeCode(): string {
    for (;;) {
      let code = "";
      for (let i = 0; i < 4; i++) code += ROOM_CODE_ALPHABET[randomInt(ROOM_CODE_ALPHABET.length)];
      if (!pendingRooms.has(code as string)) return code as string;
    }
  }

  // ------------------------------------------------------------ match flow
  function startRoom(members: Conn[], code: string | null): void {
    const senders = new Map<number, Conn>();
    const room = new Room({
      code,
      // Developer seats carry their badge inside the in-match commander
      // name, so every name the game renders (leaderboard, sector panel,
      // diplomacy) shows it — the account name itself stays clean.
      humans: members.map((c) => ({
        name: c.role === "developer" ? `${c.name} ★` : c.name,
        email: c.email,
        role: c.role,
      })),
      seed: randomInt(1, 2 ** 31 - 1),
      ...(options.matchTicks !== undefined ? { matchTicks: options.matchTicks } : {}),
      hooks: {
        sendTo: (playerId, msg) => {
          const conn = senders.get(playerId);
          if (conn) send(conn, msg);
        },
        onMatchOver: (r) => {
          rooms.delete(r);
          roomSenders.delete(r);
          for (const c of conns) {
            if (c.room === r) {
              c.room = null;
              c.seatId = 0;
            }
          }
        },
        onRecordStats: (email, won, captures) => {
          const view = accounts.recordMatch(email, won, captures);
          return view?.stats;
        },
      },
    });
    rooms.add(room);
    roomSenders.set(room, senders);
    members.forEach((conn, i) => {
      conn.room = room;
      conn.seatId = i + 1;
      conn.pendingRoom = null;
      senders.set(i + 1, conn);
      room.attach(i + 1);
    });
    // Player counters: exactly one count per match start (public queue
    // and private rooms both funnel through here). A match counts as a
    // guest match when at least one seat is an account-less guest.
    stats.recordMatchStart(members.some((c) => c.email === null));
    room.start();
  }

  function maybeStartQueue(immediate: boolean): void {
    if (queue.length === 0) return;
    if (!immediate && queue.length < 2) return;
    if (queueTimer) {
      clearTimeout(queueTimer);
      queueTimer = null;
    }
    const members = queue.splice(0, Math.min(queue.length, maxHumans));
    if (members.length > 0) startRoom(members, null);
    if (queue.length >= 2) scheduleQueueStart(startDelayMs);
    else if (queue.length === 1) scheduleQueueStart(soloWaitMs);
  }

  function scheduleQueueStart(ms: number): void {
    if (queueTimer) return;
    queueTimer = setTimeout(() => {
      queueTimer = null;
      maybeStartQueue(true);
    }, ms);
  }

  function enqueue(conn: Conn): void {
    if (conn.room || conn.pendingRoom) {
      send(conn, { t: "error", error: "already_in_match" });
      return;
    }
    if (!queue.includes(conn)) queue.push(conn);
    send(conn, { t: "queued" });
    if (queue.length >= maxHumans) maybeStartQueue(true);
    else if (queue.length >= 2) scheduleQueueStart(startDelayMs);
    else scheduleQueueStart(soloWaitMs);
  }

  function dequeue(conn: Conn): void {
    const i = queue.indexOf(conn);
    if (i >= 0) queue.splice(i, 1);
  }

  function leavePending(conn: Conn, silent = false): void {
    const pending = conn.pendingRoom;
    if (!pending) return;
    conn.pendingRoom = null;
    pending.members = pending.members.filter((m) => m !== conn);
    if (pending.host === conn) {
      // Host gone: the room dissolves; members fall back to the lobby.
      pendingRooms.delete(pending.code);
      for (const m of pending.members) {
        m.pendingRoom = null;
        if (!silent) send(m, { t: "error", error: "room_closed" });
      }
    } else {
      for (const m of pending.members) {
        send(m, { t: "room_waiting", code: pending.code, humans: pending.members.length });
      }
    }
  }

  function detachFromRoom(conn: Conn): void {
    const room = conn.room;
    if (!room) return;
    conn.room = null;
    const senders = roomSenders.get(room);
    if (senders && senders.get(conn.seatId) === conn) senders.delete(conn.seatId);
    room.detach(conn.seatId); // a bot takes the seat over
    conn.seatId = 0;
  }

  function leaveAll(conn: Conn): void {
    dequeue(conn);
    leavePending(conn);
    detachFromRoom(conn);
  }

  // ------------------------------------------------------------- messages
  /** Shared tail of every successful sign-in: bind the account to the
   *  connection and hand back the session. */
  function applyAuthResult(
    conn: Conn,
    result: ReturnType<AccountStore["login"]>,
  ): void {
    if (!result.ok) {
      send(conn, { t: "auth_error", error: result.error });
      return;
    }
    conn.email = result.account.email;
    conn.name = result.account.name;
    conn.role = result.account.role;
    conn.identified = true;
    send(conn, { t: "auth_ok", token: result.token, account: result.account });
  }

  function handleAuth(conn: Conn, msg: ClientMessage & { t: "auth" }): void {
    if (conn.room) {
      send(conn, { t: "auth_error", error: "bad_credentials" });
      return;
    }
    const result =
      msg.op === "register"
        ? accounts.register(msg.email, msg.password, msg.name)
        : msg.op === "login"
          ? accounts.login(msg.email, msg.password)
          : accounts.resume(msg.token);
    applyAuthResult(conn, result);
  }

  /** "Continue with Google": verify the ID token first (injectable
   *  verifier — the real one asks Google's tokeninfo endpoint), then
   *  find-or-create the account and open the usual session. */
  async function handleGoogleAuth(conn: Conn, rawToken: unknown): Promise<void> {
    if (conn.room) {
      send(conn, { t: "auth_error", error: "bad_credentials" });
      return;
    }
    const idToken = asString(rawToken, 4096);
    if (idToken === null) {
      send(conn, { t: "auth_error", error: "google_token_invalid" });
      return;
    }
    let claims: Awaited<ReturnType<GoogleVerifier>> = null;
    try {
      claims = await googleVerifier(idToken);
    } catch {
      claims = null;
    }
    if (!claims) {
      send(conn, { t: "auth_error", error: "google_token_invalid" });
      return;
    }
    applyAuthResult(conn, accounts.loginWithGoogle(claims.email, claims.name));
  }

  function handleMessage(conn: Conn, raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed["t"] !== "string") return;
    const msg = parsed as unknown as ClientMessage;

    switch (msg.t) {
      case "auth_google": {
        void handleGoogleAuth(conn, (parsed as { idToken?: unknown }).idToken);
        return;
      }
      case "auth": {
        // Field-level caps before the store ever sees them.
        if (msg.op === "register") {
          const email = asString(msg.email, 254);
          const password = asString(msg.password, 200);
          const name = asString(msg.name, 64);
          if (email === null || password === null || name === null) {
            send(conn, { t: "auth_error", error: "bad_credentials" });
            return;
          }
          handleAuth(conn, { t: "auth", op: "register", email, password, name });
        } else if (msg.op === "login") {
          const email = asString(msg.email, 254);
          const password = asString(msg.password, 200);
          if (email === null || password === null) {
            send(conn, { t: "auth_error", error: "bad_credentials" });
            return;
          }
          handleAuth(conn, { t: "auth", op: "login", email, password });
        } else if (msg.op === "resume") {
          const token = asString(msg.token, 200);
          if (token === null) {
            send(conn, { t: "auth_error", error: "no_session" });
            return;
          }
          handleAuth(conn, { t: "auth", op: "resume", token });
        }
        return;
      }
      case "guest": {
        const name = (asString(msg.name, 64) ?? "").trim();
        conn.name = name.length >= 1 && name.length <= 24 ? name : "Guest";
        conn.email = null;
        conn.role = "player"; // guests are never developers
        conn.identified = true;
        send(conn, { t: "guest_ok", name: conn.name });
        return;
      }
      case "queue": {
        if (!conn.identified) {
          send(conn, { t: "error", error: "not_identified" });
          return;
        }
        enqueue(conn);
        return;
      }
      case "room_create": {
        if (!conn.identified) {
          send(conn, { t: "error", error: "not_identified" });
          return;
        }
        if (conn.room || conn.pendingRoom) {
          send(conn, { t: "error", error: "already_in_match" });
          return;
        }
        dequeue(conn);
        const code = makeCode();
        const pending: PendingRoom = { code, host: conn, members: [conn] };
        pendingRooms.set(code, pending);
        conn.pendingRoom = pending;
        send(conn, { t: "room_code", code });
        send(conn, { t: "room_waiting", code, humans: 1 });
        return;
      }
      case "room_join": {
        if (!conn.identified) {
          send(conn, { t: "error", error: "not_identified" });
          return;
        }
        const code = (asString(msg.code, 8) ?? "").trim().toUpperCase();
        const pending = pendingRooms.get(code);
        if (!pending) {
          send(conn, { t: "error", error: "room_not_found" });
          return;
        }
        if (conn.room || conn.pendingRoom) {
          send(conn, { t: "error", error: "already_in_match" });
          return;
        }
        dequeue(conn);
        pending.members.push(conn);
        conn.pendingRoom = pending;
        for (const m of pending.members) {
          send(m, { t: "room_waiting", code: pending.code, humans: pending.members.length });
        }
        return;
      }
      case "room_start": {
        const pending = conn.pendingRoom;
        if (!pending || pending.host !== conn) {
          send(conn, { t: "error", error: "not_host" });
          return;
        }
        pendingRooms.delete(pending.code);
        const members = pending.members;
        for (const m of members) m.pendingRoom = null;
        startRoom(members, pending.code);
        return;
      }
      case "leave": {
        leaveAll(conn);
        return;
      }
      case "cmd": {
        if (!conn.room || conn.seatId <= 0) return;
        const now = Date.now();
        conn.cmdTimes = conn.cmdTimes.filter((t) => now - t < 1000);
        if (conn.cmdTimes.length >= MAX_CMD_PER_SECOND) return; // spam: drop
        const cmd = parseCommand(msg.cmd);
        if (!cmd) return;
        conn.cmdTimes.push(now);
        conn.room.applyCommand(conn.seatId, cmd);
        return;
      }
    }
  }

  wss.on("connection", (ws) => {
    const conn: Conn = {
      ws,
      email: null,
      name: "Guest",
      role: "player",
      identified: false,
      room: null,
      seatId: 0,
      pendingRoom: null,
      cmdTimes: [],
    };
    conns.add(conn);
    ws.on("message", (data) => {
      const text = typeof data === "string" ? data : data.toString("utf8");
      if (text.length > 16384) return; // protocol messages are small
      handleMessage(conn, text);
    });
    ws.on("close", () => {
      conns.delete(conn);
      leaveAll(conn);
    });
    ws.on("error", () => {
      conns.delete(conn);
      leaveAll(conn);
    });
  });

  return {
    httpServer,
    accounts,
    listen(port: number, host?: string): Promise<number> {
      return new Promise((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(port, host, () => {
          const addr = httpServer.address();
          resolve(typeof addr === "object" && addr ? addr.port : port);
        });
      });
    },
    async close(): Promise<void> {
      if (queueTimer) clearTimeout(queueTimer);
      for (const room of rooms) room.dispose();
      rooms.clear();
      for (const conn of conns) {
        try {
          conn.ws.close();
        } catch {
          /* already gone */
        }
      }
      conns.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
    activeRooms: () => rooms.size,
    queuedHumans: () => queue.length,
    stats: statsSnapshot,
  };
}
