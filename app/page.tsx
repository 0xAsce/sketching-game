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
import PusherClient from "pusher-js";

/* ─────────────────────────────────────────────
   SHARED TYPES  (must stay in sync with api/game/route.ts)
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
   CONSTANTS
───────────────────────────────────────────── */

const COLORS = [
  "#ffffff", "#f25f5c", "#ffb547", "#fce94f", "#54b889",
  "#4c8de8", "#c29fff", "#f28eb3", "#a16207", "#334155", "#171030",
];

const MIN_PLAYERS = 2;
const MAX_PLAYERS = 10;
const DRAW_TIME_SECONDS = 90;
const WRITE_TIME_SECONDS = 60;

function generateRoomCode() {
  return "SCC-" + Math.random().toString(36).slice(2, 6).toUpperCase();
}

/* ─────────────────────────────────────────────
   PUSHER CLIENT
───────────────────────────────────────────── */

let pusherClient: PusherClient | null = null;
function getPusher() {
  if (!pusherClient) {
    pusherClient = new PusherClient(process.env.NEXT_PUBLIC_PUSHER_KEY!, {
      cluster: process.env.NEXT_PUBLIC_PUSHER_CLUSTER!,
    });
  }
  return pusherClient;
}

/* ─────────────────────────────────────────────
   API HELPER
───────────────────────────────────────────── */

async function gameAction(body: Record<string, unknown>) {
  await fetch("/api/game", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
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
      if (!doneRef.current) { doneRef.current = true; onDone(); }
      return;
    }
    const id = setTimeout(() => setRemaining((r) => r - 1), 1000);
    return () => clearTimeout(id);
  }, [remaining, active, onDone]);

  return remaining;
}

/* ─────────────────────────────────────────────
   FLOOD FILL
───────────────────────────────────────────── */

function floodFill(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  startX: number, startY: number,
  fillColorHex: string
) {
  const { width, height } = canvas;
  const imageData = ctx.getImageData(0, 0, width, height);
  const data = imageData.data;

  const tmp = document.createElement("canvas");
  tmp.width = tmp.height = 1;
  const tmpCtx = tmp.getContext("2d")!;
  tmpCtx.fillStyle = fillColorHex;
  tmpCtx.fillRect(0, 0, 1, 1);
  const p = tmpCtx.getImageData(0, 0, 1, 1).data;
  const fr = p[0], fg = p[1], fb = p[2], fa = p[3];

  const idx = (Math.round(startY) * width + Math.round(startX)) * 4;
  const tr = data[idx], tg = data[idx+1], tb = data[idx+2], ta = data[idx+3];
  if (tr===fr && tg===fg && tb===fb && ta===fa) return;

  const tol = 30;
  const matches = (i: number) =>
    Math.abs(data[i]-tr)<=tol && Math.abs(data[i+1]-tg)<=tol &&
    Math.abs(data[i+2]-tb)<=tol && Math.abs(data[i+3]-ta)<=tol;

  const stack = [Math.round(startX), Math.round(startY)];
  while (stack.length) {
    const y = stack.pop()!, x = stack.pop()!;
    if (x<0||x>=width||y<0||y>=height) continue;
    const i = (y*width+x)*4;
    if (!matches(i)) continue;
    data[i]=fr; data[i+1]=fg; data[i+2]=fb; data[i+3]=fa;
    stack.push(x+1,y, x-1,y, x,y+1, x,y-1);
  }
  ctx.putImageData(imageData, 0, 0);
}

/* ─────────────────────────────────────────────
   DRAWING CANVAS
───────────────────────────────────────────── */

type DrawTool = "brush"|"eraser"|"fill"|"spray"|"line"|"rect"|"circle"|"picker";

interface DrawingCanvasProps {
  onExport: (dataUrl: string) => void;
  submitLabel?: string;
  timerSeconds?: number;
}

function DrawingCanvas({ onExport, submitLabel="Submit drawing", timerSeconds=DRAW_TIME_SECONDS }: DrawingCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const ctxRef = useRef<CanvasRenderingContext2D|null>(null);
  const isDrawing = useRef(false);
  const lastPoint = useRef<{x:number;y:number}|null>(null);
  const shapeStart = useRef<{x:number;y:number}|null>(null);
  const shapeSnap = useRef<ImageData|null>(null);
  const historyRef = useRef<ImageData[]>([]);
  const redoRef = useRef<ImageData[]>([]);
  const sprayRef = useRef<ReturnType<typeof setInterval>|null>(null);

  const [tool, setTool] = useState<DrawTool>("brush");
  const [color, setColor] = useState("#ffffff");
  const [size, setSize] = useState(6);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [customColor, setCustomColor] = useState("#ffffff");

  const handleTimerDone = useCallback(() => {
    if (canvasRef.current) onExport(canvasRef.current.toDataURL("image/png"));
  }, [onExport]);
  const timeLeft = useTimer(timerSeconds, handleTimerDone, true);

  useLayoutEffect(() => {
    const canvas = canvasRef.current; if (!canvas) return;
    const ctx = canvas.getContext("2d"); if (!ctx) return;
    ctxRef.current = ctx;
    ctx.fillStyle = "#1e1340"; ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.lineJoin = "round"; ctx.lineCap = "round";
  }, []);

  const getPos = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = canvasRef.current!; const r = c.getBoundingClientRect();
    return { x:(e.clientX-r.left)*(c.width/r.width), y:(e.clientY-r.top)*(c.height/r.height) };
  };

  const snap = () => {
    const ctx=ctxRef.current, c=canvasRef.current; if(!ctx||!c) return;
    historyRef.current.push(ctx.getImageData(0,0,c.width,c.height));
    redoRef.current=[]; setCanUndo(true); setCanRedo(false);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const ctx=ctxRef.current!, canvas=canvasRef.current!, pos=getPos(e);

    if (tool==="picker") {
      const px=ctx.getImageData(Math.round(pos.x),Math.round(pos.y),1,1).data;
      const hex=`#${px[0].toString(16).padStart(2,"0")}${px[1].toString(16).padStart(2,"0")}${px[2].toString(16).padStart(2,"0")}`;
      setColor(hex); setCustomColor(hex); setTool("brush"); return;
    }
    if (tool==="fill") { snap(); floodFill(ctx,canvas,pos.x,pos.y,color); return; }

    snap(); isDrawing.current=true; lastPoint.current=pos;

    if (tool==="line"||tool==="rect"||tool==="circle") {
      shapeStart.current=pos; shapeSnap.current=ctx.getImageData(0,0,canvas.width,canvas.height); return;
    }
    if (tool==="spray") {
      const go=()=>{ const lp=lastPoint.current; if(!lp) return; ctx.fillStyle=color;
        for(let i=0;i<20;i++){const a=Math.random()*6.28,r=Math.random()*size*3; ctx.beginPath(); ctx.arc(lp.x+r*Math.cos(a),lp.y+r*Math.sin(a),1,0,6.28); ctx.fill();}};
      go(); sprayRef.current=setInterval(go,30); return;
    }
    ctx.beginPath(); ctx.arc(pos.x,pos.y,(tool==="eraser"?size*3:size)/2,0,Math.PI*2);
    ctx.fillStyle=tool==="eraser"?"#1e1340":color; ctx.fill();
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawing.current||e.buttons!==1) return;
    const ctx=ctxRef.current!, pos=getPos(e);
    if (tool==="spray") { lastPoint.current=pos; return; }
    if (tool==="line"&&shapeStart.current&&shapeSnap.current) {
      ctx.putImageData(shapeSnap.current,0,0); ctx.beginPath();
      ctx.moveTo(shapeStart.current.x,shapeStart.current.y); ctx.lineTo(pos.x,pos.y);
      ctx.strokeStyle=color; ctx.lineWidth=size; ctx.stroke(); return;
    }
    if (tool==="rect"&&shapeStart.current&&shapeSnap.current) {
      ctx.putImageData(shapeSnap.current,0,0);
      ctx.strokeStyle=color; ctx.lineWidth=size;
      ctx.strokeRect(Math.min(shapeStart.current.x,pos.x),Math.min(shapeStart.current.y,pos.y),
        Math.abs(pos.x-shapeStart.current.x),Math.abs(pos.y-shapeStart.current.y)); return;
    }
    if (tool==="circle"&&shapeStart.current&&shapeSnap.current) {
      ctx.putImageData(shapeSnap.current,0,0); ctx.beginPath();
      ctx.ellipse((shapeStart.current.x+pos.x)/2,(shapeStart.current.y+pos.y)/2,
        Math.abs(pos.x-shapeStart.current.x)/2,Math.abs(pos.y-shapeStart.current.y)/2,0,0,Math.PI*2);
      ctx.strokeStyle=color; ctx.lineWidth=size; ctx.stroke(); return;
    }
    ctx.beginPath(); ctx.moveTo(lastPoint.current!.x,lastPoint.current!.y); ctx.lineTo(pos.x,pos.y);
    ctx.strokeStyle=tool==="eraser"?"#1e1340":color; ctx.lineWidth=tool==="eraser"?size*3:size; ctx.stroke();
    lastPoint.current=pos;
  };

  const handlePointerUp = () => {
    isDrawing.current=false; lastPoint.current=null; shapeStart.current=null; shapeSnap.current=null;
    if (sprayRef.current) { clearInterval(sprayRef.current); sprayRef.current=null; }
  };

  const handleUndo=()=>{ const ctx=ctxRef.current,c=canvasRef.current; if(!ctx||!c||!historyRef.current.length) return;
    redoRef.current.push(ctx.getImageData(0,0,c.width,c.height)); ctx.putImageData(historyRef.current.pop()!,0,0);
    setCanUndo(historyRef.current.length>0); setCanRedo(true); };
  const handleRedo=()=>{ const ctx=ctxRef.current,c=canvasRef.current; if(!ctx||!c||!redoRef.current.length) return;
    historyRef.current.push(ctx.getImageData(0,0,c.width,c.height)); ctx.putImageData(redoRef.current.pop()!,0,0);
    setCanRedo(redoRef.current.length>0); setCanUndo(true); };
  const handleClear=()=>{ const ctx=ctxRef.current,c=canvasRef.current; if(!ctx||!c) return;
    snap(); ctx.fillStyle="#1e1340"; ctx.fillRect(0,0,c.width,c.height); };

  const timerPct=(timeLeft/timerSeconds)*100;
  const timerColor=timerPct>50?"#54b889":timerPct>25?"#ffb547":"#f25f5c";

  const toolBtn=(id:DrawTool,label:string,icon:React.ReactNode)=>(
    <button key={id} onClick={()=>setTool(id)} title={label}
      className={`flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-bold transition-colors ${tool===id?"bg-scc-purple text-white":"text-scc-purple3 hover:text-white"}`}>
      {icon}<span className="hidden sm:inline">{label}</span>
    </button>
  );

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <div className="flex-1 overflow-hidden rounded-full bg-[#241a45] h-3">
          <div className="h-3 rounded-full transition-all duration-1000" style={{width:`${timerPct}%`,background:timerColor}}/>
        </div>
        <span className="display text-lg font-bold tabular-nums w-10 text-right" style={{color:timerColor}}>{timeLeft}</span>
      </div>

      <div className="relative overflow-hidden rounded-2xl border border-[#3d2d6b] play-grid">
        <canvas ref={canvasRef} width={800} height={500} className="w-full touch-none block"
          style={{cursor:tool==="eraser"?"cell":tool==="picker"?"copy":"crosshair"}}
          onPointerDown={handlePointerDown} onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp} onPointerCancel={handlePointerUp} onPointerLeave={handlePointerUp}/>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1 rounded-xl border border-[#3d2d6b] bg-[#241a45] p-1 flex-wrap">
          {toolBtn("brush","Brush",<Pencil size={14}/>)}
          {toolBtn("eraser","Eraser",<Eraser size={14}/>)}
          {toolBtn("fill","Fill",<span className="text-sm leading-none">🪣</span>)}
          {toolBtn("spray","Spray",<Wind size={14}/>)}
          {toolBtn("line","Line",<Minus size={14}/>)}
          {toolBtn("rect","Rect",<Square size={14}/>)}
          {toolBtn("circle","Circle",<Circle size={14}/>)}
          {toolBtn("picker","Pick",<span className="text-sm leading-none">🔍</span>)}
        </div>
        <div className="flex items-center gap-1 rounded-xl border border-[#3d2d6b] bg-[#241a45] p-1">
          <button onClick={handleUndo} disabled={!canUndo} className="rounded-lg p-2 text-scc-purple3 hover:text-white disabled:opacity-30"><RotateCcw size={15}/></button>
          <button onClick={handleRedo} disabled={!canRedo} className="rounded-lg p-2 text-scc-purple3 hover:text-white disabled:opacity-30"><RotateCw size={15}/></button>
          <button onClick={handleClear} className="rounded-lg p-2 text-scc-purple3 hover:text-[#f25f5c]"><Trash2 size={15}/></button>
        </div>
        <button onClick={()=>{if(canvasRef.current)onExport(canvasRef.current.toDataURL("image/png"));}}
          className="ml-auto flex items-center gap-2 rounded-xl bg-scc-purple px-5 py-2.5 text-sm font-extrabold text-white hover:bg-scc-purple2">
          {submitLabel}<Check size={16}/>
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-1.5 flex-wrap">
          {COLORS.map((c)=>(
            <button key={c} onClick={()=>{setColor(c);setCustomColor(c);if(tool==="eraser"||tool==="picker")setTool("brush");}}
              className={`h-7 w-7 rounded-full border-2 transition-transform ${color===c&&tool!=="eraser"?"border-white scale-110":"border-transparent"}`}
              style={{background:c}}/>
          ))}
          <label className={`relative h-7 w-7 rounded-full border-2 cursor-pointer overflow-hidden ${!COLORS.includes(color)&&tool!=="eraser"?"border-white scale-110":"border-transparent"}`}
            style={{background:"conic-gradient(red,yellow,lime,cyan,blue,magenta,red)"}}>
            <input type="color" value={customColor}
              onChange={(e)=>{setCustomColor(e.target.value);setColor(e.target.value);if(tool==="eraser"||tool==="picker")setTool("brush");}}
              className="absolute inset-0 opacity-0 w-full h-full cursor-pointer"/>
          </label>
        </div>
        <div className="flex items-center gap-2 rounded-xl border border-[#3d2d6b] bg-[#241a45] px-3 py-2">
          <span className="text-xs font-bold text-scc-purple3">{size}px</span>
          <input type="range" min={2} max={32} value={size} onChange={(e)=>setSize(Number(e.target.value))} className="w-20 accent-scc-purple2"/>
        </div>
        {tool!=="eraser"&&tool!=="picker"&&(
          <div className="h-7 w-7 rounded-full border-2 border-white" style={{background:color}}/>
        )}
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   PASS DEVICE SCREEN
───────────────────────────────────────────── */

function PassDeviceScreen({playerName,onReady,message}:{playerName:string;onReady:()=>void;message:string}) {
  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="text-center max-w-sm">
        <Image src="/scc/byto-sleeping.png" alt="Byto sleeping" width={120} height={120} className="mx-auto mb-6"/>
        <h2 className="display text-3xl font-bold text-white mb-2">Pass the device!</h2>
        <p className="text-scc-purple3 font-bold text-lg mb-1">👉 {playerName}&apos;s turn</p>
        <p className="text-[#9b8fc0] text-sm mb-8">{message}</p>
        <button onClick={onReady} className="rounded-2xl bg-scc-purple px-8 py-4 text-lg font-extrabold text-white hover:bg-scc-purple2 card-shadow">
          I&apos;m ready ✦
        </button>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   WAITING SCREEN
───────────────────────────────────────────── */

function WaitingScreen({submittedCount,totalCount}:{submittedCount:number;totalCount:number}) {
  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="text-center max-w-sm">
        <Image src="/scc/byto-laptop.png" alt="Byto on laptop" width={120} height={120} className="mx-auto mb-6"/>
        <h2 className="display text-3xl font-bold text-white mb-2">Submitted! ✓</h2>
        <p className="text-[#9b8fc0] mb-6">Waiting for the others…</p>
        <div className="flex items-center justify-center gap-2">
          {Array.from({length:totalCount}).map((_,i)=>(
            <div key={i} className={`h-3 w-3 rounded-full transition-colors ${i<submittedCount?"bg-[#54b889]":"bg-[#3d2d6b]"}`}/>
          ))}
        </div>
        <p className="mt-3 text-sm text-scc-purple3">{submittedCount} / {totalCount} ready</p>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   HOME SCREEN
───────────────────────────────────────────── */

interface HomeScreenProps {
  onCreateRoom:(name:string)=>void;
  onJoinRoom:(name:string,code:string)=>void;
  initialCode?:string;
}

function HomeScreen({onCreateRoom,onJoinRoom,initialCode}:HomeScreenProps) {
  const [tab,setTab]=useState<"create"|"join">(initialCode?"join":"create");
  const [name,setName]=useState("");
  const [code,setCode]=useState(initialCode??"");
  const [nameError,setNameError]=useState("");
  const [codeError,setCodeError]=useState("");

  const handleCreate=()=>{ if(!name.trim()){setNameError("Enter your nickname first.");return;} setNameError(""); onCreateRoom(name.trim()); };
  const handleJoin=()=>{ if(!name.trim()){setNameError("Enter your nickname first.");return;} if(!code.trim()){setCodeError("Enter a room code first.");return;} setNameError(""); setCodeError(""); onJoinRoom(name.trim(),code.trim().toUpperCase()); };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center px-4 py-12">
      <div className="noise fixed inset-0 pointer-events-none opacity-60"/>
      <div className="relative z-10 mb-8 flex flex-col items-center gap-3 text-center">
        <Image src="/scc/logo.png" alt="Start Coding Club" width={64} height={64} className="rounded-2xl"/>
        <h1 className="display text-4xl font-bold text-white sm:text-5xl">SCC <span className="text-scc-purple2">Sketch Relay</span></h1>
        <p className="text-[#9b8fc0] text-sm max-w-xs">Write it. Draw it. Describe it. Watch it fall apart.</p>
      </div>

      <div className="relative z-10 w-full max-w-md rounded-[2rem] border border-[#3d2d6b] bg-[#1e1340] p-7 card-shadow">
        <div className="mb-6 flex rounded-xl border border-[#3d2d6b] bg-[#241a45] p-1">
          <button onClick={()=>setTab("create")} className={`flex-1 rounded-lg py-2.5 text-sm font-bold transition-colors ${tab==="create"?"bg-scc-purple text-white":"text-[#9b8fc0] hover:text-white"}`}>
            <Crown size={14} className="mr-1.5 inline"/>Create room
          </button>
          <button onClick={()=>setTab("join")} className={`flex-1 rounded-lg py-2.5 text-sm font-bold transition-colors ${tab==="join"?"bg-scc-purple text-white":"text-[#9b8fc0] hover:text-white"}`}>
            <Users size={14} className="mr-1.5 inline"/>Join room
          </button>
        </div>

        <div className="mb-5 flex justify-center">
          <Image src={tab==="create"?"/scc/byto-thinking.png":"/scc/byto-sign.png"} alt="Byto" width={90} height={90} className="drop-shadow-lg"/>
        </div>

        <label className="block text-xs font-extrabold uppercase tracking-wider text-[#6b5e8e] mb-1.5">Your nickname</label>
        <input value={name} onChange={(e)=>{setName(e.target.value);setNameError("");}}
          onKeyDown={(e)=>{if(e.key==="Enter")tab==="create"?handleCreate():handleJoin();}}
          maxLength={18} placeholder="Enter a nickname…"
          className="w-full rounded-xl border border-[#3d2d6b] bg-[#241a45] px-4 py-3 text-white outline-none placeholder:text-[#6b5e8e] focus:border-scc-purple2 transition-colors"/>
        {nameError&&<p className="mt-1 text-xs text-[#f25f5c]">{nameError}</p>}

        {tab==="join"&&(
          <div className="mt-4">
            <label className="block text-xs font-extrabold uppercase tracking-wider text-[#6b5e8e] mb-1.5">Room code</label>
            <input value={code} onChange={(e)=>{setCode(e.target.value.toUpperCase().slice(0,12));setCodeError("");}}
              onKeyDown={(e)=>{if(e.key==="Enter")handleJoin();}} placeholder="SCC-XXXX"
              className="w-full rounded-xl border border-[#3d2d6b] bg-[#241a45] px-4 py-3 text-center font-mono text-xl font-bold tracking-[.2em] text-white outline-none focus:border-scc-purple2 transition-colors"/>
            {codeError&&<p className="mt-1 text-xs text-[#f25f5c]">{codeError}</p>}
          </div>
        )}

        <button onClick={tab==="create"?handleCreate:handleJoin}
          className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl bg-scc-purple px-5 py-4 font-extrabold text-white hover:bg-scc-purple2">
          {tab==="create"?"Create room":"Join room"}<ArrowRight size={18}/>
        </button>

        <div className="mt-5 rounded-xl border border-[#3d2d6b] bg-[#241a45] p-4 text-xs leading-5 text-[#9b8fc0]">
          <p className="font-bold text-scc-purple3 mb-1">How to play</p>
          <ol className="list-decimal list-inside space-y-0.5">
            <li>Host creates a room, everyone joins via QR or room code.</li>
            <li>Write a funny prompt. Draw it. Describe what you see.</li>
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
  roomState:RoomState;
  myPlayer:Player|undefined;
  onSetMode:(mode:GameMode)=>void;
  onStartGame:()=>void;
  onBack:()=>void;
}

function LobbyScreen({roomState,myPlayer,onSetMode,onStartGame,onBack}:LobbyScreenProps) {
  const [copied,setCopied]=useState(false);
  const [joinUrl,setJoinUrl]=useState("");

  useEffect(()=>{
    const base=`${window.location.origin}${window.location.pathname}`;
    setJoinUrl(`${base}?room=${encodeURIComponent(roomState.roomCode)}`);
  },[roomState.roomCode]);

  const isHost=myPlayer?.isHost??false;
  const canStart=roomState.players.length>=MIN_PLAYERS;

  const handleCopy=async()=>{ try{await navigator.clipboard.writeText(roomState.roomCode);setCopied(true);setTimeout(()=>setCopied(false),2000);}catch{} };

  return (
    <div className="min-h-screen px-4 py-10">
      <div className="noise fixed inset-0 pointer-events-none opacity-60"/>
      <div className="relative z-10 mx-auto max-w-lg">

        <div className="mb-6 flex items-center gap-3">
          <button onClick={onBack} className="rounded-xl border border-[#3d2d6b] bg-[#241a45] p-2 text-scc-purple3 hover:text-white"><ArrowLeft size={18}/></button>
          <div>
            <h1 className="display text-2xl font-bold text-white">Waiting room</h1>
            <p className="text-xs text-[#9b8fc0]">{roomState.players.length} player{roomState.players.length!==1?"s":""} connected</p>
          </div>
        </div>

        {isHost&&(
          <div className="mb-5 rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-5 card-shadow">
            <p className="text-xs font-extrabold uppercase tracking-wider text-[#6b5e8e] mb-3">Game mode</p>
            <div className="grid grid-cols-2 gap-3">
              {(["same-device","multi-device"] as GameMode[]).map((m)=>(
                <button key={m} onClick={()=>onSetMode(m)}
                  className={`flex flex-col items-center gap-2 rounded-xl border p-4 text-center transition-colors ${roomState.gameMode===m?"border-scc-purple bg-scc-purple/20 text-white":"border-[#3d2d6b] bg-[#241a45] text-scc-purple3 hover:text-white"}`}>
                  <span className="text-2xl">{m==="same-device"?"📱":"💻"}</span>
                  <span className="text-sm font-bold">{m==="same-device"?"Same device":"Each device"}</span>
                  <span className="text-xs text-[#9b8fc0]">{m==="same-device"?"Pass the phone around":"Everyone on their own screen"}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="mb-5 rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-5 card-shadow">
          <p className="text-xs font-extrabold uppercase tracking-wider text-[#6b5e8e] mb-2">Room code</p>
          <div className="flex items-center justify-between">
            <span className="display text-3xl font-bold tracking-widest text-white">{roomState.roomCode}</span>
            <button onClick={handleCopy} className="flex items-center gap-1.5 rounded-lg bg-scc-purple px-3 py-2 text-xs font-bold text-white hover:bg-scc-purple2">
              {copied?<Check size={13}/>:<Copy size={13}/>}{copied?"Copied!":"Copy"}
            </button>
          </div>
          {joinUrl&&(
            <div className="mt-4 flex flex-col items-center gap-3">
              <div className="rounded-xl bg-white p-3"><QRCodeSVG value={joinUrl} size={160}/></div>
              <p className="text-xs text-[#9b8fc0] text-center">Scan to join — room code is pre-filled.</p>
            </div>
          )}
        </div>

        <div className="mb-5 rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-5 card-shadow">
          <div className="flex items-center justify-between mb-3">
            <p className="text-xs font-extrabold uppercase tracking-wider text-[#6b5e8e]">Players</p>
            <span className="text-xs font-bold text-scc-purple3">{roomState.players.length} / {MAX_PLAYERS}</span>
          </div>
          <ul className="space-y-2">
            {roomState.players.map((p)=>(
              <li key={p.id} className="flex items-center gap-2 rounded-xl bg-[#241a45] px-4 py-3">
                {p.isHost&&<Crown size={14} className="text-[#ffb547]"/>}
                <span className="font-bold text-white">{p.name}</span>
                {p.id===myPlayer?.id&&<span className="rounded-full bg-scc-purple/20 px-2 py-0.5 text-xs font-bold text-scc-purple3">you</span>}
              </li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-[#9b8fc0]">
            {roomState.gameMode==="multi-device"
              ?"Each player joins on their own device using the QR code or room code above."
              :"In same-device mode everyone joins from this screen, then pass the device during play."}
          </p>
        </div>

        {isHost?(
          <button onClick={onStartGame} disabled={!canStart}
            className="w-full rounded-2xl bg-scc-purple px-5 py-4 text-lg font-extrabold text-white hover:bg-scc-purple2 disabled:opacity-40 card-shadow">
            {canStart?`Start game with ${roomState.players.length} players ✦`:`Need at least ${MIN_PLAYERS} players`}
          </button>
        ):(
          <p className="text-center text-sm text-[#9b8fc0]">Waiting for the host to start…</p>
        )}
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   WRITING SCREEN
───────────────────────────────────────────── */

interface WritingScreenProps {
  player:Player; round:number; totalRounds:number;
  promptForPlayer?:string; isDescription:boolean; onSubmit:(text:string)=>void;
}

function WritingScreen({player,round,totalRounds,promptForPlayer,isDescription,onSubmit}:WritingScreenProps) {
  const [text,setText]=useState("");
  const MAX_CHARS=120;
  const timerDone=useCallback(()=>{ onSubmit(text.trim()||"(no answer)"); },[text,onSubmit]);
  const timeLeft=useTimer(WRITE_TIME_SECONDS,timerDone,true);
  const timerPct=(timeLeft/WRITE_TIME_SECONDS)*100;
  const timerColor=timerPct>50?"#54b889":timerPct>25?"#ffb547":"#f25f5c";

  return (
    <div className="flex min-h-screen flex-col items-center justify-center px-4 py-10">
      <div className="noise fixed inset-0 pointer-events-none opacity-60"/>
      <div className="relative z-10 w-full max-w-lg">
        <div className="mb-5 flex items-center justify-between">
          <div>
            <span className="text-xs font-extrabold uppercase tracking-wider text-scc-purple3">Round {round} of {totalRounds}</span>
            <h2 className="display text-2xl font-bold text-white mt-0.5">{isDescription?"What do you see?":"Write a prompt"}</h2>
          </div>
          <div className="text-right"><p className="text-xs text-[#9b8fc0]">Player</p><p className="font-bold text-white">{player.name}</p></div>
        </div>

        {isDescription&&promptForPlayer&&(
          <div className="mb-5 overflow-hidden rounded-2xl border border-[#3d2d6b] bg-[#1e1340] card-shadow">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={promptForPlayer} alt="Drawing to describe" className="w-full object-contain" style={{maxHeight:320}}/>
          </div>
        )}
        {!isDescription&&promptForPlayer&&(
          <div className="mb-5 rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-5 card-shadow text-center">
            <p className="text-xs font-extrabold uppercase tracking-wider text-scc-purple3 mb-2">Your prompt</p>
            <p className="text-xl font-bold text-white">&ldquo;{promptForPlayer}&rdquo;</p>
          </div>
        )}

        <div className="rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-6 card-shadow">
          <div className="flex items-center gap-3 mb-4">
            <div className="flex-1 overflow-hidden rounded-full bg-[#241a45] h-2.5">
              <div className="h-2.5 rounded-full transition-all duration-1000" style={{width:`${timerPct}%`,background:timerColor}}/>
            </div>
            <span className="display text-sm font-bold tabular-nums w-7 text-right" style={{color:timerColor}}>{timeLeft}</span>
          </div>
          <textarea value={text} onChange={(e)=>setText(e.target.value.slice(0,MAX_CHARS))}
            rows={3} autoFocus placeholder={isDescription?"Describe what you see…":"Write something funny to draw…"}
            className="w-full resize-none rounded-xl border border-[#3d2d6b] bg-[#241a45] px-4 py-3 text-white outline-none placeholder:text-[#6b5e8e] focus:border-scc-purple2 transition-colors"/>
          <div className="mt-1 flex justify-between text-xs text-[#6b5e8e]">
            <span>{isDescription?"Describe the drawing":"Be creative!"}</span>
            <span style={{color:text.length>=MAX_CHARS?"#f25f5c":undefined}}>{text.length} / {MAX_CHARS}</span>
          </div>
          <button onClick={()=>onSubmit(text.trim()||"(no answer)")}
            className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-scc-purple px-5 py-3.5 font-extrabold text-white hover:bg-scc-purple2">
            Submit<Check size={16}/>
          </button>
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   RESULTS SCREEN
───────────────────────────────────────────── */

function ResultsScreen({chains,onPlayAgain}:{chains:Chain[];onPlayAgain:()=>void}) {
  const [chainIdx,setChainIdx]=useState(0);
  const [entryIdx,setEntryIdx]=useState(0);
  const chain=chains[chainIdx];
  const entry=chain?.entries[entryIdx];

  return (
    <div className="min-h-screen px-4 py-10">
      <div className="noise fixed inset-0 pointer-events-none opacity-60"/>
      <div className="relative z-10 mx-auto max-w-2xl">
        <div className="mb-6 text-center">
          <Image src="/scc/byto-stars.png" alt="Byto" width={80} height={80} className="mx-auto mb-3"/>
          <h1 className="display text-4xl font-bold text-white mb-1">The Reveal! 🎉</h1>
          <p className="text-[#9b8fc0] text-sm">See how each prompt transformed</p>
        </div>

        <div className="mb-5 flex flex-wrap gap-2 justify-center">
          {chains.map((c,i)=>(
            <button key={c.id} onClick={()=>{setChainIdx(i);setEntryIdx(0);}}
              className={`rounded-full px-4 py-1.5 text-sm font-bold transition-colors ${chainIdx===i?"bg-scc-purple text-white":"border border-[#3d2d6b] bg-[#241a45] text-scc-purple3 hover:text-white"}`}>
              {c.entries[0]?.playerName??`Chain ${i+1}`}
            </button>
          ))}
        </div>

        <div className="mb-4 text-center">
          <span className="text-xs font-extrabold uppercase tracking-wider text-scc-purple3">{chain?.entries[0]?.playerName}&apos;s chain</span>
          <p className="text-sm text-[#9b8fc0] mt-0.5">Step {entryIdx+1} of {chain?.entries.length}</p>
        </div>

        {entry&&(
          <div className="rounded-2xl border border-[#3d2d6b] bg-[#1e1340] overflow-hidden card-shadow">
            <div className="border-b border-[#3d2d6b] px-5 py-3 flex items-center justify-between">
              <span className="font-bold text-white">{entry.playerName}</span>
              <span className="text-xs rounded-full px-2.5 py-1 font-bold"
                style={{background:entry.type==="text"?"rgba(122,30,230,0.3)":"rgba(84,184,137,0.2)",color:entry.type==="text"?"#c29fff":"#54b889"}}>
                {entry.type==="text"?"✏️ Wrote":"🎨 Drew"}
              </span>
            </div>
            {entry.type==="text"
              ?<div className="p-8 text-center"><p className="text-2xl font-bold text-white leading-relaxed">&ldquo;{entry.content}&rdquo;</p></div>
              // eslint-disable-next-line @next/next/no-img-element
              :<img src={entry.content} alt="Drawing" className="w-full object-contain" style={{maxHeight:400}}/>
            }
          </div>
        )}

        <div className="mt-5 flex items-center justify-between">
          <button onClick={()=>setEntryIdx((i)=>Math.max(0,i-1))} disabled={entryIdx===0}
            className="flex items-center gap-1.5 rounded-xl border border-[#3d2d6b] bg-[#241a45] px-4 py-2.5 text-sm font-bold text-scc-purple3 hover:text-white disabled:opacity-30">
            <ChevronLeft size={16}/>Previous
          </button>
          <div className="flex gap-1.5">
            {chain?.entries.map((_,i)=>(
              <button key={i} onClick={()=>setEntryIdx(i)}
                className={`h-2 rounded-full transition-all ${i===entryIdx?"w-6 bg-scc-purple2":"w-2 bg-[#3d2d6b]"}`}/>
            ))}
          </div>
          <button onClick={()=>setEntryIdx((i)=>Math.min((chain?.entries.length??1)-1,i+1))}
            disabled={!chain||entryIdx>=chain.entries.length-1}
            className="flex items-center gap-1.5 rounded-xl border border-[#3d2d6b] bg-[#241a45] px-4 py-2.5 text-sm font-bold text-scc-purple3 hover:text-white disabled:opacity-30">
            Next<ChevronRight size={16}/>
          </button>
        </div>

        <div className="mt-10 flex justify-center">
          <button onClick={onPlayAgain} className="flex items-center gap-2 rounded-2xl bg-scc-purple px-8 py-4 text-lg font-extrabold text-white hover:bg-scc-purple2 card-shadow">
            Play again ✦
          </button>
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   MAIN
───────────────────────────────────────────── */

export default function Home() {
  const [localScreen, setLocalScreen] = useState<"home"|"connecting">("home");
  const [myPlayer, setMyPlayer] = useState<Player|undefined>();
  const [roomState, setRoomState] = useState<RoomState|null>(null);
  const [hasSubmitted, setHasSubmitted] = useState(false);
  const roomCodeRef = useRef<string>("");
  const channelRef = useRef<ReturnType<PusherClient["subscribe"]>|null>(null);

  const [initialRoomCode] = useState<string|undefined>(()=>{
    if (typeof window==="undefined") return undefined;
    const room=new URLSearchParams(window.location.search).get("room");
    return room?room.toUpperCase():undefined;
  });

  // Reset hasSubmitted when screen changes
  const prevScreen = useRef<Screen|null>(null);
  useEffect(()=>{
    if (!roomState) return;
    if (roomState.screen!==prevScreen.current) {
      prevScreen.current=roomState.screen;
      setHasSubmitted(false);
    }
  },[roomState?.screen]);

  /* ── connect to Pusher channel and join room ── */
  const connect = async (name: string, roomCode: string) => {
    setLocalScreen("connecting");
    roomCodeRef.current = roomCode;

    // Subscribe to the room channel
    const pusher = getPusher();
    const channel = pusher.subscribe(`room-${roomCode.toLowerCase()}`);
    channelRef.current = channel;

    channel.bind("state", (state: RoomState) => {
      setRoomState(state);
      setMyPlayer((prev) => {
        if (prev) return state.players.find((p)=>p.id===prev.id)??prev;
        return state.players.find((p)=>p.name===name);
      });
    });

    // POST join to API
    const res = await fetch("/api/game", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "join", roomCode, name }),
    });
    const data = await res.json();
    if (data.player) {
      setMyPlayer(data.player);
      setRoomState(data.state);
    }
  };

  /* ── API action helper ── */
  const action = (body: Record<string,unknown>) =>
    fetch("/api/game", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, roomCode: roomCodeRef.current }),
    });

  /* ── handlers ── */
  const handleCreateRoom = (name: string) => connect(name, generateRoomCode());
  const handleJoinRoom   = (name: string, code: string) => connect(name, code);

  const handleBack = () => {
    channelRef.current?.unbind_all();
    channelRef.current && getPusher().unsubscribe(`room-${roomCodeRef.current.toLowerCase()}`);
    channelRef.current = null;
    setRoomState(null); setMyPlayer(undefined); setLocalScreen("home");
  };

  const handleSetMode   = (mode: GameMode) => action({ type:"set_mode", mode });
  const handleStartGame = () => action({ type:"start_game" });
  const handlePassReady = () => action({ type:"pass_ready" });
  const handlePlayAgain = () => action({ type:"play_again" });

  const handleWriteSubmit = (text: string) => {
    action({ type:"submit_write", playerId:myPlayer?.id, text });
    setHasSubmitted(true);
  };
  const handleDrawSubmit = (dataUrl: string) => {
    action({ type:"submit_draw", playerId:myPlayer?.id, dataUrl });
    setHasSubmitted(true);
  };
  const handleDescribeSubmit = (text: string) => {
    action({ type:"submit_describe", playerId:myPlayer?.id, text });
    setHasSubmitted(true);
  };

  /* ── derived values ── */
  const currentPlayer = roomState?.players[roomState.currentPlayerIndex]??roomState?.players[0];
  const isMulti = roomState?.gameMode==="multi-device";
  const activePlayer = isMulti ? myPlayer : currentPlayer;

  const getPrompt = (playerId: string): string|undefined => {
    if (!roomState||roomState.round===0) return undefined;
    const n=roomState.players.length;
    const pi=roomState.players.findIndex((p)=>p.id===playerId);
    const ci=((pi-roomState.round)%n+n)%n;
    const chain=roomState.chains[ci];
    if (!chain||!chain.entries.length) return undefined;
    return chain.entries[chain.entries.length-1].content;
  };

  const promptForActive = activePlayer ? getPrompt(activePlayer.id) : undefined;
  const submittedCount  = roomState
    ? roomState.chains.filter((c)=>c.entries.length>=roomState.round+1).length
    : 0;

  /* ── render ── */
  if (localScreen==="home"||!roomState) {
    return (
      <main className="min-h-screen bg-scc-bg">
        {localScreen==="connecting"
          ? <div className="flex min-h-screen items-center justify-center"><p className="text-scc-purple3 animate-pulse">Connecting…</p></div>
          : <HomeScreen onCreateRoom={handleCreateRoom} onJoinRoom={handleJoinRoom} initialCode={initialRoomCode}/>
        }
      </main>
    );
  }

  const screen=roomState.screen;

  return (
    <main className="min-h-screen bg-scc-bg">

      {screen==="lobby"&&(
        <LobbyScreen roomState={roomState} myPlayer={myPlayer}
          onSetMode={handleSetMode} onStartGame={handleStartGame} onBack={handleBack}/>
      )}

      {screen==="pass-device-write"&&currentPlayer&&(
        <PassDeviceScreen playerName={currentPlayer.name} onReady={handlePassReady}
          message="Time to write a funny prompt. Don't show anyone else!"/>
      )}

      {screen==="writing"&&activePlayer&&(
        hasSubmitted&&isMulti
          ? <WaitingScreen submittedCount={submittedCount} totalCount={roomState.players.length}/>
          : <WritingScreen player={activePlayer} round={roomState.round+1} totalRounds={roomState.totalRounds}
              promptForPlayer={undefined} isDescription={false} onSubmit={handleWriteSubmit}/>
      )}

      {screen==="pass-device-draw"&&currentPlayer&&(
        <PassDeviceScreen playerName={currentPlayer.name} onReady={handlePassReady}
          message="Time to draw! You'll see the prompt after you tap Ready."/>
      )}

      {screen==="drawing"&&activePlayer&&(
        hasSubmitted&&isMulti
          ? <WaitingScreen submittedCount={submittedCount} totalCount={roomState.players.length}/>
          : <div className="min-h-screen px-4 py-8">
              <div className="noise fixed inset-0 pointer-events-none opacity-60"/>
              <div className="relative z-10 mx-auto max-w-4xl">
                <div className="mb-5">
                  <span className="text-xs font-extrabold uppercase tracking-wider text-scc-purple3">Round {roomState.round+1} of {roomState.totalRounds} — Drawing</span>
                  <h2 className="display text-2xl font-bold text-white mt-0.5">{activePlayer.name}, draw this:</h2>
                </div>
                {promptForActive&&(
                  <div className="mb-5 rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-5 card-shadow text-center">
                    <p className="text-xs font-extrabold uppercase tracking-wider text-scc-purple3 mb-1">Your prompt</p>
                    <p className="text-xl font-bold text-white">&ldquo;{promptForActive}&rdquo;</p>
                  </div>
                )}
                <DrawingCanvas onExport={handleDrawSubmit} submitLabel="Submit drawing" timerSeconds={DRAW_TIME_SECONDS}/>
              </div>
            </div>
      )}

      {screen==="pass-device-describe"&&currentPlayer&&(
        <PassDeviceScreen playerName={currentPlayer.name} onReady={handlePassReady}
          message="You'll describe a drawing. Don't peek before you're ready!"/>
      )}

      {screen==="description"&&activePlayer&&(
        hasSubmitted&&isMulti
          ? <WaitingScreen submittedCount={submittedCount} totalCount={roomState.players.length}/>
          : <WritingScreen player={activePlayer} round={roomState.round+1} totalRounds={roomState.totalRounds}
              promptForPlayer={promptForActive} isDescription={true} onSubmit={handleDescribeSubmit}/>
      )}

      {screen==="results"&&(
        <ResultsScreen chains={roomState.chains} onPlayAgain={handlePlayAgain}/>
      )}

    </main>
  );
}
