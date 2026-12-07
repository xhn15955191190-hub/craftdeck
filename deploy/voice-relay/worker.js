/**
 * CraftDeck 零成本私有语音信令 + Realtime TURN 签发中继（Cloudflare Worker + Durable Object）
 *
 * 免费额度：
 * - Cloudflare Workers：每天 10 万次请求免费
 * - Cloudflare Realtime TURN：每月 1 TB 流量免费（校园网 / 对称 NAT 99.5%+ 秒穿透）
 *
 * 一键部署：在当前目录运行 `npx wrangler login && npx wrangler deploy`
 * 详细步骤见 deploy/voice-relay/README.md
 */

const MAX_PEERS_PER_ROOM = 24;

function isAuthorized(url, env) {
  if (!env.RELAY_TOKEN) return true;
  return url.searchParams.get('token') === env.RELAY_TOKEN;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 1. 短期 TURN 凭据签发接口（可选：配置 CF_TURN_KEY_ID + CF_TURN_API_TOKEN 后自动启用）
    if (url.pathname === '/turn') {
      if (!isAuthorized(url, env)) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (!env.CF_TURN_KEY_ID || !env.CF_TURN_API_TOKEN) {
        return new Response(JSON.stringify({ iceServers: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
        });
      }
      const ttl = Math.max(60, Math.min(86400, Number(env.CF_TURN_TTL_SECONDS) || 3600));
      const cfRes = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.CF_TURN_KEY_ID)}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ ttl })
        }
      );
      if (!cfRes.ok) {
        return new Response(JSON.stringify({ iceServers: [], error: `CF TURN HTTP ${cfRes.status}` }), {
          status: 502,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
        });
      }
      const data = await cfRes.json();
      const iceServers = Array.isArray(data?.iceServers)
        ? data.iceServers
        : data?.iceServers
          ? [data.iceServers]
          : [];
      return new Response(JSON.stringify({ iceServers }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
      });
    }

    // 2. WebSocket 语音房间信令
    const room = (url.searchParams.get('room') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    const upgrade = (request.headers.get('Upgrade') || '').toLowerCase();
    if (!room || upgrade !== 'websocket') {
      return new Response('CraftDeck Voice Relay OK', { status: 200 });
    }
    if (!isAuthorized(url, env)) {
      return new Response('Unauthorized', { status: 401 });
    }
    const id = env.VOICE_ROOMS.idFromName(room);
    return env.VOICE_ROOMS.get(id).fetch(request);
  }
};

export class VoiceRoomDO {
  constructor(state) {
    this.state = state;
  }

  async fetch() {
    if (this.state.getWebSockets().length >= MAX_PEERS_PER_ROOM) {
      return new Response('Room full', { status: 429 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > 65536) return;
    let parsed;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.from !== 'string') return;
    const fromId = parsed.from.slice(0, 64);
    const attachment = ws.deserializeAttachment?.() || {};
    if (!attachment.clientId) {
      ws.serializeAttachment?.({ clientId: fromId });
    }
    const targetId = typeof parsed.to === 'string' ? parsed.to.slice(0, 64) : '';

    for (const peer of this.state.getWebSockets()) {
      if (peer === ws) continue;
      if (targetId) {
        const peerAtt = peer.deserializeAttachment?.() || {};
        if (peerAtt.clientId && peerAtt.clientId !== targetId) continue;
      }
      try {
        peer.send(message);
      } catch {
        /* ignore closed socket */
      }
    }
  }

  notifyLeave(ws) {
    const att = ws.deserializeAttachment?.() || {};
    if (att.clientId) {
      const leaveMsg = JSON.stringify({ type: 'leave', from: att.clientId });
      for (const peer of this.state.getWebSockets()) {
        if (peer === ws) continue;
        try {
          peer.send(leaveMsg);
        } catch {
          /* ignore */
        }
      }
    }
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }

  async webSocketClose(ws) {
    this.notifyLeave(ws);
  }

  async webSocketError(ws) {
    this.notifyLeave(ws);
  }
}
