/**
 * Zero-asset Web Audio API chime synthesizer for CraftDeck Voice Room.
 * Generates gentle KOOK/Discord-style notification tones with soft envelopes.
 */

export type VoiceChimeKind = 'join' | 'leave' | 'mute' | 'unmute';

function scheduleTone(
  ctx: AudioContext,
  freq: number,
  startOffsetSec: number,
  durationSec: number,
  peakGain: number,
  wave: OscillatorType = 'sine'
): void {
  const now = ctx.currentTime + startOffsetSec;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = wave;
  osc.frequency.setValueAtTime(freq, now);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.linearRampToValueAtTime(peakGain, now + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + durationSec + 0.02);
}

export function playVoiceChime(ctx: AudioContext | null, kind: VoiceChimeKind): void {
  if (!ctx || ctx.state === 'closed') return;
  try {
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
    switch (kind) {
      case 'join':
        // Warm rising fifth (C5 -> G5)
        scheduleTone(ctx, 523.25, 0, 0.11, 0.075, 'sine');
        scheduleTone(ctx, 783.99, 0.08, 0.16, 0.07, 'sine');
        break;
      case 'leave':
        // Gentle descending fourth (F5 -> C5)
        scheduleTone(ctx, 698.46, 0, 0.1, 0.065, 'sine');
        scheduleTone(ctx, 523.25, 0.075, 0.15, 0.06, 'sine');
        break;
      case 'mute':
        // Subtle low muted blip
        scheduleTone(ctx, 349.23, 0, 0.075, 0.055, 'triangle');
        break;
      case 'unmute':
        // Subtle crisp unmuted blip
        scheduleTone(ctx, 523.25, 0, 0.08, 0.055, 'triangle');
        break;
    }
  } catch {
    /* audio chimes are best-effort */
  }
}
