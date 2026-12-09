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
   PURE RELAY — no server-side state.
   The host's browser owns the room state and
   broadcasts it to all other clients via Pusher.
   The server only forwards events to the channel.
───────────────────────────────────────────── */

export async function POST(req: NextRequest) {
  const body = await req.json();
  const { roomCode, event, data } = body as {
    roomCode: string;
    event: string;
    data: unknown;
  };

  if (!roomCode || !event) {
    return NextResponse.json({ error: "Missing roomCode or event" }, { status: 400 });
  }

  // Broadcast the event to everyone in the room channel
  await pusher.trigger(`room-${roomCode.toLowerCase()}`, event, data ?? {});

  return NextResponse.json({ ok: true });
}
