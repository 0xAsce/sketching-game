import { NextRequest, NextResponse } from "next/server";
import Pusher from "pusher";

/* ─────────────────────────────────────────────
   PUSHER SERVER INSTANCE
───────────────────────────────────────────── */

const pusher = new Pusher({
  appId: process.env.PUSHER_APP_ID!,
  key: process.env.NEXT_PUBLIC_PUSHER_KEY!,
  secret: process.env.PUSHER_SECRET!,
  cluster: process.env.NEXT_PUBLIC_PUSHER_CLUSTER!,
  useTLS: true,
});

/* ─────────────────────────────────────────────
   SHARED TYPES
───────────────────────────────────────────── */

type GameMode = "same-device" | "multi-device";

type Screen =
  | "lobby"
  | "writing"
  | "pass-device-write"
  | "drawing"
  | "pass-device-draw"
  | "description"
  | "pass-device-describe"
  | "results";

interface Player {
  id: string;
  name: string;
  isHost: boolean;
}

interface ChainEntry {
  playerId: string;
  playerName: string;
  type: "text" | "drawing";
  content: string;
}

interface Chain {
  id: string;
  entries: ChainEntry[];
}

interface RoomState {
  screen: Screen;
  players: Player[];
  roomCode: string;
  gameMode: GameMode;
  totalRounds: number;
  round: number;
  currentPlayerIndex: number;
  chains: Chain[];
}

/* ─────────────────────────────────────────────
   IN-MEMORY ROOM STORE
   (resets on cold start — fine for a party game)
───────────────────────────────────────────── */

const rooms = new Map<string, RoomState>();

function getRoom(code: string): RoomState | undefined {
  return rooms.get(code.toLowerCase());
}

function setRoom(code: string, state: RoomState) {
  rooms.set(code.toLowerCase(), state);
}

function generateId() {
  return Math.random().toString(36).slice(2, 10);
}

async function broadcast(roomCode: string, state: RoomState) {
  await pusher.trigger(`room-${roomCode.toLowerCase()}`, "state", state);
}

/* ─────────────────────────────────────────────
   ROUTE HANDLER
───────────────────────────────────────────── */

export async function POST(req: NextRequest) {
  const body = await req.json();
  const { type, roomCode } = body as { type: string; roomCode: string };

  if (!type || !roomCode) {
    return NextResponse.json({ error: "Missing type or roomCode" }, { status: 400 });
  }

  switch (type) {

    /* ── JOIN ── */
    case "join": {
      const { name } = body as { name: string };
      let room = getRoom(roomCode);

      if (!room) {
        // First player creates the room
        room = {
          screen: "lobby",
          players: [],
          roomCode: roomCode.toUpperCase(),
          gameMode: "same-device",
          totalRounds: 0,
          round: 0,
          currentPlayerIndex: 0,
          chains: [],
        };
      }

      // Don't add duplicate names
      const alreadyIn = room.players.find(
        (p) => p.name.toLowerCase() === name.toLowerCase()
      );
      if (alreadyIn) {
        // Return current state so the rejoining client can sync
        return NextResponse.json({ player: alreadyIn, state: room });
      }

      const player: Player = {
        id: generateId(),
        name,
        isHost: room.players.length === 0,
      };
      room.players.push(player);
      setRoom(roomCode, room);
      await broadcast(roomCode, room);
      return NextResponse.json({ player, state: room });
    }

    /* ── SET MODE ── */
    case "set_mode": {
      const { mode } = body as { mode: GameMode };
      const room = getRoom(roomCode);
      if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
      room.gameMode = mode;
      setRoom(roomCode, room);
      await broadcast(roomCode, room);
      return NextResponse.json({ ok: true });
    }

    /* ── START GAME ── */
    case "start_game": {
      const room = getRoom(roomCode);
      if (!room || room.players.length < 2)
        return NextResponse.json({ error: "Not enough players" }, { status: 400 });

      const n = room.players.length;
      room.chains = room.players.map((p) => ({ id: p.id, entries: [] }));
      room.totalRounds = n;
      room.round = 0;
      room.currentPlayerIndex = 0;
      room.screen =
        room.gameMode === "multi-device" ? "writing" : "pass-device-write";

      setRoom(roomCode, room);
      await broadcast(roomCode, room);
      return NextResponse.json({ ok: true });
    }

    /* ── PASS READY ── */
    case "pass_ready": {
      const room = getRoom(roomCode);
      if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });

      if (room.screen === "pass-device-write") room.screen = "writing";
      else if (room.screen === "pass-device-draw") room.screen = "drawing";
      else if (room.screen === "pass-device-describe") room.screen = "description";

      setRoom(roomCode, room);
      await broadcast(roomCode, room);
      return NextResponse.json({ ok: true });
    }

    /* ── SUBMIT WRITE ── */
    case "submit_write": {
      const { playerId, text } = body as { playerId: string; text: string };
      return handleSubmission(roomCode, playerId, "text", text, "write");
    }

    /* ── SUBMIT DRAW ── */
    case "submit_draw": {
      const { playerId, dataUrl } = body as { playerId: string; dataUrl: string };
      return handleSubmission(roomCode, playerId, "drawing", dataUrl, "draw");
    }

    /* ── SUBMIT DESCRIBE ── */
    case "submit_describe": {
      const { playerId, text } = body as { playerId: string; text: string };
      return handleSubmission(roomCode, playerId, "text", text, "describe");
    }

    /* ── PLAY AGAIN ── */
    case "play_again": {
      const room = getRoom(roomCode);
      if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
      room.screen = "lobby";
      room.chains = [];
      room.round = 0;
      room.currentPlayerIndex = 0;
      room.totalRounds = 0;
      setRoom(roomCode, room);
      await broadcast(roomCode, room);
      return NextResponse.json({ ok: true });
    }

    default:
      return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  }
}

/* ─────────────────────────────────────────────
   SUBMISSION HELPER
───────────────────────────────────────────── */

async function handleSubmission(
  roomCode: string,
  playerId: string,
  entryType: "text" | "drawing",
  content: string,
  phase: "write" | "draw" | "describe"
) {
  const room = getRoom(roomCode);
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });

  const n = room.players.length;
  const isMulti = room.gameMode === "multi-device";

  let playerIndex: number;
  if (isMulti) {
    playerIndex = room.players.findIndex((p) => p.id === playerId);
    if (playerIndex === -1)
      return NextResponse.json({ error: "Player not found" }, { status: 404 });
  } else {
    playerIndex = room.currentPlayerIndex;
  }

  const player = room.players[playerIndex];
  const chainOwnerIndex = ((playerIndex - room.round) % n + n) % n;

  // Guard against double-submissions in multi-device mode
  if (isMulti && room.chains[chainOwnerIndex].entries.length > room.round) {
    return NextResponse.json({ ok: true, duplicate: true });
  }

  room.chains = room.chains.map((c, i) =>
    i === chainOwnerIndex
      ? { ...c, entries: [...c.entries, { playerId: player.id, playerName: player.name, type: entryType, content }] }
      : c
  );

  if (isMulti) {
    // Advance only when every chain has an entry for this round
    const allIn = room.chains.every((c) => c.entries.length >= room.round + 1);
    if (allIn) {
      advancePhase(room, phase);
    }
  } else {
    const nextPlayerIndex = playerIndex + 1;
    if (nextPlayerIndex < n) {
      room.currentPlayerIndex = nextPlayerIndex;
      room.screen =
        phase === "write" ? "pass-device-write"
        : phase === "draw" ? "pass-device-draw"
        : "pass-device-describe";
    } else {
      advancePhase(room, phase);
    }
  }

  setRoom(roomCode, room);
  await broadcast(roomCode, room);
  return NextResponse.json({ ok: true });
}

function advancePhase(room: RoomState, phase: "write" | "draw" | "describe") {
  const nextRound = room.round + 1;
  if (nextRound >= room.totalRounds) {
    room.screen = "results";
    return;
  }
  room.round = nextRound;
  room.currentPlayerIndex = 0;
  const isMulti = room.gameMode === "multi-device";

  if (phase === "write") {
    room.screen = isMulti ? "drawing" : "pass-device-draw";
  } else if (phase === "draw") {
    room.screen = isMulti ? "description" : "pass-device-describe";
  } else {
    room.screen = isMulti ? "drawing" : "pass-device-draw";
  }
}
