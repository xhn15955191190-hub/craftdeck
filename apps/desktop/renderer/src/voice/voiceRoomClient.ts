import {
  MQTT_PACKET,
  decodeMqttPackets,
  deriveVoiceTopicKey,
  encodeMqttConnect,
  encodeMqttPingReq,
  encodeMqttPublish,
  encodeMqttSubscribe
} from '../../../../../src/launcher/mqttLite.js';

export type VoicePeerState = {
  id: string;
  name: string;
  muted: boolean;
  speaking: boolean;
  volume: number; // 0..200
  localMuted: boolean;
  connectionState: RTCPeerConnectionState | 'connecting';
};

export type VoiceRoomSnapshot = {
  status: 'idle' | 'connecting' | 'connected' | 'error';
  roomCode: string;
  relayMode: 'default-p2p' | 'custom-ws';
  muted: boolean;
  deafened: boolean;
  speaking: boolean;
  micLevel: number; // 0..100
  vadThreshold: number; // 0..60
  micLoopback: boolean;
  peers: VoicePeerState[];
  error?: string;
};

export type VoiceJoinConfig = {
  roomCode: string;
  displayName: string;
  inputDeviceId?: string;
  outputDeviceId?: string;
  signalingUrl?: string;
  turnUrl?: string;
  turnUsername?: string;
  turnCredential?: string;
  vadThreshold?: number;
};

type SignalPacket =
  | { type: 'join'; from: string; name: string; muted: boolean }
  | { type: 'presence'; from: string; to: string; name: string; muted: boolean }
  | { type: 'state'; from: string; muted: boolean }
  | { type: 'leave'; from: string }
  | { type: 'offer'; from: string; to: string; sdp: RTCSessionDescriptionInit }
  | { type: 'answer'; from: string; to: string; sdp: RTCSessionDescriptionInit }
  | { type: 'ice'; from: string; to: string; candidate: RTCIceCandidateInit };

type PeerRecord = {
  state: VoicePeerState;
  pc: RTCPeerConnection;
  audioEl?: HTMLAudioElement;
  gainNode?: GainNode;
  analyser?: AnalyserNode;
  freqBuf?: Uint8Array<ArrayBuffer>;
  pendingIce: RTCIceCandidateInit[];
  remoteDescSet: boolean;
};

const DEFAULT_MQTT_WSS = 'wss://broker.emqx.io:8084/mqtt';
const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.miwifi.com:3478', 'stun:stun.qq.com:3478'] },
  { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }
];

export class VoiceRoomClient {
  private readonly clientId: string;
  private readonly onSnapshot: (snap: VoiceRoomSnapshot) => void;
  private status: VoiceRoomSnapshot['status'] = 'idle';
  private roomCode = '';
  private displayName = 'Player';
  private topic = '';
  private relayMode: 'default-p2p' | 'custom-ws' = 'default-p2p';
  private ws: WebSocket | null = null;
  private mqttBuffer = new Uint8Array(0);
  private mqttReady = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private meterTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  private localStream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private localAnalyser: AnalyserNode | null = null;
  private localFreqBuf: Uint8Array<ArrayBuffer> | null = null;
  private loopbackGain: GainNode | null = null;
  private outputDeviceId = '';

  private iceServers: RTCIceServer[] = DEFAULT_STUN_SERVERS;
  private peers = new Map<string, PeerRecord>();

  private muted = false;
  private deafened = false;
  private speaking = false;
  private micLevel = 0;
  private vadThreshold = 8;
  private lastAboveVadAt = 0;
  private micLoopback = false;
  private error?: string;
  private closed = false;

  constructor(onSnapshot: (snap: VoiceRoomSnapshot) => void) {
    this.onSnapshot = onSnapshot;
    const rand = typeof crypto?.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
    this.clientId = `cd-${rand}`;
  }

  getSnapshot(): VoiceRoomSnapshot {
    return {
      status: this.status,
      roomCode: this.roomCode,
      relayMode: this.relayMode,
      muted: this.muted,
      deafened: this.deafened,
      speaking: this.speaking,
      micLevel: this.micLevel,
      vadThreshold: this.vadThreshold,
      micLoopback: this.micLoopback,
      peers: Array.from(this.peers.values()).map((p) => ({ ...p.state })),
      ...(this.error ? { error: this.error } : {})
    };
  }

  private emit(): void {
    this.onSnapshot(this.getSnapshot());
  }

  async join(config: VoiceJoinConfig): Promise<void> {
    await this.leave();
    this.closed = false;
    this.roomCode = config.roomCode.trim().toUpperCase();
    this.displayName = config.displayName.trim() || 'Player';
    this.outputDeviceId = config.outputDeviceId || '';
    this.vadThreshold = Math.max(0, Math.min(60, config.vadThreshold ?? this.vadThreshold));
    this.error = undefined;
    this.status = 'connecting';
    this.emit();

    this.iceServers = [...DEFAULT_STUN_SERVERS];
    if (config.turnUrl?.trim()) {
      this.iceServers.push({
        urls: config.turnUrl.trim(),
        ...(config.turnUsername?.trim() ? { username: config.turnUsername.trim() } : {}),
        ...(config.turnCredential?.trim() ? { credential: config.turnCredential.trim() } : {})
      });
    }

    try {
      await this.initLocalAudio(config.inputDeviceId);
    } catch (err) {
      this.status = 'error';
      this.error = err instanceof Error && err.name === 'NotAllowedError'
        ? '未获得麦克风权限，请检查 Windows 麦克风隐私设置'
        : '无法打开麦克风设备，请确认麦克风已连接';
      this.emit();
      throw new Error(this.error);
    }

    const topicKey = await deriveVoiceTopicKey(this.roomCode);
    this.topic = `craftdeck/voice/v1/${topicKey}`;

    const customUrl = config.signalingUrl?.trim() || '';
    this.relayMode = customUrl ? 'custom-ws' : 'default-p2p';

    await this.connectSignaling(customUrl, topicKey);
    this.startAudioMetering();
  }

  private async initLocalAudio(inputDeviceId?: string): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('当前环境不支持麦克风采集');
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(inputDeviceId ? { deviceId: { ideal: inputDeviceId } } : {}),
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      },
      video: false
    });
    this.localStream = stream;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    this.audioCtx = ctx;
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    src.connect(analyser);
    this.localAnalyser = analyser;
    this.localFreqBuf = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));

    const loopGain = ctx.createGain();
    loopGain.gain.value = 0;
    src.connect(loopGain);
    loopGain.connect(ctx.destination);
    this.loopbackGain = loopGain;
  }

  private async connectSignaling(customUrl: string, topicKey: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (message: string) => {
        if (!settled) {
          settled = true;
          this.status = 'error';
          this.error = message;
          this.emit();
          reject(new Error(message));
        }
      };

      const connectTimeout = setTimeout(() => fail('语音信令连接超时，请检查网络或配置自定义信令地址'), 10_000);

      let ws: WebSocket;
      try {
        if (customUrl) {
          const parsed = new URL(customUrl);
          parsed.searchParams.set('room', topicKey);
          ws = new WebSocket(parsed.toString());
        } else {
          ws = new WebSocket(DEFAULT_MQTT_WSS, 'mqtt');
          ws.binaryType = 'arraybuffer';
        }
      } catch {
        clearTimeout(connectTimeout);
        fail('语音信令地址格式无效');
        return;
      }

      this.ws = ws;
      this.mqttBuffer = new Uint8Array(0);
      this.mqttReady = false;

      ws.onopen = () => {
        if (this.closed) {
          ws.close();
          return;
        }
        if (customUrl) {
          clearTimeout(connectTimeout);
          this.status = 'connected';
          this.emit();
          this.sendSignal({ type: 'join', from: this.clientId, name: this.displayName, muted: this.muted });
          this.startHeartbeat();
          if (!settled) {
            settled = true;
            resolve();
          }
          return;
        }
        // MQTT 3.1.1 CONNECT
        ws.send(encodeMqttConnect(this.clientId, 30));
      };

      ws.onmessage = (event) => {
        if (this.closed) return;
        if (customUrl) {
          if (typeof event.data === 'string') this.handleRawJson(event.data);
          return;
        }
        if (!(event.data instanceof ArrayBuffer)) return;
        const incoming = new Uint8Array(event.data);
        const merged = new Uint8Array(this.mqttBuffer.length + incoming.length);
        merged.set(this.mqttBuffer, 0);
        merged.set(incoming, this.mqttBuffer.length);
        const decoded = decodeMqttPackets(merged);
        this.mqttBuffer = new Uint8Array(decoded.remaining);

        for (const pkt of decoded.packets) {
          if (pkt.type === MQTT_PACKET.CONNACK && !this.mqttReady) {
            this.mqttReady = true;
            ws.send(encodeMqttSubscribe(1, this.topic));
            this.pingTimer = setInterval(() => {
              if (this.ws?.readyState === WebSocket.OPEN) {
                this.ws.send(encodeMqttPingReq());
              }
            }, 20_000);
          } else if (pkt.type === MQTT_PACKET.SUBACK) {
            clearTimeout(connectTimeout);
            this.status = 'connected';
            this.emit();
            this.sendSignal({ type: 'join', from: this.clientId, name: this.displayName, muted: this.muted });
            this.startHeartbeat();
            if (!settled) {
              settled = true;
              resolve();
            }
          } else if (pkt.type === MQTT_PACKET.PUBLISH && pkt.payload) {
            this.handleRawJson(pkt.payload);
          }
        }
      };

      ws.onerror = () => {
        clearTimeout(connectTimeout);
        fail('语音信令服务器连接失败，请检查网络或稍后重试');
      };

      ws.onclose = () => {
        clearTimeout(connectTimeout);
        if (!settled) {
          fail('语音信令连接已中断');
        } else if (!this.closed && this.status === 'connected') {
          this.status = 'error';
          this.error = '语音连接已断开，请重新加入房间';
          this.emit();
        }
      };
    });
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (this.status === 'connected') {
        this.sendSignal({ type: 'state', from: this.clientId, muted: this.muted });
      }
    }, 12_000);
  }

  private sendSignal(packet: SignalPacket): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const json = JSON.stringify(packet);
    if (this.relayMode === 'custom-ws') {
      this.ws.send(json);
    } else if (this.mqttReady) {
      this.ws.send(encodeMqttPublish(this.topic, json));
    }
  }

  private handleRawJson(raw: string): void {
    let msg: SignalPacket;
    try {
      msg = JSON.parse(raw) as SignalPacket;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.from !== 'string' || msg.from === this.clientId) return;
    if ('to' in msg && msg.to && msg.to !== this.clientId) return;

    switch (msg.type) {
      case 'join': {
        const peer = this.ensurePeer(msg.from, msg.name, msg.muted);
        peer.state.name = msg.name;
        peer.state.muted = msg.muted;
        this.sendSignal({ type: 'presence', from: this.clientId, to: msg.from, name: this.displayName, muted: this.muted });
        if (this.clientId > msg.from) {
          void this.createAndSendOffer(peer);
        }
        this.emit();
        break;
      }
      case 'presence': {
        const peer = this.ensurePeer(msg.from, msg.name, msg.muted);
        peer.state.name = msg.name;
        peer.state.muted = msg.muted;
        if (this.clientId > msg.from && peer.pc.signalingState === 'stable' && !peer.remoteDescSet) {
          void this.createAndSendOffer(peer);
        }
        this.emit();
        break;
      }
      case 'state': {
        const peer = this.peers.get(msg.from);
        if (peer) {
          peer.state.muted = msg.muted;
          this.emit();
        }
        break;
      }
      case 'leave': {
        this.removePeer(msg.from);
        this.emit();
        break;
      }
      case 'offer': {
        void this.handleOffer(msg.from, msg.sdp);
        break;
      }
      case 'answer': {
        void this.handleAnswer(msg.from, msg.sdp);
        break;
      }
      case 'ice': {
        void this.handleIce(msg.from, msg.candidate);
        break;
      }
    }
  }

  private ensurePeer(peerId: string, name: string, muted: boolean): PeerRecord {
    const existing = this.peers.get(peerId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const record: PeerRecord = {
      state: {
        id: peerId,
        name: name || 'Player',
        muted,
        speaking: false,
        volume: 100,
        localMuted: false,
        connectionState: 'connecting'
      },
      pc,
      pendingIce: [],
      remoteDescSet: false
    };

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
    }

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.sendSignal({
          type: 'ice',
          from: this.clientId,
          to: peerId,
          candidate: e.candidate.toJSON()
        });
      }
    };

    pc.onconnectionstatechange = () => {
      record.state.connectionState = pc.connectionState;
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        record.state.speaking = false;
      }
      this.emit();
    };

    pc.ontrack = (event) => {
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      this.attachRemoteAudio(record, stream);
    };

    this.peers.set(peerId, record);
    return record;
  }

  private attachRemoteAudio(record: PeerRecord, stream: MediaStream): void {
    const audioEl = record.audioEl ?? new Audio();
    audioEl.autoplay = true;
    audioEl.srcObject = stream;
    record.audioEl = audioEl;

    if (this.outputDeviceId && typeof (audioEl as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }).setSinkId === 'function') {
      void (audioEl as HTMLAudioElement & { setSinkId: (id: string) => Promise<void> }).setSinkId(this.outputDeviceId).catch(() => undefined);
    }

    if (this.audioCtx) {
      try {
        const src = this.audioCtx.createMediaStreamSource(stream);
        const gain = this.audioCtx.createGain();
        const analyser = this.audioCtx.createAnalyser();
        analyser.fftSize = 256;
        src.connect(analyser);
        analyser.connect(gain);
        gain.connect(this.audioCtx.destination);
        audioEl.muted = true; // Route playback through GainNode so 0..200% volume works cleanly
        record.gainNode = gain;
        record.analyser = analyser;
        record.freqBuf = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
        this.applyPeerGain(record);
      } catch {
        audioEl.muted = this.deafened || record.state.localMuted;
      }
    }
    void audioEl.play().catch(() => undefined);
  }

  private applyPeerGain(record: PeerRecord): void {
    const effective = this.deafened || record.state.localMuted ? 0 : record.state.volume / 100;
    if (record.gainNode) {
      record.gainNode.gain.value = effective;
    } else if (record.audioEl) {
      record.audioEl.muted = effective === 0;
      record.audioEl.volume = Math.min(1, effective);
    }
  }

  private async createAndSendOffer(record: PeerRecord): Promise<void> {
    try {
      const offer = await record.pc.createOffer({ offerToReceiveAudio: true });
      await record.pc.setLocalDescription(offer);
      this.sendSignal({
        type: 'offer',
        from: this.clientId,
        to: record.state.id,
        sdp: offer
      });
    } catch {
      /* ignore race */
    }
  }

  private async handleOffer(from: string, sdp: RTCSessionDescriptionInit): Promise<void> {
    const record = this.ensurePeer(from, 'Player', false);
    try {
      await record.pc.setRemoteDescription(new RTCSessionDescription(sdp));
      record.remoteDescSet = true;
      for (const ice of record.pendingIce) {
        await record.pc.addIceCandidate(new RTCIceCandidate(ice)).catch(() => undefined);
      }
      record.pendingIce = [];
      const answer = await record.pc.createAnswer();
      await record.pc.setLocalDescription(answer);
      this.sendSignal({
        type: 'answer',
        from: this.clientId,
        to: from,
        sdp: answer
      });
    } catch {
      /* ignore malformed offer */
    }
  }

  private async handleAnswer(from: string, sdp: RTCSessionDescriptionInit): Promise<void> {
    const record = this.peers.get(from);
    if (!record) return;
    try {
      await record.pc.setRemoteDescription(new RTCSessionDescription(sdp));
      record.remoteDescSet = true;
      for (const ice of record.pendingIce) {
        await record.pc.addIceCandidate(new RTCIceCandidate(ice)).catch(() => undefined);
      }
      record.pendingIce = [];
    } catch {
      /* ignore stale answer */
    }
  }

  private async handleIce(from: string, candidate: RTCIceCandidateInit): Promise<void> {
    const record = this.peers.get(from);
    if (!record) return;
    if (!record.remoteDescSet) {
      record.pendingIce.push(candidate);
      return;
    }
    await record.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => undefined);
  }

  private removePeer(peerId: string): void {
    const record = this.peers.get(peerId);
    if (!record) return;
    record.pc.close();
    if (record.audioEl) {
      record.audioEl.pause();
      record.audioEl.srcObject = null;
    }
    this.peers.delete(peerId);
  }

  private measureAnalyser(analyser: AnalyserNode, buf: Uint8Array<ArrayBuffer>): number {
    analyser.getByteFrequencyData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i += 1) sum += buf[i]!;
    return Math.min(100, Math.round((sum / buf.length) * 1.4));
  }

  private startAudioMetering(): void {
    if (this.meterTimer) clearInterval(this.meterTimer);
    this.meterTimer = setInterval(() => {
      let changed = false;
      if (this.localAnalyser && this.localFreqBuf) {
        const lvl = this.muted ? 0 : this.measureAnalyser(this.localAnalyser, this.localFreqBuf);
        if (Math.abs(lvl - this.micLevel) >= 2) {
          this.micLevel = lvl;
          changed = true;
        }
        const now = Date.now();
        if (!this.muted && lvl >= this.vadThreshold) {
          this.lastAboveVadAt = now;
        }
        const gateOpen = !this.muted && (this.vadThreshold === 0 || now - this.lastAboveVadAt < 400);
        const nextSpeaking = !this.muted && lvl >= Math.max(6, this.vadThreshold);
        if (this.localStream) {
          for (const track of this.localStream.getAudioTracks()) {
            if (track.enabled !== gateOpen) track.enabled = gateOpen;
          }
        }
        if (nextSpeaking !== this.speaking) {
          this.speaking = nextSpeaking;
          changed = true;
        }
      }

      for (const record of this.peers.values()) {
        if (record.analyser && record.freqBuf) {
          const remoteLvl = record.state.muted || record.state.localMuted
            ? 0
            : this.measureAnalyser(record.analyser, record.freqBuf);
          const remoteSpeaking = remoteLvl >= 8;
          if (remoteSpeaking !== record.state.speaking) {
            record.state.speaking = remoteSpeaking;
            changed = true;
          }
        }
      }

      if (changed) this.emit();
    }, 90);
  }

  setMuted(next: boolean): void {
    this.muted = next;
    if (this.localStream) {
      for (const track of this.localStream.getAudioTracks()) {
        track.enabled = !next;
      }
    }
    if (next) this.speaking = false;
    this.sendSignal({ type: 'state', from: this.clientId, muted: this.muted });
    this.emit();
  }

  setDeafened(next: boolean): void {
    this.deafened = next;
    for (const record of this.peers.values()) {
      this.applyPeerGain(record);
    }
    this.emit();
  }

  setVadThreshold(threshold: number): void {
    this.vadThreshold = Math.max(0, Math.min(60, Math.round(threshold)));
    this.emit();
  }

  setMicLoopback(enabled: boolean): void {
    this.micLoopback = enabled;
    if (this.loopbackGain) {
      this.loopbackGain.gain.value = enabled ? 0.85 : 0;
    }
    this.emit();
  }

  setPeerVolume(peerId: string, volume: number): void {
    const record = this.peers.get(peerId);
    if (!record) return;
    record.state.volume = Math.max(0, Math.min(200, Math.round(volume)));
    this.applyPeerGain(record);
    this.emit();
  }

  setPeerLocalMuted(peerId: string, localMuted: boolean): void {
    const record = this.peers.get(peerId);
    if (!record) return;
    record.state.localMuted = localMuted;
    this.applyPeerGain(record);
    this.emit();
  }

  async leave(): Promise<void> {
    this.closed = true;
    if (this.status === 'connected') {
      this.sendSignal({ type: 'leave', from: this.clientId });
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.meterTimer) {
      clearInterval(this.meterTimer);
      this.meterTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
    for (const peerId of Array.from(this.peers.keys())) {
      this.removePeer(peerId);
    }
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) track.stop();
      this.localStream = null;
    }
    if (this.audioCtx) {
      await this.audioCtx.close().catch(() => undefined);
      this.audioCtx = null;
    }
    this.localAnalyser = null;
    this.localFreqBuf = null;
    this.loopbackGain = null;
    this.mqttReady = false;
    this.status = 'idle';
    this.roomCode = '';
    this.speaking = false;
    this.micLevel = 0;
    this.micLoopback = false;
    this.error = undefined;
    this.emit();
  }
}
