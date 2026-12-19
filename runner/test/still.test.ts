import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cutFrames, cutStill, pictureStill } from '../src/still.js';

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

describe('frames for a look at a video', () => {
  /** ffprobe answers `seconds`; every ffmpeg run is recorded. */
  const cut = async (seconds: string) => {
    const runs: string[][] = [];
    const names = await cutFrames('reel.mp4', 'out', async (file, args) => {
      if (file === 'ffmpeg') runs.push(args);
      return { stdout: seconds };
    });
    return { names, at: runs.map((a) => a[a.indexOf('-ss') + 1]), last: runs.at(-1)! };
  };

  it('cuts one frame about every 3 s, each in the middle of its slice, named in order', async () => {
    const { names, at, last } = await cut('9.0\n');
    expect(names).toEqual(['frame-01.jpg', 'frame-02.jpg', 'frame-03.jpg']);
    expect(at).toEqual(['1.50', '4.50', '7.50']);
    expect(last.at(-1)).toBe(path.join('out', 'frame-03.jpg'));
    expect(last[last.indexOf('-vf') + 1]).toMatch(/^scale='min\(1280,iw\)':'min\(1280,ih\)':force_original_aspect_ratio=decrease/);
  });

  it('never cuts more than 12, further apart on a longer video; one at 1 s when the length is unknown', async () => {
    const long = await cut('120\n');
    expect(long.names).toHaveLength(12);
    expect(long.at.slice(0, 2)).toEqual(['5.00', '15.00']);
    expect((await cut('1.2\n')).at).toEqual(['0.60']);
    expect((await cut('N/A\n')).at).toEqual(['1.00']);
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

  it('cuts frames over the whole video for a look, fitted in 1280 px either way and never enlarged', async () => {
    const frames = path.join(dir, 'frames');
    await fs.mkdir(frames);
    const size = async (name: string, source: string) => {
      const names = await cutFrames(make(name, source, '-c:v', 'mpeg4'), frames);
      return { names, pixels: pixels(path.join(frames, names.at(-1)!)).length / 3 };
    };
    const wide = await size('wide.mp4', 'testsrc=s=1920x1080:r=10:d=7');
    expect(wide.names).toEqual(['frame-01.jpg', 'frame-02.jpg', 'frame-03.jpg']);
    expect(wide.pixels).toBe(1280 * 720); // the last one exists too
    expect((await size('tall.mp4', 'testsrc=s=1080x1920:r=10:d=2')).pixels).toBe(720 * 1280);
    expect((await size('small.mp4', 'testsrc=s=320x200:r=10:d=2')).pixels).toBe(320 * 200);
  });
});
