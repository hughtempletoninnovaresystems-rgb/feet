"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Mic, MicOff, PhoneOff, Video, VideoOff } from "lucide-react";

type Kind = "ready" | "offer" | "answer" | "candidate" | "hangup";
type Signal = { id: number; kind: Kind; sessionId: number | null; payload: Record<string, unknown> };
type Phase = "idle" | "starting" | "waiting" | "connecting" | "connected" | "ended";

const CONNECT_TIMEOUT_MS = 30000;

// One-to-one video over WebRTC. The client says "ready"; the model sends an offer for that session;
// the client answers; both exchange ICE candidates. Cloudflare TURN relays media when a direct
// connection is impossible. Signalling goes through /api/calls/[callId]/signal.
export default function P2PVideoRoom({ callId, role }: { callId: string; role: "client" | "model" }) {
  const localVideo = useRef<HTMLVideoElement>(null);
  const remoteVideo = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const peer = useRef<RTCPeerConnection | null>(null);
  const iceServers = useRef<RTCIceServer[]>([]);
  const session = useRef<number | null>(null);
  const cursor = useRef<number | null>(null);
  const pending = useRef<RTCIceCandidateInit[]>([]);
  const remoteReady = useRef(false);
  const stopped = useRef(true);
  const connected = useRef(false);
  const timer = useRef<number | null>(null);
  const connectTimer = useRef<number | null>(null);
  const pollRef = useRef<() => Promise<void>>(async () => undefined);
  const [phase, setPhase] = useState<Phase>("idle");
  const [status, setStatus] = useState("Join only if you are ready to share your camera and microphone.");
  const [error, setError] = useState("");
  const [muted, setMuted] = useState(false);
  const [cameraOff, setCameraOff] = useState(false);

  const post = useCallback(async (kind: Kind, sessionId: number | null, payload: Record<string, unknown> = {}, keepalive = false) => {
    const response = await fetch(`/api/calls/${callId}/signal`, {
      method: "POST", headers: { "Content-Type": "application/json" }, keepalive,
      body: JSON.stringify({ kind, ...(sessionId ? { sessionId } : {}), payload }),
    });
    if (!response.ok) throw new Error("The call could not be set up.");
    return (await response.json() as { id: number }).id;
  }, [callId]);

  const closePeer = useCallback(() => {
    if (connectTimer.current) window.clearTimeout(connectTimer.current);
    peer.current?.close();
    peer.current = null; session.current = null; pending.current = []; remoteReady.current = false; connected.current = false;
    if (remoteVideo.current) remoteVideo.current.srcObject = null;
  }, []);

  const stopAll = useCallback((message: string, failure = false) => {
    stopped.current = true;
    if (timer.current) window.clearTimeout(timer.current);
    closePeer();
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    if (localVideo.current) localVideo.current.srcObject = null;
    setPhase("ended"); setStatus(message);
    if (failure) setError(message);
  }, [closePeer]);

  const startPeer = useCallback((sessionId: number) => {
    closePeer();
    const connection = new RTCPeerConnection({ iceServers: iceServers.current });
    peer.current = connection; session.current = sessionId;
    stream.current?.getTracks().forEach((track) => connection.addTrack(track, stream.current as MediaStream));
    connection.ontrack = (event) => { if (remoteVideo.current && event.streams[0]) remoteVideo.current.srcObject = event.streams[0]; };
    connection.onicecandidate = (event) => { if (event.candidate) void post("candidate", sessionId, { candidate: event.candidate.toJSON() }).catch(() => undefined); };
    connection.onconnectionstatechange = () => {
      if (peer.current !== connection) return;
      if (connection.connectionState === "connected") {
        connected.current = true;
        if (connectTimer.current) window.clearTimeout(connectTimer.current);
        setPhase("connected"); setStatus("Connected. Leave the session when you are finished.");
      } else if (connection.connectionState === "disconnected") setStatus("Connection interrupted. Trying to reconnect…");
      else if (connection.connectionState === "failed") {
        if (role === "client") stopAll("The call could not connect. Check your network and try again.", true);
        else { closePeer(); setPhase("waiting"); setStatus("The connection dropped. Waiting for the client to rejoin…"); }
      }
    };
    setPhase("connecting"); setStatus("Connecting…");
    connectTimer.current = window.setTimeout(() => {
      if (peer.current === connection && !connected.current) {
        if (role === "client") stopAll("The call could not connect. Check your network and try again.", true);
        else { closePeer(); setPhase("waiting"); setStatus("Could not connect. Waiting for the client to rejoin…"); }
      }
    }, CONNECT_TIMEOUT_MS);
    return connection;
  }, [closePeer, post, role, stopAll]);

  const flushCandidates = useCallback(async () => {
    const connection = peer.current;
    if (!connection) return;
    const queued = pending.current; pending.current = [];
    for (const candidate of queued) await connection.addIceCandidate(candidate).catch(() => undefined);
  }, []);

  const handle = useCallback(async (messages: Signal[]) => {
    const lastReady = [...messages].reverse().find((message) => message.kind === "ready");
    for (const message of messages) {
      if (stopped.current) return;
      if (message.kind === "ready" && role === "model") {
        if (message.id !== lastReady?.id) continue;
        if (messages.some((other) => other.kind === "hangup" && other.sessionId === message.id)) continue;
        const connection = startPeer(message.id);
        const offer = await connection.createOffer();
        await connection.setLocalDescription(offer);
        await post("offer", message.id, { sdp: { type: offer.type, sdp: offer.sdp } });
      } else if (message.sessionId !== null && message.sessionId === session.current) {
        const connection = peer.current;
        if (!connection) continue;
        if (message.kind === "offer" && role === "client") {
          await connection.setRemoteDescription(message.payload.sdp as RTCSessionDescriptionInit);
          remoteReady.current = true; await flushCandidates();
          const answer = await connection.createAnswer();
          await connection.setLocalDescription(answer);
          await post("answer", message.sessionId, { sdp: { type: answer.type, sdp: answer.sdp } });
        } else if (message.kind === "answer" && role === "model") {
          await connection.setRemoteDescription(message.payload.sdp as RTCSessionDescriptionInit);
          remoteReady.current = true; await flushCandidates();
        } else if (message.kind === "candidate") {
          const candidate = message.payload.candidate as RTCIceCandidateInit | undefined;
          if (!candidate) continue;
          if (remoteReady.current) await connection.addIceCandidate(candidate).catch(() => undefined);
          else pending.current.push(candidate);
        } else if (message.kind === "hangup") {
          if (role === "client") stopAll("The other person has ended the call.");
          else { closePeer(); setPhase("waiting"); setStatus("The client left. Waiting for them to rejoin…"); }
        }
      }
    }
  }, [flushCandidates, post, role, startPeer, stopAll, closePeer]);

  const poll = useCallback(async () => {
    if (stopped.current) return;
    try {
      const url = cursor.current === null ? `/api/calls/${callId}/signal` : `/api/calls/${callId}/signal?after=${cursor.current}`;
      const response = await fetch(url, { cache: "no-store" });
      if (response.status === 404) { stopAll("This video session has ended."); return; }
      if (response.ok) {
        const data = await response.json() as { cursor: number; messages: Signal[] };
        cursor.current = data.cursor;
        await handle(data.messages);
      }
    } catch { /* a missed poll is retried on the next tick */ }
    if (!stopped.current) timer.current = window.setTimeout(() => void pollRef.current(), connected.current ? 3000 : 800);
  }, [callId, handle, stopAll]);
  useEffect(() => { pollRef.current = poll; }, [poll]);

  const join = async () => {
    if (!stopped.current) return;
    setError(""); setPhase("starting"); setStatus("Starting your camera and microphone…");
    stopped.current = false; cursor.current = null; connected.current = false;
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined") throw new Error("This browser cannot make video calls.");
      stream.current = await navigator.mediaDevices.getUserMedia({ audio: true, video: { width: { ideal: 1280 }, height: { ideal: 720 } } });
      if (localVideo.current) localVideo.current.srcObject = stream.current;
      setMuted(false); setCameraOff(false);
      const response = await fetch(`/api/calls/${callId}/ice-servers`, { method: "POST" });
      const data = await response.json() as { iceServers?: RTCIceServer[]; error?: string };
      if (!response.ok || !data.iceServers) throw new Error(data.error ?? "This funded video session is unavailable.");
      iceServers.current = data.iceServers;
      if (role === "client") {
        // Take the cursor first so nothing the model sends after "ready" is missed.
        const initial = await fetch(`/api/calls/${callId}/signal`, { cache: "no-store" });
        if (!initial.ok) throw new Error("The call could not be set up.");
        cursor.current = (await initial.json() as { cursor: number }).cursor;
        const id = await post("ready", null);
        startPeer(id);
        setStatus("Waiting for the creator to connect…");
      } else {
        setPhase("waiting"); setStatus("Waiting for the client to join…");
      }
      void pollRef.current();
    } catch (reason) {
      stopAll(reason instanceof Error ? reason.message : "The video session could not be joined.", true);
    }
  };

  const leave = () => {
    const id = session.current;
    if (id) void post("hangup", id).catch(() => undefined);
    stopAll("You left the video session.");
  };

  useEffect(() => {
    const onPageHide = () => { if (!stopped.current && session.current) void post("hangup", session.current, {}, true).catch(() => undefined); };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      stopped.current = true;
      if (timer.current) window.clearTimeout(timer.current);
      if (connectTimer.current) window.clearTimeout(connectTimer.current);
      peer.current?.close();
      stream.current?.getTracks().forEach((track) => track.stop());
    };
  }, [post]);

  const toggleMute = () => { const next = !muted; stream.current?.getAudioTracks().forEach((track) => { track.enabled = !next; }); setMuted(next); };
  const toggleCamera = () => { const next = !cameraOff; stream.current?.getVideoTracks().forEach((track) => { track.enabled = !next; }); setCameraOff(next); };
  const active = phase === "waiting" || phase === "connecting" || phase === "connected" || phase === "starting";

  return <main className="funded-video-page">
    <header><span className="eyebrow">PRIVATE VIDEO SESSION</span><h1>Video call</h1><p role="status">{status}</p></header>
    {error && <p role="alert" className="creator-media-error">{error}</p>}
    <div className="funded-video-stage p2p-stage">
      <video ref={remoteVideo} className="video-track p2p-remote" autoPlay playsInline />
      <video ref={localVideo} className="p2p-self" autoPlay playsInline muted aria-label="Your camera" />
    </div>
    <div className="funded-video-actions">
      {!active && <button className="button button-dark" onClick={() => void join()}>{phase === "ended" ? "Join again" : "Join call"}</button>}
      {active && <>
        <button className="button button-outline" onClick={toggleMute} disabled={phase === "starting"} aria-pressed={muted}>{muted ? <MicOff size={16} /> : <Mic size={16} />} {muted ? "Unmute" : "Mute"}</button>
        <button className="button button-outline" onClick={toggleCamera} disabled={phase === "starting"} aria-pressed={cameraOff}>{cameraOff ? <VideoOff size={16} /> : <Video size={16} />} {cameraOff ? "Camera on" : "Camera off"}</button>
        <button className="button button-dark" onClick={leave}><PhoneOff size={16} /> Leave call</button>
      </>}
    </div>
    <p className="chat-safety">Use the report controls in your account if anything feels unsafe.</p>
  </main>;
}
