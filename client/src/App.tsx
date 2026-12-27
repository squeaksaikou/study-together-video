import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, setFailureNoticeText, useSpaceViewer } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import {
  BookOpen,
  Check,
  CloudRain,
  Coffee,
  Copy,
  KeyRound,
  MessageCircle,
  Mic,
  MicOff,
  MonitorUp,
  Pause,
  PhoneOff,
  Play,
  Plus,
  RotateCcw,
  Send,
  Users,
  Video,
  VideoOff,
  X,
} from "lucide-react";
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import studyRoomBg from "./assets/study-room.webp";

const FIELDS = actionFields<typeof Actions>();

setFailureNoticeText(() => "うまくいかなかったみたい。もう一度ためしてみてね。");

type Participant = ApiResponse<typeof api, "sync">["participants"][number];
type TimerState = ApiResponse<typeof api, "sync">["timer"];
type ChatMessage = ApiResponse<typeof api, "sync">["messages"][number];

const ICE_SERVERS: RTCIceServer[] = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
];

function getStored(key: string): string {
  try {
    const saved = window.localStorage.getItem(key);
    if (saved && saved.length >= 16) return saved;
    const fresh = crypto.randomUUID() + crypto.randomUUID();
    window.localStorage.setItem(key, fresh);
    return fresh;
  } catch {
    return crypto.randomUUID() + crypto.randomUUID();
  }
}

function getMyId(): string {
  const key = "study-room-participant-id";
  try {
    const saved = window.localStorage.getItem(key);
    if (saved && saved.length >= 8) return saved;
    const fresh = crypto.randomUUID();
    window.localStorage.setItem(key, fresh);
    return fresh;
  } catch {
    return crypto.randomUUID();
  }
}

const AVATAR_COLORS = ["#ffb454", "#8fce9b", "#7ab8ff", "#ff9db1", "#c3a6ff", "#ffd166", "#6fe3d4"];
function avatarColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length] ?? "#ffb454";
}

function formatClock(totalSec: number): string {
  const s = Math.max(0, Math.ceil(totalSec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function chime() {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    [880, 1174.66, 1567.98].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      osc.type = "sine";
      gain.gain.setValueAtTime(0.0001, ctx.currentTime + i * 0.18);
      gain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + i * 0.18 + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + i * 0.18 + 0.9);
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + i * 0.18);
      osc.stop(ctx.currentTime + i * 0.18 + 1);
    });
  } catch {
    // Sound is a nicety; never break the room for it.
  }
}

type Peer = {
  pc: RTCPeerConnection;
  pendingIce: RTCIceCandidateInit[];
  makingOffer: boolean;
};

export function App() {
  const viewer = useSpaceViewer();
  const queryClient = useQueryClient();
  const [myId] = useState(getMyId);
  // Secret held only by this browser; proves this seat is ours to the server.
  const [mySecret] = useState(() => getStored("study-room-secret"));
  const [phase, setPhase] = useState<"lobby" | "room">("lobby");
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [nameError, setNameError] = useState("");
  const [roomCode, setRoomCode] = useState(() => {
    try {
      const saved = window.localStorage.getItem("study-room-code") ?? "";
      return /^\d{6}$/.test(saved) ? saved : "";
    } catch {
      return "";
    }
  });
  const [codeError, setCodeError] = useState("");
  const [codeNotice, setCodeNotice] = useState("");
  const [copied, setCopied] = useState(false);
  const [wantCam, setWantCam] = useState(true);
  const [wantMic, setWantMic] = useState(true);
  const [micOn, setMicOn] = useState(true);
  const [camOn, setCamOn] = useState(true);
  const [sharing, setSharing] = useState(false);
  const [mediaError, setMediaError] = useState("");
  const [joining, setJoining] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [rainOn, setRainOn] = useState(false);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream>>({});
  const [connStates, setConnStates] = useState<Record<string, string>>({});
  const [speaking, setSpeaking] = useState<Record<string, boolean>>({});

  const localStreamRef = useRef<MediaStream | null>(null);
  const screenTrackRef = useRef<MediaStreamTrack | null>(null);
  const peersRef = useRef(new Map<string, Peer>());
  const sinceSignalRef = useRef(0);
  const presenceRef = useRef({ name: "", goal: "", muted: false, camOn: true, sharing: false });
  presenceRef.current = { name: name.trim() || "ゲスト", goal: goal.trim(), muted: !micOn, camOn, sharing };

  // Prefill the name from the viewer's Muse identity / last visit.
  useEffect(() => {
    if (name) return;
    const saved = (() => {
      try {
        return window.localStorage.getItem("study-room-name") ?? "";
      } catch {
        return "";
      }
    })();
    const fromViewer = viewer?.you?.name ?? "";
    if (saved || fromViewer) setName(saved || fromViewer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer?.you?.name]);

  const codeReady = /^\d{6}$/.test(roomCode);

  const peek = useQuery({
    queryKey: ["room-peek", roomCode],
    queryFn: () => api.peekRoom({ roomCode }),
    enabled: phase === "lobby" && codeReady,
    refetchInterval: 4000,
  });

  const sync = useQuery({
    queryKey: ["room-sync", roomCode],
    queryFn: async () => {
      try {
        return await api.sync({ id: myId, secret: mySecret, roomCode, ...presenceRef.current });
      } catch (error) {
        // Seat expired while the tab slept: re-enter through the join path.
        if (error instanceof Error && error.message.includes("入り直して")) {
          return api.joinRoom({ id: myId, secret: mySecret, roomCode, ...presenceRef.current });
        }
        throw error;
      }
    },
    enabled: phase === "room" && codeReady,
    refetchInterval: 2000,
  });

  const participants: Participant[] = sync.data?.participants ?? [];
  const others = useMemo(() => participants.filter((p) => p.id !== myId), [participants, myId]);
  const timer: TimerState =
    sync.data?.timer ?? { mode: "focus", durationSec: 1500, endsAt: null, remainingSec: 1500, running: false, updatedBy: "" };
  const messages: ChatMessage[] = sync.data?.messages ?? [];

  const pushPresence = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["room-sync"] });
  }, [queryClient]);

  const copyCode = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(roomCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCodeNotice(`部屋番号は ${roomCode} だよ。そのまま友達に伝えてね。`);
    }
  }, [roomCode]);

  const createRoom = useMutation({
    mutationFn: () => api.createRoom({}),
    onSuccess: ({ roomCode: fresh }) => {
      setRoomCode(fresh);
      setCodeError("");
      setCodeNotice("部屋ができたよ！この番号を友達に教えて、一緒に入ろう。");
      try {
        window.localStorage.setItem("study-room-code", fresh);
      } catch {
        // Not fatal.
      }
    },
    onError: () => setCodeError("部屋を作れなかったみたい。もう一度ためしてみてね。"),
  });

  // ---- WebRTC mesh -------------------------------------------------------

  const sendSignal = useCallback(
    (toId: string, kind: "offer" | "answer" | "ice" | "please-offer", payload: string) => {
      void api.sendSignal({ fromId: myId, secret: mySecret, toId, kind, payload }).catch(() => {});
    },
    [myId, mySecret],
  );

  const makeOffer = useCallback(
    async (otherId: string) => {
      const peer = peersRef.current.get(otherId);
      if (!peer || peer.makingOffer) return;
      try {
        peer.makingOffer = true;
        await peer.pc.setLocalDescription(await peer.pc.createOffer());
        if (peer.pc.localDescription) {
          sendSignal(otherId, "offer", JSON.stringify(peer.pc.localDescription));
        }
      } catch {
        // A later presence change or please-offer will retry.
      } finally {
        peer.makingOffer = false;
      }
    },
    [sendSignal],
  );

  const ensurePeer = useCallback(
    (otherId: string): Peer => {
      const existing = peersRef.current.get(otherId);
      if (existing) return existing;
      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      const peer: Peer = { pc, pendingIce: [], makingOffer: false };
      peersRef.current.set(otherId, peer);

      const stream = localStreamRef.current;
      if (stream && stream.getTracks().length > 0) {
        for (const track of stream.getTracks()) pc.addTrack(track, stream);
      } else {
        pc.addTransceiver("audio", { direction: "recvonly" });
        pc.addTransceiver("video", { direction: "recvonly" });
      }
      if (screenTrackRef.current) {
        const sender = pc.getSenders().find((s) => s.track?.kind === "video");
        if (sender) void sender.replaceTrack(screenTrackRef.current);
        else pc.addTrack(screenTrackRef.current);
      }

      pc.onicecandidate = (event) => {
        if (event.candidate) sendSignal(otherId, "ice", JSON.stringify(event.candidate.toJSON()));
      };
      pc.ontrack = (event) => {
        const remote = event.streams[0] ?? new MediaStream([event.track]);
        setRemoteStreams((prev) => (prev[otherId] === remote ? prev : { ...prev, [otherId]: remote }));
      };
      pc.onconnectionstatechange = () => {
        setConnStates((prev) => ({ ...prev, [otherId]: pc.connectionState }));
        if (pc.connectionState === "failed" && myId < otherId) {
          try {
            pc.restartIce();
          } catch {
            void makeOffer(otherId);
          }
        }
      };
      pc.onnegotiationneeded = () => {
        if (myId < otherId) void makeOffer(otherId);
        else sendSignal(otherId, "please-offer", "");
      };
      return peer;
    },
    [makeOffer, myId, sendSignal],
  );

  const closePeer = useCallback((otherId: string) => {
    const peer = peersRef.current.get(otherId);
    if (peer) {
      peer.pc.onicecandidate = null;
      peer.pc.ontrack = null;
      peer.pc.close();
      peersRef.current.delete(otherId);
    }
    setRemoteStreams((prev) => {
      if (!(otherId in prev)) return prev;
      const next = { ...prev };
      delete next[otherId];
      return next;
    });
  }, []);

  // Keep peer connections in step with who is in the room.
  const otherIdsKey = others.map((p) => p.id).join(",");
  useEffect(() => {
    if (phase !== "room" || !sync.data) return;
    const ids = otherIdsKey ? otherIdsKey.split(",") : [];
    for (const id of ids) ensurePeer(id);
    for (const id of [...peersRef.current.keys()]) {
      if (!ids.includes(id)) closePeer(id);
    }
  }, [phase, sync.data, otherIdsKey, ensurePeer, closePeer]);

  // Poll signaling.
  useEffect(() => {
    if (phase !== "room") return;
    let stopped = false;
    let inFlight = false;
    const tick = async () => {
      if (inFlight || stopped) return;
      inFlight = true;
      try {
        const { signals } = await api.pollSignals({ id: myId, secret: mySecret, sinceId: sinceSignalRef.current });
        for (const sig of signals) {
          sinceSignalRef.current = Math.max(sinceSignalRef.current, sig.id);
          const peer = ensurePeer(sig.fromId);
          const pc = peer.pc;
          try {
            if (sig.kind === "offer") {
              const collision = peer.makingOffer || pc.signalingState !== "stable";
              // The smaller id is the impolite peer and keeps its own offer.
              if (collision && myId < sig.fromId) continue;
              await pc.setRemoteDescription(JSON.parse(sig.payload) as RTCSessionDescriptionInit);
              for (const cand of peer.pendingIce.splice(0)) {
                await pc.addIceCandidate(cand).catch(() => {});
              }
              await pc.setLocalDescription(await pc.createAnswer());
              if (pc.localDescription) sendSignal(sig.fromId, "answer", JSON.stringify(pc.localDescription));
            } else if (sig.kind === "answer") {
              if (pc.signalingState === "have-local-offer") {
                await pc.setRemoteDescription(JSON.parse(sig.payload) as RTCSessionDescriptionInit);
                for (const cand of peer.pendingIce.splice(0)) {
                  await pc.addIceCandidate(cand).catch(() => {});
                }
              }
            } else if (sig.kind === "ice") {
              const cand = JSON.parse(sig.payload) as RTCIceCandidateInit;
              if (pc.remoteDescription) await pc.addIceCandidate(cand).catch(() => {});
              else peer.pendingIce.push(cand);
            } else if (sig.kind === "please-offer") {
              if (myId < sig.fromId) void makeOffer(sig.fromId);
            }
          } catch {
            // One bad signal must not stop the rest.
          }
        }
      } catch {
        // Poll again next tick.
      } finally {
        inFlight = false;
      }
    };
    const interval = window.setInterval(() => void tick(), 700);
    void tick();
    return () => {
      stopped = true;
      window.clearInterval(interval);
    };
  }, [phase, myId, mySecret, ensurePeer, makeOffer, sendSignal]);

  // Speaking detection (lamp glow around whoever is talking).
  useEffect(() => {
    if (phase !== "room") return;
    let ctx: AudioContext | null = null;
    const analysers = new Map<string, { analyser: AnalyserNode; data: Uint8Array }>();
    const attach = (id: string, stream: MediaStream | null) => {
      if (!stream || stream.getAudioTracks().length === 0 || analysers.has(id)) return;
      try {
        ctx ??= new AudioContext();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        analysers.set(id, { analyser, data: new Uint8Array(analyser.frequencyBinCount) });
      } catch {
        // No analyser, no glow — fine.
      }
    };
    attach(myId, localStreamRef.current);
    for (const [id, stream] of Object.entries(remoteStreams)) attach(id, stream);
    const interval = window.setInterval(() => {
      const next: Record<string, boolean> = {};
      for (const [id, { analyser, data }] of analysers) {
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (const v of data) sum += (v - 128) * (v - 128);
        next[id] = Math.sqrt(sum / data.length) > 7;
      }
      setSpeaking((prev) => {
        const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
        for (const k of keys) if (!!prev[k] !== !!next[k]) return next;
        return prev;
      });
    }, 250);
    return () => {
      window.clearInterval(interval);
      void ctx?.close().catch(() => {});
    };
  }, [phase, myId, remoteStreams, localStream]);

  // ---- Media -------------------------------------------------------------

  const acquireMedia = useCallback(async (cam: boolean, mic: boolean): Promise<MediaStream | null> => {
    if (!cam && !mic) return null;
    const attempts: MediaStreamConstraints[] = [
      {
        video: cam ? { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" } : false,
        audio: mic ? { echoCancellation: true, noiseSuppression: true } : false,
      },
      { video: cam, audio: false },
      { video: false, audio: mic },
    ];
    for (const constraints of attempts) {
      if (!constraints.video && !constraints.audio) continue;
      try {
        return await navigator.mediaDevices.getUserMedia(constraints);
      } catch {
        // Try the next, smaller request.
      }
    }
    return null;
  }, []);

  const attachTracksToPeers = useCallback(
    (stream: MediaStream) => {
      for (const [otherId, peer] of peersRef.current) {
        for (const track of stream.getTracks()) {
          const sender = peer.pc.getSenders().find((s) => s.track?.kind === track.kind);
          if (sender) void sender.replaceTrack(track);
          else peer.pc.addTrack(track, stream);
        }
        if (myId < otherId) void makeOffer(otherId);
        else sendSignal(otherId, "please-offer", "");
      }
    },
    [makeOffer, myId, sendSignal],
  );

  const join = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setNameError("名前を入れてね（ニックネームでOK）");
      return;
    }
    if (!codeReady) {
      setCodeError("部屋番号は6桁の数字だよ。友達の番号を入れるか、新しい部屋を作ってね。");
      return;
    }
    setNameError("");
    setCodeError("");
    setJoining(true);
    try {
      window.localStorage.setItem("study-room-name", trimmed);
      window.localStorage.setItem("study-room-code", roomCode);
    } catch {
      // Private mode etc. — not fatal.
    }
    const stream = await acquireMedia(wantCam, wantMic);
    localStreamRef.current = stream;
    setLocalStream(stream);
    const hasCam = !!stream?.getVideoTracks().length;
    const hasMic = !!stream?.getAudioTracks().length;
    setCamOn(hasCam && wantCam);
    setMicOn(hasMic && wantMic);
    if (stream) {
      for (const t of stream.getVideoTracks()) t.enabled = wantCam;
      for (const t of stream.getAudioTracks()) t.enabled = wantMic;
    }
    setMediaError(
      (wantCam && !hasCam) || (wantMic && !hasMic)
        ? "カメラかマイクが使えなかったよ。許可を確認して、下のボタンからもう一度ためせるよ。"
        : "",
    );
    sinceSignalRef.current = 0;
    try {
      await api.joinRoom({
        id: myId,
        secret: mySecret,
        roomCode,
        name: trimmed,
        goal: goal.trim(),
        muted: !(hasMic && wantMic),
        camOn: hasCam && wantCam,
        sharing: false,
      });
      setPhase("room");
      pushPresence();
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.includes("部屋が見つからなかった")) {
        setCodeError(message);
        // Don't keep the camera/mic running for a room we never entered.
        stream?.getTracks().forEach((t) => t.stop());
        localStreamRef.current = null;
        setLocalStream(null);
      } else {
        setNameError("部屋に入れなかったみたい。もう一度ためしてみてね。");
      }
    } finally {
      setJoining(false);
    }
  };

  const leave = useCallback(() => {
    void api.leaveRoom({ id: myId, secret: mySecret }).catch(() => {});
    for (const id of [...peersRef.current.keys()]) closePeer(id);
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    screenTrackRef.current?.stop();
    screenTrackRef.current = null;
    localStreamRef.current = null;
    setLocalStream(null);
    setSharing(false);
    setPhase("lobby");
    void queryClient.invalidateQueries({ queryKey: ["room-peek"] });
  }, [closePeer, myId, mySecret, queryClient]);

  const toggleMic = async () => {
    const track = localStreamRef.current?.getAudioTracks()[0];
    if (track) {
      track.enabled = !track.enabled;
      setMicOn(track.enabled);
      presenceRef.current.muted = !track.enabled;
      pushPresence();
      return;
    }
    const stream = await acquireMedia(false, true);
    if (!stream) {
      setMediaError("マイクが使えなかったよ。ブラウザの許可を確認してみてね。");
      return;
    }
    const merged = new MediaStream([...(localStreamRef.current?.getTracks() ?? []), ...stream.getTracks()]);
    localStreamRef.current = merged;
    setLocalStream(merged);
    setMicOn(true);
    setMediaError("");
    attachTracksToPeers(stream);
    pushPresence();
  };

  const toggleCam = async () => {
    const track = localStreamRef.current?.getVideoTracks()[0];
    if (track && !sharing) {
      track.enabled = !track.enabled;
      setCamOn(track.enabled);
      presenceRef.current.camOn = track.enabled;
      pushPresence();
      return;
    }
    if (sharing) return;
    const stream = await acquireMedia(true, false);
    if (!stream) {
      setMediaError("カメラが使えなかったよ。ブラウザの許可を確認してみてね。");
      return;
    }
    const merged = new MediaStream([...(localStreamRef.current?.getTracks() ?? []), ...stream.getTracks()]);
    localStreamRef.current = merged;
    setLocalStream(merged);
    setCamOn(true);
    setMediaError("");
    attachTracksToPeers(stream);
    pushPresence();
  };

  const stopSharing = useCallback(() => {
    screenTrackRef.current?.stop();
    screenTrackRef.current = null;
    const camTrack = localStreamRef.current?.getVideoTracks()[0] ?? null;
    for (const peer of peersRef.current.values()) {
      const sender = peer.pc.getSenders().find((s) => s.track?.kind === "video" || s.track === null);
      if (sender) void sender.replaceTrack(camTrack);
    }
    setSharing(false);
    presenceRef.current.sharing = false;
    pushPresence();
  }, [pushPresence]);

  const toggleShare = async () => {
    if (sharing) {
      stopSharing();
      return;
    }
    try {
      const display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const track = display.getVideoTracks()[0];
      if (!track) return;
      screenTrackRef.current = track;
      track.onended = () => stopSharing();
      for (const [otherId, peer] of peersRef.current) {
        const sender = peer.pc.getSenders().find((s) => s.track?.kind === "video");
        if (sender) void sender.replaceTrack(track);
        else {
          peer.pc.addTrack(track, display);
          if (myId < otherId) void makeOffer(otherId);
          else sendSignal(otherId, "please-offer", "");
        }
      }
      setSharing(true);
      presenceRef.current.sharing = true;
      pushPresence();
    } catch {
      setMediaError("画面共有ができなかったよ。この端末では使えないかもしれない。");
    }
  };

  // Rain ambience, synthesized so nothing needs downloading.
  const rainRef = useRef<{ ctx: AudioContext; gain: GainNode } | null>(null);
  const toggleRain = () => {
    if (rainOn) {
      const rain = rainRef.current;
      if (rain) {
        rain.gain.gain.linearRampToValueAtTime(0.0001, rain.ctx.currentTime + 0.6);
        window.setTimeout(() => void rain.ctx.close().catch(() => {}), 700);
        rainRef.current = null;
      }
      setRainOn(false);
      return;
    }
    try {
      const ctx = new AudioContext();
      const seconds = 4;
      const buffer = ctx.createBuffer(1, ctx.sampleRate * seconds, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      let last = 0;
      for (let i = 0; i < data.length; i++) {
        const white = Math.random() * 2 - 1;
        last = (last + 0.02 * white) / 1.02;
        data[i] = last * 3.2;
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      const filter = ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.value = 900;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, ctx.currentTime);
      gain.gain.linearRampToValueAtTime(0.16, ctx.currentTime + 1.2);
      source.connect(filter).connect(gain).connect(ctx.destination);
      source.start();
      rainRef.current = { ctx, gain };
      setRainOn(true);
    } catch {
      setMediaError("環境音が再生できなかったよ。");
    }
  };

  // ---- Timer -------------------------------------------------------------

  const [nowMs, setNowMs] = useState(Date.now());
  useEffect(() => {
    if (phase !== "room") return;
    const interval = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(interval);
  }, [phase]);

  const remainingSec =
    timer.running && timer.endsAt
      ? Math.min(timer.durationSec, Math.max(0, (timer.endsAt - nowMs) / 1000))
      : timer.remainingSec;

  const timerMutation = useMutation({
    mutationFn: (args: { command: "start" | "pause" | "resume" | "reset" | "finish"; mode: "focus" | "break"; durationSec: number }) =>
      api.controlTimer({ ...args, id: myId, secret: mySecret, roomCode, byName: name.trim() }),
    onSuccess: pushPresence,
    onError: () => {},
  });

  const finishedForRef = useRef<number | null>(null);
  useEffect(() => {
    if (phase !== "room") return;
    if (timer.running && timer.endsAt && remainingSec <= 0 && finishedForRef.current !== timer.endsAt) {
      finishedForRef.current = timer.endsAt;
      chime();
      timerMutation.mutate({ command: "finish", mode: timer.mode, durationSec: timer.durationSec });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, timer.running, timer.endsAt, remainingSec]);

  // ---- Chat --------------------------------------------------------------

  const [draft, setDraft] = useState("");
  const sendMessage = useMutation({
    mutationFn: (text: string) => api.sendMessage({ participantId: myId, secret: mySecret, name: name.trim() || "ゲスト", text }),
    onSuccess: () => {
      setDraft("");
      pushPresence();
    },
    onError: () => {},
  });
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const lastMessageId = messages[messages.length - 1]?.id ?? 0;
  useEffect(() => {
    const el = chatScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastMessageId, chatOpen]);

  const submitChat = (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (text) sendMessage.mutate(text);
  };

  // ---- Render ------------------------------------------------------------

  if (phase === "lobby") {
    const insideCount = peek.data?.count ?? 0;
    return (
      <div className="relative min-h-dvh overflow-hidden bg-[var(--bg)] text-[var(--text)]">
        <img src={studyRoomBg} alt="" className="absolute inset-0 h-full w-full object-cover" />
        <div className="absolute inset-0 bg-gradient-to-t from-[#10162e] via-[#10162e66] to-transparent" />
        <SafeAreaTopScrim backgroundColor="transparent" />
        <main className="relative mx-auto flex min-h-dvh w-full max-w-xl flex-col justify-end px-4 pb-safe-offset-6 pt-16">
          <div className="float-in">
            <p className="text-sm font-bold text-[var(--accent)]">夕暮れ自習室</p>
            <h1 className="mt-1 text-3xl font-extrabold leading-tight">
              友達と、同じ部屋で
              <br />
              いっしょに勉強しよう
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-[#e8e2d2]">
              顔を見ながら集中して、休憩ではおしゃべり。部屋を作って番号を友達に教えるか、友達の番号を入れて同じ部屋に入ってね。
            </p>

            <div className="mt-4 rounded-3xl bg-[#1a2142e6] p-4 shadow-2xl backdrop-blur">
              <label htmlFor="study-name" className="text-xs font-bold text-[var(--dim)]">
                名前（ニックネームでOK）
              </label>
              <input
                id="study-name"
                {...FIELDS.joinRoom.name}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例：ニックネーム"
                className="mt-1 w-full rounded-2xl border border-[var(--border)] bg-[#121833] px-4 py-3 text-base outline-none focus:border-[var(--accent)]"
              />
              {nameError && (
                <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
                  {nameError}
                </p>
              )}
              <label htmlFor="study-goal" className="mt-3 block text-xs font-bold text-[var(--dim)]">
                今日やること
              </label>
              <input
                id="study-goal"
                {...FIELDS.joinRoom.goal}
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                placeholder="例：数学のワーク p.42〜45"
                className="mt-1 w-full rounded-2xl border border-[var(--border)] bg-[#121833] px-4 py-3 text-base outline-none focus:border-[var(--accent)]"
              />

              <label htmlFor="study-room-code" className="mt-4 flex items-center gap-1.5 text-xs font-bold text-[var(--dim)]">
                <KeyRound size={13} aria-hidden /> 部屋番号（6桁）
              </label>
              <div className="mt-1 flex gap-2">
                <input
                  id="study-room-code"
                  {...FIELDS.joinRoom.roomCode}
                  inputMode="numeric"
                  autoComplete="off"
                  value={roomCode}
                  onChange={(e) => {
                    setRoomCode(e.target.value.replace(/\D/g, "").slice(0, 6));
                    setCodeError("");
                    setCodeNotice("");
                  }}
                  placeholder="例：123456"
                  className="min-w-0 flex-1 rounded-2xl border border-[var(--border)] bg-[#121833] px-4 py-3 text-center text-2xl font-extrabold tracking-[0.35em] outline-none focus:border-[var(--accent)]"
                />
                <button
                  type="button"
                  aria-label="部屋番号をコピーする"
                  onClick={() => void copyCode()}
                  disabled={!codeReady}
                  className="flex shrink-0 items-center gap-1.5 rounded-2xl bg-[var(--surface-2)] px-3 text-sm font-bold disabled:opacity-40"
                >
                  {copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
                  {copied ? "コピーした" : "コピー"}
                </button>
              </div>
              <button
                type="button"
                onClick={() => createRoom.mutate()}
                disabled={createRoom.isPending}
                className="mt-2 flex w-full items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-[var(--accent)] px-4 py-3 text-base font-extrabold text-[var(--accent)] disabled:opacity-60"
              >
                <Plus size={18} aria-hidden />
                {createRoom.isPending ? "部屋を作ってる…" : "新しい部屋を作る（番号がもらえるよ）"}
              </button>
              {codeNotice && <p className="mt-2 text-sm font-bold text-[var(--sage)]">{codeNotice}</p>}
              {codeError && (
                <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
                  {codeError}
                </p>
              )}
              {codeReady && peek.data && (
                <p className="mt-2 flex items-center gap-1.5 text-sm text-[#e8e2d2]">
                  <Users size={15} aria-hidden className="shrink-0" />
                  {!peek.data.exists ? (
                    <span>その番号の部屋はまだないみたい。番号を確認するか、新しい部屋を作ってね。</span>
                  ) : insideCount > 0 ? (
                    <span>この部屋にはいま{insideCount}人がいるよ</span>
                  ) : (
                    <span>この部屋はまだ誰もいないよ。最初に入って友達を待ってよう。</span>
                  )}
                </p>
              )}
              <div className="mt-4 flex gap-2">
                <button
                  type="button"
                  aria-pressed={wantMic}
                  onClick={() => setWantMic((v) => !v)}
                  className={`flex flex-1 items-center justify-center gap-2 rounded-2xl px-3 py-3 text-sm font-bold ${
                    wantMic ? "bg-[var(--surface-2)] text-[var(--text)]" : "bg-[#3a2030] text-[var(--danger)]"
                  }`}
                >
                  {wantMic ? <Mic size={18} aria-hidden /> : <MicOff size={18} aria-hidden />}
                  マイク{wantMic ? "ON" : "OFF"}
                </button>
                <button
                  type="button"
                  aria-pressed={wantCam}
                  onClick={() => setWantCam((v) => !v)}
                  className={`flex flex-1 items-center justify-center gap-2 rounded-2xl px-3 py-3 text-sm font-bold ${
                    wantCam ? "bg-[var(--surface-2)] text-[var(--text)]" : "bg-[#3a2030] text-[var(--danger)]"
                  }`}
                >
                  {wantCam ? <Video size={18} aria-hidden /> : <VideoOff size={18} aria-hidden />}
                  カメラ{wantCam ? "ON" : "OFF"}
                </button>
              </div>
              <button
                type="button"
                onClick={() => void join()}
                disabled={joining}
                className="mt-3 w-full rounded-2xl bg-[var(--accent)] px-4 py-4 text-lg font-extrabold text-[var(--on-accent)] shadow-[0_8px_30px_rgba(255,180,84,0.35)] disabled:opacity-60"
              >
                {joining ? "入室中…" : codeReady ? `番号 ${roomCode} の部屋に入る` : "部屋に入る"}
              </button>
              <p className="mt-2 text-center text-xs text-[var(--dim)]">
                入るときにカメラとマイクの許可を求められるよ。映像は友達と直接つながるだけで、録画はされないよ。
              </p>
            </div>
          </div>
        </main>
      </div>
    );
  }

  const me: Participant = {
    id: myId,
    name: name.trim() || "ゲスト",
    goal: goal.trim(),
    muted: !micOn,
    camOn,
    sharing,
    joinedAt: 0,
  };
  const seats = [me, ...others];
  const gridClass =
    seats.length <= 1
      ? "grid-cols-1 max-w-2xl mx-auto w-full"
      : seats.length === 2
        ? "grid-cols-1 sm:grid-cols-2"
        : seats.length <= 4
          ? "grid-cols-2"
          : seats.length <= 6
            ? "grid-cols-2 lg:grid-cols-3"
            : "grid-cols-3";

  const progress = timer.durationSec > 0 ? Math.min(1, Math.max(0, remainingSec / timer.durationSec)) : 0;
  const ringR = 26;
  const ringC = 2 * Math.PI * ringR;

  const chatPanel = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between px-4 py-3">
        <h2 className="flex items-center gap-2 text-sm font-extrabold">
          <MessageCircle size={16} aria-hidden /> ひとことチャット
        </h2>
        <button
          type="button"
          aria-label="チャットを閉じる"
          onClick={() => setChatOpen(false)}
          className="rounded-full p-1 text-[var(--dim)] md:hidden"
        >
          <X size={18} aria-hidden />
        </button>
      </div>
      <div ref={chatScrollRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-3">
        {messages.length === 0 && (
          <p className="text-sm text-[var(--dim)]">まだ何もないよ。「はじめるよ〜」って送ってみよう。</p>
        )}
        {messages.map((m) => (
          <div key={m.id} className={m.participantId === myId ? "text-right" : ""}>
            <p className="text-[11px] font-bold text-[var(--dim)]">
              {m.name}・
              {new Date(m.createdAt).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })}
            </p>
            <p
              className={`mt-0.5 inline-block max-w-[85%] rounded-2xl px-3 py-2 text-left text-sm leading-relaxed ${
                m.participantId === myId ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface-2)]"
              }`}
            >
              {m.text}
            </p>
          </div>
        ))}
      </div>
      <form onSubmit={submitChat} className="flex gap-2 border-t border-[var(--border)] p-3 pb-safe-offset-3 md:pb-3">
        <input
          {...FIELDS.sendMessage.text}
          aria-label="チャットのメッセージ"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="ひとこと送る…"
          className="min-w-0 flex-1 rounded-2xl border border-[var(--border)] bg-[#121833] px-3 py-2.5 text-base outline-none focus:border-[var(--accent)]"
        />
        <button
          type="submit"
          aria-label="メッセージを送る"
          disabled={!draft.trim() || sendMessage.isPending}
          className="rounded-2xl bg-[var(--accent)] px-3 text-[var(--on-accent)] disabled:opacity-50"
        >
          <Send size={18} aria-hidden />
        </button>
      </form>
    </div>
  );

  return (
    <div className="relative flex h-dvh flex-col overflow-hidden bg-[var(--bg)] text-[var(--text)]">
      <img src={studyRoomBg} alt="" className="absolute inset-0 h-full w-full object-cover opacity-45" />
      <div className="absolute inset-0 bg-gradient-to-b from-[#10162ecc] via-[#10162e80] to-[#10162ef2]" />
      <SafeAreaTopScrim backgroundColor="transparent" />

      <header className="relative flex flex-col gap-2 px-4 pb-2 pt-safe-offset-3 sm:flex-row sm:items-center sm:gap-3">
        <div className="flex items-center gap-2 sm:min-w-0 sm:flex-1">
          <div className="flex items-baseline gap-2 sm:flex-col sm:gap-0">
            <p className="whitespace-nowrap text-sm font-extrabold">夕暮れ自習室</p>
            <p className="flex items-center gap-1 whitespace-nowrap text-xs text-[var(--dim)]">
              <Users size={12} aria-hidden /> {seats.length}人が勉強中
            </p>
          </div>
          <button
            type="button"
            aria-label={`部屋番号 ${roomCode} をコピーする`}
            onClick={() => void copyCode()}
            className="ml-auto flex shrink-0 items-center gap-1.5 rounded-full bg-[#1a2142d9] py-1.5 pl-3 pr-2.5 text-sm font-extrabold backdrop-blur sm:ml-2"
          >
            <KeyRound size={14} aria-hidden className="text-[var(--accent)]" />
            <span className="tracking-[0.2em]">{roomCode}</span>
            {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden className="text-[var(--dim)]" />}
          </button>
        </div>

        <div className="flex items-center gap-3 rounded-3xl bg-[#1a2142d9] py-1.5 pl-2 pr-3 backdrop-blur">
          <div className="relative h-14 w-14 shrink-0" aria-hidden>
            <svg viewBox="0 0 64 64" className="h-full w-full -rotate-90">
              <circle cx="32" cy="32" r={ringR} fill="none" stroke="rgba(245,238,221,0.15)" strokeWidth="5" />
              <circle
                cx="32"
                cy="32"
                r={ringR}
                fill="none"
                stroke={timer.mode === "focus" ? "#ffb454" : "#8fce9b"}
                strokeWidth="5"
                strokeLinecap="round"
                strokeDasharray={ringC}
                strokeDashoffset={ringC * (1 - progress)}
              />
            </svg>
            <span className="absolute inset-0 flex items-center justify-center text-[11px] font-extrabold tabular-nums">
              {formatClock(remainingSec)}
            </span>
          </div>
          <div>
            <p className="flex items-center gap-1 text-sm font-extrabold">
              {timer.mode === "focus" ? <BookOpen size={14} aria-hidden /> : <Coffee size={14} aria-hidden />}
              {timer.mode === "focus" ? "集中タイム" : "休憩タイム"}
              <span className="text-xs font-bold text-[var(--dim)]">{timer.running ? "進行中" : "止まってる"}</span>
            </p>
            <div className="mt-1 flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => timerMutation.mutate({ command: "start", mode: "focus", durationSec: 1500 })}
                className="rounded-full bg-[var(--accent)] px-2.5 py-1 text-xs font-extrabold text-[var(--on-accent)]"
              >
                集中25分
              </button>
              <button
                type="button"
                onClick={() => timerMutation.mutate({ command: "start", mode: "break", durationSec: 300 })}
                className="rounded-full bg-[var(--sage)] px-2.5 py-1 text-xs font-extrabold text-[#12351a]"
              >
                休憩5分
              </button>
              {timer.running ? (
                <button
                  type="button"
                  aria-label="タイマーを一時停止"
                  onClick={() => timerMutation.mutate({ command: "pause", mode: timer.mode, durationSec: timer.durationSec })}
                  className="flex items-center gap-1 rounded-full bg-[var(--surface-2)] px-2.5 py-1 text-xs font-bold"
                >
                  <Pause size={12} aria-hidden /> 一時停止
                </button>
              ) : (
                remainingSec > 0 &&
                remainingSec < timer.durationSec && (
                  <button
                    type="button"
                    aria-label="タイマーを再開"
                    onClick={() => timerMutation.mutate({ command: "resume", mode: timer.mode, durationSec: timer.durationSec })}
                    className="flex items-center gap-1 rounded-full bg-[var(--surface-2)] px-2.5 py-1 text-xs font-bold"
                  >
                    <Play size={12} aria-hidden /> 再開
                  </button>
                )
              )}
              <button
                type="button"
                aria-label="タイマーをリセット"
                onClick={() => timerMutation.mutate({ command: "reset", mode: timer.mode, durationSec: timer.durationSec })}
                className="flex items-center gap-1 rounded-full bg-[var(--surface-2)] px-2.5 py-1 text-xs font-bold"
              >
                <RotateCcw size={12} aria-hidden /> リセット
              </button>
            </div>
          </div>
        </div>
      </header>

      {mediaError && (
        <div role="alert" className="relative mx-4 mb-2 flex items-center gap-2 rounded-2xl bg-[#3a2030e6] px-4 py-2.5 text-sm text-[#ffc9c2]">
          <span className="flex-1">{mediaError}</span>
          <button type="button" aria-label="お知らせを閉じる" onClick={() => setMediaError("")} className="p-1">
            <X size={16} aria-hidden />
          </button>
        </div>
      )}

      <div className="relative flex min-h-0 flex-1">
        <main className="min-w-0 flex-1 overflow-y-auto px-3 pb-3">
          <div className={`grid gap-3 ${gridClass}`}>
            {seats.map((person) => (
              <Seat
                key={person.id}
                person={person}
                isMe={person.id === myId}
                stream={person.id === myId ? localStream : (remoteStreams[person.id] ?? null)}
                connState={person.id === myId ? "connected" : (connStates[person.id] ?? "new")}
                speaking={!!speaking[person.id] && !person.muted}
              />
            ))}
          </div>
          {others.length === 0 && (
            <div className="mx-auto mt-4 max-w-md rounded-3xl bg-[#1a2142cc] px-4 py-3 text-center text-sm leading-relaxed backdrop-blur">
              <p>
                いまは一人だよ。友達に部屋番号{" "}
                <strong className="text-base tracking-[0.2em] text-[var(--accent)]">{roomCode}</strong>{" "}
                を教えて、このページでその番号を入れて入ってもらってね。
              </p>
              <button
                type="button"
                onClick={() => void copyCode()}
                className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-[var(--surface-2)] px-4 py-2 text-sm font-bold"
              >
                {copied ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}
                {copied ? "コピーしたよ" : "番号をコピーする"}
              </button>
              <p className="mt-2">先にタイマーを始めて待ってよう。</p>
            </div>
          )}

          <div className="mx-auto mt-4 max-w-2xl rounded-3xl bg-[#1a2142cc] p-4 backdrop-blur">
            <label htmlFor="my-goal" className="text-xs font-bold text-[var(--dim)]">
              あなたの「今やってること」（みんなに見えるよ）
            </label>
            <div className="mt-1 flex gap-2">
              <input
                id="my-goal"
                {...FIELDS.sync.goal}
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                placeholder="例：英単語 100個"
                className="min-w-0 flex-1 rounded-2xl border border-[var(--border)] bg-[#121833] px-3 py-2.5 text-base outline-none focus:border-[var(--accent)]"
              />
              <button
                type="button"
                onClick={pushPresence}
                className="rounded-2xl bg-[var(--surface-2)] px-4 text-sm font-bold"
              >
                更新
              </button>
            </div>
          </div>
        </main>

        <aside className="mr-3 mb-3 hidden w-80 shrink-0 overflow-hidden rounded-3xl bg-[#1a2142e6] backdrop-blur md:block">
          {chatPanel}
        </aside>
      </div>

      {chatOpen && (
        <div className="absolute inset-x-3 bottom-24 top-24 z-20 overflow-hidden rounded-3xl bg-[#1a2142f5] shadow-2xl backdrop-blur md:hidden">
          {chatPanel}
        </div>
      )}

      <nav aria-label="通話コントロール" className="relative px-4 pb-safe-offset-4 pt-1">
        <div className="mx-auto flex max-w-xl items-center justify-center gap-2">
          <ControlButton
            label={micOn ? "マイクをオフにする" : "マイクをオンにする"}
            active={micOn}
            danger={!micOn}
            onClick={() => void toggleMic()}
          >
            {micOn ? <Mic size={22} aria-hidden /> : <MicOff size={22} aria-hidden />}
          </ControlButton>
          <ControlButton
            label={camOn ? "カメラをオフにする" : "カメラをオンにする"}
            active={camOn}
            danger={!camOn}
            onClick={() => void toggleCam()}
          >
            {camOn ? <Video size={22} aria-hidden /> : <VideoOff size={22} aria-hidden />}
          </ControlButton>
          <ControlButton label={sharing ? "画面共有をやめる" : "画面を共有する"} active={sharing} onClick={() => void toggleShare()}>
            <MonitorUp size={22} aria-hidden />
          </ControlButton>
          <ControlButton label={rainOn ? "雨の環境音を止める" : "雨の環境音を流す"} active={rainOn} onClick={toggleRain}>
            <CloudRain size={22} aria-hidden />
          </ControlButton>
          <ControlButton label="チャットを開く" active={chatOpen} onClick={() => setChatOpen((v) => !v)} className="md:hidden">
            <MessageCircle size={22} aria-hidden />
          </ControlButton>
          <button
            type="button"
            aria-label="部屋を出る"
            onClick={leave}
            className="flex h-12 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--danger)] px-4 font-extrabold text-[#3d0f0a] shadow-[0_8px_24px_rgba(255,122,107,0.35)] sm:h-14 sm:px-5"
          >
            <PhoneOff size={20} aria-hidden /> 出る
          </button>
        </div>
      </nav>
    </div>
  );
}

function ControlButton({
  label,
  active,
  danger,
  onClick,
  className = "",
  children,
}: {
  label: string;
  active: boolean;
  danger?: boolean;
  onClick: () => void;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
      className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-full backdrop-blur transition-colors sm:h-14 sm:w-14 ${
        danger
          ? "bg-[#4a2436] text-[var(--danger)]"
          : active
            ? "bg-[var(--accent)] text-[var(--on-accent)]"
            : "bg-[#232c4fd9] text-[var(--text)]"
      } ${className}`}
    >
      {children}
    </button>
  );
}

function Seat({
  person,
  isMe,
  stream,
  connState,
  speaking,
}: {
  person: Participant;
  isMe: boolean;
  stream: MediaStream | null;
  connState: string;
  speaking: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = videoRef.current;
    if (el && el.srcObject !== stream) el.srcObject = stream;
  }, [stream]);

  const showVideo = !!stream && (person.camOn || person.sharing) && stream.getVideoTracks().length > 0;
  const connecting = !isMe && connState !== "connected" && connState !== "completed";

  return (
    <figure
      className={`float-in relative aspect-video overflow-hidden rounded-3xl bg-[#121833] ${
        speaking ? "speaking-ring" : "ring-1 ring-white/10"
      }`}
    >
      {showVideo ? (
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted={isMe}
          aria-label={`${person.name}の映像`}
          className={`h-full w-full object-cover ${isMe && !person.sharing ? "-scale-x-100" : ""}`}
        />
      ) : (
        <>
          {/* Keep remote audio flowing even with the camera off. */}
          {!isMe && stream && <video ref={videoRef} autoPlay playsInline aria-hidden className="hidden" />}
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-gradient-to-b from-[#232c4f] to-[#161d38]">
            <span
              aria-hidden
              className="flex h-16 w-16 items-center justify-center rounded-full text-2xl font-extrabold text-[#1c2340]"
              style={{ backgroundColor: avatarColor(person.id) }}
            >
              {person.name.slice(0, 1)}
            </span>
            <span className="text-xs text-[var(--dim)]">{person.camOn ? "映像を待ってる…" : "カメラOFF"}</span>
          </div>
        </>
      )}

      {connecting && showVideo === false && person.camOn && (
        <span className="absolute right-2 top-2 rounded-full bg-black/50 px-2 py-0.5 text-[11px] font-bold">
          つないでる…
        </span>
      )}
      {person.sharing && (
        <span className="absolute right-2 top-2 rounded-full bg-[var(--accent)] px-2 py-0.5 text-[11px] font-extrabold text-[var(--on-accent)]">
          画面共有中
        </span>
      )}

      <figcaption className="absolute inset-x-0 bottom-0 flex items-end gap-2 bg-gradient-to-t from-black/75 to-transparent px-3 pb-2 pt-8">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-extrabold">
            {person.name}
            {isMe && <span className="ml-1 text-xs font-bold text-[var(--accent)]">あなた</span>}
          </span>
          {person.goal && <span className="block truncate text-xs text-[#e8e2d2]">✎ {person.goal}</span>}
        </span>
        {person.muted && (
          <span aria-label="ミュート中" className="rounded-full bg-[#4a2436] p-1.5 text-[var(--danger)]">
            <MicOff size={14} aria-hidden />
          </span>
        )}
      </figcaption>
    </figure>
  );
}
