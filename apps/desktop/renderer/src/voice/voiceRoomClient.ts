/**
 * Built-in lightweight KOOK-style Voice Room client (WebRTC Opus P2P Mesh + Web Audio API).
 *
 * Audio pipeline (deadlock-free VAD):
 *   raw mic (localStream)
 *     -> localSourceNode -> localAnalyser (always live; never gated!)
 *     -> vadGateGain (0 when muted or below VAD threshold; 1 when speaking)
 *        -> outboundDest (MediaStreamAudioDestinationNode -> RTCPeerConnection)
 *        -> loopbackGain -> audioCtx.destination (optional mic loopback self-test)
 *
 * Signaling:
 *   - Default zero-config: MQTT-over-WSS (wss://broker.emqx.io:8084/mqtt) via mqttLite.ts
 *   - Custom relay: pluggable wss:// JSON relay (e.g. Cloudflare Worker + Durable Object)
 */

import {
  decodeMqttPackets,
  deriveVoiceTopicKey,
  encodeMqttConnect,
  encodeMqttPingReq,
  encodeMqttPublish,
  encodeMqttSubscribe,
  MQTT_PACKET
} from '../../../../../src/launcher/mqttLite.js';
import { playVoiceChime, type VoiceChimeKind } from './voiceChimes.js';

export type VoiceTalkMode = 'vad' | 'ptt';

export type VoicePeerState = {
  id: string;
  name: string;
  muted: boolean;
  localMuted: boolean;
  speaking: boolean;
  volume: number; // 0..200 (%)
  connectionState: RTCPeerConnectionState | 'connecting';
  rttMs?: number;
  transportType?: 'p2p' | 'relay';
};

export type VoiceRoomStatus = 'idle' | 'connecting' | 'connected' | 'error';

export type VoiceRoomSnapshot = {
  status: VoiceRoomStatus;
  roomCode: string;
  relayMode: 'default-p2p' | 'custom-ws';
  muted: boolean;
  deafened: boolean;
  speaking: boolean;
  talkMode: VoiceTalkMode;
  pttPressed: boolean;
  chimeEnabled: boolean;
  micLevel: number; // 0..100
  vadThreshold: number; // 0..40
  micLoopback: boolean;
  peers: VoicePeerState[];
  error?: string;
};

export type VoiceJoinOptions = {
  roomCode: string;
  displayName: string;
  inputDeviceId?: string;
  outputDeviceId?: string;
  signalingUrl?: string;
  turnUrl?: string;
  turnUsername?: string;
  turnCredential?: string;
  extraIceServers?: RTCIceServer[];
  vadThreshold?: number;
};

type PeerRecord = {
  id: string;
  name: string;
  muted: boolean;
  localMuted: boolean;
  speaking: boolean;
  volume: number;
  connectionState: RTCPeerConnectionState | 'connecting';
  rttMs?: number;
  transportType?: 'p2p' | 'relay';
  pc: RTCPeerConnection;
  audioEl?: HTMLAudioElement;
  sourceNode?: MediaStreamAudioSourceNode;
  gainNode?: GainNode;
  analyser?: AnalyserNode;
  remoteDescSet: boolean;
  makingOffer: boolean;
  pendingIce: RTCIceCandidateInit[];
  lastSeenAt: number;
};

const DEFAULT_MQTT_WSS = 'wss://broker.emqx.io:8084/mqtt';
const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.miwifi.com:3478' }
];
const MAX_PEERS = 16;
const PEER_STALE_MS = 38_000;
const MQTT_PONG_TIMEOUT_MS = 50_000;

function randomId(prefix: string): string {
  const bytes = new Uint8Array(6);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  const hex = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${hex}`;
}

function sanitizePeerName(raw: unknown): string {
  if (typeof raw !== 'string') return 'Player';
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .slice(0, 32);
  return cleaned || 'Player';
}

function sanitizePeerId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().slice(0, 64);
  return /^[A-Za-z0-9_-]{3,64}$/.test(cleaned) ? cleaned : '';
}

function measureAnalyser(analyser: AnalyserNode): number {
  const buf = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(buf);
  let sumSq = 0;
  for (let i = 0; i < buf.length; i += 1) {
    const v = (buf[i]! - 128) / 128;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / buf.length);
  return Math.min(100, Math.round(rms * 320));
}

export class VoiceRoomClient {
  private readonly onUpdate: (snap: VoiceRoomSnapshot) => void;
  private status: VoiceRoomStatus = 'idle';
  private roomCode = '';
  private displayName = 'Player';
  private relayMode: 'default-p2p' | 'custom-ws' = 'default-p2p';
  private clientId = randomId('cd');
  private topic = '';
  private ws: WebSocket | null = null;
  private mqttBuf: Uint8Array = new Uint8Array(0);
  private mqttReady = false;
  private lastPongAt = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private meterTimer: ReturnType<typeof setInterval> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private iceServers: RTCIceServer[] = DEFAULT_STUN_SERVERS;
  private outputDeviceId = '';

  private localStream: MediaStream | null = null;
  private outboundStream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private localSourceNode: MediaStreamAudioSourceNode | null = null;
  private localAnalyser: AnalyserNode | null = null;
  private vadGateGain: GainNode | null = null;
  private outboundDest: MediaStreamAudioDestinationNode | null = null;
  private loopbackGain: GainNode | null = null;

  private muted = false;
  private deafened = false;
  private speaking = false;
  private talkMode: VoiceTalkMode = 'vad';
  private pttPressed = false;
  private chimeEnabled = true;
  private micLevel = 0;
  private vadThreshold = 8;
  private micLoopback = false;
  private emitMicLevel = false;
  private lastAboveVadAt = 0;
  private errorMessage: string | undefined;

  private peers = new Map<string, PeerRecord>();
  private earlyIceByPeer = new Map<string, RTCIceCandidateInit[]>();
  private closed = false;
  private joinEpoch = 0;

  constructor(onUpdate: (snap: VoiceRoomSnapshot) => void) {
    this.onUpdate = onUpdate;
  }

  public setEmitMicLevel(active: boolean): void {
    this.emitMicLevel = active;
  }

  public getSnapshot(): VoiceRoomSnapshot {
    return {
      status: this.status,
      roomCode: this.roomCode,
      relayMode: this.relayMode,
      muted: this.muted,
      deafened: this.deafened,
      speaking: this.speaking,
      talkMode: this.talkMode,
      pttPressed: this.pttPressed,
      chimeEnabled: this.chimeEnabled,
      micLevel: this.micLevel,
      vadThreshold: this.vadThreshold,
      micLoopback: this.micLoopback,
      peers: Array.from(this.peers.values()).map((p) => ({
        id: p.id,
        name: p.name,
        muted: p.muted,
        localMuted: p.localMuted,
        speaking: p.speaking,
        volume: p.volume,
        connectionState: p.connectionState,
        ...(p.rttMs !== undefined ? { rttMs: p.rttMs } : {}),
        ...(p.transportType ? { transportType: p.transportType } : {})
      })),
      ...(this.errorMessage ? { error: this.errorMessage } : {})
    };
  }

  private emit(): void {
    this.onUpdate(this.getSnapshot());
  }

  public async join(options: VoiceJoinOptions): Promise<void> {
    await this.cleanupResources();
    const myEpoch = (this.joinEpoch += 1);
    this.closed = false;
    this.errorMessage = undefined;
    this.muted = false;
    this.deafened = false;
    this.speaking = false;
    this.micLevel = 0;
    this.micLoopback = false;
    this.roomCode = options.roomCode.trim().toUpperCase();
    this.displayName = sanitizePeerName(options.displayName);
    this.outputDeviceId = options.outputDeviceId ?? '';
    this.vadThreshold = options.vadThreshold ?? this.vadThreshold;
    this.clientId = randomId('cd');

    this.iceServers = [...DEFAULT_STUN_SERVERS];
    if (options.extraIceServers?.length) {
      this.iceServers.push(...options.extraIceServers);
    }
    if (options.turnUrl?.trim()) {
      this.iceServers.push({
        urls: options.turnUrl.trim(),
        ...(options.turnUsername?.trim() ? { username: options.turnUsername.trim() } : {}),
        ...(options.turnCredential?.trim() ? { credential: options.turnCredential.trim() } : {})
      });
    }

    this.status = 'connecting';
    this.emit();

    try {
      await this.initLocalAudio(options.inputDeviceId, this.outputDeviceId);
      if (this.closed || this.joinEpoch !== myEpoch) {
        await this.cleanupResources();
        return;
      }

      const customUrl = options.signalingUrl?.trim() ?? '';
      const topicKey = await deriveVoiceTopicKey(this.roomCode);
      this.topic = `craftdeck/voice/v1/${topicKey}`;
      this.relayMode = customUrl ? 'custom-ws' : 'default-p2p';

      await this.connectSignaling(customUrl, topicKey, myEpoch);
      if (this.closed || this.joinEpoch !== myEpoch) {
        await this.cleanupResources();
        return;
      }

      this.status = 'connected';
      this.startAudioMetering();
      this.startHeartbeat();
      this.startStatsPolling();
      this.maybeChime('join');
      this.sendSignal({ type: 'join', from: this.clientId, name: this.displayName, muted: this.muted });
      this.emit();
    } catch (error) {
      await this.cleanupResources();
      if (this.joinEpoch === myEpoch) {
        this.status = 'error';
        this.errorMessage = error instanceof Error ? error.message : '连接语音房间失败';
        this.emit();
      }
      throw error;
    }
  }

  private async initLocalAudio(inputDeviceId?: string, outputDeviceId?: string): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('当前环境不支持麦克风采集');
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(inputDeviceId ? { deviceId: { exact: inputDeviceId } } : {}),
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1
      },
      video: false
    });
    this.localStream = stream;

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => undefined);
    }
    if (outputDeviceId) {
      const sinkCtx = ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> };
      if (typeof sinkCtx.setSinkId === 'function') {
        await sinkCtx.setSinkId(outputDeviceId).catch(() => undefined);
      }
    }
    this.audioCtx = ctx;

    // Deadlock-free audio graph:
    // localSourceNode -> localAnalyser (always measures real raw mic input!)
    // localSourceNode -> vadGateGain -> outboundDest (WebRTC) & loopbackGain (self-test)
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);

    const vadGate = ctx.createGain();
    vadGate.gain.value = 1;
    src.connect(vadGate);

    const outboundDest = ctx.createMediaStreamDestination();
    vadGate.connect(outboundDest);

    const loopbackGain = ctx.createGain();
    loopbackGain.gain.value = 0;
    vadGate.connect(loopbackGain);
    loopbackGain.connect(ctx.destination);

    this.localSourceNode = src;
    this.localAnalyser = analyser;
    this.vadGateGain = vadGate;
    this.outboundDest = outboundDest;
    this.outboundStream = outboundDest.stream;
    this.loopbackGain = loopbackGain;
  }

  private connectSignaling(customUrl: string, topicKey: string, myEpoch: number): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimeout);
        try { ws.close(); } catch { /* ignore */ }
        reject(err);
      };
      const succeed = () => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimeout);
        resolve();
      };

      const url = customUrl
        ? `${customUrl}${customUrl.includes('?') ? '&' : '?'}room=${encodeURIComponent(topicKey)}`
        : DEFAULT_MQTT_WSS;

      const ws = customUrl ? new WebSocket(url) : new WebSocket(url, 'mqtt');
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      this.mqttBuf = new Uint8Array(0);
      this.mqttReady = false;
      this.lastPongAt = Date.now();

      const connectTimeout = setTimeout(() => {
        fail(new Error('语音信令服务器连接超时，请检查网络或配置自定义中继地址'));
      }, 10_000);

      ws.onopen = () => {
        if (this.closed || this.joinEpoch !== myEpoch || this.ws !== ws) {
          try { ws.close(); } catch { /* ignore */ }
          return;
        }
        if (customUrl) {
          succeed();
        } else {
          ws.send(encodeMqttConnect(this.clientId, 25));
        }
      };

      ws.onmessage = (event) => {
        if (this.closed || this.joinEpoch !== myEpoch || this.ws !== ws) return;
        if (customUrl) {
          if (typeof event.data === 'string') {
            this.handleRawJson(event.data);
          }
          return;
        }

        const chunk = event.data instanceof ArrayBuffer
          ? new Uint8Array(event.data)
          : new Uint8Array(0);
        if (!chunk.length) return;

        const merged = new Uint8Array(this.mqttBuf.length + chunk.length);
        merged.set(this.mqttBuf, 0);
        merged.set(chunk, this.mqttBuf.length);
        const decoded = decodeMqttPackets(merged);
        this.mqttBuf = decoded.remaining;

        for (const pkt of decoded.packets) {
          if (pkt.type === MQTT_PACKET.CONNACK) {
            if (pkt.returnCode !== undefined && pkt.returnCode !== 0) {
              fail(new Error(`语音信令服务器拒绝连接（代码 ${pkt.returnCode}）`));
              return;
            }
            this.lastPongAt = Date.now();
            ws.send(encodeMqttSubscribe(1, this.topic));
          } else if (pkt.type === MQTT_PACKET.SUBACK) {
            if (pkt.returnCode === 0x80) {
              fail(new Error('语音信令频道订阅被拒绝'));
              return;
            }
            if (!this.mqttReady) {
              this.mqttReady = true;
              this.lastPongAt = Date.now();
              this.pingTimer = setInterval(() => {
                if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
                if (Date.now() - this.lastPongAt > MQTT_PONG_TIMEOUT_MS) {
                  try { ws.close(); } catch { /* ignore */ }
                  return;
                }
                try {
                  ws.send(encodeMqttPingReq());
                } catch {
                  /* ignore */
                }
              }, 18_000);
              succeed();
            }
          } else if (pkt.type === MQTT_PACKET.PINGRESP) {
            this.lastPongAt = Date.now();
          } else if (pkt.type === MQTT_PACKET.PUBLISH && pkt.payload) {
            this.handleRawJson(pkt.payload);
          }
        }
      };

      ws.onerror = () => {
        fail(new Error('无法连接到语音信令服务器，请检查网络设置'));
      };

      ws.onclose = () => {
        if (!settled) {
          fail(new Error('语音信令连接已中断'));
          return;
        }
        if (!this.closed && this.joinEpoch === myEpoch && this.status === 'connected') {
          // Tear down mic, AudioContext & P2P streams so mic never transmits invisibly!
          void this.cleanupResources().then(() => {
            if (this.joinEpoch === myEpoch) {
              this.status = 'error';
              this.errorMessage = '语音信令连接已断开，已自动停止麦克风，请重新进房';
              this.emit();
            }
          });
        }
      };
    });
  }

  private sendSignal(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const text = JSON.stringify(payload);
    if (this.relayMode === 'custom-ws') {
      this.ws.send(text);
    } else if (this.mqttReady) {
      this.ws.send(encodeMqttPublish(this.topic, text));
    }
  }

  private handleRawJson(raw: string): void {
    if (raw.length > 65_536) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const msg = parsed as Record<string, unknown>;
    const type = typeof msg.type === 'string' ? msg.type : '';
    const from = sanitizePeerId(msg.from);
    if (!type || !from || from === this.clientId) return;
    if (msg.to !== undefined) {
      const to = sanitizePeerId(msg.to);
      if (!to || to !== this.clientId) return;
    }

    const now = Date.now();
    const existing = this.peers.get(from);
    if (existing) existing.lastSeenAt = now;

    switch (type) {
      case 'join': {
        const name = sanitizePeerName(msg.name);
        const muted = msg.muted === true;
        if (!existing && this.peers.size >= MAX_PEERS) return;
        const peer = this.ensurePeer(from, name, muted);
        if (!existing) this.maybeChime('join');
        this.sendSignal({
          type: 'presence',
          from: this.clientId,
          to: from,
          name: this.displayName,
          muted: this.muted
        });
        if (this.clientId > from && !peer.makingOffer && !peer.remoteDescSet && peer.pc.signalingState === 'stable') {
          void this.createAndSendOffer(peer);
        }
        this.emit();
        break;
      }
      case 'presence': {
        const name = sanitizePeerName(msg.name);
        const muted = msg.muted === true;
        if (!existing && this.peers.size >= MAX_PEERS) return;
        const peer = this.ensurePeer(from, name, muted);
        if (this.clientId > from && !peer.makingOffer && !peer.remoteDescSet && peer.pc.signalingState === 'stable') {
          void this.createAndSendOffer(peer);
        }
        this.emit();
        break;
      }
      case 'state': {
        if (existing) {
          let changed = false;
          if (typeof msg.muted === 'boolean' && existing.muted !== msg.muted) {
            existing.muted = msg.muted;
            changed = true;
          }
          if (typeof msg.name === 'string') {
            const clean = sanitizePeerName(msg.name);
            if (existing.name !== clean) {
              existing.name = clean;
              changed = true;
            }
          }
          if (changed) this.emit();
        }
        break;
      }
      case 'leave': {
        if (existing) {
          this.removePeer(from);
          this.maybeChime('leave');
          this.emit();
        }
        break;
      }
      case 'offer': {
        const sdp = msg.sdp;
        if (sdp && typeof sdp === 'object' && typeof (sdp as RTCSessionDescriptionInit).sdp === 'string') {
          void this.handleOffer(from, sanitizePeerName(msg.name), sdp as RTCSessionDescriptionInit);
        }
        break;
      }
      case 'answer': {
        const sdp = msg.sdp;
        if (sdp && typeof sdp === 'object' && typeof (sdp as RTCSessionDescriptionInit).sdp === 'string') {
          void this.handleAnswer(from, sdp as RTCSessionDescriptionInit);
        }
        break;
      }
      case 'ice': {
        const candidate = msg.candidate;
        if (candidate && typeof candidate === 'object' && typeof (candidate as RTCIceCandidateInit).candidate === 'string') {
          void this.handleIce(from, candidate as RTCIceCandidateInit);
        }
        break;
      }
      default:
        break;
    }
  }

  private ensurePeer(id: string, name: string, muted: boolean): PeerRecord {
    const existing = this.peers.get(id);
    if (existing) {
      existing.name = name || existing.name;
      existing.muted = muted;
      existing.lastSeenAt = Date.now();
      return existing;
    }

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const pendingFromEarly = this.earlyIceByPeer.get(id) ?? [];
    this.earlyIceByPeer.delete(id);

    const record: PeerRecord = {
      id,
      name: name || 'Player',
      muted,
      localMuted: false,
      speaking: false,
      volume: 100,
      connectionState: 'connecting',
      pc,
      remoteDescSet: false,
      makingOffer: false,
      pendingIce: pendingFromEarly,
      lastSeenAt: Date.now()
    };

    const sendStream = this.outboundStream ?? this.localStream;
    if (sendStream) {
      for (const track of sendStream.getAudioTracks()) {
        pc.addTrack(track, sendStream);
      }
    }

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.sendSignal({
          type: 'ice',
          from: this.clientId,
          to: id,
          candidate: ev.candidate.toJSON()
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.peers.get(id) !== record) return;
      record.connectionState = pc.connectionState;
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.removePeer(id);
      }
      this.emit();
    };

    pc.ontrack = (ev) => {
      if (this.peers.get(id) !== record) return;
      const stream = ev.streams[0] ?? new MediaStream([ev.track]);
      this.attachRemoteAudio(record, stream);
    };

    this.peers.set(id, record);
    return record;
  }

  private disconnectPeerAudio(record: PeerRecord): void {
    try { record.sourceNode?.disconnect(); } catch { /* ignore */ }
    try { record.analyser?.disconnect(); } catch { /* ignore */ }
    try { record.gainNode?.disconnect(); } catch { /* ignore */ }
    record.sourceNode = undefined;
    record.analyser = undefined;
    record.gainNode = undefined;
    if (record.audioEl) {
      record.audioEl.pause();
      record.audioEl.srcObject = null;
      record.audioEl = undefined;
    }
  }

  private attachRemoteAudio(record: PeerRecord, stream: MediaStream): void {
    this.disconnectPeerAudio(record);

    // Chromium crbug 933677 workaround: attach stream to a playing muted <audio> element
    // so WebRTC decodes packets into Web Audio nodes cleanly.
    const audioEl = new Audio();
    audioEl.srcObject = stream;
    audioEl.autoplay = true;
    audioEl.muted = true;
    void audioEl.play().catch(() => undefined);
    record.audioEl = audioEl;

    if (this.audioCtx) {
      try {
        if (this.audioCtx.state === 'suspended') {
          void this.audioCtx.resume().catch(() => undefined);
        }
        const src = this.audioCtx.createMediaStreamSource(stream);
        const analyser = this.audioCtx.createAnalyser();
        analyser.fftSize = 256;
        const gain = this.audioCtx.createGain();
        gain.gain.value = this.deafened || record.localMuted ? 0 : record.volume / 100;
        src.connect(analyser);
        analyser.connect(gain);
        gain.connect(this.audioCtx.destination);
        record.sourceNode = src;
        record.analyser = analyser;
        record.gainNode = gain;
      } catch {
        // Fallback: unmute <audio> element directly and apply sinkId
        audioEl.muted = this.deafened || record.localMuted;
        audioEl.volume = Math.min(1, record.volume / 100);
        if (this.outputDeviceId) {
          const sinkEl = audioEl as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
          void sinkEl.setSinkId?.(this.outputDeviceId).catch(() => undefined);
        }
      }
    }
  }

  private async createAndSendOffer(peer: PeerRecord): Promise<void> {
    if (peer.makingOffer) return;
    peer.makingOffer = true;
    try {
      const offer = await peer.pc.createOffer({ offerToReceiveAudio: true });
      if (peer.pc.signalingState !== 'stable') return;
      await peer.pc.setLocalDescription(offer);
      this.sendSignal({
        type: 'offer',
        from: this.clientId,
        to: peer.id,
        name: this.displayName,
        sdp: peer.pc.localDescription
      });
    } catch {
      /* ignore transient negotiation error */
    } finally {
      peer.makingOffer = false;
    }
  }

  private async handleOffer(from: string, name: string, sdp: RTCSessionDescriptionInit): Promise<void> {
    const existing = this.peers.get(from);
    if (!existing && this.peers.size >= MAX_PEERS) return;
    const peer = this.ensurePeer(from, name, existing?.muted ?? false);
    if (!existing) this.emit(); // Ensure any new peer is immediately visible in UI!
    try {
      const polite = this.clientId < from;
      const offerCollision = peer.makingOffer || peer.pc.signalingState !== 'stable';
      if (offerCollision) {
        if (!polite) return;
        await peer.pc.setLocalDescription({ type: 'rollback' });
      }
      await peer.pc.setRemoteDescription(new RTCSessionDescription(sdp));
      peer.remoteDescSet = true;
      await this.flushPendingIce(peer);
      const answer = await peer.pc.createAnswer();
      await peer.pc.setLocalDescription(answer);
      this.sendSignal({
        type: 'answer',
        from: this.clientId,
        to: from,
        sdp: peer.pc.localDescription
      });
    } catch {
      /* ignore transient glare */
    }
  }

  private async handleAnswer(from: string, sdp: RTCSessionDescriptionInit): Promise<void> {
    const peer = this.peers.get(from);
    if (!peer || peer.pc.signalingState !== 'have-local-offer') return;
    try {
      await peer.pc.setRemoteDescription(new RTCSessionDescription(sdp));
      peer.remoteDescSet = true;
      await this.flushPendingIce(peer);
    } catch {
      /* ignore */
    }
  }

  private async handleIce(from: string, candidate: RTCIceCandidateInit): Promise<void> {
    const peer = this.peers.get(from);
    if (!peer) {
      const list = this.earlyIceByPeer.get(from) ?? [];
      if (list.length < 32) {
        list.push(candidate);
        this.earlyIceByPeer.set(from, list);
      }
      return;
    }
    if (!peer.remoteDescSet) {
      if (peer.pendingIce.length < 32) peer.pendingIce.push(candidate);
      return;
    }
    try {
      await peer.pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch {
      /* ignore */
    }
  }

  private async flushPendingIce(peer: PeerRecord): Promise<void> {
    const queued = peer.pendingIce.splice(0, peer.pendingIce.length);
    for (const c of queued) {
      try {
        await peer.pc.addIceCandidate(new RTCIceCandidate(c));
      } catch {
        /* ignore */
      }
    }
  }

  private removePeer(id: string): void {
    const peer = this.peers.get(id);
    this.earlyIceByPeer.delete(id);
    if (!peer) return;
    this.peers.delete(id);
    this.disconnectPeerAudio(peer);
    try { peer.pc.close(); } catch { /* ignore */ }
  }

  private startAudioMetering(): void {
    if (this.meterTimer) clearInterval(this.meterTimer);
    this.meterTimer = setInterval(() => {
      if (this.closed) return;
      let changed = false;

      if (this.localAnalyser) {
        const lvl = measureAnalyser(this.localAnalyser);
        const now = Date.now();
        if (!this.muted && lvl >= this.vadThreshold) {
          this.lastAboveVadAt = now;
        }
        const gateOpen = !this.muted && (
          this.talkMode === 'ptt'
            ? this.pttPressed
            : (this.vadThreshold === 0 || now - this.lastAboveVadAt < 400)
        );
        const nextSpeaking = gateOpen && (this.talkMode === 'ptt' ? lvl >= 3 : lvl >= Math.max(4, this.vadThreshold));

        // Smoothly gate outbound Web Audio gain (localAnalyser sits UPSTREAM so it never deadlocks!)
        if (this.vadGateGain && this.audioCtx) {
          const targetGain = gateOpen ? 1 : 0;
          this.vadGateGain.gain.setTargetAtTime(targetGain, this.audioCtx.currentTime, 0.015);
        }

        if (this.speaking !== nextSpeaking) {
          this.speaking = nextSpeaking;
          changed = true;
        }
        if (this.emitMicLevel && Math.abs(lvl - this.micLevel) >= 2) {
          this.micLevel = lvl;
          changed = true;
        } else if (!this.emitMicLevel) {
          this.micLevel = lvl;
        }
      }

      for (const peer of this.peers.values()) {
        if (peer.analyser) {
          const pLvl = measureAnalyser(peer.analyser);
          const pSpeaking = !peer.muted && !peer.localMuted && pLvl >= 6;
          if (peer.speaking !== pSpeaking) {
            peer.speaking = pSpeaking;
            changed = true;
          }
        }
      }

      if (changed) this.emit();
    }, 90);
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (this.closed || this.status !== 'connected') return;
      this.sendSignal({ type: 'state', from: this.clientId, name: this.displayName, muted: this.muted });
      // Prune ghost peers that disappeared without sending leave
      const now = Date.now();
      let pruned = false;
      for (const [id, peer] of this.peers.entries()) {
        if (now - peer.lastSeenAt > PEER_STALE_MS) {
          this.removePeer(id);
          pruned = true;
        }
      }
      if (pruned) this.emit();
    }, 12_000);
  }

  private maybeChime(kind: VoiceChimeKind): void {
    if (!this.chimeEnabled || this.deafened) return;
    playVoiceChime(this.audioCtx, kind);
  }

  private startStatsPolling(): void {
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = setInterval(() => {
      if (this.closed || this.status !== 'connected' || this.peers.size === 0) return;
      void Promise.all(
        Array.from(this.peers.values()).map(async (peer) => {
          if (peer.pc.connectionState !== 'connected') return false;
          try {
            const report = await peer.pc.getStats();
            let activePair: { currentRoundTripTime?: number; localCandidateId?: string; remoteCandidateId?: string } | null = null;
            const candidates = new Map<string, { candidateType?: string }>();
            report.forEach((stat) => {
              if (stat.type === 'local-candidate' || stat.type === 'remote-candidate') {
                candidates.set(stat.id, stat as { candidateType?: string });
              } else if (stat.type === 'candidate-pair') {
                const pair = stat as { state?: string; nominated?: boolean; currentRoundTripTime?: number; localCandidateId?: string; remoteCandidateId?: string };
                if (pair.state === 'succeeded' && (pair.nominated || !activePair)) {
                  activePair = pair;
                }
              }
            });
            if (!activePair) return false;
            const pair = activePair as { currentRoundTripTime?: number; localCandidateId?: string; remoteCandidateId?: string };
            const nextRtt = typeof pair.currentRoundTripTime === 'number' && Number.isFinite(pair.currentRoundTripTime)
              ? Math.max(1, Math.round(pair.currentRoundTripTime * 1000))
              : peer.rttMs;
            const localType = pair.localCandidateId ? candidates.get(pair.localCandidateId)?.candidateType : undefined;
            const remoteType = pair.remoteCandidateId ? candidates.get(pair.remoteCandidateId)?.candidateType : undefined;
            const nextTransport: 'p2p' | 'relay' = (localType === 'relay' || remoteType === 'relay') ? 'relay' : 'p2p';
            const changed = peer.rttMs !== nextRtt || peer.transportType !== nextTransport;
            peer.rttMs = nextRtt;
            peer.transportType = nextTransport;
            return changed;
          } catch {
            return false;
          }
        })
      ).then((flags) => {
        if (!this.closed && flags.some(Boolean)) this.emit();
      });
    }, 3_000);
  }

  public setMuted(next: boolean): void {
    const changed = this.muted !== next;
    this.muted = next;
    if (this.vadGateGain && this.audioCtx && next) {
      this.vadGateGain.gain.setTargetAtTime(0, this.audioCtx.currentTime, 0.01);
    }
    if (next) this.speaking = false;
    if (changed) this.maybeChime(next ? 'mute' : 'unmute');
    this.sendSignal({ type: 'state', from: this.clientId, name: this.displayName, muted: next });
    this.emit();
  }

  public setTalkMode(mode: VoiceTalkMode): void {
    this.talkMode = mode;
    if (mode === 'ptt') {
      this.pttPressed = false;
      if (this.vadGateGain && this.audioCtx) {
        this.vadGateGain.gain.setTargetAtTime(0, this.audioCtx.currentTime, 0.01);
      }
      this.speaking = false;
    }
    this.emit();
  }

  public setPttPressed(pressed: boolean): void {
    if (this.talkMode !== 'ptt' || this.pttPressed === pressed) return;
    this.pttPressed = pressed;
    if (this.vadGateGain && this.audioCtx) {
      const target = !this.muted && pressed ? 1 : 0;
      this.vadGateGain.gain.setTargetAtTime(target, this.audioCtx.currentTime, 0.01);
    }
    if (!pressed) this.speaking = false;
    this.emit();
  }

  public setChimeEnabled(enabled: boolean): void {
    this.chimeEnabled = enabled;
    this.emit();
  }

  public setDeafened(next: boolean): void {
    this.deafened = next;
    for (const peer of this.peers.values()) {
      this.applyPeerVolume(peer);
    }
    this.emit();
  }

  public setVadThreshold(value: number): void {
    this.vadThreshold = Math.max(0, Math.min(40, Math.round(value)));
    this.emit();
  }

  public setMicLoopback(enabled: boolean): void {
    this.micLoopback = enabled;
    if (this.loopbackGain && this.audioCtx) {
      if (this.audioCtx.state === 'suspended') {
        void this.audioCtx.resume().catch(() => undefined);
      }
      this.loopbackGain.gain.setTargetAtTime(enabled ? 0.85 : 0, this.audioCtx.currentTime, 0.02);
    }
    this.emit();
  }

  public setPeerVolume(peerId: string, volume: number): void {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    peer.volume = Math.max(0, Math.min(200, Math.round(volume)));
    this.applyPeerVolume(peer);
    this.emit();
  }

  public setPeerLocalMuted(peerId: string, muted: boolean): void {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    peer.localMuted = muted;
    this.applyPeerVolume(peer);
    this.emit();
  }

  private applyPeerVolume(peer: PeerRecord): void {
    const effective = this.deafened || peer.localMuted ? 0 : peer.volume / 100;
    if (peer.gainNode) {
      peer.gainNode.gain.value = effective;
    } else if (peer.audioEl) {
      peer.audioEl.muted = effective === 0;
      peer.audioEl.volume = Math.min(1, effective);
    }
  }

  private async cleanupResources(): Promise<void> {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    if (this.meterTimer) { clearInterval(this.meterTimer); this.meterTimer = null; }
    if (this.statsTimer) { clearInterval(this.statsTimer); this.statsTimer = null; }

    for (const id of Array.from(this.peers.keys())) {
      this.removePeer(id);
    }
    this.earlyIceByPeer.clear();

    if (this.ws) {
      const wsRef = this.ws;
      this.ws = null;
      try { wsRef.close(); } catch { /* ignore */ }
    }
    this.mqttReady = false;
    this.mqttBuf = new Uint8Array(0);

    try { this.localSourceNode?.disconnect(); } catch { /* ignore */ }
    try { this.localAnalyser?.disconnect(); } catch { /* ignore */ }
    try { this.vadGateGain?.disconnect(); } catch { /* ignore */ }
    try { this.loopbackGain?.disconnect(); } catch { /* ignore */ }
    this.localSourceNode = null;
    this.localAnalyser = null;
    this.vadGateGain = null;
    this.outboundDest = null;
    this.outboundStream = null;
    this.loopbackGain = null;

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        try { track.stop(); } catch { /* ignore */ }
      }
      this.localStream = null;
    }

    if (this.audioCtx) {
      const ctxRef = this.audioCtx;
      this.audioCtx = null;
      await ctxRef.close().catch(() => undefined);
    }
  }

  public async leave(): Promise<void> {
    this.closed = true;
    this.joinEpoch += 1;
    if (this.status === 'connected') {
      try {
        this.sendSignal({ type: 'leave', from: this.clientId });
      } catch {
        /* ignore */
      }
    }
    await this.cleanupResources();
    this.status = 'idle';
    this.roomCode = '';
    this.muted = false;
    this.deafened = false;
    this.speaking = false;
    this.micLevel = 0;
    this.micLoopback = false;
    this.errorMessage = undefined;
    this.emit();
  }
}
