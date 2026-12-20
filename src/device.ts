import { EventEmitter } from 'events';
import HID from 'node-hid';
import sharp from 'sharp';
import {
  VENDOR_ID,
  PRODUCT_ID,
  OutCommand,
  OutCommandName,
  InCommand,
  InCommandName,
  buildPacket,
  buildFileTransferPackets,
  parsePacket,
  parseButtonPress,
  parseDeviceInfo,
  ButtonPressData,
} from './protocol';
import { buildButtonZip, ButtonConfig } from './zip';
import { dbg, dbgVerbose, info, hexDump, setDebugLevel, setDebugLogFile, type DebugLevel } from './debug';

export { setDebugLevel, setDebugLogFile, DebugLevel };

/**
 * Mode byte for OUT_SET_SMALL_WINDOW_DATA, confirmed from USBPcap captures
 * of Ulanzi Studio (see redphx/strmdck, jcalado/companion-surface-d200):
 *
 *   0   — CPU + RAM + GPU stats gauges
 *   1   — analog dial clock (device-rendered)
 *   2   — background image (needs SmallViewMode:2 + Icon on the 3_2 ZIP slot)
 *   200 — digital: time + "YYYY/MM/DD Weekday" suffix
 *   201 — digital: time + "Weekday" suffix
 *   202 — digital: time + "YYYY/MM/DD" suffix
 *   203 — digital: time only
 *
 * Payload format: `mode|cpu|mem|HH:MM:SS|gpu|24H|suffix`
 */
export enum SmallWindowMode {
  STATS = 0,
  DIAL = 1,
  BACKGROUND = 2,
  DIGITAL_DATE_TIME_WEEKDAY = 200,
  DIGITAL_TIME_WEEKDAY = 201,
  DIGITAL_TIME_DATE = 202,
  DIGITAL_TIME = 203,
}

/** @deprecated alias for DIAL */
const CLOCK = SmallWindowMode.DIAL;
export { CLOCK };

export interface LabelStyle {
  align?: 'top' | 'bottom' | 'center';
  color?: string; // hex color without '#', e.g. 'FFFFFF'
  fontName?: string;
  showTitle?: boolean;
  size?: number;
  weight?: number;
}

export interface SmallWindowData {
  mode?: SmallWindowMode;
  cpu?: number;
  mem?: number;
  gpu?: number;
  /** HH:MM:SS — defaults to current local time */
  time?: string;
  /** YYYY/MM/DD — used by modes 200/202 */
  date?: string;
  /** Weekday abbreviation ("Sun".."Sat") — used by modes 200/201 */
  weekday?: string;
  /** Display 12-hour clock on the device (default: 24-hour) */
  twelveHour?: boolean;
}

export interface InfoWindowEvent {
  mode: number; // 0=STATS, 1=CLOCK, 2=BACKGROUND
}

export interface UlanziD200Events {
  'button': (event: ButtonPressData) => void;
  'press': (index: number) => void;
  'release': (index: number) => void;
  'info-window': (event: InfoWindowEvent) => void;
  'device-info': (info: string) => void;
  'error': (error: Error) => void;
  'close': () => void;
  'disconnect': () => void;
  'reconnect': () => void;
}

export interface ReconnectOptions {
  /** Enable auto-reconnect when the device disconnects (default: false) */
  autoReconnect?: boolean;
  /** Delay in ms between reconnection attempts (default: 2000) */
  reconnectDelayMs?: number;
  /** Max reconnection attempts before giving up. 0 = infinite (default: 0) */
  maxAttempts?: number;
  /** Re-apply button state after reconnecting (default: true) */
  restoreState?: boolean;
  /**
   * After opening, wait this long for inbound traffic to confirm the
   * interface is the usable one; 0 disables the check (default: 0).
   *
   * Off by default because the D200 only reports once it has been
   * configured — a fresh handle stays silent, so a non-zero value here
   * costs this much per interface on every open and reconnect.
   */
  verifyMs?: number;
}

export declare interface UlanziD200 {
  on<E extends keyof UlanziD200Events>(event: E, listener: UlanziD200Events[E]): this;
  once<E extends keyof UlanziD200Events>(event: E, listener: UlanziD200Events[E]): this;
  off<E extends keyof UlanziD200Events>(event: E, listener: UlanziD200Events[E]): this;
  emit<E extends keyof UlanziD200Events>(event: E, ...args: Parameters<UlanziD200Events[E]>): boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const hex = (n?: number) => `0x${(n ?? 0).toString(16).padStart(4, '0')}`;

/** Compact one-line description of a HID interface, for logs. */
function describeDevice(d: HID.Device): string {
  const names = [d.manufacturer, d.product].filter(Boolean).join(' ');
  return (
    `${hex(d.vendorId)}:${hex(d.productId)} iface=${d.interface ?? '?'} ` +
    `usagePage=${hex(d.usagePage)} usage=${hex(d.usage)}` +
    `${names ? ` "${names}"` : ''} path=${d.path ?? '?'}`
  );
}

/** Converted images, keyed by the caller's Buffer (callers reuse cached buffers) */
const preparedPng = new WeakMap<Buffer, Buffer>();
const preparedJpeg = new WeakMap<Buffer, Buffer>();

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG already at the key size, which the device takes as is. */
function isNativePng(buf: Buffer): boolean {
  return (
    buf.length > 24 &&
    buf.subarray(0, 8).equals(PNG_SIGNATURE) &&
    buf.readUInt32BE(16) === 196 && // IHDR width
    buf.readUInt32BE(20) === 196 // IHDR height
  );
}

/** A JPEG already at the key size (a fraction of a PNG's bytes for photos). */
function isNativeJpeg(buf: Buffer): boolean {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return false;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return false;
    const marker = buf[i + 1];
    // SOF0..SOF3 carry the frame size: [len:2][precision:1][height:2][width:2]
    if (marker >= 0xc0 && marker <= 0xc3) {
      return buf.readUInt16BE(i + 5) === 196 && buf.readUInt16BE(i + 7) === 196;
    }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return false;
}

/** Delay after opening a freshly re-enumerated device before writing to it */
const RECONNECT_SETTLE_MS = 1_000;

/** Log a warning when a HID transfer takes longer than this */
const SLOW_WRITE_MS = 1_500;

export class UlanziD200 extends EventEmitter {
  static readonly VENDOR_ID = VENDOR_ID;
  static readonly PRODUCT_ID = PRODUCT_ID;
  static readonly BUTTON_COUNT = 13;
  static readonly BUTTON_COLS = 5;
  static readonly BUTTON_ROWS = 3;
  static readonly ICON_SIZE = 196;

  /** Delay in ms after completing a ZIP transfer to let the device process it */
  postTransferDelayMs = 100;
  /** How long to wait (ms) for more changes before flushing a batched update */
  batchDelayMs = 16;
  /** Use STORED compression (faster builds, larger ZIPs). Enable for animation. */
  useStoredCompression = false;
  /**
   * Treat the info window (button 13) as a normal button.
   * When true, taps on the info window emit 'press'/'release' events
   * like any other button. When false (default), button 13 events are
   * filtered as periodic status updates and only emit 'info-window'.
   */
  infoWindowAsButton = false;

  /** Current small window (info panel) mode — stamped into SET_BUTTONS manifests */
  private smallWindowMode: SmallWindowMode = SmallWindowMode.DIAL;
  private twelveHour = false;
  private clockTimer?: ReturnType<typeof setInterval>;

  private device: HID.HID;
  private _connected = true;
  private lastDataAt: number | null = null;
  private polling = false;
  private wasPolling = false;
  private animationTimers = new Map<number, { stop: () => void }>();

  // Write queue ensures only one HID transfer happens at a time
  private writeQueue: Promise<void> = Promise.resolve();
  private writeSeq = 0;

  // Internal button state. Render loop: only one render cycle runs at a
  // time. Changes arriving during a transfer are absorbed into the next cycle.
  private buttonState = new Map<number, ButtonConfig>();
  private dirty = false;
  private rendering = false;
  private renderWaiters: Array<() => void> = [];

  // Reconnection
  private reconnectOpts: Required<ReconnectOptions> = {
    autoReconnect: false,
    reconnectDelayMs: 2000,
    maxAttempts: 0,
    restoreState: true,
    verifyMs: 0,
  };
  private reconnecting = false;
  private reconnectAbort: (() => void) | null = null;
  private lastBrightness: number | null = null;
  private lastLabelStyle: LabelStyle | null = null;

  /** True when the HID device is open and usable */
  get connected(): boolean {
    return this._connected;
  }

  /**
   * Age in ms of the last packet received from the device, or null if it
   * has never sent anything. A healthy D200 reports the info window a few
   * times a second, so an age above a couple of seconds means the link is
   * wedged even though the handle still looks open.
   */
  get lastInboundAgeMs(): number | null {
    return this.lastDataAt == null ? null : Date.now() - this.lastDataAt;
  }

  constructor(device: HID.HID, reconnectOpts?: ReconnectOptions) {
    super();
    this.device = device;
    if (reconnectOpts) {
      Object.assign(this.reconnectOpts, reconnectOpts);
    }
    // Safety net: with zero 'error' listeners Node turns any emitted
    // error into an uncaught exception, killing the host process before
    // auto-reconnect gets a chance to run.
    this.on('error', () => {});
  }

  /**
   * Open the first available Ulanzi D200 device.
   */
  static open(reconnectOpts?: ReconnectOptions): UlanziD200 {
    const hid = UlanziD200.openHID();
    return new UlanziD200(hid, reconnectOpts);
  }

  /**
   * Open the device with retries — useful when the device may still be
   * enumerating on USB (e.g. after a reboot or hot-plug).
   *
   * @param timeoutMs - Max time to wait for the device (default: 30000)
   * @param intervalMs - Time between attempts (default: 1000)
   */
  static async openWithRetry(
    options?: { timeoutMs?: number; intervalMs?: number } & ReconnectOptions,
  ): Promise<UlanziD200> {
    const timeoutMs = options?.timeoutMs ?? 30_000;
    const intervalMs = options?.intervalMs ?? 1_000;
    const verifyMs = options?.verifyMs ?? 0;

    const deadline = Date.now() + timeoutMs;
    let lastError: Error | undefined;
    let attempt = 0;

    while (Date.now() < deadline) {
      attempt++;
      try {
        const hid = verifyMs > 0
          ? await UlanziD200.openHIDVerified(verifyMs)
          : UlanziD200.openHID();
        info('hid', `openWithRetry: connected on attempt ${attempt}`);
        return new UlanziD200(hid, options);
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        info('hid', `openWithRetry: attempt ${attempt} failed: ${lastError.message}`);
        const wait = Math.min(intervalMs, deadline - Date.now());
        if (wait > 0) await sleep(wait);
      }
    }

    throw lastError ?? new Error('Ulanzi D200 not found');
  }

  /**
   * Candidate HID interfaces that could be a D200, widening the match
   * when the exact VID/PID pair isn't present.
   *
   * A firmware hiccup or a half-finished re-enumeration can leave the
   * device on the expected VID with a different PID (or with no product
   * strings at all). Matching only on the exact pair then reports
   * "not found" while the device is sitting right there in the inventory.
   */
  private static candidateDevices(): { list: HID.Device[]; how: string } {
    const all = HID.devices();

    const exact = all.filter(
      (d) => d.vendorId === VENDOR_ID && d.productId === PRODUCT_ID,
    );
    if (exact.length) return { list: exact, how: 'exact VID+PID' };

    const sameVendor = all.filter((d) => d.vendorId === VENDOR_ID);
    if (sameVendor.length) {
      return { list: sameVendor, how: `VID ${hex(VENDOR_ID)} with unexpected PID` };
    }

    const byName = all.filter((d) =>
      /ulanzi|d200/i.test(`${d.manufacturer ?? ''} ${d.product ?? ''}`),
    );
    if (byName.length) return { list: byName, how: 'manufacturer/product name' };

    return { list: [], how: 'no match' };
  }

  /** One line per connected HID device — first thing to check when open fails. */
  static describeDevices(): string {
    try {
      const all = HID.devices();
      if (!all.length) {
        return '  (no HID devices visible at all — check /dev/hidraw*, udev rules, container USB access)';
      }
      return all.map((d) => `  ${describeDevice(d)}`).join('\n');
    } catch (err) {
      return `  (HID.devices() failed: ${err instanceof Error ? err.message : String(err)})`;
    }
  }

  /**
   * Low-level: open and return the raw HID device handle.
   */
  private static openHID(): HID.HID {
    const { list, how } = UlanziD200.candidateDevices();

    if (list.length === 0) {
      throw new Error(
        `Ulanzi D200 not found (VID: ${hex(VENDOR_ID)}, PID: ${hex(PRODUCT_ID)}) ` +
        `among ${HID.devices().length} HID device(s). ` +
        'Is the device connected? On Linux, check udev rules.',
      );
    }

    if (how !== 'exact VID+PID') {
      info('hid', `exact VID/PID absent — falling back to match by ${how}`);
    }

    const failures: string[] = [];

    for (const deviceInfo of UlanziD200.sortCandidates(list)) {
      dbg('hid', `trying: ${describeDevice(deviceInfo)}`);
      try {
        const hid = new HID.HID(deviceInfo.path!);
        info('hid', `opened ${describeDevice(deviceInfo)}`);
        return hid;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push(`${describeDevice(deviceInfo)}: ${msg}`);
        info('hid', `failed to open ${describeDevice(deviceInfo)}: ${msg}`);
      }
    }

    throw new Error(
      `Ulanzi D200 found (${list.length} interface(s), matched by ${how}) ` +
      `but no interface could be opened:\n  ${failures.join('\n  ')}`,
    );
  }

  /**
   * Open the device and confirm the interface actually talks back.
   *
   * The D200 exposes several HID interfaces and the usable one is not
   * always the lowest-numbered, so a plain open can land on an interface
   * that silently swallows every write — the process then looks alive
   * while the screen never updates. The info window streams status
   * packets several times a second, so any inbound traffic proves the
   * interface is the right one. If nothing answers on any interface we
   * still return the first one that opened: a silent handle plus a loud
   * log line beats refusing to start.
   */
  private static async openHIDVerified(verifyMs: number): Promise<HID.HID> {
    const { list, how } = UlanziD200.candidateDevices();

    // No candidates at all — reuse openHID's error (with inventory dump)
    if (list.length === 0) return UlanziD200.openHID();

    if (how !== 'exact VID+PID') {
      info('hid', `exact VID/PID absent — falling back to match by ${how}`);
    }

    let fallback: { hid: HID.HID; label: string } | null = null;
    const failures: string[] = [];

    for (const deviceInfo of UlanziD200.sortCandidates(list)) {
      const label = describeDevice(deviceInfo);
      let hid: HID.HID;
      try {
        hid = new HID.HID(deviceInfo.path!);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push(`${label}: ${msg}`);
        info('hid', `failed to open ${label}: ${msg}`);
        continue;
      }

      if (await UlanziD200.probeTraffic(hid, verifyMs)) {
        info('hid', `verified ${label} — device is sending data`);
        return hid;
      }

      info('hid', `${label} opened but sent nothing in ${verifyMs}ms`);
      if (fallback) {
        try { hid.close(); } catch { /* ignore */ }
      } else {
        fallback = { hid, label };
      }
    }

    if (fallback) {
      info('hid', `no interface answered within ${verifyMs}ms — using ${fallback.label} anyway`);
      return fallback.hid;
    }

    throw new Error(
      `Ulanzi D200 found (${list.length} interface(s), matched by ${how}) ` +
      `but no interface could be opened:\n  ${failures.join('\n  ')}`,
    );
  }

  /**
   * Resolve to true as soon as the device sends anything, false on
   * timeout or read error. Leaves the handle paused either way so
   * startPolling() can attach its own listeners later.
   */
  private static probeTraffic(hid: HID.HID, ms: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        hid.removeAllListeners('data');
        hid.removeAllListeners('error');
        // pause() interrupts the in-flight read, which node-hid reports as
        // an 'error' — with no listener left that would take down the
        // process, so swallow it explicitly.
        hid.on('error', (err: Error) => info('hid', `probe: ignoring ${err.message}`));
        try { hid.pause(); } catch { /* already closed */ }
        resolve(ok);
      };

      const timer = setTimeout(() => finish(false), ms);
      hid.on('data', () => finish(true));
      hid.on('error', (err: Error) => {
        info('hid', `probe read error: ${err.message}`);
        finish(false);
      });
    });
  }

  /**
   * Interface 0 is the control interface on healthy firmware, so try it
   * first — but every candidate gets tried in turn.
   */
  private static sortCandidates(list: HID.Device[]): HID.Device[] {
    return [...list].sort((a, b) => (a.interface ?? 99) - (b.interface ?? 99));
  }

  /**
   * List all connected Ulanzi D200 devices.
   */
  static listDevices(): HID.Device[] {
    return HID.devices().filter(
      (d) => d.vendorId === VENDOR_ID && d.productId === PRODUCT_ID,
    );
  }

  /**
   * Start listening for button events.
   * Uses node-hid's async read (internal thread) so the event loop
   * is never blocked — Ctrl+C and other signals work immediately.
   */
  startPolling(): void {
    if (this.polling) return;
    this.polling = true;
    this.attachListeners();
  }

  private attachListeners(): void {
    this.device.on('data', (data: Buffer) => {
      this.handleData(data);
    });
    this.device.on('error', (err: Error) => {
      this.handleDeviceError(err);
    });
  }

  /**
   * Stop listening for button events.
   */
  stopPolling(): void {
    this.polling = false;
    this.device.removeAllListeners('data');
    this.device.removeAllListeners('error');
    try {
      this.device.pause();
    } catch {
      // ignore — device may already be closed
    }
  }

  /**
   * Handle an incoming HID data packet.
   */
  private handleData(buf: Buffer): void {
    try {
      this.lastDataAt = Date.now();
      dbgVerbose('recv', `raw ${hexDump(buf, 16)}`);

      const parsed = parsePacket(buf);
      if (!parsed) {
        dbg('recv', `UNPARSEABLE packet: ${hexDump(buf, 32)}`);
        return;
      }

      const cmdName = InCommandName[parsed.command] ?? `0x${parsed.command.toString(16)}`;

      switch (parsed.command) {
        case InCommand.BUTTON:
        case InCommand.BUTTON_2: {
          const press = parseButtonPress(parsed.data);
          if (press) {
            // Button 13 is the info window. It sends periodic status
            // updates (~8/sec) alongside real tap events.
            if (press.index === 13 && !this.infoWindowAsButton) {
              dbgVerbose('recv', `info-window mode=${press.state}`);
              this.emit('info-window', { mode: press.state });
              break;
            }

            dbg('recv', `${cmdName} btn=${press.index} pressed=${press.pressed} state=${press.state} raw=[${parsed.data.subarray(0, 4).toString('hex')}]`);
            this.emit('button', press);
            if (press.pressed) {
              this.emit('press', press.index);
            } else {
              this.emit('release', press.index);
            }
          } else {
            dbg('recv', `${cmdName} FAILED to parse button data: ${hexDump(parsed.data, 16)}`);
          }
          break;
        }
        // Device ack/status messages — safe to ignore
        case InCommand.ACK_0103:
        case InCommand.ACK_010B:
          dbgVerbose('recv', `${cmdName} (ack)`);
          break;
        case InCommand.DEVICE_INFO: {
          const info = parseDeviceInfo(parsed.data);
          dbg('recv', `DEVICE_INFO: "${info}"`);
          this.emit('device-info', info);
          break;
        }
        default:
          dbg('recv', `unknown cmd=${cmdName} len=${parsed.data.length}: ${hexDump(parsed.data, 32)}`);
      }
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * Set display brightness (0-100).
   */
  setBrightness(brightness: number): Promise<void> {
    brightness = Math.max(0, Math.min(100, Math.round(brightness)));
    this.lastBrightness = brightness;
    const data = Buffer.from(String(brightness), 'utf-8');
    return this.enqueueWrite('SET_BRIGHTNESS', () => { this.writeRaw(buildPacket(OutCommand.SET_BRIGHTNESS, data)); });
  }

  /**
   * Set the label style for all buttons.
   */
  setLabelStyle(style: LabelStyle): void {
    this.lastLabelStyle = { ...style };
    const payload = {
      Align: style.align ?? 'bottom',
      Color: parseInt(style.color ?? 'FFFFFF', 16),
      FontName: style.fontName ?? 'Roboto',
      ShowTitle: style.showTitle ?? true,
      Size: style.size ?? 10,
      Weight: style.weight ?? 80,
    };
    const data = Buffer.from(JSON.stringify(payload), 'utf-8');
    this.enqueueWrite('SET_LABEL_STYLE', () => { this.writeRaw(buildPacket(OutCommand.SET_LABEL_STYLE, data)); });
  }

  /**
   * Push data to the info window (the large panel, button 13 / "3_2" slot).
   *
   * Digital modes (200-203) render the time string sent here — push at
   * least every few seconds to keep them current (startClock does this
   * every second). DIAL renders itself from the time field as well.
   */
  setSmallWindow(data: SmallWindowData): void {
    const mode = data.mode ?? this.smallWindowMode;
    this.smallWindowMode = mode;
    if (data.twelveHour != null) this.twelveHour = data.twelveHour;

    // The gauges take whole percentages
    const pct = (v?: number) => Math.max(0, Math.min(100, Math.round(v ?? 0)));
    const cpu = pct(data.cpu);
    const mem = pct(data.mem);
    const gpu = pct(data.gpu);

    const d = new Date();
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const time =
      data.time ?? `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    const date = data.date ?? `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
    const weekday = data.weekday ?? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
    const format = this.twelveHour ? '12H' : '24H';

    let suffix = '';
    switch (mode) {
      case SmallWindowMode.DIGITAL_DATE_TIME_WEEKDAY:
        suffix = `${date} ${weekday}`;
        break;
      case SmallWindowMode.DIGITAL_TIME_WEEKDAY:
        suffix = weekday;
        break;
      case SmallWindowMode.DIGITAL_TIME_DATE:
        suffix = date;
        break;
      default:
        // STATS, DIAL, BACKGROUND, DIGITAL_TIME → empty suffix
        break;
    }

    const payload = Buffer.from(
      `${mode}|${cpu}|${mem}|${time}|${gpu}|${format}|${suffix}`,
      'utf-8',
    );
    this.enqueueWrite('SET_SMALL_WINDOW', () => { this.writeRaw(buildPacket(OutCommand.SET_SMALL_WINDOW_DATA, payload)); });
  }

  /**
   * Start a clock on the info window that auto-updates every second.
   * Returns a stop function and a mode switcher.
   */
  async startClock(opts?: {
    mode?: SmallWindowMode;
    twelveHour?: boolean;
    /**
     * Called on every tick; its fields are merged into the pushed data.
     * Use it to feed the STATS gauges (cpu/mem/gpu) or a localized
     * date/weekday — without it those go out as 0 and English.
     */
    provider?: () => Omit<SmallWindowData, 'mode'>;
  }): Promise<{ stop: () => void; setMode: (mode: SmallWindowMode) => void }> {
    if (opts?.twelveHour != null) this.twelveHour = opts.twelveHour;
    if (opts?.mode != null) this.smallWindowMode = opts.mode;
    this.stopClockInterval();

    const push = () => {
      let extra: Omit<SmallWindowData, 'mode'> = {};
      try {
        extra = opts?.provider?.() ?? {};
      } catch (err) {
        dbg('clock', `provider failed: ${err}`);
      }
      this.setSmallWindow({ ...extra, mode: this.smallWindowMode });
    };

    push();
    this.clockTimer = setInterval(push, 1000);

    return {
      stop: () => this.stopClockInterval(),
      setMode: (mode: SmallWindowMode) => {
        this.smallWindowMode = mode;
        push();
      },
    };
  }

  private stopClockInterval(): void {
    if (this.clockTimer) {
      clearInterval(this.clockTimer);
      this.clockTimer = undefined;
    }
  }

  /**
   * Set images/labels on multiple buttons. This is the initial/bulk setter.
   * Always sends a full SET_BUTTONS with all provided buttons.
   *
   * @param buttons - Map of button index (0-12) to config.
   */
  async setButtons(
    buttons: Record<number, ButtonConfig | string | Buffer>,
  ): Promise<void> {
    for (const [indexStr, value] of Object.entries(buttons)) {
      const index = Number(indexStr);
      if (index < 0 || index > 13) continue;

      let config: ButtonConfig;
      if (Buffer.isBuffer(value)) {
        config = { image: await this.prepareImage(value) };
      } else if (typeof value === 'string') {
        config = { label: value };
      } else {
        config = { ...value };
        if (config.image) {
          config.image = await this.prepareImage(config.image);
        }
      }

      this.buttonState.set(index, config);
    }

    await this.sendImmediate();
  }

  /**
   * Update a single button. The change is batched — multiple rapid
   * setButton calls coalesce into a single SET_BUTTONS transfer.
   */
  async setButton(
    index: number,
    config: ButtonConfig | string | Buffer,
  ): Promise<void> {
    if (index < 0 || index > 13) return;

    let resolved: ButtonConfig;
    if (Buffer.isBuffer(config)) {
      resolved = { image: await this.prepareImage(config) };
    } else if (typeof config === 'string') {
      resolved = { label: config };
    } else {
      resolved = { ...config };
      if (resolved.image) {
        resolved.image = await this.prepareImage(resolved.image);
      }
    }

    this.buttonState.set(index, resolved);
    return this.requestRender();
  }

  /**
   * Clear all buttons (set to blank).
   */
  async clearButtons(): Promise<void> {
    this.buttonState.clear();
    for (let i = 0; i < UlanziD200.BUTTON_COUNT; i++) {
      this.buttonState.set(i, {});
    }
    await this.sendImmediate();
  }

  /**
   * Animate a button by cycling through frames.
   * Uses a sequential loop instead of setInterval to prevent overlap.
   *
   * @param index - Button index (0-12)
   * @param frames - Array of image Buffers (PNG/JPEG)
   * @param fps - Frames per second (default: 10, max ~15 due to USB bandwidth)
   * @returns A stop function to cancel the animation
   */
  async animateButton(
    index: number,
    frames: Buffer[],
    fps = 10,
  ): Promise<{ stop: () => void }> {
    if (frames.length === 0) throw new Error('No frames provided');

    this.stopAnimation(index);

    // Pre-process all frames once — use JPEG for smaller sizes (3-4x smaller
    // than PNG), which means fewer HID packets per frame = smoother animation
    const prepared: Buffer[] = [];
    for (const f of frames) prepared.push(await this.prepareImage(f, true));

    let running = true;
    let frameIndex = 0;
    const intervalMs = Math.round(1000 / fps);

    const loop = async () => {
      while (running) {
        const frameStart = Date.now();
        try {
          // Write directly to state — frames are already prepared
          this.buttonState.set(index, { image: prepared[frameIndex] });
          frameIndex = (frameIndex + 1) % prepared.length;
          await this.requestRender();
        } catch {
          // device busy
        }
        // Only sleep the remaining time — render already consumed part of the interval
        const elapsed = Date.now() - frameStart;
        if (elapsed < intervalMs) {
          await sleep(intervalMs - elapsed);
        }
      }
    };
    loop();

    const stopFn = () => {
      running = false;
      this.animationTimers.delete(index);
    };

    this.animationTimers.set(index, { stop: stopFn });
    return { stop: stopFn };
  }

  stopAnimation(index: number): void {
    const handle = this.animationTimers.get(index);
    if (handle) {
      handle.stop();
      this.animationTimers.delete(index);
    }
  }

  stopAllAnimations(): void {
    for (const [index] of this.animationTimers) {
      this.stopAnimation(index);
    }
  }

  keepAlive(): void {
    this.setSmallWindow({});
  }

  /**
   * Configure auto-reconnect behavior.
   */
  setReconnectOptions(opts: ReconnectOptions): void {
    Object.assign(this.reconnectOpts, opts);
  }

  close(): void {
    // Cancel any pending reconnect
    this.reconnectAbort?.();
    this.reconnectAbort = null;
    this.reconnecting = false;

    this.stopClockInterval();
    this.stopPolling();
    this.stopAllAnimations();
    this.rendering = false;
    this._connected = false;
    try {
      this.device.close();
    } catch {
      // ignore
    }
    this.emit('close');
  }

  /**
   * Handle a device error — if it looks like a disconnect, trigger
   * the reconnect flow instead of just emitting 'error'.
   */
  private handleDeviceError(err: Error): void {
    // If already disconnected, ignore follow-up errors
    if (!this._connected) return;

    // HID read errors on a disconnected device are the primary signal.
    // node-hid throws "could not read from HID device" or similar.
    info('hid', `device error: ${err.message} — treating as disconnect`);
    this._connected = false;
    this.wasPolling = this.polling;

    // Stop writing to the dead handle
    this.stopPolling();
    // Reset the write queue so it doesn't block reconnect
    this.writeQueue = Promise.resolve();
    this.rendering = false;
    const waiters = this.renderWaiters;
    this.renderWaiters = [];
    for (const r of waiters) r();

    this.emit('disconnect');
    this.emit('error', err);

    if (this.reconnectOpts.autoReconnect) {
      this.startReconnect();
    }
  }

  /**
   * Begin the reconnection loop. Tries to re-open the HID device
   * and restore state. Emits 'reconnect' on success.
   */
  private startReconnect(): void {
    if (this.reconnecting) return;
    this.reconnecting = true;
    let cancelled = false;

    this.reconnectAbort = () => { cancelled = true; };

    const attempt = async () => {
      const { reconnectDelayMs, maxAttempts, restoreState } = this.reconnectOpts;
      let tries = 0;

      while (!cancelled) {
        tries++;
        info('reconnect', `attempt ${tries}${maxAttempts > 0 ? `/${maxAttempts}` : ''}`);

        try {
          const hid = this.reconnectOpts.verifyMs > 0
            ? await UlanziD200.openHIDVerified(this.reconnectOpts.verifyMs)
            : UlanziD200.openHID();

          // Give the freshly enumerated device time to finish internal
          // init before using it — writing too early can fail or leave
          // the firmware in a bad state. Keep _connected=false during
          // the settle window so app writes are safely skipped.
          await sleep(RECONNECT_SETTLE_MS);
          if (cancelled) {
            try { hid.close(); } catch { /* already gone */ }
            return;
          }

          // Success — swap in the new handle
          try { this.device.close(); } catch { /* old handle is dead */ }
          this.device = hid;
          this._connected = true;
          this.reconnecting = false;
          this.reconnectAbort = null;

          info('reconnect', `connected after ${tries} attempt(s)`);

          // Re-attach polling if it was active before disconnect
          if (this.wasPolling) {
            this.polling = false; // reset so startPolling works
            this.startPolling();
          }

          // Restore state
          if (restoreState) {
            await this.restoreDeviceState();
          }

          this.emit('reconnect');
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          info('reconnect', `failed: ${msg}`);
        }

        if (maxAttempts > 0 && tries >= maxAttempts) {
          info('reconnect', `gave up after ${tries} attempts`);
          this.reconnecting = false;
          this.reconnectAbort = null;
          return;
        }

        await sleep(reconnectDelayMs);
      }

      this.reconnecting = false;
      this.reconnectAbort = null;
    };

    attempt().catch((err) => {
      dbg('reconnect', `unexpected error: ${err}`);
      this.reconnecting = false;
      this.reconnectAbort = null;
    });
  }

  /**
   * Re-send brightness, label style, and button images after reconnect.
   */
  private async restoreDeviceState(): Promise<void> {
    dbg('reconnect', 'restoring device state');

    if (this.lastBrightness != null) {
      const data = Buffer.from(String(this.lastBrightness), 'utf-8');
      this.enqueueWrite('RESTORE_BRIGHTNESS', () => {
        this.writeRaw(buildPacket(OutCommand.SET_BRIGHTNESS, data));
      });
    }

    if (this.lastLabelStyle) {
      const payload = {
        Align: this.lastLabelStyle.align ?? 'bottom',
        Color: parseInt(this.lastLabelStyle.color ?? 'FFFFFF', 16),
        FontName: this.lastLabelStyle.fontName ?? 'Roboto',
        ShowTitle: this.lastLabelStyle.showTitle ?? true,
        Size: this.lastLabelStyle.size ?? 10,
        Weight: this.lastLabelStyle.weight ?? 80,
      };
      const data = Buffer.from(JSON.stringify(payload), 'utf-8');
      this.enqueueWrite('RESTORE_LABEL_STYLE', () => {
        this.writeRaw(buildPacket(OutCommand.SET_LABEL_STYLE, data));
      });
    }

    if (this.buttonState.size > 0) {
      await this.sendImmediate();
    }
  }

  // ── internal ──────────────────────────────────────────────

  private async prepareImage(image: Buffer, jpeg = false): Promise<Buffer> {
    // Callers usually render at the native size and reuse the same Buffer
    // across frames: re-encoding those through sharp cost ~3ms per key per
    // frame on a Raspberry Pi, which dominated the time of a full update.
    if (isNativeJpeg(image) || (!jpeg && isNativePng(image))) return image;
    const cache = jpeg ? preparedJpeg : preparedPng;
    const hit = cache.get(image);
    if (hit) return hit;

    let pipeline = sharp(image)
      .resize(UlanziD200.ICON_SIZE, UlanziD200.ICON_SIZE, {
        fit: 'contain',
        background: { r: 0, g: 0, b: 0, alpha: 1 },
      });
    // JPEG is much smaller (~5-8KB vs ~25KB PNG) — better for animation
    if (jpeg) {
      pipeline = pipeline.flatten({ background: { r: 0, g: 0, b: 0 } }).jpeg({ quality: 85 });
    } else {
      pipeline = pipeline.png();
    }
    const out = await pipeline.toBuffer();
    cache.set(image, out);
    return out;
  }

  /**
   * Send the current button state immediately (for initial/bulk updates).
   */
  private async sendImmediate(): Promise<void> {
    if (this.buttonState.size === 0) return;

    const indices = [...this.buttonState.keys()].sort((a, b) => a - b);
    dbg('render', `immediate SET_BUTTONS [${indices.join(',')}]`);

    // Snapshot state so async ZIP build isn't affected by concurrent changes
    const snapshot = new Map(this.buttonState);
    const zipData = await buildButtonZip(snapshot, UlanziD200.BUTTON_COLS, this.useStoredCompression, this.smallWindowMode);
    const packets = buildFileTransferPackets(OutCommand.SET_BUTTONS, zipData);
    await this.enqueueWrite('SET_BUTTONS', () => this.writeFileTransfer(packets, 'SET_BUTTONS'));
  }

  /**
   * Request a render. Only one render cycle runs at a time.
   * If a render is already in-flight, the change will be picked up
   * in the next cycle (the state is always read fresh at render time).
   */
  private requestRender(): Promise<void> {
    this.dirty = true;

    // If already rendering, just return a promise that resolves
    // when the next render completes (our changes will be included)
    if (this.rendering) {
      return new Promise<void>((resolve) => {
        this.renderWaiters.push(resolve);
      });
    }

    // Start the render loop
    return this.renderLoop();
  }

  /**
   * Render loop — keeps running as long as the state is dirty.
   * Always sends full SET_BUTTONS with all buttons.
   * (PARTIALLY_UPDATE_BUTTONS is unreliable in the device firmware.)
   */
  private async renderLoop(): Promise<void> {
    this.rendering = true;

    try {
      while (this.dirty) {
        this.dirty = false;

        // Small delay to batch changes from the same event cascade
        await sleep(this.batchDelayMs);
        this.dirty = false;

        if (this.buttonState.size === 0) {
          dbg('render', 'no buttons in state, skipping');
          continue;
        }

        const snapshot = new Map(this.buttonState);
        const indices = [...snapshot.keys()].sort((a, b) => a - b);
        dbg('render', `SET_BUTTONS [${indices.join(',')}] (${snapshot.size} buttons)`);

        const zipData = await buildButtonZip(snapshot, UlanziD200.BUTTON_COLS, this.useStoredCompression, this.smallWindowMode);
        const packets = buildFileTransferPackets(OutCommand.SET_BUTTONS, zipData);

        await this.enqueueWrite('SET_BUTTONS', () =>
          this.writeFileTransfer(packets, 'SET_BUTTONS'),
        );
      }
    } finally {
      this.rendering = false;
      const waiters = this.renderWaiters;
      this.renderWaiters = [];
      for (const r of waiters) r();
    }
  }

  /**
   * Enqueue a write operation. All device writes go through this to
   * ensure only one transfer is in-flight at a time.
   */
  private enqueueWrite(label: string, fn: () => Promise<void> | void): Promise<void> {
    if (!this._connected) {
      dbg('queue', `${label}: skipped (disconnected)`);
      return Promise.resolve();
    }
    const seq = ++this.writeSeq;
    const task = this.writeQueue.then(async () => {
      dbgVerbose('queue', `#${seq} ${label}: executing`);
      await fn();
      dbgVerbose('queue', `#${seq} ${label}: done`);
    }, async (prevErr) => {
      dbg('queue', `#${seq} ${label}: previous write errored (${prevErr}), continuing`);
      try {
        await fn();
      } catch (err) {
        // Write failure on a connected device likely means disconnect
        if (this._connected) {
          this.handleDeviceError(err instanceof Error ? err : new Error(String(err)));
        }
        throw err;
      }
    }).catch((err) => {
      // Catch write errors from the success path too
      if (this._connected) {
        this.handleDeviceError(err instanceof Error ? err : new Error(String(err)));
      }
    });
    this.writeQueue = task;
    return task;
  }

  /**
   * Write a multi-packet file transfer.
   * Packets are written synchronously in a tight loop (no event-loop yield
   * between packets) to match the behavior of working Python implementations.
   * Post-transfer delay gives the device time to decompress and render.
   */
  private async writeFileTransfer(packets: Buffer[], label: string): Promise<void> {
    dbg('send', `${label}: sending ${packets.length} packets`);
    dbgVerbose('send', `  pkt[0] header: ${hexDump(packets[0], 16)}`);

    // Tight synchronous write loop — no yielding between packets
    const started = Date.now();
    for (const pkt of packets) {
      this.writeRaw(pkt);
    }
    const took = Date.now() - started;
    if (took > SLOW_WRITE_MS) {
      info('send', `${label}: ${packets.length} packets took ${took}ms — device is slow to accept writes`);
    }

    // Let the device decompress the ZIP and render before we send anything else
    if (this.postTransferDelayMs > 0) {
      await sleep(this.postTransferDelayMs);
    }
  }

  /**
   * Write a single raw packet to the HID device.
   * Throws if the device is disconnected.
   */
  private writeRaw(packet: Buffer): number {
    if (!this._connected) {
      throw new Error('Device is disconnected');
    }
    return this.device.write([...packet]);
  }
}
