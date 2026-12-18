import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cutStill, pictureStill } from '../src/still.js';

describe('an ffmpeg that fails', () => {
  const failing = (error: object) => async () => {
    throw Object.assign(new Error('Command failed: ffmpeg -hide_banner …'), error);
  };

  it('says how it ended before anything else: a crash prints nothing', async () => {
    await expect(pictureStill('a', 'b', failing({ signal: 'SIGSEGV', code: null, stderr: '' }))).rejects.toThrow(
      'ffmpeg killed by SIGSEGV: no error output',
    );
    await expect(pictureStill('a', 'b', failing({ code: 1, stderr: 'Invalid data found\n' }))).rejects.toThrow(
      'ffmpeg exit code 1: Invalid data found',
    );
    await expect(cutStill('a', 'b', failing({ killed: true, signal: 'SIGTERM' }))).rejects.toThrow('ffmpeg stopped after 60 s');
  });

  it('keeps the error of an ffmpeg that never started', async () => {
    await expect(pictureStill('a', 'b', failing({ code: 'ENOENT' }))).rejects.toThrow('Command failed');
  });
});

// The real ffmpeg. CI runs the runner's tests on the image's own base with its ffmpeg package and
// sets REQUIRE_FFMPEG, so a missing ffmpeg fails there; a machine without ffmpeg skips this.
const present = spawnSync('ffmpeg', ['-version']).status === 0;

describe.skipIf(!present && !process.env.REQUIRE_FFMPEG)('stills cut by the real ffmpeg', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'still-'));
  });
  afterAll(() => fs.rm(dir, { recursive: true, force: true }));

  /** A test picture or video drawn by ffmpeg itself, under the extension-less name the jobs stage. */
  const make = (name: string, source: string, ...format: string[]) => {
    const file = path.join(dir, name);
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', source, ...format, file]);
    return file;
  };
  /** The decoded picture as rgb24: three bytes a pixel, the top-left one first. */
  const pixels = (file: string) =>
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], {
      maxBuffer: 64 * 1024 * 1024,
    });

  it('flattens a transparent PNG onto white and rounds an odd size down to an even one', async () => {
    const src = make('png.src', 'color=c=black@0:s=321x201,format=rgba', '-frames:v', '1', '-c:v', 'png', '-f', 'image2');
    const out = path.join(dir, 'png.jpg');
    await pictureStill(src, out);
    const rgb = pixels(out);
    expect(rgb.length).toBe(320 * 200 * 3);
    expect([...rgb.subarray(0, 3)].every((c) => c > 245)).toBe(true);
  });

  it('brings a wide JPEG down to 960 px', async () => {
    const src = make('jpeg.src', 'testsrc=s=1920x1080', '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2');
    const out = path.join(dir, 'jpeg.jpg');
    await pictureStill(src, out);
    expect(pixels(out).length).toBe(960 * 540 * 3);
  });

  it('takes one frame of an animated GIF', async () => {
    const src = make('gif.src', 'testsrc=s=320x200:r=15:d=3', '-f', 'gif');
    const out = path.join(dir, 'gif.jpg');
    await pictureStill(src, out);
    expect(pixels(out).length).toBe(320 * 200 * 3);
  });

  it('cuts a 480 px poster out of a video', async () => {
    const src = make('reel.mp4', 'testsrc=s=640x360:r=10:d=3', '-c:v', 'mpeg4');
    const out = path.join(dir, 'reel.jpg');
    await cutStill(src, out);
    expect(pixels(out).length).toBe(480 * 270 * 3);
  });
});
