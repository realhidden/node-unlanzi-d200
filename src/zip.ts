/**
 * ZIP creation for Ulanzi D200 button data.
 *
 * The device misinterprets data if bytes at packet-boundary positions
 * (1016, 2040, 3064, ...) are 0x00 or 0x7C. Instead of the brute-force
 * retry approach (rebuild ZIP with random dummy until boundaries are safe),
 * we build the ZIP once with STORED compression, then directly patch the
 * boundary bytes in the raw buffer by inserting a calculated pad prefix.
 */

import JSZip from 'jszip';
import { CHUNK_SIZE, PACKET_SIZE } from './protocol';
import { dbg, dbgVerbose } from './debug';

const INVALID_BYTES = new Set([0x00, 0x7c]);

// Fixed entry timestamps keep builds byte-identical apart from the pad,
// which the boundary search below relies on.
const ENTRY_DATE = new Date(2024, 0, 1);

// Monotonic counter to generate unique icon filenames per ZIP.
// The device caches images by path — reusing the same name with
// different content causes the device to show stale images.
let zipSeq = 0;

function getBadBoundaries(data: Buffer): number[] {
  const bad: number[] = [];
  for (let i = CHUNK_SIZE; i < data.length; i += PACKET_SIZE) {
    if (INVALID_BYTES.has(data[i])) {
      bad.push(i);
    }
  }
  return bad;
}

function isCompressedImage(buf: Buffer): boolean {
  return (
    (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) || // PNG
    (buf[0] === 0xff && buf[1] === 0xd8) // JPEG
  );
}

export interface ButtonConfig {
  /** Button label text */
  label?: string;
  /** PNG image data as Buffer */
  image?: Buffer;
  /** State value (default: 0) */
  state?: number;
}

export interface ManifestEntry {
  State: number;
  /** Small window mode for the wide info panel slot (3_2) — required for
   *  the firmware to allocate the full panel width and link clock data */
  SmallViewMode?: number;
  ViewParam: Array<{
    Text?: string;
    Icon?: string;
  }>;
}

/**
 * Build the raw ZIP content (manifest + images) without the dummy pad.
 */
async function buildRawZip(
  buttons: Map<number, ButtonConfig>,
  buttonCols: number,
  padSize: number,
  useStored: boolean,
  smallWindowMode?: number,
): Promise<{ zipBuffer: Buffer; manifestJson: string }> {
  const zip = new JSZip();
  const manifest: Record<string, ManifestEntry> = {};

  // Pad file is ALWAYS stored as raw bytes (never compressed), so each
  // byte we add shifts the rest of the ZIP by exactly 1 byte. This makes
  // the boundary workaround deterministic regardless of image compression.
  if (padSize > 0) {
    zip.file('pad.txt', 'A'.repeat(padSize), { compression: 'STORE', date: ENTRY_DATE });
  }

  const imageOptions = useStored
    ? { compression: 'STORE' as const, date: ENTRY_DATE }
    : { compression: 'DEFLATE' as const, compressionOptions: { level: 1 }, date: ENTRY_DATE };
  // PNG and JPEG data is already compressed: deflating it again saves
  // next to nothing and was the most expensive step of a ZIP build
  // (~45ms of ~55ms for a full 13-key update on a Raspberry Pi).
  const storeOptions = { compression: 'STORE' as const, date: ENTRY_DATE };

  for (const [index, config] of buttons) {
    const col = index % buttonCols;
    const row = Math.floor(index / buttonCols);
    const key = `${col}_${row}`;

    const entry: ManifestEntry = {
      State: config.state ?? 0,
      ViewParam: [{}],
    };

    if (config.label) {
      entry.ViewParam[0].Text = config.label;
    }

    if (config.image) {
      const iconName = `btn_${index}_${zipSeq}.png`;
      zip.file(`icons/${iconName}`, config.image, isCompressedImage(config.image) ? storeOptions : imageOptions);
      entry.ViewParam[0].Icon = `icons/${iconName}`;
    }

    manifest[key] = entry;
  }

  // The info panel ("3_2" slot, button index 13 on a 5-col layout) must
  // carry SmallViewMode so the firmware allocates the full panel width
  // and links it to the small-window clock/stats subsystem.
  // Mirrors Ulanzi Studio captures (see redphx/strmdck).
  if (smallWindowMode != null) {
    const smallKey = '3_2';
    const smallIndex = 3 + 2 * buttonCols; // col 3, row 2 → 13 with 5 cols
    const config = buttons.get(smallIndex);
    const isBackground = smallWindowMode === 2 /* SmallWindowMode.BACKGROUND */;
    const entry: ManifestEntry = manifest[smallKey] ?? { State: 0, ViewParam: [{}] };
    entry.State = config?.state ?? 0;
    entry.SmallViewMode = smallWindowMode;
    const vp = entry.ViewParam[0] ?? {};
    vp.Text = '';
    if (isBackground && !vp.Icon) {
      // Background mode needs an image; nothing set → drop to plain entry
      entry.SmallViewMode = smallWindowMode;
    }
    if (!isBackground) {
      // Clock/stats render across the whole panel — no icon underneath
      delete vp.Icon;
    }
    entry.ViewParam = [vp];
    manifest[smallKey] = entry;
  }

  const manifestJson = JSON.stringify(manifest, null, 2);
  zip.file('manifest.json', manifestJson, imageOptions);

  const zipBuffer = Buffer.from(
    await zip.generateAsync({ type: 'nodebuffer' }),
  );

  return { zipBuffer, manifestJson };
}

/**
 * Build a ZIP buffer containing the manifest and button images,
 * with the byte-boundary workaround applied.
 *
 * Strategy: build with STORED compression (fast, deterministic), then
 * incrementally grow a pad file byte-by-byte until all boundary positions
 * are safe. Each 1-byte increment shifts the entire ZIP content by 1 byte,
 * so we converge quickly.
 */
export async function buildButtonZip(
  buttons: Map<number, ButtonConfig>,
  buttonCols: number,
  useStored = false,
  smallWindowMode?: number,
): Promise<Buffer> {
  // First try: no padding
  let { zipBuffer, manifestJson } = await buildRawZip(buttons, buttonCols, 0, useStored, smallWindowMode);
  let bad = getBadBoundaries(zipBuffer);

  if (bad.length === 0) {
    dbg('zip', `manifest: ${manifestJson}`);
    dbg('zip', `size=${zipBuffer.length} bytes, ${Math.ceil((zipBuffer.length - CHUNK_SIZE) / PACKET_SIZE) + 1} packets`);
    zipSeq++;
    return zipBuffer;
  }

  // The pad.txt is always STORED (raw bytes), so each byte added shifts
  // ALL subsequent content by exactly 1. Trying 1024 sizes covers every
  // possible alignment against the 1024-byte packet grid. Guaranteed.
  //
  // Rebuilding the ZIP for each size took ~10ms a try on a Raspberry Pi
  // and 20–30 tries were common for a full panel. Instead, build once
  // with a 1-byte pad and predict every other size by shifting that
  // buffer; only the central directory's offset fields differ from the
  // prediction, so the real build confirms the first likely candidate.
  const base = (await buildRawZip(buttons, buttonCols, 1, useStored, smallWindowMode)).zipBuffer;
  const padDataStart = 30 + base.readUInt16LE(26) + base.readUInt16LE(28); // after pad's local header
  let builds = 2;

  for (let padSize = 1; padSize <= PACKET_SIZE; padSize++) {
    const shift = padSize - 1;
    let predictedOk = true;
    for (let i = CHUNK_SIZE; i < base.length + shift; i += PACKET_SIZE) {
      if (i < padDataStart + padSize) continue; // inside the pad: 'A'
      if (INVALID_BYTES.has(base[i - shift])) {
        predictedOk = false;
        break;
      }
    }
    if (!predictedOk) continue;

    if (padSize === 1) {
      zipBuffer = base;
    } else {
      ({ zipBuffer } = await buildRawZip(buttons, buttonCols, padSize, useStored, smallWindowMode));
      builds++;
    }
    bad = getBadBoundaries(zipBuffer);

    if (bad.length === 0) {
      dbg('zip', `manifest: ${manifestJson}`);
      dbg('zip', `size=${zipBuffer.length} bytes, pad=${padSize}, ${builds} builds, ${Math.ceil((zipBuffer.length - CHUNK_SIZE) / PACKET_SIZE) + 1} packets`);
      zipSeq++;
      return zipBuffer;
    }
  }

  // Mathematically impossible to reach here with STORED pad — but just in case
  throw new Error(
    `Failed to generate valid ZIP after 1024 pad attempts. ` +
    `Remaining bad boundaries: ${bad.join(', ')}`,
  );
}
