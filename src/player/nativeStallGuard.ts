// Stall handling for the TV's own player (a <video> element given the stream
// URL directly). The web player has its own cushion in usePlayback; without
// one here, a TV player starts with ~3 s buffered and plays right at the live
// edge, so every delivery hiccup longer than that freezes the picture, and
// the browser resumes as soon as a fraction of a second arrives — only to
// freeze again. And when the provider stops sending without closing the
// connection, many TV browsers just sit there.

/** Seconds buffered ahead of the playhead in the range it is in. */
export function bufferedAhead(v: HTMLVideoElement) {
  const t = v.currentTime;
  for (let i = 0; i < v.buffered.length; i++) {
    const start = v.buffered.start(i);
    const end = v.buffered.end(i);
    if (end > t && start <= Math.max(t, v.buffered.start(0)) + 0.3) return end - Math.max(t, start);
  }
  return 0;
}

export interface NativeStallGuardOptions {
  /** Playback has started on this attempt and it is still the current one. */
  isPlaying: () => boolean;
  /** Resume after a stall once this much is buffered… */
  cushionS: number;
  /** …or after this long, whatever is buffered. */
  maxHoldMs: number;
  /** No new data for this long (and the picture not moving): reconnect. */
  deadMs: number;
  onHold: (ahead: number) => void;
  onResume: (waitedMs: number, ahead: number) => void;
  onDead: (reason: string) => void;
  play: () => void;
}

export function guardNativeStalls(v: HTMLVideoElement, o: NativeStallGuardOptions) {
  let holding = false;
  let holdStart = 0;
  let lastEnd = -1;
  let lastDataAt = Date.now();
  let lastTime = v.currentTime;
  let lastTimeAt = Date.now();

  const startHold = () => {
    if (holding) return;
    holding = true;
    holdStart = Date.now();
    o.onHold(bufferedAhead(v));
    v.pause();
  };

  const onWaiting = () => {
    if (!o.isPlaying() || v.paused || holding) return;
    // Waiting with data buffered is a decoder or seek hiccup, not a stall.
    if (bufferedAhead(v) >= 0.5) return;
    startHold();
  };

  const tick = window.setInterval(() => {
    const now = Date.now();
    const end = v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0;
    if (end > lastEnd + 0.01) {
      lastEnd = end;
      lastDataAt = now;
    }
    if (Math.abs(v.currentTime - lastTime) > 0.05 || v.paused) {
      lastTime = v.currentTime;
      lastTimeAt = now;
    }
    if (!o.isPlaying()) {
      lastDataAt = now;
      return;
    }

    if (holding) {
      const ahead = bufferedAhead(v);
      const waited = now - holdStart;
      if (now - lastDataAt >= o.deadMs) {
        holding = false;
        o.onDead(`no stream data for ${Math.round((now - lastDataAt) / 1000)}s`);
        return;
      }
      if (ahead < o.cushionS && waited < o.maxHoldMs) return;
      holding = false;
      o.onResume(waited, ahead);
      o.play();
      return;
    }

    if (v.paused) return;
    // Some TV browsers never fire 'waiting': a picture that hasn't moved for
    // 1.5 s with nothing buffered is a stall all the same.
    if (now - lastTimeAt >= 1500 && bufferedAhead(v) < 0.5) {
      if (now - lastDataAt >= o.deadMs) {
        o.onDead(`no stream data for ${Math.round((now - lastDataAt) / 1000)}s`);
        return;
      }
      startHold();
    }
  }, 250);

  v.addEventListener('waiting', onWaiting);
  return () => {
    window.clearInterval(tick);
    v.removeEventListener('waiting', onWaiting);
  };
}
