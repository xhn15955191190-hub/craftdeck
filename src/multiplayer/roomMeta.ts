/** Room metadata contract for local AI teammate (host recognition). */

export type MultiplayerRoomMeta = {
  isMultiplayerRoom: true;
  hostPlayerName: string;
  hostUuid?: string;
  /** LAN listen port on the host machine; AI must use 127.0.0.1:lanPort. */
  lanPort: number;
  inviteCode?: string;
  sessionId: string;
  startedAt: string;
};

export type SingleplayerRoomMeta = {
  isMultiplayerRoom: false;
};

export type RoomMeta = MultiplayerRoomMeta | SingleplayerRoomMeta;

export function createHostRoomMeta(input: {
  hostPlayerName: string;
  hostUuid?: string;
  lanPort: number;
  inviteCode?: string;
  sessionId: string;
  startedAt?: string;
}): MultiplayerRoomMeta {
  return {
    isMultiplayerRoom: true,
    hostPlayerName: input.hostPlayerName.trim(),
    hostUuid: input.hostUuid,
    lanPort: input.lanPort,
    inviteCode: input.inviteCode,
    sessionId: input.sessionId,
    startedAt: input.startedAt ?? new Date().toISOString()
  };
}

export function clearRoomMeta(): SingleplayerRoomMeta {
  return { isMultiplayerRoom: false };
}

/** Bot / companion must always target loopback + real LAN port on the host. */
export function localAiConnectAddress(lanPort: number): { host: '127.0.0.1'; port: number } {
  return { host: '127.0.0.1', port: lanPort };
}
