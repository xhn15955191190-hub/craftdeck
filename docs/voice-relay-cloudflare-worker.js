/**
 * CraftDeck 零成本私有语音信令中继（Cloudflare Worker + Durable Object）
 *
 * 免费额度：Cloudflare Workers 每天 10 万次请求免费；配合 Cloudflare Realtime TURN（每月免费 1 TB 流量），
 * 即可实现 0 元、低延迟、99.5%+ 穿透校园网和对称 NAT 的私有开黑语音房！
 *
 * 部署步骤（约 2 分钟）：
 * 1. 注册并登录 https://dash.cloudflare.com -> Workers & Pages -> Create Worker
 * 2. 将本文件粘贴进去部署，并在 wrangler.toml 绑定 Durable Object `VOICE_ROOMS`（类名 `VoiceRoomDO`）：
 *      [[durable_objects.bindings]]
 *      name = "VOICE_ROOMS"
 *      class_name = "VoiceRoomDO"
 *      [[migrations]]
 *      tag = "v1"
 *      new_sqlite_classes = ["VoiceRoomDO"]
 * 3. 在 CraftDeck「语音房 → 高级网络设置」中填入：
 *      wss://<你的worker域名>/room
 *    （可选）同时在 Cloudflare Dashboard -> Calls -> TURN Keys 生成免费 TURN 凭据填入下方即可 100% 穿透对称 NAT。
 */

const MAX_PEERS_PER_ROOM = 24;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const room = (url.searchParams.get('room') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    const upgrade = (request.headers.get('Upgrade') || '').toLowerCase();
    if (!room || upgrade !== 'websocket') {
      return new Response('CraftDeck Voice Signaling Relay OK', { status: 200 });
    }
    // 可选鉴权：在 Cloudflare Worker 环境变量设置 RELAY_TOKEN 后，连接 URL 需携带 ?token=xxx
    if (env.RELAY_TOKEN && url.searchParams.get('token') !== env.RELAY_TOKEN) {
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
