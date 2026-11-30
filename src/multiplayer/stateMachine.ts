/** Multiplayer session state machine (kernel-agnostic). */

export type MultiplayerPhase =
  | 'idle'
  | 'preparing_kernel'
  | 'host_waiting_lan'
  | 'host_starting'
  | 'hosting'
  | 'join_connecting'
  | 'joined'
  | 'stopping'
  | 'error';

export type MultiplayerRole = 'none' | 'host' | 'guest';

export type MultiplayerSnapshot = {
  phase: MultiplayerPhase;
  role: MultiplayerRole;
  inviteCode?: string;
  lanPort?: number;
  /** Remote join target for guest (virtual IP / hostname); never used for local AI. */
  remoteAddress?: { host: string; port: number };
  errorCode?: string;
  errorMessage?: string;
  sessionId?: string;
  kernelId: string;
};

export type MultiplayerEvent =
  | { type: 'PREPARE_KERNEL' }
  | { type: 'KERNEL_READY' }
  | { type: 'KERNEL_FAILED'; code: string; message: string }
  | { type: 'HOST_REQUEST'; lanPort?: number }
  | { type: 'LAN_PORT_FOUND'; lanPort: number }
  | { type: 'HOST_STARTED'; inviteCode: string; lanPort: number; sessionId: string }
  | { type: 'JOIN_REQUEST'; inviteCode: string }
  | { type: 'JOIN_STARTED'; inviteCode: string; sessionId: string }
  | { type: 'JOINED'; host: string; port: number }
  | { type: 'STOP' }
  | { type: 'STOPPED' }
  | { type: 'FAIL'; code: string; message: string };

const INITIAL: MultiplayerSnapshot = {
  phase: 'idle',
  role: 'none',
  kernelId: 'none'
};

export function createInitialSnapshot(kernelId = 'none'): MultiplayerSnapshot {
  return { ...INITIAL, kernelId };
}

export function reduceMultiplayer(
  state: MultiplayerSnapshot,
  event: MultiplayerEvent
): MultiplayerSnapshot {
  switch (event.type) {
    case 'PREPARE_KERNEL':
      if (state.phase !== 'idle' && state.phase !== 'error') return state;
      return {
        ...createInitialSnapshot(state.kernelId),
        phase: 'preparing_kernel',
        kernelId: state.kernelId
      };
    case 'KERNEL_READY':
      if (state.phase !== 'preparing_kernel') return state;
      return { ...state, phase: 'idle', errorCode: undefined, errorMessage: undefined };
    case 'KERNEL_FAILED':
      return {
        ...createInitialSnapshot(state.kernelId),
        phase: 'error',
        errorCode: event.code,
        errorMessage: event.message
      };
    case 'HOST_REQUEST':
      if (state.phase !== 'idle' && state.phase !== 'error') return state;
      if (event.lanPort == null) {
        return {
          ...createInitialSnapshot(state.kernelId),
          phase: 'host_waiting_lan',
          role: 'host',
          kernelId: state.kernelId
        };
      }
      return {
        ...createInitialSnapshot(state.kernelId),
        phase: 'host_starting',
        role: 'host',
        lanPort: event.lanPort,
        kernelId: state.kernelId
      };
    case 'LAN_PORT_FOUND':
      if (state.phase !== 'host_waiting_lan') return state;
      return { ...state, phase: 'host_starting', lanPort: event.lanPort };
    case 'HOST_STARTED':
      if (state.phase !== 'host_starting') return state;
      return {
        ...state,
        phase: 'hosting',
        role: 'host',
        inviteCode: event.inviteCode,
        lanPort: event.lanPort,
        sessionId: event.sessionId,
        errorCode: undefined,
        errorMessage: undefined
      };
    case 'JOIN_REQUEST':
      if (state.phase !== 'idle' && state.phase !== 'error') return state;
      return {
        ...createInitialSnapshot(state.kernelId),
        phase: 'join_connecting',
        role: 'guest',
        inviteCode: event.inviteCode,
        kernelId: state.kernelId
      };
    case 'JOIN_STARTED':
      if (state.phase !== 'join_connecting') return state;
      return {
        ...state,
        inviteCode: event.inviteCode,
        sessionId: event.sessionId
      };
    case 'JOINED':
      if (state.phase !== 'join_connecting') return state;
      return {
        ...state,
        phase: 'joined',
        remoteAddress: { host: event.host, port: event.port },
        errorCode: undefined,
        errorMessage: undefined
      };
    case 'STOP':
      if (state.phase === 'idle') return state;
      return { ...state, phase: 'stopping' };
    case 'STOPPED':
      return createInitialSnapshot(state.kernelId);
    case 'FAIL':
      return {
        ...state,
        phase: 'error',
        errorCode: event.code,
        errorMessage: event.message
      };
    default:
      return state;
  }
}
