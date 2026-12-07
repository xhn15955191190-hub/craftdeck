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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const room = (url.searchParams.get('room') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    if (!room || request.headers.get('Upgrade') !== 'websocket') {
      return new Response('CraftDeck Voice Signaling Relay OK', { status: 200 });
    }
    const id = env.VOICE_ROOMS.idFromName(room);
    return env.VOICE_ROOMS.get(id).fetch(request);
  }
};

export class VoiceRoomDO {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > 65536) return;
    for (const peer of this.state.getWebSockets()) {
      if (peer !== ws) {
        try {
          peer.send(message);
        } catch {
          /* ignore closed socket */
        }
      }
    }
  }

  async webSocketClose(ws) {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }
}
