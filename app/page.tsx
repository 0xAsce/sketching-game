"use client";

import Image from "next/image";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Circle,
  Copy,
  Crown,
  Eraser,
  Minus,
  Pencil,
  Plus,
  RotateCcw,
  RotateCw,
  Square,
  Trash2,
  Users,
  Wind,
} from "lucide-react";
import { QRCodeSVG } from "qrcode.react";

/* ─────────────────────────────────────────────
   TYPE DEFINITIONS
───────────────────────────────────────────── */

type Screen =
  | "home"
  | "lobby"
  | "writing"
  | "pass-device-write"
  | "drawing"
  | "pass-device-draw"
  | "description"
  | "pass-device-describe"
  | "results";

/** same-device = pass the phone around; multi-device = each player on their own device */
type GameMode = "same-device" | "multi-device";

interface Player {
  id: string;
  name: string;
  isHost: boolean;
}

/** One entry in a chain: either a text prompt/description or a drawing (data-URL) */
interface ChainEntry {
  playerId: string;
  playerName: string;
  type: "text" | "drawing";
  content: string; // text string OR base64 data-URL
}

/** A chain starts with one player's initial prompt and grows with alternating drawings + descriptions */
interface Chain {
  id: string;        // same as the originating player id
  entries: ChainEntry[];
}

interface GameState {
  screen: Screen;
  players: Player[];
  roomCode: string;
  gameMode: GameMode;
  /** Round count chosen by the host */
  totalRounds: number;
  /** Current round index (0-based) */
  round: number;
  /** Index of the player whose turn it currently is */
  currentPlayerIndex: number;
  chains: Chain[];
  /** Results navigation: which chain are we viewing */
  resultsChainIndex: number;
}

/* ─────────────────────────────────────────────
   CONSTANTS
───────────────────────────────────────────── */

const COLORS = [
  "#ffffff",
  "#f25f5c",
  "#ffb547",
  "#fce94f",
  "#54b889",
  "#4c8de8",
  "#c29fff",
  "#f28eb3",
  "#a16207",
  "#334155",
  "#171030",
];

const MIN_PLAYERS = 2;
const MAX_PLAYERS = 10;
const DRAW_TIME_SECONDS = 90;
const WRITE_TIME_SECONDS = 60;

function generateRoomCode() {
  return "SCC-" + Math.random().toString(36).slice(2, 6).toUpperCase();
}

function generateId() {
  return Math.random().toString(36).slice(2, 10);
}

/* ─────────────────────────────────────────────
   TIMER HOOK
───────────────────────────────────────────── */

function useTimer(seconds: number, onDone: () => void, active: boolean) {
  const [remaining, setRemaining] = useState(seconds);
  const doneRef = useRef(false);

  useEffect(() => {
    setRemaining(seconds);
    doneRef.current = false;
  }, [seconds, active]);

  useEffect(() => {
    if (!active) return;
    if (remaining <= 0) {
      if (!doneRef.current) {
        doneRef.current = true;
        onDone();
      }
      return;
    }
    const id = setTimeout(() => setRemaining((r) => r - 1), 1000);
    return () => clearTimeout(id);
  }, [remaining, active, onDone]);

  return remaining;
}

/* ─────────────────────────────────────────────
   DRAWING CANVAS COMPONENT
───────────────────────────────────────────── */

interface DrawingCanvasProps {
  onExport: (dataUrl: string) => void;
  submitLabel?: string;
  timerSeconds?: number;
}

type DrawTool = "brush" | "eraser" | "fill" | "spray" | "line" | "rect" | "circle" | "picker";

/** Flood-fill a canvas starting at (x, y) with fillColor */
function floodFill(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  startX: number,
  startY: number,
  fillColorHex: string
) {
  const { width, height } = canvas;
  const imageData = ctx.getImageData(0, 0, width, height);
  const data = imageData.data;

  // Parse fillColor
  const tmp = document.createElement("canvas");
  tmp.width = tmp.height = 1;
  const tmpCtx = tmp.getContext("2d")!;
  tmpCtx.fillStyle = fillColorHex;
  tmpCtx.fillRect(0, 0, 1, 1);
  const tmpPixel = tmpCtx.getImageData(0, 0, 1, 1).data;
  const fr = tmpPixel[0], fg = tmpPixel[1], fb = tmpPixel[2], fa = tmpPixel[3];

  const idx = (Math.round(startY) * width + Math.round(startX)) * 4;
  const targetR = data[idx];
  const targetG = data[idx + 1];
  const targetB = data[idx + 2];
  const targetA = data[idx + 3];

  // Don't fill if same color
  if (targetR === fr && targetG === fg && targetB === fb && targetA === fa) return;

  const tolerance = 30;
  const matches = (i: number) =>
    Math.abs(data[i] - targetR) <= tolerance &&
    Math.abs(data[i + 1] - targetG) <= tolerance &&
    Math.abs(data[i + 2] - targetB) <= tolerance &&
    Math.abs(data[i + 3] - targetA) <= tolerance;

  const stack = [Math.round(startX), Math.round(startY)];
  while (stack.length) {
    const y = stack.pop()!;
    const x = stack.pop()!;
    if (x < 0 || x >= width || y < 0 || y >= height) continue;
    const i = (y * width + x) * 4;
    if (!matches(i)) continue;
    data[i] = fr; data[i + 1] = fg; data[i + 2] = fb; data[i + 3] = fa;
    stack.push(x + 1, y, x - 1, y, x, y + 1, x, y - 1);
  }
  ctx.putImageData(imageData, 0, 0);
}

function DrawingCanvas({ onExport, submitLabel = "Submit drawing", timerSeconds = DRAW_TIME_SECONDS }: DrawingCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const isDrawing = useRef(false);
  const lastPoint = useRef<{ x: number; y: number } | null>(null);
  const shapeStartRef = useRef<{ x: number; y: number } | null>(null);
  const shapeSnapshotRef = useRef<ImageData | null>(null);
  const historyRef = useRef<ImageData[]>([]);
  const redoRef = useRef<ImageData[]>([]);
  const sprayIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const [tool, setTool] = useState<DrawTool>("brush");
  const [color, setColor] = useState("#ffffff");
  const [size, setSize] = useState(6);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  // custom color picker value (for the <input type="color">)
  const [customColor, setCustomColor] = useState("#ffffff");

  const handleTimerDone = useCallback(() => {
    if (canvasRef.current) onExport(canvasRef.current.toDataURL("image/png"));
  }, [onExport]);

  const timeLeft = useTimer(timerSeconds, handleTimerDone, true);

  /* Init canvas context */
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctxRef.current = ctx;
    ctx.fillStyle = "#1e1340";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
  }, []);

  const getPos = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  };

  const saveSnapshot = () => {
    const ctx = ctxRef.current;
    const canvas = canvasRef.current;
    if (!ctx || !canvas) return;
    historyRef.current.push(ctx.getImageData(0, 0, canvas.width, canvas.height));
    redoRef.current = [];
    setCanUndo(true);
    setCanRedo(false);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const ctx = ctxRef.current!;
    const canvas = canvasRef.current!;
    const pos = getPos(e);

    if (tool === "picker") {
      // Sample the color at this pixel
      const pixel = ctx.getImageData(Math.round(pos.x), Math.round(pos.y), 1, 1).data;
      const hex = `#${pixel[0].toString(16).padStart(2, "0")}${pixel[1].toString(16).padStart(2, "0")}${pixel[2].toString(16).padStart(2, "0")}`;
      setColor(hex);
      setCustomColor(hex);
      setTool("brush");
      return;
    }

    if (tool === "fill") {
      saveSnapshot();
      floodFill(ctx, canvas, pos.x, pos.y, color);
      return;
    }

    saveSnapshot();
    isDrawing.current = true;
    lastPoint.current = pos;

    if (tool === "line" || tool === "rect" || tool === "circle") {
      shapeStartRef.current = pos;
      shapeSnapshotRef.current = ctx.getImageData(0, 0, canvas.width, canvas.height);
      return;
    }

    if (tool === "spray") {
      const spray = () => {
        const lp = lastPoint.current;
        if (!lp) return;
        const density = 20;
        ctx.fillStyle = color;
        for (let i = 0; i < density; i++) {
          const angle = Math.random() * 2 * Math.PI;
          const r = Math.random() * size * 3;
          ctx.beginPath();
          ctx.arc(lp.x + r * Math.cos(angle), lp.y + r * Math.sin(angle), 1, 0, Math.PI * 2);
          ctx.fill();
        }
      };
      spray();
      sprayIntervalRef.current = setInterval(spray, 30);
      return;
    }

    // Brush / eraser: dot at start
    ctx.beginPath();
    ctx.arc(pos.x, pos.y, (tool === "eraser" ? size * 3 : size) / 2, 0, Math.PI * 2);
    ctx.fillStyle = tool === "eraser" ? "#1e1340" : color;
    ctx.fill();
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawing.current || e.buttons !== 1) return;
    const ctx = ctxRef.current!;
    const canvas = canvasRef.current!;
    const pos = getPos(e);

    if (tool === "spray") {
      lastPoint.current = pos;
      return;
    }

    if (tool === "line" && shapeStartRef.current && shapeSnapshotRef.current) {
      ctx.putImageData(shapeSnapshotRef.current, 0, 0);
      ctx.beginPath();
      ctx.moveTo(shapeStartRef.current.x, shapeStartRef.current.y);
      ctx.lineTo(pos.x, pos.y);
      ctx.strokeStyle = color;
      ctx.lineWidth = size;
      ctx.stroke();
      return;
    }

    if (tool === "rect" && shapeStartRef.current && shapeSnapshotRef.current) {
      ctx.putImageData(shapeSnapshotRef.current, 0, 0);
      const x = Math.min(shapeStartRef.current.x, pos.x);
      const y = Math.min(shapeStartRef.current.y, pos.y);
      const w = Math.abs(pos.x - shapeStartRef.current.x);
      const h = Math.abs(pos.y - shapeStartRef.current.y);
      ctx.strokeStyle = color;
      ctx.lineWidth = size;
      ctx.strokeRect(x, y, w, h);
      return;
    }

    if (tool === "circle" && shapeStartRef.current && shapeSnapshotRef.current) {
      ctx.putImageData(shapeSnapshotRef.current, 0, 0);
      const cx = (shapeStartRef.current.x + pos.x) / 2;
      const cy = (shapeStartRef.current.y + pos.y) / 2;
      const rx = Math.abs(pos.x - shapeStartRef.current.x) / 2;
      const ry = Math.abs(pos.y - shapeStartRef.current.y) / 2;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.strokeStyle = color;
      ctx.lineWidth = size;
      ctx.stroke();
      return;
    }

    // Brush / eraser stroke
    ctx.beginPath();
    ctx.moveTo(lastPoint.current!.x, lastPoint.current!.y);
    ctx.lineTo(pos.x, pos.y);
    ctx.strokeStyle = tool === "eraser" ? "#1e1340" : color;
    ctx.lineWidth = tool === "eraser" ? size * 3 : size;
    ctx.stroke();
    lastPoint.current = pos;
  };

  const handlePointerUp = () => {
    isDrawing.current = false;
    lastPoint.current = null;
    shapeStartRef.current = null;
    shapeSnapshotRef.current = null;
    if (sprayIntervalRef.current) {
      clearInterval(sprayIntervalRef.current);
      sprayIntervalRef.current = null;
    }
  };

  const handleUndo = () => {
    const ctx = ctxRef.current;
    const canvas = canvasRef.current;
    if (!ctx || !canvas || historyRef.current.length === 0) return;
    redoRef.current.push(ctx.getImageData(0, 0, canvas.width, canvas.height));
    const prev = historyRef.current.pop()!;
    ctx.putImageData(prev, 0, 0);
    setCanUndo(historyRef.current.length > 0);
    setCanRedo(true);
  };

  const handleRedo = () => {
    const ctx = ctxRef.current;
    const canvas = canvasRef.current;
    if (!ctx || !canvas || redoRef.current.length === 0) return;
    historyRef.current.push(ctx.getImageData(0, 0, canvas.width, canvas.height));
    const next = redoRef.current.pop()!;
    ctx.putImageData(next, 0, 0);
    setCanRedo(redoRef.current.length > 0);
    setCanUndo(true);
  };

  const handleClear = () => {
    const ctx = ctxRef.current;
    const canvas = canvasRef.current;
    if (!ctx || !canvas) return;
    saveSnapshot();
    ctx.fillStyle = "#1e1340";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  };

  const handleSubmit = () => {
    if (canvasRef.current) onExport(canvasRef.current.toDataURL("image/png"));
  };

  const timerPct = (timeLeft / timerSeconds) * 100;
  const timerColor =
    timerPct > 50 ? "#54b889" : timerPct > 25 ? "#ffb547" : "#f25f5c";

  const toolButton = (
    id: DrawTool,
    label: string,
    icon: React.ReactNode
  ) => (
    <button
      key={id}
      onClick={() => setTool(id)}
      title={label}
      className={`flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-bold transition-colors ${
        tool === id
          ? "bg-scc-purple text-white"
          : "text-scc-purple3 hover:text-white"
      }`}
    >
      {icon}
      <span className="hidden sm:inline">{label}</span>
    </button>
  );

  const cursorStyle =
    tool === "eraser" ? "cell"
    : tool === "fill" ? "crosshair"
    : tool === "picker" ? "copy"
    : "crosshair";

  return (
    <div className="flex flex-col gap-4">
      {/* Timer bar */}
      <div className="flex items-center gap-3">
        <div className="flex-1 overflow-hidden rounded-full bg-[#241a45] h-3">
          <div
            className="h-3 rounded-full transition-all duration-1000"
            style={{ width: `${timerPct}%`, background: timerColor }}
          />
        </div>
        <span
          className="display text-lg font-bold tabular-nums w-10 text-right"
          style={{ color: timerColor }}
        >
          {timeLeft}
        </span>
      </div>

      {/* Canvas */}
      <div className="relative overflow-hidden rounded-2xl border border-[#3d2d6b] play-grid">
        <canvas
          ref={canvasRef}
          width={800}
          height={500}
          className="w-full touch-none block"
          style={{ cursor: cursorStyle }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onPointerLeave={handlePointerUp}
        />
      </div>

      {/* Toolbar row 1: tools */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1 rounded-xl border border-[#3d2d6b] bg-[#241a45] p-1 flex-wrap">
          {toolButton("brush", "Brush", <Pencil size={14} />)}
          {toolButton("eraser", "Eraser", <Eraser size={14} />)}
          {toolButton("fill", "Fill", <span className="text-sm leading-none">🪣</span>)}
          {toolButton("spray", "Spray", <Wind size={14} />)}
          {toolButton("line", "Line", <Minus size={14} />)}
          {toolButton("rect", "Rect", <Square size={14} />)}
          {toolButton("circle", "Circle", <Circle size={14} />)}
          {toolButton("picker", "Pick", <span className="text-sm leading-none">🔍</span>)}
        </div>

        {/* History */}
        <div className="flex items-center gap-1 rounded-xl border border-[#3d2d6b] bg-[#241a45] p-1">
          <button onClick={handleUndo} disabled={!canUndo} title="Undo"
            className="rounded-lg p-2 text-scc-purple3 transition-colors hover:text-white disabled:opacity-30">
            <RotateCcw size={15} />
          </button>
          <button onClick={handleRedo} disabled={!canRedo} title="Redo"
            className="rounded-lg p-2 text-scc-purple3 transition-colors hover:text-white disabled:opacity-30">
            <RotateCw size={15} />
          </button>
          <button onClick={handleClear} title="Clear canvas"
            className="rounded-lg p-2 text-scc-purple3 transition-colors hover:text-[#f25f5c]">
            <Trash2 size={15} />
          </button>
        </div>

        {/* Submit */}
        <button onClick={handleSubmit}
          className="ml-auto flex items-center gap-2 rounded-xl bg-scc-purple px-5 py-2.5 text-sm font-extrabold text-white transition hover:bg-scc-purple2">
          {submitLabel}
          <Check size={16} />
        </button>
      </div>

      {/* Toolbar row 2: colors + size */}
      <div className="flex flex-wrap items-center gap-3">
        {/* Preset colors */}
        <div className="flex items-center gap-1.5 flex-wrap">
          {COLORS.map((c) => (
            <button key={c} onClick={() => { setColor(c); setCustomColor(c); if (tool === "eraser" || tool === "picker") setTool("brush"); }}
              title={c}
              className={`h-7 w-7 rounded-full border-2 transition-transform ${
                color === c && tool !== "eraser" ? "border-white scale-110" : "border-transparent scale-100"
              }`}
              style={{ background: c }}
            />
          ))}
          {/* Custom color picker */}
          <label
            title="Custom color"
            className={`relative h-7 w-7 rounded-full border-2 cursor-pointer overflow-hidden transition-transform ${
              !COLORS.includes(color) && tool !== "eraser" ? "border-white scale-110" : "border-transparent scale-100"
            }`}
            style={{ background: "conic-gradient(red, yellow, lime, cyan, blue, magenta, red)" }}
          >
            <input
              type="color"
              value={customColor}
              onChange={(e) => {
                setCustomColor(e.target.value);
                setColor(e.target.value);
                if (tool === "eraser" || tool === "picker") setTool("brush");
              }}
              className="absolute inset-0 opacity-0 w-full h-full cursor-pointer"
            />
          </label>
        </div>

        {/* Size */}
        <div className="flex items-center gap-2 rounded-xl border border-[#3d2d6b] bg-[#241a45] px-3 py-2">
          <span className="text-xs font-bold text-scc-purple3">{size}px</span>
          <input type="range" min={2} max={32} value={size}
            onChange={(e) => setSize(Number(e.target.value))}
            className="w-20 accent-scc-purple2" />
        </div>

        {/* Current color preview */}
        {tool !== "eraser" && tool !== "picker" && (
          <div
            className="h-7 w-7 rounded-full border-2 border-white"
            style={{ background: color }}
            title={`Active color: ${color}`}
          />
        )}
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   PASS DEVICE SCREEN
───────────────────────────────────────────── */

interface PassDeviceProps {
  playerName: string;
  onReady: () => void;
  message: string;
}

function PassDeviceScreen({ playerName, onReady, message }: PassDeviceProps) {
  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="text-center max-w-sm">
        <Image src="/scc/byto-sleeping.png" alt="Byto sleeping" width={120} height={120} className="mx-auto mb-6" />
        <h2 className="display text-3xl font-bold text-white mb-2">Pass the device!</h2>
        <p className="text-scc-purple3 font-bold text-lg mb-1">👉 {playerName}&apos;s turn</p>
        <p className="text-[#9b8fc0] text-sm mb-8">{message}</p>
        <button onClick={onReady}
          className="rounded-2xl bg-scc-purple px-8 py-4 text-lg font-extrabold text-white transition hover:bg-scc-purple2 card-shadow">
          I&apos;m ready ✦
        </button>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   HOME SCREEN
───────────────────────────────────────────── */

interface HomeScreenProps {
  onCreateRoom: (name: string) => void;
  onJoinRoom: (name: string, code: string) => void;
  initialCode?: string;
}

function HomeScreen({ onCreateRoom, onJoinRoom, initialCode }: HomeScreenProps) {
  const [tab, setTab] = useState<"create" | "join">(initialCode ? "join" : "create");
  const [name, setName] = useState("");
  const [code, setCode] = useState(initialCode ?? "");
  const [nameError, setNameError] = useState("");
  const [codeError, setCodeError] = useState("");

  const handleCreate = () => {
    if (!name.trim()) { setNameError("Enter your nickname first."); return; }
    setNameError("");
    onCreateRoom(name.trim());
  };

  const handleJoin = () => {
    if (!name.trim()) { setNameError("Enter your nickname first."); return; }
    if (!code.trim()) { setCodeError("Enter a room code first."); return; }
    setNameError("");
    setCodeError("");
    onJoinRoom(name.trim(), code.trim().toUpperCase());
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center px-4 py-12">
      <div className="noise fixed inset-0 pointer-events-none opacity-60" />

      {/* Logo */}
      <div className="relative z-10 mb-8 flex flex-col items-center gap-3 text-center">
        <Image src="/scc/logo.png" alt="Start Coding Club" width={64} height={64} className="rounded-2xl" />
        <h1 className="display text-4xl font-bold text-white sm:text-5xl">
          SCC <span className="text-scc-purple2">Sketch Relay</span>
        </h1>
        <p className="text-[#9b8fc0] text-sm max-w-xs">
          Write it. Draw it. Describe it. Watch it fall apart.
        </p>
      </div>

      {/* Card */}
      <div className="relative z-10 w-full max-w-md rounded-[2rem] border border-[#3d2d6b] bg-[#1e1340] p-7 card-shadow">

        {/* Tab switcher */}
        <div className="mb-6 flex rounded-xl border border-[#3d2d6b] bg-[#241a45] p-1">
          <button onClick={() => setTab("create")}
            className={`flex-1 rounded-lg py-2.5 text-sm font-bold transition-colors ${
              tab === "create" ? "bg-scc-purple text-white" : "text-[#9b8fc0] hover:text-white"
            }`}>
            <Crown size={14} className="mr-1.5 inline" />
            Create room
          </button>
          <button onClick={() => setTab("join")}
            className={`flex-1 rounded-lg py-2.5 text-sm font-bold transition-colors ${
              tab === "join" ? "bg-scc-purple text-white" : "text-[#9b8fc0] hover:text-white"
            }`}>
            <Users size={14} className="mr-1.5 inline" />
            Join room
          </button>
        </div>

        {/* Mascot */}
        <div className="mb-5 flex justify-center">
          <Image
            src={tab === "create" ? "/scc/byto-thinking.png" : "/scc/byto-sign.png"}
            alt="Byto mascot" width={90} height={90} className="drop-shadow-lg" />
        </div>

        {/* Nickname */}
        <label className="block text-xs font-extrabold uppercase tracking-wider text-[#6b5e8e] mb-1.5">
          Your nickname
        </label>
        <input
          value={name}
          onChange={(e) => { setName(e.target.value); setNameError(""); }}
          onKeyDown={(e) => { if (e.key === "Enter") tab === "create" ? handleCreate() : handleJoin(); }}
          maxLength={18}
          placeholder="Enter a nickname…"
          className="w-full rounded-xl border border-[#3d2d6b] bg-[#241a45] px-4 py-3 text-white outline-none placeholder:text-[#6b5e8e] focus:border-scc-purple2 transition-colors"
        />
        {nameError && <p className="mt-1 text-xs text-[#f25f5c]">{nameError}</p>}

        {/* Join: room code */}
        {tab === "join" && (
          <div className="mt-4">
            <label className="block text-xs font-extrabold uppercase tracking-wider text-[#6b5e8e] mb-1.5">
              Room code
            </label>
            <input
              value={code}
              onChange={(e) => { setCode(e.target.value.toUpperCase().slice(0, 12)); setCodeError(""); }}
              onKeyDown={(e) => { if (e.key === "Enter") handleJoin(); }}
              placeholder="SCC-XXXX"
              className="w-full rounded-xl border border-[#3d2d6b] bg-[#241a45] px-4 py-3 text-center font-mono text-xl font-bold tracking-[.2em] text-white outline-none focus:border-scc-purple2 transition-colors"
            />
            {codeError && <p className="mt-1 text-xs text-[#f25f5c]">{codeError}</p>}
          </div>
        )}

        {/* CTA */}
        <button
          onClick={tab === "create" ? handleCreate : handleJoin}
          className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl bg-scc-purple px-5 py-4 font-extrabold text-white transition hover:bg-scc-purple2"
        >
          {tab === "create" ? "Create room" : "Join room"}
          <ArrowRight size={18} />
        </button>

        {/* How to play */}
        <div className="mt-5 rounded-xl border border-[#3d2d6b] bg-[#241a45] p-4 text-xs leading-5 text-[#9b8fc0]">
          <p className="font-bold text-scc-purple3 mb-1">How to play</p>
          <ol className="list-decimal list-inside space-y-0.5">
            <li>Everyone joins the same room on this device <em>or</em> each on their own.</li>
            <li>Write a funny prompt. Pass the device (or just submit).</li>
            <li>Draw what someone else wrote. Pass again.</li>
            <li>Describe what you see. Keep passing.</li>
            <li>Reveal the chaos at the end. 🎉</li>
          </ol>
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   LOBBY SCREEN
───────────────────────────────────────────── */

interface LobbyScreenProps {
  game: GameState;
  currentPlayer: Player;
  onAddPlayer: (name: string) => void;
  onRemovePlayer: (id: string) => void;
  onStartGame: () => void;
  onBack: () => void;
  onSetMode: (mode: GameMode) => void;
}

function LobbyScreen({ game, currentPlayer, onAddPlayer, onRemovePlayer, onStartGame, onBack, onSetMode }: LobbyScreenProps) {
  const [newName, setNewName] = useState("");
  const [nameError, setNameError] = useState("");
  const [copied, setCopied] = useState(false);
  const [joinUrl, setJoinUrl] = useState("");

  // Build the join URL client-side only (avoids SSR mismatch)
  useEffect(() => {
    const base = `${window.location.origin}${window.location.pathname}`;
    setJoinUrl(`${base}?room=${encodeURIComponent(game.roomCode)}`);
  }, [game.roomCode]);

  const canStart = game.players.length >= MIN_PLAYERS;

  const handleAddPlayer = () => {
    if (!newName.trim()) { setNameError("Enter a name."); return; }
    if (game.players.some((p) => p.name.toLowerCase() === newName.trim().toLowerCase())) {
      setNameError("That name is taken.");
      return;
    }
    setNameError("");
    onAddPlayer(newName.trim());
    setNewName("");
  };

  const handleCopyCode = async () => {
    try {
      await navigator.clipboard.writeText(game.roomCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* silently ignore */ }
  };

  return (
    <div className="min-h-screen px-4 py-10">
      <div className="noise fixed inset-0 pointer-events-none opacity-60" />
      <div className="relative z-10 mx-auto max-w-lg">

        {/* Header */}
        <div className="mb-6 flex items-center gap-3">
          <button onClick={onBack} className="rounded-xl border border-[#3d2d6b] bg-[#241a45] p-2 text-scc-purple3 hover:text-white transition-colors">
            <ArrowLeft size={18} />
          </button>
          <div>
            <h1 className="display text-2xl font-bold text-white">Waiting room</h1>
            <p className="text-xs text-[#9b8fc0]">Configure the game before starting</p>
          </div>
        </div>

        {/* ── Game mode selector ── */}
        <div className="mb-5 rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-5 card-shadow">
          <p className="text-xs font-extrabold uppercase tracking-wider text-[#6b5e8e] mb-3">Game mode</p>
          <div className="grid grid-cols-2 gap-3">
            <button
              onClick={() => onSetMode("same-device")}
              className={`flex flex-col items-center gap-2 rounded-xl border p-4 text-center transition-colors ${
                game.gameMode === "same-device"
                  ? "border-scc-purple bg-scc-purple/20 text-white"
                  : "border-[#3d2d6b] bg-[#241a45] text-scc-purple3 hover:text-white"
              }`}
            >
              <span className="text-2xl">📱</span>
              <span className="text-sm font-bold">Same device</span>
              <span className="text-xs text-[#9b8fc0]">Pass the phone around</span>
            </button>
            <button
              onClick={() => onSetMode("multi-device")}
              className={`flex flex-col items-center gap-2 rounded-xl border p-4 text-center transition-colors ${
                game.gameMode === "multi-device"
                  ? "border-scc-purple bg-scc-purple/20 text-white"
                  : "border-[#3d2d6b] bg-[#241a45] text-scc-purple3 hover:text-white"
              }`}
            >
              <span className="text-2xl">💻</span>
              <span className="text-sm font-bold">Each device</span>
              <span className="text-xs text-[#9b8fc0]">Everyone on their own screen</span>
            </button>
          </div>
        </div>

        {/* ── Room code / QR code card ── */}
        <div className="mb-5 rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-5 card-shadow">
          <p className="text-xs font-extrabold uppercase tracking-wider text-[#6b5e8e] mb-2">Room code</p>
          <div className="flex items-center justify-between">
            <span className="display text-3xl font-bold tracking-widest text-white">{game.roomCode}</span>
            <button
              onClick={handleCopyCode}
              className="flex items-center gap-1.5 rounded-lg bg-scc-purple px-3 py-2 text-xs font-bold text-white hover:bg-scc-purple2 transition-colors"
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? "Copied!" : "Copy"}
            </button>
          </div>

          {/* QR code – shown only in multi-device mode */}
          {game.gameMode === "multi-device" && joinUrl && (
            <div className="mt-4 flex flex-col items-center gap-3">
              <div className="rounded-xl bg-white p-3">
                <QRCodeSVG value={joinUrl} size={160} />
              </div>
              <p className="text-xs text-[#9b8fc0] text-center">
                Scan to join on your own device — the room code is pre-filled automatically.
              </p>
            </div>
          )}

          {game.gameMode === "same-device" && (
            <p className="mt-1 text-xs text-[#6b5e8e]">Share this code so everyone can find the room.</p>
          )}
        </div>

        {/* ── Players list ── */}
        <div className="mb-5 rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-5 card-shadow">
          <div className="flex items-center justify-between mb-3">
            <p className="text-xs font-extrabold uppercase tracking-wider text-[#6b5e8e]">Players</p>
            <span className="text-xs font-bold text-scc-purple3">{game.players.length} / {MAX_PLAYERS}</span>
          </div>

          <ul className="space-y-2">
            {game.players.map((p) => (
              <li key={p.id} className="flex items-center justify-between rounded-xl bg-[#241a45] px-4 py-3">
                <div className="flex items-center gap-2">
                  {p.isHost && <Crown size={14} className="text-[#ffb547]" />}
                  <span className="font-bold text-white">{p.name}</span>
                  {p.id === currentPlayer.id && (
                    <span className="rounded-full bg-scc-purple/20 px-2 py-0.5 text-xs font-bold text-scc-purple3">you</span>
                  )}
                </div>
                {!p.isHost && (
                  <button onClick={() => onRemovePlayer(p.id)}
                    className="text-xs text-[#6b5e8e] hover:text-[#f25f5c] transition-colors">
                    Remove
                  </button>
                )}
              </li>
            ))}
          </ul>

          {/* Add player (only needed in same-device mode) */}
          {game.gameMode === "same-device" && game.players.length < MAX_PLAYERS && (
            <div className="mt-4 flex gap-2">
              <input
                value={newName}
                onChange={(e) => { setNewName(e.target.value); setNameError(""); }}
                onKeyDown={(e) => { if (e.key === "Enter") handleAddPlayer(); }}
                maxLength={18}
                placeholder="Add another player…"
                className="flex-1 rounded-xl border border-[#3d2d6b] bg-[#241a45] px-3 py-2.5 text-sm text-white outline-none placeholder:text-[#6b5e8e] focus:border-scc-purple2 transition-colors"
              />
              <button onClick={handleAddPlayer}
                className="rounded-xl bg-scc-purple2 px-4 py-2.5 text-white hover:bg-scc-purple transition-colors">
                <Plus size={16} />
              </button>
            </div>
          )}
          {game.gameMode === "multi-device" && (
            <p className="mt-3 text-xs text-[#9b8fc0]">
              In multi-device mode players join from their own device using the QR code or room code above.
              Once everyone is listed here, start the game.
            </p>
          )}
          {nameError && <p className="mt-1 text-xs text-[#f25f5c]">{nameError}</p>}
        </div>

        {/* Start */}
        {currentPlayer.isHost && (
          <button
            onClick={onStartGame}
            disabled={!canStart}
            className="w-full rounded-2xl bg-scc-purple px-5 py-4 text-lg font-extrabold text-white transition hover:bg-scc-purple2 disabled:opacity-40 card-shadow"
          >
            {canStart
              ? `Start game with ${game.players.length} players ✦`
              : `Need at least ${MIN_PLAYERS} players to start`}
          </button>
        )}
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   WRITING SCREEN
───────────────────────────────────────────── */

interface WritingScreenProps {
  player: Player;
  round: number;
  totalRounds: number;
  promptForPlayer?: string;
  isDescription: boolean;
  onSubmit: (text: string) => void;
}

function WritingScreen({ player, round, totalRounds, promptForPlayer, isDescription, onSubmit }: WritingScreenProps) {
  const [text, setText] = useState("");
  const MAX_CHARS = 120;
  const timerDone = useCallback(() => {
    if (text.trim()) onSubmit(text.trim());
    else onSubmit("(no answer)");
  }, [text, onSubmit]);
  const timeLeft = useTimer(WRITE_TIME_SECONDS, timerDone, true);
  const timerPct = (timeLeft / WRITE_TIME_SECONDS) * 100;
  const timerColor = timerPct > 50 ? "#54b889" : timerPct > 25 ? "#ffb547" : "#f25f5c";

  const handleSubmit = () => {
    const val = text.trim() || "(no answer)";
    onSubmit(val);
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center px-4 py-10">
      <div className="noise fixed inset-0 pointer-events-none opacity-60" />
      <div className="relative z-10 w-full max-w-lg">

        {/* Header */}
        <div className="mb-5 flex items-center justify-between">
          <div>
            <span className="text-xs font-extrabold uppercase tracking-wider text-scc-purple3">
              Round {round} of {totalRounds}
            </span>
            <h2 className="display text-2xl font-bold text-white mt-0.5">
              {isDescription ? "What do you see?" : "Write a prompt"}
            </h2>
          </div>
          <div className="text-right">
            <p className="text-xs text-[#9b8fc0]">Player</p>
            <p className="font-bold text-white">{player.name}</p>
          </div>
        </div>

        {isDescription && promptForPlayer && (
          <div className="mb-5 overflow-hidden rounded-2xl border border-[#3d2d6b] bg-[#1e1340] card-shadow">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={promptForPlayer} alt="Drawing to describe" className="w-full object-contain" style={{ maxHeight: 320 }} />
          </div>
        )}

        {!isDescription && promptForPlayer && (
          <div className="mb-5 rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-5 card-shadow text-center">
            <p className="text-xs font-extrabold uppercase tracking-wider text-scc-purple3 mb-2">Your prompt</p>
            <p className="text-xl font-bold text-white">&ldquo;{promptForPlayer}&rdquo;</p>
          </div>
        )}

        <div className="rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-6 card-shadow">
          <div className="flex items-center gap-3 mb-4">
            <div className="flex-1 overflow-hidden rounded-full bg-[#241a45] h-2.5">
              <div className="h-2.5 rounded-full transition-all duration-1000"
                style={{ width: `${timerPct}%`, background: timerColor }} />
            </div>
            <span className="display text-sm font-bold tabular-nums w-7 text-right" style={{ color: timerColor }}>
              {timeLeft}
            </span>
          </div>

          <textarea
            value={text}
            onChange={(e) => setText(e.target.value.slice(0, MAX_CHARS))}
            rows={3}
            autoFocus
            placeholder={isDescription ? "Describe what you see in this drawing…" : "Write something funny to draw…"}
            className="w-full resize-none rounded-xl border border-[#3d2d6b] bg-[#241a45] px-4 py-3 text-white outline-none placeholder:text-[#6b5e8e] focus:border-scc-purple2 transition-colors"
          />
          <div className="mt-1 flex justify-between text-xs text-[#6b5e8e]">
            <span>{isDescription ? "Describe the drawing" : "Be creative!"}</span>
            <span style={{ color: text.length >= MAX_CHARS ? "#f25f5c" : undefined }}>
              {text.length} / {MAX_CHARS}
            </span>
          </div>

          <button onClick={handleSubmit}
            className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-scc-purple px-5 py-3.5 font-extrabold text-white transition hover:bg-scc-purple2">
            Submit
            <Check size={16} />
          </button>
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   RESULTS SCREEN
───────────────────────────────────────────── */

interface ResultsScreenProps {
  chains: Chain[];
  onPlayAgain: () => void;
}

function ResultsScreen({ chains, onPlayAgain }: ResultsScreenProps) {
  const [chainIdx, setChainIdx] = useState(0);
  const [entryIdx, setEntryIdx] = useState(0);

  const chain = chains[chainIdx];
  const entry = chain?.entries[entryIdx];

  return (
    <div className="min-h-screen px-4 py-10">
      <div className="noise fixed inset-0 pointer-events-none opacity-60" />
      <div className="relative z-10 mx-auto max-w-2xl">

        <div className="mb-6 text-center">
          <Image src="/scc/byto-stars.png" alt="Byto with stars" width={80} height={80} className="mx-auto mb-3" />
          <h1 className="display text-4xl font-bold text-white mb-1">The Reveal! 🎉</h1>
          <p className="text-[#9b8fc0] text-sm">See how each prompt transformed along the way</p>
        </div>

        <div className="mb-5 flex flex-wrap gap-2 justify-center">
          {chains.map((c, i) => (
            <button key={c.id} onClick={() => { setChainIdx(i); setEntryIdx(0); }}
              className={`rounded-full px-4 py-1.5 text-sm font-bold transition-colors ${
                chainIdx === i ? "bg-scc-purple text-white" : "border border-[#3d2d6b] bg-[#241a45] text-scc-purple3 hover:text-white"
              }`}>
              {c.entries[0]?.playerName ?? `Chain ${i + 1}`}
            </button>
          ))}
        </div>

        <div className="mb-4 text-center">
          <span className="text-xs font-extrabold uppercase tracking-wider text-scc-purple3">
            {chain?.entries[0]?.playerName}&apos;s chain
          </span>
          <p className="text-sm text-[#9b8fc0] mt-0.5">Step {entryIdx + 1} of {chain?.entries.length}</p>
        </div>

        {entry && (
          <div className="rounded-2xl border border-[#3d2d6b] bg-[#1e1340] overflow-hidden card-shadow">
            <div className="border-b border-[#3d2d6b] px-5 py-3 flex items-center justify-between">
              <span className="font-bold text-white">{entry.playerName}</span>
              <span className="text-xs rounded-full px-2.5 py-1 font-bold"
                style={{
                  background: entry.type === "text" ? "rgba(122,30,230,0.3)" : "rgba(84,184,137,0.2)",
                  color: entry.type === "text" ? "#c29fff" : "#54b889",
                }}>
                {entry.type === "text" ? "✏️ Wrote" : "🎨 Drew"}
              </span>
            </div>
            {entry.type === "text" ? (
              <div className="p-8 text-center">
                <p className="text-2xl font-bold text-white leading-relaxed">&ldquo;{entry.content}&rdquo;</p>
              </div>
            ) : (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={entry.content} alt="Drawing" className="w-full object-contain" style={{ maxHeight: 400 }} />
            )}
          </div>
        )}

        <div className="mt-5 flex items-center justify-between">
          <button onClick={() => setEntryIdx((i) => Math.max(0, i - 1))} disabled={entryIdx === 0}
            className="flex items-center gap-1.5 rounded-xl border border-[#3d2d6b] bg-[#241a45] px-4 py-2.5 text-sm font-bold text-scc-purple3 hover:text-white disabled:opacity-30 transition-colors">
            <ChevronLeft size={16} />
            Previous
          </button>

          <div className="flex gap-1.5">
            {chain?.entries.map((_, i) => (
              <button key={i} onClick={() => setEntryIdx(i)}
                className={`h-2 rounded-full transition-all ${i === entryIdx ? "w-6 bg-scc-purple2" : "w-2 bg-[#3d2d6b]"}`} />
            ))}
          </div>

          <button
            onClick={() => setEntryIdx((i) => Math.min((chain?.entries.length ?? 1) - 1, i + 1))}
            disabled={!chain || entryIdx >= chain.entries.length - 1}
            className="flex items-center gap-1.5 rounded-xl border border-[#3d2d6b] bg-[#241a45] px-4 py-2.5 text-sm font-bold text-scc-purple3 hover:text-white disabled:opacity-30 transition-colors">
            Next
            <ChevronRight size={16} />
          </button>
        </div>

        <div className="mt-10 flex justify-center">
          <button onClick={onPlayAgain}
            className="flex items-center gap-2 rounded-2xl bg-scc-purple px-8 py-4 text-lg font-extrabold text-white transition hover:bg-scc-purple2 card-shadow">
            Play again ✦
          </button>
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   MAIN GAME CONTROLLER
───────────────────────────────────────────── */

export default function Home() {
  const [game, setGame] = useState<GameState>({
    screen: "home",
    players: [],
    roomCode: "",
    gameMode: "same-device",
    totalRounds: 0,
    round: 0,
    currentPlayerIndex: 0,
    chains: [],
    resultsChainIndex: 0,
  });

  // Read ?room= from URL to pre-fill the join code.
  // Lazy initialiser runs once on mount — safe because this is a client component.
  const [initialRoomCode] = useState<string | undefined>(() => {
    if (typeof window === "undefined") return undefined;
    const room = new URLSearchParams(window.location.search).get("room");
    return room ? room.toUpperCase() : undefined;
  });

  /* ══════════════════════════════════════════
     GAME FLOW HELPERS
  ══════════════════════════════════════════ */

  const getPromptForPlayer = (g: GameState, playerId: string): string | undefined => {
    const n = g.players.length;
    const playerIndex = g.players.findIndex((p) => p.id === playerId);
    const chainOwnerIndex = ((playerIndex - g.round) % n + n) % n;
    const chain = g.chains[chainOwnerIndex];
    if (!chain || chain.entries.length === 0) return undefined;
    return chain.entries[chain.entries.length - 1].content;
  };

  /* ── START GAME ── */
  const handleStartGame = () => {
    const n = game.players.length;
    const totalRounds = n;
    const chains: Chain[] = game.players.map((p) => ({ id: p.id, entries: [] }));

    // In multi-device mode skip the first "pass device" screen
    const firstScreen: Screen =
      game.gameMode === "multi-device" ? "writing" : "pass-device-write";

    setGame((g) => ({
      ...g,
      screen: firstScreen,
      round: 0,
      totalRounds,
      currentPlayerIndex: 0,
      chains,
    }));
  };

  /* ── HELPER: determine next pass-device or activity screen ── */
  const nextScreenAfterActivity = (
    g: GameState,
    phase: "write" | "draw" | "describe",
    nextPlayerIndex: number,
    allDone: boolean,
    nextRound: number,
    newChains: Chain[]
  ): Partial<GameState> => {
    const isMulti = g.gameMode === "multi-device";

    if (!allDone) {
      // More players in this phase
      const passScreen = (
        phase === "write" ? "pass-device-write" :
        phase === "draw" ? "pass-device-draw" :
        "pass-device-describe"
      ) as Screen;
      const activityScreen = (
        phase === "write" ? "writing" :
        phase === "draw" ? "drawing" :
        "description"
      ) as Screen;
      return {
        chains: newChains,
        currentPlayerIndex: nextPlayerIndex,
        screen: isMulti ? activityScreen : passScreen,
      };
    }

    if (nextRound >= g.totalRounds) {
      return { chains: newChains, screen: "results" };
    }

    // Advance to the next phase
    const nextPhase: Screen =
      phase === "write" ? (isMulti ? "drawing" : "pass-device-draw") :
      phase === "draw" ? (isMulti ? "description" : "pass-device-describe") :
      (isMulti ? "drawing" : "pass-device-draw");

    return {
      chains: newChains,
      round: nextRound,
      currentPlayerIndex: 0,
      screen: nextPhase,
    };
  };

  /* ── WRITING SUBMIT ── */
  const handleWriteSubmit = (text: string) => {
    setGame((g) => {
      const playerIndex = g.currentPlayerIndex;
      const player = g.players[playerIndex];
      const n = g.players.length;
      const chainOwnerIndex = ((playerIndex - g.round) % n + n) % n;
      const newChains = g.chains.map((c, i) =>
        i === chainOwnerIndex
          ? { ...c, entries: [...c.entries, { playerId: player.id, playerName: player.name, type: "text" as const, content: text }] }
          : c
      );
      const nextPlayerIndex = playerIndex + 1;
      const allDone = nextPlayerIndex >= n;
      const nextRound = allDone ? g.round + 1 : g.round;
      return { ...g, ...nextScreenAfterActivity(g, "write", nextPlayerIndex, allDone, nextRound, newChains) };
    });
  };

  /* ── DRAWING SUBMIT ── */
  const handleDrawSubmit = (dataUrl: string) => {
    setGame((g) => {
      const playerIndex = g.currentPlayerIndex;
      const player = g.players[playerIndex];
      const n = g.players.length;
      const chainOwnerIndex = ((playerIndex - g.round) % n + n) % n;
      const newChains = g.chains.map((c, i) =>
        i === chainOwnerIndex
          ? { ...c, entries: [...c.entries, { playerId: player.id, playerName: player.name, type: "drawing" as const, content: dataUrl }] }
          : c
      );
      const nextPlayerIndex = playerIndex + 1;
      const allDone = nextPlayerIndex >= n;
      const nextRound = allDone ? g.round + 1 : g.round;
      return { ...g, ...nextScreenAfterActivity(g, "draw", nextPlayerIndex, allDone, nextRound, newChains) };
    });
  };

  /* ── DESCRIPTION SUBMIT ── */
  const handleDescribeSubmit = (text: string) => {
    setGame((g) => {
      const playerIndex = g.currentPlayerIndex;
      const player = g.players[playerIndex];
      const n = g.players.length;
      const chainOwnerIndex = ((playerIndex - g.round) % n + n) % n;
      const newChains = g.chains.map((c, i) =>
        i === chainOwnerIndex
          ? { ...c, entries: [...c.entries, { playerId: player.id, playerName: player.name, type: "text" as const, content: text }] }
          : c
      );
      const nextPlayerIndex = playerIndex + 1;
      const allDone = nextPlayerIndex >= n;
      const nextRound = allDone ? g.round + 1 : g.round;
      return { ...g, ...nextScreenAfterActivity(g, "describe", nextPlayerIndex, allDone, nextRound, newChains) };
    });
  };

  /* ── PASS DEVICE READY ── */
  const handlePassReady = () => {
    setGame((g) => {
      if (g.screen === "pass-device-write") return { ...g, screen: "writing" };
      if (g.screen === "pass-device-draw") return { ...g, screen: "drawing" };
      if (g.screen === "pass-device-describe") return { ...g, screen: "description" };
      return g;
    });
  };

  /* ── CREATE ROOM ── */
  const handleCreateRoom = (name: string) => {
    const hostPlayer: Player = { id: generateId(), name, isHost: true };
    setGame({
      screen: "lobby",
      players: [hostPlayer],
      roomCode: generateRoomCode(),
      gameMode: "same-device",
      totalRounds: 0,
      round: 0,
      currentPlayerIndex: 0,
      chains: [],
      resultsChainIndex: 0,
    });
  };

  /* ── JOIN ROOM ── */
  const handleJoinRoom = (name: string, code: string) => {
    const player: Player = { id: generateId(), name, isHost: true };
    setGame({
      screen: "lobby",
      players: [player],
      roomCode: code,
      gameMode: "same-device",
      totalRounds: 0,
      round: 0,
      currentPlayerIndex: 0,
      chains: [],
      resultsChainIndex: 0,
    });
  };

  /* ── ADD / REMOVE PLAYER ── */
  const handleAddPlayer = (name: string) => {
    const p: Player = { id: generateId(), name, isHost: false };
    setGame((g) => ({ ...g, players: [...g.players, p] }));
  };

  const handleRemovePlayer = (id: string) => {
    setGame((g) => ({ ...g, players: g.players.filter((p) => p.id !== id) }));
  };

  /* ── SET MODE ── */
  const handleSetMode = (mode: GameMode) => {
    setGame((g) => ({ ...g, gameMode: mode }));
  };

  /* ── PLAY AGAIN ── */
  const handlePlayAgain = () => {
    setGame((g) => ({
      screen: "lobby",
      players: g.players.map((p) => ({ ...p })),
      roomCode: g.roomCode,
      gameMode: g.gameMode,
      totalRounds: 0,
      round: 0,
      currentPlayerIndex: 0,
      chains: [],
      resultsChainIndex: 0,
    }));
  };

  /* ══════════════════════════════════════════
     COMPUTED VALUES FOR CURRENT SCREEN
  ══════════════════════════════════════════ */

  const currentPlayer = game.players[game.currentPlayerIndex] ?? game.players[0];

  const promptForCurrentPlayer: string | undefined =
    game.round > 0 ? getPromptForPlayer(game, currentPlayer?.id ?? "") : undefined;

  const isDescriptionPhase = game.screen === "description";

  /* ══════════════════════════════════════════
     RENDER
  ══════════════════════════════════════════ */

  return (
    <main className="min-h-screen bg-scc-bg">

      {game.screen === "home" && (
        <HomeScreen
          onCreateRoom={handleCreateRoom}
          onJoinRoom={handleJoinRoom}
          initialCode={initialRoomCode}
        />
      )}

      {game.screen === "lobby" && currentPlayer && (
        <LobbyScreen
          game={game}
          currentPlayer={currentPlayer}
          onAddPlayer={handleAddPlayer}
          onRemovePlayer={handleRemovePlayer}
          onStartGame={handleStartGame}
          onBack={() => setGame((g) => ({ ...g, screen: "home" }))}
          onSetMode={handleSetMode}
        />
      )}

      {game.screen === "pass-device-write" && currentPlayer && (
        <PassDeviceScreen
          playerName={currentPlayer.name}
          message="Time to write a funny prompt. Don't show anyone else!"
          onReady={handlePassReady}
        />
      )}

      {game.screen === "writing" && currentPlayer && (
        <WritingScreen
          player={currentPlayer}
          round={game.round + 1}
          totalRounds={game.totalRounds}
          promptForPlayer={undefined}
          isDescription={false}
          onSubmit={handleWriteSubmit}
        />
      )}

      {game.screen === "pass-device-draw" && currentPlayer && (
        <PassDeviceScreen
          playerName={currentPlayer.name}
          message="Time to draw! You'll see what you need to draw after you tap Ready."
          onReady={handlePassReady}
        />
      )}

      {game.screen === "drawing" && currentPlayer && (
        <div className="min-h-screen px-4 py-8">
          <div className="noise fixed inset-0 pointer-events-none opacity-60" />
          <div className="relative z-10 mx-auto max-w-4xl">
            <div className="mb-5 flex items-center justify-between flex-wrap gap-2">
              <div>
                <span className="text-xs font-extrabold uppercase tracking-wider text-scc-purple3">
                  Round {game.round + 1} of {game.totalRounds} — Drawing
                </span>
                <h2 className="display text-2xl font-bold text-white mt-0.5">
                  {currentPlayer.name}, draw this:
                </h2>
              </div>
            </div>

            {promptForCurrentPlayer && (
              <div className="mb-5 rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-5 card-shadow text-center">
                <p className="text-xs font-extrabold uppercase tracking-wider text-scc-purple3 mb-1">Your prompt</p>
                <p className="text-xl font-bold text-white">&ldquo;{promptForCurrentPlayer}&rdquo;</p>
              </div>
            )}

            <DrawingCanvas
              onExport={handleDrawSubmit}
              submitLabel="Submit drawing"
              timerSeconds={DRAW_TIME_SECONDS}
            />
          </div>
        </div>
      )}

      {game.screen === "pass-device-describe" && currentPlayer && (
        <PassDeviceScreen
          playerName={currentPlayer.name}
          message="You'll describe a drawing. Don't peek before you're ready!"
          onReady={handlePassReady}
        />
      )}

      {game.screen === "description" && currentPlayer && (
        <WritingScreen
          player={currentPlayer}
          round={game.round + 1}
          totalRounds={game.totalRounds}
          promptForPlayer={promptForCurrentPlayer}
          isDescription={true}
          onSubmit={handleDescribeSubmit}
        />
      )}

      {game.screen === "results" && (
        <ResultsScreen chains={game.chains} onPlayAgain={handlePlayAgain} />
      )}

    </main>
  );
}
