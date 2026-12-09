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
   TYPES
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
  "#ffffff","#f25f5c","#ffb547","#fce94f","#54b889",
  "#4c8de8","#c29fff","#f28eb3","#a16207","#334155","#171030",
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
   PUSHER
───────────────────────────────────────────── */

let _pusher: PusherClient | null = null;
function getPusher() {
  if (!_pusher) {
    _pusher = new PusherClient(process.env.NEXT_PUBLIC_PUSHER_KEY!, {
      cluster: process.env.NEXT_PUBLIC_PUSHER_CLUSTER!,
    });
  }
  return _pusher;
}

/** Send an event to everyone in the room via the server relay */
async function relay(roomCode: string, event: string, data: unknown) {
  await fetch("/api/game", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ roomCode, event, data }),
  });
}

/* ─────────────────────────────────────────────
   TIMER HOOK
───────────────────────────────────────────── */

function useTimer(seconds: number, onDone: () => void, active: boolean) {
  const [remaining, setRemaining] = useState(seconds);
  const doneRef = useRef(false);
  useEffect(() => { setRemaining(seconds); doneRef.current = false; }, [seconds, active]);
  useEffect(() => {
    if (!active) return;
    if (remaining <= 0) { if (!doneRef.current) { doneRef.current = true; onDone(); } return; }
    const id = setTimeout(() => setRemaining((r) => r - 1), 1000);
    return () => clearTimeout(id);
  }, [remaining, active, onDone]);
  return remaining;
}

/* ─────────────────────────────────────────────
   FLOOD FILL
───────────────────────────────────────────── */

function floodFill(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement, sx: number, sy: number, hex: string) {
  const { width: W, height: H } = canvas;
  const img = ctx.getImageData(0, 0, W, H); const d = img.data;
  const tmp = document.createElement("canvas"); tmp.width = tmp.height = 1;
  const tc = tmp.getContext("2d")!; tc.fillStyle = hex; tc.fillRect(0,0,1,1);
  const fp = tc.getImageData(0,0,1,1).data;
  const fr=fp[0],fg=fp[1],fb=fp[2],fa=fp[3];
  const i0=(Math.round(sy)*W+Math.round(sx))*4;
  const tr=d[i0],tg=d[i0+1],tb=d[i0+2],ta=d[i0+3];
  if(tr===fr&&tg===fg&&tb===fb&&ta===fa) return;
  const T=30;
  const ok=(i:number)=>Math.abs(d[i]-tr)<=T&&Math.abs(d[i+1]-tg)<=T&&Math.abs(d[i+2]-tb)<=T&&Math.abs(d[i+3]-ta)<=T;
  const stack=[Math.round(sx),Math.round(sy)];
  while(stack.length){const y=stack.pop()!,x=stack.pop()!;
    if(x<0||x>=W||y<0||y>=H) continue; const i=(y*W+x)*4; if(!ok(i)) continue;
    d[i]=fr;d[i+1]=fg;d[i+2]=fb;d[i+3]=fa;
    stack.push(x+1,y,x-1,y,x,y+1,x,y-1);}
  ctx.putImageData(img,0,0);
}

/* ─────────────────────────────────────────────
   DRAWING CANVAS
───────────────────────────────────────────── */

type DrawTool="brush"|"eraser"|"fill"|"spray"|"line"|"rect"|"circle"|"picker";

function DrawingCanvas({onExport,submitLabel="Submit drawing",timerSeconds=DRAW_TIME_SECONDS}:{onExport:(d:string)=>void;submitLabel?:string;timerSeconds?:number}) {
  const canvasRef=useRef<HTMLCanvasElement>(null);
  const ctxRef=useRef<CanvasRenderingContext2D|null>(null);
  const drawing=useRef(false); const lp=useRef<{x:number;y:number}|null>(null);
  const ss=useRef<{x:number;y:number}|null>(null); const ssSnap=useRef<ImageData|null>(null);
  const hist=useRef<ImageData[]>([]); const redo=useRef<ImageData[]>([]);
  const spray=useRef<ReturnType<typeof setInterval>|null>(null);
  const [tool,setTool]=useState<DrawTool>("brush");
  const [color,setColor]=useState("#ffffff"); const [size,setSize]=useState(6);
  const [canUndo,setCanUndo]=useState(false); const [canRedo,setCanRedo]=useState(false);
  const [custom,setCustom]=useState("#ffffff");
  const done=useCallback(()=>{if(canvasRef.current)onExport(canvasRef.current.toDataURL("image/png"));},[onExport]);
  const tl=useTimer(timerSeconds,done,true);
  useLayoutEffect(()=>{const c=canvasRef.current;if(!c)return;const ctx=c.getContext("2d");if(!ctx)return;ctxRef.current=ctx;ctx.fillStyle="#1e1340";ctx.fillRect(0,0,c.width,c.height);ctx.lineJoin="round";ctx.lineCap="round";},[]);
  const gp=(e:React.PointerEvent<HTMLCanvasElement>)=>{const c=canvasRef.current!,r=c.getBoundingClientRect();return{x:(e.clientX-r.left)*(c.width/r.width),y:(e.clientY-r.top)*(c.height/r.height)};};
  const snap=()=>{const ctx=ctxRef.current,c=canvasRef.current;if(!ctx||!c)return;hist.current.push(ctx.getImageData(0,0,c.width,c.height));redo.current=[];setCanUndo(true);setCanRedo(false);};
  const handleDown=(e:React.PointerEvent<HTMLCanvasElement>)=>{
    e.currentTarget.setPointerCapture(e.pointerId);
    const ctx=ctxRef.current!,c=canvasRef.current!,pos=gp(e);
    if(tool==="picker"){const px=ctx.getImageData(Math.round(pos.x),Math.round(pos.y),1,1).data;const h=`#${px[0].toString(16).padStart(2,"0")}${px[1].toString(16).padStart(2,"0")}${px[2].toString(16).padStart(2,"0")}`;setColor(h);setCustom(h);setTool("brush");return;}
    if(tool==="fill"){snap();floodFill(ctx,c,pos.x,pos.y,color);return;}
    snap();drawing.current=true;lp.current=pos;
    if(tool==="line"||tool==="rect"||tool==="circle"){ss.current=pos;ssSnap.current=ctx.getImageData(0,0,c.width,c.height);return;}
    if(tool==="spray"){const go=()=>{const p=lp.current;if(!p)return;ctx.fillStyle=color;for(let i=0;i<20;i++){const a=Math.random()*6.28,r=Math.random()*size*3;ctx.beginPath();ctx.arc(p.x+r*Math.cos(a),p.y+r*Math.sin(a),1,0,6.28);ctx.fill();}};go();spray.current=setInterval(go,30);return;}
    ctx.beginPath();ctx.arc(pos.x,pos.y,(tool==="eraser"?size*3:size)/2,0,Math.PI*2);ctx.fillStyle=tool==="eraser"?"#1e1340":color;ctx.fill();
  };
  const handleMove=(e:React.PointerEvent<HTMLCanvasElement>)=>{
    if(!drawing.current||e.buttons!==1)return;
    const ctx=ctxRef.current!,pos=gp(e);
    if(tool==="spray"){lp.current=pos;return;}
    if(tool==="line"&&ss.current&&ssSnap.current){ctx.putImageData(ssSnap.current,0,0);ctx.beginPath();ctx.moveTo(ss.current.x,ss.current.y);ctx.lineTo(pos.x,pos.y);ctx.strokeStyle=color;ctx.lineWidth=size;ctx.stroke();return;}
    if(tool==="rect"&&ss.current&&ssSnap.current){ctx.putImageData(ssSnap.current,0,0);ctx.strokeStyle=color;ctx.lineWidth=size;ctx.strokeRect(Math.min(ss.current.x,pos.x),Math.min(ss.current.y,pos.y),Math.abs(pos.x-ss.current.x),Math.abs(pos.y-ss.current.y));return;}
    if(tool==="circle"&&ss.current&&ssSnap.current){ctx.putImageData(ssSnap.current,0,0);ctx.beginPath();ctx.ellipse((ss.current.x+pos.x)/2,(ss.current.y+pos.y)/2,Math.abs(pos.x-ss.current.x)/2,Math.abs(pos.y-ss.current.y)/2,0,0,Math.PI*2);ctx.strokeStyle=color;ctx.lineWidth=size;ctx.stroke();return;}
    ctx.beginPath();ctx.moveTo(lp.current!.x,lp.current!.y);ctx.lineTo(pos.x,pos.y);ctx.strokeStyle=tool==="eraser"?"#1e1340":color;ctx.lineWidth=tool==="eraser"?size*3:size;ctx.stroke();lp.current=pos;
  };
  const handleUp=()=>{drawing.current=false;lp.current=null;ss.current=null;ssSnap.current=null;if(spray.current){clearInterval(spray.current);spray.current=null;}};
  const handleUndo=()=>{const ctx=ctxRef.current,c=canvasRef.current;if(!ctx||!c||!hist.current.length)return;redo.current.push(ctx.getImageData(0,0,c.width,c.height));ctx.putImageData(hist.current.pop()!,0,0);setCanUndo(hist.current.length>0);setCanRedo(true);};
  const handleRedo=()=>{const ctx=ctxRef.current,c=canvasRef.current;if(!ctx||!c||!redo.current.length)return;hist.current.push(ctx.getImageData(0,0,c.width,c.height));ctx.putImageData(redo.current.pop()!,0,0);setCanRedo(redo.current.length>0);setCanUndo(true);};
  const handleClear=()=>{const ctx=ctxRef.current,c=canvasRef.current;if(!ctx||!c)return;snap();ctx.fillStyle="#1e1340";ctx.fillRect(0,0,c.width,c.height);};
  const pct=(tl/timerSeconds)*100; const tc=pct>50?"#54b889":pct>25?"#ffb547":"#f25f5c";
  const tb=(id:DrawTool,label:string,icon:React.ReactNode)=>(
    <button key={id} onClick={()=>setTool(id)} title={label} className={`flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-bold transition-colors ${tool===id?"bg-scc-purple text-white":"text-scc-purple3 hover:text-white"}`}>{icon}<span className="hidden sm:inline">{label}</span></button>
  );
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <div className="flex-1 overflow-hidden rounded-full bg-[#241a45] h-3"><div className="h-3 rounded-full transition-all duration-1000" style={{width:`${pct}%`,background:tc}}/></div>
        <span className="display text-lg font-bold tabular-nums w-10 text-right" style={{color:tc}}>{tl}</span>
      </div>
      <div className="relative overflow-hidden rounded-2xl border border-[#3d2d6b] play-grid">
        <canvas ref={canvasRef} width={800} height={500} className="w-full touch-none block"
          style={{cursor:tool==="eraser"?"cell":tool==="picker"?"copy":"crosshair"}}
          onPointerDown={handleDown} onPointerMove={handleMove} onPointerUp={handleUp} onPointerCancel={handleUp} onPointerLeave={handleUp}/>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1 rounded-xl border border-[#3d2d6b] bg-[#241a45] p-1 flex-wrap">
          {tb("brush","Brush",<Pencil size={14}/>)}{tb("eraser","Eraser",<Eraser size={14}/>)}
          {tb("fill","Fill",<span className="text-sm leading-none">🪣</span>)}{tb("spray","Spray",<Wind size={14}/>)}
          {tb("line","Line",<Minus size={14}/>)}{tb("rect","Rect",<Square size={14}/>)}
          {tb("circle","Circle",<Circle size={14}/>)}{tb("picker","Pick",<span className="text-sm leading-none">🔍</span>)}
        </div>
        <div className="flex items-center gap-1 rounded-xl border border-[#3d2d6b] bg-[#241a45] p-1">
          <button onClick={handleUndo} disabled={!canUndo} className="rounded-lg p-2 text-scc-purple3 hover:text-white disabled:opacity-30"><RotateCcw size={15}/></button>
          <button onClick={handleRedo} disabled={!canRedo} className="rounded-lg p-2 text-scc-purple3 hover:text-white disabled:opacity-30"><RotateCw size={15}/></button>
          <button onClick={handleClear} className="rounded-lg p-2 text-scc-purple3 hover:text-[#f25f5c]"><Trash2 size={15}/></button>
        </div>
        <button onClick={()=>{if(canvasRef.current)onExport(canvasRef.current.toDataURL("image/png"));}} className="ml-auto flex items-center gap-2 rounded-xl bg-scc-purple px-5 py-2.5 text-sm font-extrabold text-white hover:bg-scc-purple2">{submitLabel}<Check size={16}/></button>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-1.5 flex-wrap">
          {COLORS.map((c)=>(<button key={c} onClick={()=>{setColor(c);setCustom(c);if(tool==="eraser"||tool==="picker")setTool("brush");}} className={`h-7 w-7 rounded-full border-2 transition-transform ${color===c&&tool!=="eraser"?"border-white scale-110":"border-transparent"}`} style={{background:c}}/>))}
          <label className={`relative h-7 w-7 rounded-full border-2 cursor-pointer overflow-hidden ${!COLORS.includes(color)&&tool!=="eraser"?"border-white scale-110":"border-transparent"}`} style={{background:"conic-gradient(red,yellow,lime,cyan,blue,magenta,red)"}}>
            <input type="color" value={custom} onChange={(e)=>{setCustom(e.target.value);setColor(e.target.value);if(tool==="eraser"||tool==="picker")setTool("brush");}} className="absolute inset-0 opacity-0 w-full h-full cursor-pointer"/>
          </label>
        </div>
        <div className="flex items-center gap-2 rounded-xl border border-[#3d2d6b] bg-[#241a45] px-3 py-2">
          <span className="text-xs font-bold text-scc-purple3">{size}px</span>
          <input type="range" min={2} max={32} value={size} onChange={(e)=>setSize(Number(e.target.value))} className="w-20 accent-scc-purple2"/>
        </div>
        {tool!=="eraser"&&tool!=="picker"&&<div className="h-7 w-7 rounded-full border-2 border-white" style={{background:color}}/>}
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
        <Image src="/scc/byto-sleeping.png" alt="Byto" width={120} height={120} className="mx-auto mb-6"/>
        <h2 className="display text-3xl font-bold text-white mb-2">Pass the device!</h2>
        <p className="text-scc-purple3 font-bold text-lg mb-1">👉 {playerName}&apos;s turn</p>
        <p className="text-[#9b8fc0] text-sm mb-8">{message}</p>
        <button onClick={onReady} className="rounded-2xl bg-scc-purple px-8 py-4 text-lg font-extrabold text-white hover:bg-scc-purple2 card-shadow">I&apos;m ready ✦</button>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   WAITING SCREEN
───────────────────────────────────────────── */

function WaitingScreen({submitted,total}:{submitted:number;total:number}) {
  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="text-center max-w-sm">
        <Image src="/scc/byto-laptop.png" alt="Byto" width={120} height={120} className="mx-auto mb-6"/>
        <h2 className="display text-3xl font-bold text-white mb-2">Submitted! ✓</h2>
        <p className="text-[#9b8fc0] mb-6">Waiting for the others…</p>
        <div className="flex items-center justify-center gap-2">
          {Array.from({length:total}).map((_,i)=>(<div key={i} className={`h-3 w-3 rounded-full transition-colors ${i<submitted?"bg-[#54b889]":"bg-[#3d2d6b]"}`}/>))}
        </div>
        <p className="mt-3 text-sm text-scc-purple3">{submitted} / {total} ready</p>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   HOME SCREEN
───────────────────────────────────────────── */

function HomeScreen({onCreateRoom,onJoinRoom,initialCode}:{onCreateRoom:(n:string)=>void;onJoinRoom:(n:string,c:string)=>void;initialCode?:string}) {
  const [tab,setTab]=useState<"create"|"join">(initialCode?"join":"create");
  const [name,setName]=useState(""); const [code,setCode]=useState(initialCode??"");
  const [nameErr,setNameErr]=useState(""); const [codeErr,setCodeErr]=useState("");
  const create=()=>{if(!name.trim()){setNameErr("Enter your nickname first.");return;}setNameErr("");onCreateRoom(name.trim());};
  const join=()=>{if(!name.trim()){setNameErr("Enter your nickname first.");return;}if(!code.trim()){setCodeErr("Enter a room code first.");return;}setNameErr("");setCodeErr("");onJoinRoom(name.trim(),code.trim().toUpperCase());};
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
          <button onClick={()=>setTab("create")} className={`flex-1 rounded-lg py-2.5 text-sm font-bold transition-colors ${tab==="create"?"bg-scc-purple text-white":"text-[#9b8fc0] hover:text-white"}`}><Crown size={14} className="mr-1.5 inline"/>Create room</button>
          <button onClick={()=>setTab("join")} className={`flex-1 rounded-lg py-2.5 text-sm font-bold transition-colors ${tab==="join"?"bg-scc-purple text-white":"text-[#9b8fc0] hover:text-white"}`}><Users size={14} className="mr-1.5 inline"/>Join room</button>
        </div>
        <div className="mb-5 flex justify-center"><Image src={tab==="create"?"/scc/byto-thinking.png":"/scc/byto-sign.png"} alt="Byto" width={90} height={90} className="drop-shadow-lg"/></div>
        <label className="block text-xs font-extrabold uppercase tracking-wider text-[#6b5e8e] mb-1.5">Your nickname</label>
        <input value={name} onChange={(e)=>{setName(e.target.value);setNameErr("");}} onKeyDown={(e)=>{if(e.key==="Enter")tab==="create"?create():join();}} maxLength={18} placeholder="Enter a nickname…" className="w-full rounded-xl border border-[#3d2d6b] bg-[#241a45] px-4 py-3 text-white outline-none placeholder:text-[#6b5e8e] focus:border-scc-purple2 transition-colors"/>
        {nameErr&&<p className="mt-1 text-xs text-[#f25f5c]">{nameErr}</p>}
        {tab==="join"&&(<div className="mt-4"><label className="block text-xs font-extrabold uppercase tracking-wider text-[#6b5e8e] mb-1.5">Room code</label><input value={code} onChange={(e)=>{setCode(e.target.value.toUpperCase().slice(0,12));setCodeErr("");}} onKeyDown={(e)=>{if(e.key==="Enter")join();}} placeholder="SCC-XXXX" className="w-full rounded-xl border border-[#3d2d6b] bg-[#241a45] px-4 py-3 text-center font-mono text-xl font-bold tracking-[.2em] text-white outline-none focus:border-scc-purple2 transition-colors"/>{codeErr&&<p className="mt-1 text-xs text-[#f25f5c]">{codeErr}</p>}</div>)}
        <button onClick={tab==="create"?create:join} className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl bg-scc-purple px-5 py-4 font-extrabold text-white hover:bg-scc-purple2">{tab==="create"?"Create room":"Join room"}<ArrowRight size={18}/></button>
        <div className="mt-5 rounded-xl border border-[#3d2d6b] bg-[#241a45] p-4 text-xs leading-5 text-[#9b8fc0]">
          <p className="font-bold text-scc-purple3 mb-1">How to play</p>
          <ol className="list-decimal list-inside space-y-0.5"><li>Host creates a room, everyone joins via QR or room code.</li><li>Write a funny prompt. Draw it. Describe what you see.</li><li>Reveal the chaos at the end. 🎉</li></ol>
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   LOBBY SCREEN
───────────────────────────────────────────── */

function LobbyScreen({roomState,myPlayer,isHost,onSetMode,onStartGame,onBack}:{roomState:RoomState;myPlayer:Player|undefined;isHost:boolean;onSetMode:(m:GameMode)=>void;onStartGame:()=>void;onBack:()=>void}) {
  const [copied,setCopied]=useState(false); const [joinUrl,setJoinUrl]=useState("");
  useEffect(()=>{const b=`${window.location.origin}${window.location.pathname}`;setJoinUrl(`${b}?room=${encodeURIComponent(roomState.roomCode)}`);},[roomState.roomCode]);
  const canStart=roomState.players.length>=MIN_PLAYERS;
  const handleCopy=async()=>{try{await navigator.clipboard.writeText(roomState.roomCode);setCopied(true);setTimeout(()=>setCopied(false),2000);}catch{}};
  return (
    <div className="min-h-screen px-4 py-10">
      <div className="noise fixed inset-0 pointer-events-none opacity-60"/>
      <div className="relative z-10 mx-auto max-w-lg">
        <div className="mb-6 flex items-center gap-3">
          <button onClick={onBack} className="rounded-xl border border-[#3d2d6b] bg-[#241a45] p-2 text-scc-purple3 hover:text-white"><ArrowLeft size={18}/></button>
          <div><h1 className="display text-2xl font-bold text-white">Waiting room</h1><p className="text-xs text-[#9b8fc0]">{roomState.players.length} player{roomState.players.length!==1?"s":""} connected</p></div>
        </div>

        {isHost&&(
          <div className="mb-5 rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-5 card-shadow">
            <p className="text-xs font-extrabold uppercase tracking-wider text-[#6b5e8e] mb-3">Game mode</p>
            <div className="grid grid-cols-2 gap-3">
              {(["same-device","multi-device"] as GameMode[]).map((m)=>(
                <button key={m} onClick={()=>onSetMode(m)} className={`flex flex-col items-center gap-2 rounded-xl border p-4 text-center transition-colors ${roomState.gameMode===m?"border-scc-purple bg-scc-purple/20 text-white":"border-[#3d2d6b] bg-[#241a45] text-scc-purple3 hover:text-white"}`}>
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
            <button onClick={handleCopy} className="flex items-center gap-1.5 rounded-lg bg-scc-purple px-3 py-2 text-xs font-bold text-white hover:bg-scc-purple2">{copied?<Check size={13}/>:<Copy size={13}/>}{copied?"Copied!":"Copy"}</button>
          </div>
          {joinUrl&&(<div className="mt-4 flex flex-col items-center gap-3"><div className="rounded-xl bg-white p-3"><QRCodeSVG value={joinUrl} size={160}/></div><p className="text-xs text-[#9b8fc0] text-center">Scan to join — room code is pre-filled.</p></div>)}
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
          <p className="mt-3 text-xs text-[#9b8fc0]">{roomState.gameMode==="multi-device"?"Each player joins on their own device.":"In same-device mode pass the device during play."}</p>
        </div>

        {isHost?(
          <button onClick={onStartGame} disabled={!canStart} className="w-full rounded-2xl bg-scc-purple px-5 py-4 text-lg font-extrabold text-white hover:bg-scc-purple2 disabled:opacity-40 card-shadow">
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

function WritingScreen({player,round,totalRounds,prompt,isDescription,onSubmit}:{player:Player;round:number;totalRounds:number;prompt?:string;isDescription:boolean;onSubmit:(t:string)=>void}) {
  const [text,setText]=useState(""); const MAX=120;
  const done=useCallback(()=>onSubmit(text.trim()||"(no answer)"),[text,onSubmit]);
  const tl=useTimer(WRITE_TIME_SECONDS,done,true);
  const pct=(tl/WRITE_TIME_SECONDS)*100; const tc=pct>50?"#54b889":pct>25?"#ffb547":"#f25f5c";
  return (
    <div className="flex min-h-screen flex-col items-center justify-center px-4 py-10">
      <div className="noise fixed inset-0 pointer-events-none opacity-60"/>
      <div className="relative z-10 w-full max-w-lg">
        <div className="mb-5 flex items-center justify-between">
          <div><span className="text-xs font-extrabold uppercase tracking-wider text-scc-purple3">Round {round} of {totalRounds}</span><h2 className="display text-2xl font-bold text-white mt-0.5">{isDescription?"What do you see?":"Write a prompt"}</h2></div>
          <div className="text-right"><p className="text-xs text-[#9b8fc0]">Player</p><p className="font-bold text-white">{player.name}</p></div>
        </div>
        {isDescription&&prompt&&(<div className="mb-5 overflow-hidden rounded-2xl border border-[#3d2d6b] bg-[#1e1340] card-shadow">{/* eslint-disable-next-line @next/next/no-img-element */}<img src={prompt} alt="Drawing" className="w-full object-contain" style={{maxHeight:320}}/></div>)}
        {!isDescription&&prompt&&(<div className="mb-5 rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-5 card-shadow text-center"><p className="text-xs font-extrabold uppercase tracking-wider text-scc-purple3 mb-2">Your prompt</p><p className="text-xl font-bold text-white">&ldquo;{prompt}&rdquo;</p></div>)}
        <div className="rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-6 card-shadow">
          <div className="flex items-center gap-3 mb-4"><div className="flex-1 overflow-hidden rounded-full bg-[#241a45] h-2.5"><div className="h-2.5 rounded-full transition-all duration-1000" style={{width:`${pct}%`,background:tc}}/></div><span className="display text-sm font-bold tabular-nums w-7 text-right" style={{color:tc}}>{tl}</span></div>
          <textarea value={text} onChange={(e)=>setText(e.target.value.slice(0,MAX))} rows={3} autoFocus placeholder={isDescription?"Describe what you see…":"Write something funny to draw…"} className="w-full resize-none rounded-xl border border-[#3d2d6b] bg-[#241a45] px-4 py-3 text-white outline-none placeholder:text-[#6b5e8e] focus:border-scc-purple2 transition-colors"/>
          <div className="mt-1 flex justify-between text-xs text-[#6b5e8e]"><span>{isDescription?"Describe the drawing":"Be creative!"}</span><span style={{color:text.length>=MAX?"#f25f5c":undefined}}>{text.length} / {MAX}</span></div>
          <button onClick={()=>onSubmit(text.trim()||"(no answer)")} className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-scc-purple px-5 py-3.5 font-extrabold text-white hover:bg-scc-purple2">Submit<Check size={16}/></button>
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   RESULTS SCREEN
───────────────────────────────────────────── */

function ResultsScreen({chains,onPlayAgain}:{chains:Chain[];onPlayAgain:()=>void}) {
  const [ci,setCi]=useState(0); const [ei,setEi]=useState(0);
  const chain=chains[ci]; const entry=chain?.entries[ei];
  return (
    <div className="min-h-screen px-4 py-10">
      <div className="noise fixed inset-0 pointer-events-none opacity-60"/>
      <div className="relative z-10 mx-auto max-w-2xl">
        <div className="mb-6 text-center"><Image src="/scc/byto-stars.png" alt="Byto" width={80} height={80} className="mx-auto mb-3"/><h1 className="display text-4xl font-bold text-white mb-1">The Reveal! 🎉</h1><p className="text-[#9b8fc0] text-sm">See how each prompt transformed</p></div>
        <div className="mb-5 flex flex-wrap gap-2 justify-center">{chains.map((c,i)=>(<button key={c.id} onClick={()=>{setCi(i);setEi(0);}} className={`rounded-full px-4 py-1.5 text-sm font-bold transition-colors ${ci===i?"bg-scc-purple text-white":"border border-[#3d2d6b] bg-[#241a45] text-scc-purple3 hover:text-white"}`}>{c.entries[0]?.playerName??`Chain ${i+1}`}</button>))}</div>
        <div className="mb-4 text-center"><span className="text-xs font-extrabold uppercase tracking-wider text-scc-purple3">{chain?.entries[0]?.playerName}&apos;s chain</span><p className="text-sm text-[#9b8fc0] mt-0.5">Step {ei+1} of {chain?.entries.length}</p></div>
        {entry&&(<div className="rounded-2xl border border-[#3d2d6b] bg-[#1e1340] overflow-hidden card-shadow"><div className="border-b border-[#3d2d6b] px-5 py-3 flex items-center justify-between"><span className="font-bold text-white">{entry.playerName}</span><span className="text-xs rounded-full px-2.5 py-1 font-bold" style={{background:entry.type==="text"?"rgba(122,30,230,0.3)":"rgba(84,184,137,0.2)",color:entry.type==="text"?"#c29fff":"#54b889"}}>{entry.type==="text"?"✏️ Wrote":"🎨 Drew"}</span></div>{entry.type==="text"?<div className="p-8 text-center"><p className="text-2xl font-bold text-white leading-relaxed">&ldquo;{entry.content}&rdquo;</p></div>:<img src={entry.content} alt="Drawing" className="w-full object-contain" style={{maxHeight:400}}/>}</div>)}
        <div className="mt-5 flex items-center justify-between">
          <button onClick={()=>setEi((i)=>Math.max(0,i-1))} disabled={ei===0} className="flex items-center gap-1.5 rounded-xl border border-[#3d2d6b] bg-[#241a45] px-4 py-2.5 text-sm font-bold text-scc-purple3 hover:text-white disabled:opacity-30"><ChevronLeft size={16}/>Previous</button>
          <div className="flex gap-1.5">{chain?.entries.map((_,i)=>(<button key={i} onClick={()=>setEi(i)} className={`h-2 rounded-full transition-all ${i===ei?"w-6 bg-scc-purple2":"w-2 bg-[#3d2d6b]"}`}/>))}</div>
          <button onClick={()=>setEi((i)=>Math.min((chain?.entries.length??1)-1,i+1))} disabled={!chain||ei>=chain.entries.length-1} className="flex items-center gap-1.5 rounded-xl border border-[#3d2d6b] bg-[#241a45] px-4 py-2.5 text-sm font-bold text-scc-purple3 hover:text-white disabled:opacity-30">Next<ChevronRight size={16}/></button>
        </div>
        <div className="mt-10 flex justify-center"><button onClick={onPlayAgain} className="flex items-center gap-2 rounded-2xl bg-scc-purple px-8 py-4 text-lg font-extrabold text-white hover:bg-scc-purple2 card-shadow">Play again ✦</button></div>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────
   MAIN
   Architecture:
   - Host's browser owns the full RoomState
   - On every change, host broadcasts full state via Pusher
   - Other clients just receive and render that state
   - Client actions are sent as Pusher events; host processes them
───────────────────────────────────────────── */

export default function Home() {
  const [localScreen, setLocalScreen] = useState<"home"|"connecting">("home");
  const [myPlayer, setMyPlayer] = useState<Player|undefined>();
  const [roomState, setRoomState] = useState<RoomState|null>(null);
  const [hasSubmitted, setHasSubmitted] = useState(false);

  // Host holds the authoritative state in a ref so event handlers always see current value
  const hostStateRef = useRef<RoomState|null>(null);
  const isHostRef = useRef(false);
  const roomCodeRef = useRef("");
  const channelRef = useRef<ReturnType<PusherClient["subscribe"]>|null>(null);

  const [initialRoomCode] = useState<string|undefined>(()=>{
    if (typeof window==="undefined") return undefined;
    const r=new URLSearchParams(window.location.search).get("room");
    return r?r.toUpperCase():undefined;
  });

  // Reset hasSubmitted when screen changes
  const prevScreen = useRef<Screen|null>(null);
  useEffect(()=>{
    if (!roomState) return;
    if (roomState.screen!==prevScreen.current) { prevScreen.current=roomState.screen; setHasSubmitted(false); }
  },[roomState?.screen]);

  /* ── HOST: broadcast current state to all clients ── */
  const broadcastState = useCallback(async (state: RoomState) => {
    hostStateRef.current = state;
    setRoomState(state);
    await relay(state.roomCode, "state", state);
  }, []);

  /* ── HOST: process a game action and broadcast result ── */
  const processAction = useCallback((msg: {type:string; [k:string]: unknown}) => {
    if (!isHostRef.current || !hostStateRef.current) return;
    const g = { ...hostStateRef.current, players:[...hostStateRef.current.players], chains:[...hostStateRef.current.chains] };

    switch (msg.type) {
      case "join_request": {
        const name = msg.name as string;
        if (g.players.some((p)=>p.name.toLowerCase()===name.toLowerCase())) {
          // Name taken — still send state so they can sync
          broadcastState(g); return;
        }
        if (g.players.length >= MAX_PLAYERS) return;
        const player: Player = { id: generateId(), name, isHost: false };
        g.players = [...g.players, player];
        broadcastState(g);
        // Also send the new player their own ID
        relay(g.roomCode, `player_id_${name.toLowerCase().replace(/\s/g,"_")}`, { player });
        return;
      }
      case "set_mode": {
        g.gameMode = msg.mode as GameMode;
        broadcastState(g); return;
      }
      case "start_game": {
        if (g.players.length < 2) return;
        const n=g.players.length;
        g.chains=g.players.map((p)=>({id:p.id,entries:[]}));
        g.totalRounds=n; g.round=0; g.currentPlayerIndex=0;
        g.screen=g.gameMode==="multi-device"?"writing":"pass-device-write";
        broadcastState(g); return;
      }
      case "pass_ready": {
        if (g.screen==="pass-device-write") g.screen="writing";
        else if (g.screen==="pass-device-draw") g.screen="drawing";
        else if (g.screen==="pass-device-describe") g.screen="description";
        broadcastState(g); return;
      }
      case "submit_write":
      case "submit_draw":
      case "submit_describe": {
        const entryType: "text"|"drawing" = msg.type==="submit_draw"?"drawing":"text";
        const content = (msg.text ?? msg.dataUrl) as string;
        const playerId = msg.playerId as string;
        applySubmission(g, entryType, content, playerId, msg.type==="submit_write"?"write":msg.type==="submit_draw"?"draw":"describe");
        broadcastState(g); return;
      }
      case "play_again": {
        g.screen="lobby"; g.chains=[]; g.round=0; g.currentPlayerIndex=0; g.totalRounds=0;
        broadcastState(g); return;
      }
    }
  }, [broadcastState]);

  /* ── subscribe to Pusher channel ── */
  const subscribe = useCallback((roomCode: string, onState: (s:RoomState)=>void, onAction: (m:{type:string;[k:string]:unknown})=>void) => {
    const pusher = getPusher();
    const channel = pusher.subscribe(`room-${roomCode.toLowerCase()}`);
    channelRef.current = channel;
    channel.bind("state", (state: RoomState) => onState(state));
    channel.bind("action", (msg: {type:string;[k:string]:unknown}) => onAction(msg));
  }, []);

  /* ── CREATE ROOM (become host) ── */
  const handleCreateRoom = async (name: string) => {
    setLocalScreen("connecting");
    const roomCode = generateRoomCode();
    roomCodeRef.current = roomCode;
    isHostRef.current = true;

    const me: Player = { id: generateId(), name, isHost: true };
    setMyPlayer(me);

    const initialState: RoomState = {
      screen: "lobby", players: [me], roomCode,
      gameMode: "same-device", totalRounds: 0, round: 0, currentPlayerIndex: 0, chains: [],
    };

    // Subscribe: when we (the host) receive actions from others, process them
    subscribe(roomCode,
      (state) => { if (!isHostRef.current) setRoomState(state); }, // non-hosts update from state events
      (msg) => processAction(msg)
    );

    // Also listen for join_request specifically (clients send this via "action" event)
    await broadcastState(initialState);
  };

  /* ── JOIN ROOM (become guest) ── */
  const handleJoinRoom = async (name: string, roomCode: string) => {
    setLocalScreen("connecting");
    roomCodeRef.current = roomCode;
    isHostRef.current = false;

    // Listen for my player ID assignment and state updates
    const pusher = getPusher();
    const channel = pusher.subscribe(`room-${roomCode.toLowerCase()}`);
    channelRef.current = channel;

    channel.bind("state", (state: RoomState) => {
      setRoomState(state);
      // Find myself by name once players list is populated
      setMyPlayer((prev) => {
        if (prev) return state.players.find((p)=>p.id===prev.id) ?? prev;
        return state.players.find((p)=>p.name.toLowerCase()===name.toLowerCase());
      });
    });

    // Send join request as an "action" event so the host processes it
    await relay(roomCode, "action", { type: "join_request", name });
  };

  /* ── SEND ACTION (guests send to host via Pusher) ── */
  const sendAction = useCallback((msg: Record<string,unknown>) => {
    if (isHostRef.current) {
      processAction(msg as {type:string;[k:string]:unknown});
    } else {
      relay(roomCodeRef.current, "action", msg);
    }
  }, [processAction]);

  /* ── BACK ── */
  const handleBack = () => {
    channelRef.current?.unbind_all();
    channelRef.current && getPusher().unsubscribe(`room-${roomCodeRef.current.toLowerCase()}`);
    channelRef.current = null;
    hostStateRef.current = null; isHostRef.current = false;
    setRoomState(null); setMyPlayer(undefined); setLocalScreen("home");
  };

  /* ── HANDLERS ── */
  const handleSetMode   = (mode: GameMode) => sendAction({ type:"set_mode", mode });
  const handleStartGame = () => sendAction({ type:"start_game" });
  const handlePassReady = () => sendAction({ type:"pass_ready" });
  const handlePlayAgain = () => sendAction({ type:"play_again" });

  const handleWriteSubmit = (text: string) => {
    sendAction({ type:"submit_write", playerId:myPlayer?.id, text });
    setHasSubmitted(true);
  };
  const handleDrawSubmit = (dataUrl: string) => {
    sendAction({ type:"submit_draw", playerId:myPlayer?.id, dataUrl });
    setHasSubmitted(true);
  };
  const handleDescribeSubmit = (text: string) => {
    sendAction({ type:"submit_describe", playerId:myPlayer?.id, text });
    setHasSubmitted(true);
  };

  /* ── DERIVED ── */
  const isMulti = roomState?.gameMode==="multi-device";
  const isHost = isHostRef.current;
  const currentPlayer = roomState?.players[roomState.currentPlayerIndex]??roomState?.players[0];
  const activePlayer = isMulti ? myPlayer : currentPlayer;

  const getPrompt = (playerId: string): string|undefined => {
    if (!roomState||roomState.round===0) return undefined;
    const n=roomState.players.length;
    const pi=roomState.players.findIndex((p)=>p.id===playerId);
    const ci=((pi-roomState.round)%n+n)%n;
    const chain=roomState.chains[ci];
    return chain?.entries.length ? chain.entries[chain.entries.length-1].content : undefined;
  };

  const promptForActive = activePlayer ? getPrompt(activePlayer.id) : undefined;
  const submittedCount  = roomState ? roomState.chains.filter((c)=>c.entries.length>=roomState.round+1).length : 0;

  /* ── RENDER ── */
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

  const screen = roomState.screen;

  return (
    <main className="min-h-screen bg-scc-bg">
      {screen==="lobby"&&<LobbyScreen roomState={roomState} myPlayer={myPlayer} isHost={isHost} onSetMode={handleSetMode} onStartGame={handleStartGame} onBack={handleBack}/>}

      {screen==="pass-device-write"&&currentPlayer&&<PassDeviceScreen playerName={currentPlayer.name} onReady={handlePassReady} message="Time to write a funny prompt. Don't show anyone else!"/>}

      {screen==="writing"&&activePlayer&&(hasSubmitted&&isMulti
        ?<WaitingScreen submitted={submittedCount} total={roomState.players.length}/>
        :<WritingScreen player={activePlayer} round={roomState.round+1} totalRounds={roomState.totalRounds} prompt={undefined} isDescription={false} onSubmit={handleWriteSubmit}/>
      )}

      {screen==="pass-device-draw"&&currentPlayer&&<PassDeviceScreen playerName={currentPlayer.name} onReady={handlePassReady} message="Time to draw! You'll see the prompt after you tap Ready."/>}

      {screen==="drawing"&&activePlayer&&(hasSubmitted&&isMulti
        ?<WaitingScreen submitted={submittedCount} total={roomState.players.length}/>
        :<div className="min-h-screen px-4 py-8"><div className="noise fixed inset-0 pointer-events-none opacity-60"/><div className="relative z-10 mx-auto max-w-4xl">
          <div className="mb-5"><span className="text-xs font-extrabold uppercase tracking-wider text-scc-purple3">Round {roomState.round+1} of {roomState.totalRounds} — Drawing</span><h2 className="display text-2xl font-bold text-white mt-0.5">{activePlayer.name}, draw this:</h2></div>
          {promptForActive&&<div className="mb-5 rounded-2xl border border-[#3d2d6b] bg-[#1e1340] p-5 card-shadow text-center"><p className="text-xs font-extrabold uppercase tracking-wider text-scc-purple3 mb-1">Your prompt</p><p className="text-xl font-bold text-white">&ldquo;{promptForActive}&rdquo;</p></div>}
          <DrawingCanvas onExport={handleDrawSubmit} submitLabel="Submit drawing" timerSeconds={DRAW_TIME_SECONDS}/>
        </div></div>
      )}

      {screen==="pass-device-describe"&&currentPlayer&&<PassDeviceScreen playerName={currentPlayer.name} onReady={handlePassReady} message="You'll describe a drawing. Don't peek before you're ready!"/>}

      {screen==="description"&&activePlayer&&(hasSubmitted&&isMulti
        ?<WaitingScreen submitted={submittedCount} total={roomState.players.length}/>
        :<WritingScreen player={activePlayer} round={roomState.round+1} totalRounds={roomState.totalRounds} prompt={promptForActive} isDescription={true} onSubmit={handleDescribeSubmit}/>
      )}

      {screen==="results"&&<ResultsScreen chains={roomState.chains} onPlayAgain={handlePlayAgain}/>}
    </main>
  );
}

/* ─────────────────────────────────────────────
   SUBMISSION LOGIC (pure — no side effects)
───────────────────────────────────────────── */

function applySubmission(
  g: RoomState,
  entryType: "text"|"drawing",
  content: string,
  playerId: string,
  phase: "write"|"draw"|"describe"
) {
  const n=g.players.length; const isMulti=g.gameMode==="multi-device";
  let playerIndex: number;
  if (isMulti) {
    playerIndex=g.players.findIndex((p)=>p.id===playerId);
    if (playerIndex===-1) return;
  } else {
    playerIndex=g.currentPlayerIndex;
  }
  const player=g.players[playerIndex];
  const chainOwner=((playerIndex-g.round)%n+n)%n;

  // Guard double-submit in multi-device
  if (isMulti && g.chains[chainOwner].entries.length>g.round) return;

  g.chains=g.chains.map((c,i)=>i===chainOwner
    ?{...c,entries:[...c.entries,{playerId:player.id,playerName:player.name,type:entryType,content}]}
    :c);

  if (isMulti) {
    const allIn=g.chains.every((c)=>c.entries.length>=g.round+1);
    if (allIn) advancePhase(g,phase);
  } else {
    const next=playerIndex+1;
    if (next<n) {
      g.currentPlayerIndex=next;
      g.screen=phase==="write"?"pass-device-write":phase==="draw"?"pass-device-draw":"pass-device-describe";
    } else {
      advancePhase(g,phase);
    }
  }
}

function advancePhase(g: RoomState, phase: "write"|"draw"|"describe") {
  const next=g.round+1;
  if (next>=g.totalRounds) { g.screen="results"; return; }
  g.round=next; g.currentPlayerIndex=0;
  const m=g.gameMode==="multi-device";
  g.screen=phase==="write"?(m?"drawing":"pass-device-draw"):phase==="draw"?(m?"description":"pass-device-describe"):(m?"drawing":"pass-device-draw");
}
