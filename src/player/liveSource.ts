/*
 * One live MPEG-TS connection that remembers the last ~40 s of what it
 * received, and an mpegts.js loader that plays from it.
 *
 * Chrome's decoder fails the whole <video> on a single damaged video frame
 * (PIPELINE_ERROR_DECODE), and the only way back is a fresh MediaSource.
 * Reconnecting for that took ~5 s: drop the connection, wait so the
 * provider frees the slot, connect, and buffer again from nothing — and the
 * new connection is sometimes a slow one. With the bytes kept here, a new
 * player can start right after the damaged frame from memory instead, with
 * the rest of the buffer still in hand and the connection never dropped.
 */

/** Media to keep behind the newest video received. The player runs up to
 *  ~30 s behind it (the provider's connect backlog), so keep more than that. */
const KEEP_MS = 40_000;
/** Memory cap, whatever the bitrate. */
const KEEP_BYTES = 64 * 1024 * 1024;
const TS = 188;

interface Chunk { offset: number; data: Uint8Array }
/** A video PES that starts in the stream: its first packet's offset and its PTS (90 kHz). */
interface VideoMark { offset: number; pts: number }

type Listener = {
  data: (chunk: Uint8Array) => void;
  end: (reason: string) => void;
};

export class LiveTsSource {
  private readonly ac = new AbortController();
  private chunks: Chunk[] = [];
  private marks: VideoMark[] = [];
  private received = 0;
  private stored = 0;
  /** Bytes of a packet split across network chunks. */
  private carry = new Uint8Array(0);
  private listener: Listener | null = null;
  private ended: string | null = null;
  private started = false;

  constructor(private readonly url: string) {}

  private start() {
    if (this.started) return;
    this.started = true;
    void this.read();
  }

  private async read() {
    try {
      const res = await fetch(this.url, { signal: this.ac.signal, referrerPolicy: 'no-referrer-when-downgrade' });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.length) this.push(value);
      }
      this.finish('stream ended');
    } catch (e) {
      if (this.ac.signal.aborted) return;
      this.finish((e as Error)?.message || 'network error');
    }
  }

  private finish(reason: string) {
    if (this.ended) return;
    this.ended = reason;
    this.listener?.end(reason);
  }

  private push(data: Uint8Array) {
    const offset = this.received;
    this.received += data.length;
    this.index(data, offset);
    this.chunks.push({ offset, data });
    this.stored += data.length;
    this.trim();
    this.listener?.data(data);
  }

  /** Note where video PES packets start, and their PTS. */
  private index(data: Uint8Array, offset: number) {
    const carried = this.carry.length;
    let buf = data;
    if (carried) {
      buf = new Uint8Array(carried + data.length);
      buf.set(this.carry);
      buf.set(data, carried);
    }
    const base = offset - carried; // stream offset of buf[0]
    let o = 0;
    while (o + TS <= buf.length) {
      if (buf[o] !== 0x47) { o++; continue; } // resync
      if (buf[o + 1] & 0x40) { // payload unit start
        const afc = (buf[o + 3] >> 4) & 3;
        let p = o + 4;
        if (afc & 2) p += 1 + buf[o + 4];
        // PES with a video stream id (0xE0–0xEF) and a PTS.
        if ((afc & 1) && p + 14 <= o + TS && buf[p] === 0 && buf[p + 1] === 0 && buf[p + 2] === 1
          && (buf[p + 3] & 0xf0) === 0xe0 && (buf[p + 7] & 0x80)) {
          const pts = (buf[p + 9] & 0x0e) * 536870912 + buf[p + 10] * 4194304
            + (buf[p + 11] & 0xfe) * 16384 + buf[p + 12] * 128 + (buf[p + 13] >> 1);
          const last = this.marks[this.marks.length - 1];
          // A jump back (timestamp wrap, a new programme feed): earlier marks no longer compare.
          if (last && pts < last.pts - 90 * 5000) this.marks = [];
          this.marks.push({ offset: base + o, pts });
        }
      }
      o += TS;
    }
    this.carry = buf.slice(o);
  }

  private trim() {
    const newest = this.marks[this.marks.length - 1]?.pts;
    let keepFrom = 0;
    if (newest !== undefined) {
      const m = this.marks.find((x) => x.pts >= newest - KEEP_MS * 90);
      if (m) keepFrom = m.offset;
    }
    while (this.chunks.length > 1) {
      const c = this.chunks[0];
      const over = this.stored > KEEP_BYTES;
      if (!over && c.offset + c.data.length > keepFrom) break;
      this.chunks.shift();
      this.stored -= c.data.length;
    }
    const oldest = this.chunks[0]?.offset ?? 0;
    while (this.marks.length && this.marks[0].offset < oldest) this.marks.shift();
  }

  /**
   * Where to start a new player so that it begins after `pts` (90 kHz): the
   * first video PES past it that is still in memory, or null if there is
   * none yet / it has been dropped already.
   */
  offsetAfter(pts: number): number | null {
    if (!this.marks.length || this.marks[0].pts > pts) return null;
    const m = this.marks.find((x) => x.pts > pts);
    return m ? m.offset : null;
  }

  get isEnded() { return this.ended !== null; }

  /** PTS (90 kHz) of the newest video received; null before any. */
  get newestPts(): number | null { return this.marks[this.marks.length - 1]?.pts ?? null; }

  /** Feed `listener` from `offset` (0: from the start of the connection). */
  private subscribe(offset: number, listener: Listener) {
    this.listener = listener;
    this.start();
    // Hand over what is in memory from `offset` in one piece, then live data.
    const parts: Uint8Array[] = [];
    for (const c of this.chunks) {
      const end = c.offset + c.data.length;
      if (end <= offset) continue;
      parts.push(c.offset >= offset ? c.data : c.data.subarray(offset - c.offset));
    }
    if (parts.length) {
      const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0;
      for (const p of parts) { all.set(p, o); o += p.length; }
      listener.data(all);
    }
    if (this.ended) listener.end(this.ended);
  }

  private unsubscribe(listener: Listener) {
    if (this.listener === listener) this.listener = null;
  }

  close() {
    this.listener = null;
    this.chunks = [];
    this.marks = [];
    this.stored = 0;
    this.ac.abort();
  }

  /**
   * An mpegts.js loader class (config.customLoader) that plays this source
   * from `offset`. mpegts.js creates it itself, hence a class per start point.
   */
  loaderFrom(offset: number) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const source = this;
    return class LiveTsLoader {
      _status = 0; // LoaderStatus.kIdle
      _needStash = true;
      private received = 0;
      private listener: Listener | null = null;
      onContentLengthKnown: ((n: number) => void) | null = null;
      onURLRedirect: ((url: string) => void) | null = null;
      onDataArrival: ((chunk: ArrayBuffer, byteStart: number, receivedLength?: number) => void) | null = null;
      onError: ((type: string, info: { code: number; msg: string }) => void) | null = null;
      onComplete: ((from: number, to: number) => void) | null = null;

      get type() { return 'live-ts-memory'; }
      get status() { return this._status; }
      get needStashBuffer() { return this._needStash; }
      isWorking() { return this._status === 1 || this._status === 2; }

      open() {
        this._status = 1; // kConnecting
        const listener: Listener = {
          data: (chunk) => {
            if (this.listener !== listener) return;
            this._status = 2; // kBuffering
            const byteStart = this.received;
            this.received += chunk.length;
            // mpegts.js keeps and slices what it is given: hand it its own copy.
            this.onDataArrival?.(chunk.slice().buffer, byteStart, this.received);
          },
          end: (reason) => {
            if (this.listener !== listener) return;
            this._status = 3; // kError
            // Reported as an error, not completion: a live stream that
            // stops needs a new connection, and the player decides that.
            this.onError?.('Exception', { code: -1, msg: reason });
          },
        };
        this.listener = listener;
        // After open() returns: mpegts.js finishes setting up first.
        queueMicrotask(() => { if (this.listener === listener) source.subscribe(offset, listener); });
      }

      abort() {
        if (this.listener) source.unsubscribe(this.listener);
        this.listener = null;
        if (this.isWorking()) this._status = 0;
      }

      destroy() {
        this.abort();
        this._status = 0;
        this.onContentLengthKnown = null;
        this.onURLRedirect = null;
        this.onDataArrival = null;
        this.onError = null;
        this.onComplete = null;
      }
    };
  }
}
