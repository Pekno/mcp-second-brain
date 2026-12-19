import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureLog, type RunLine } from '../src/log.js';
import { hasAudioStream, transcribeVideo, type Exec, type Whisper } from '../src/transcribe.js';

const CFG = { PYTHON_BIN: 'python3', MODELS_DIR: '/models', WHISPER_MODEL: 'small' };

/** Fake ffprobe/ffmpeg: records the binaries called and answers the probe with `probeOut`. */
function fakeExec(probeOut: string): { exec: Exec; calls: string[] } {
  const calls: string[] = [];
  const exec: Exec = async (file) => {
    calls.push(file);
    if (file === 'ffprobe') return { stdout: probeOut };
    throw new Error('ffmpeg ran');
  };
  return { exec, calls };
}

describe('transcribeVideo', () => {
  it('video-only reel → empty transcript, ffmpeg never runs', async () => {
    const { exec, calls } = fakeExec('\n');
    expect(await transcribeVideo('/s/a.mp4', '/s', CFG, exec)).toBe('');
    expect(calls).toEqual(['ffprobe']);
  });

  it('reel with audio still goes through ffmpeg, and its failure propagates', async () => {
    const { exec, calls } = fakeExec('1\n');
    await expect(transcribeVideo('/s/a.mp4', '/s', CFG, exec)).rejects.toThrow('ffmpeg ran');
    expect(calls).toEqual(['ffprobe', 'ffmpeg']);
  });

  it('hands the wav to whisper, logs its progress every 5 % with the time left, and deletes the wav', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-whisper-'));
    const exec: Exec = async (file, args) => {
      if (file === 'ffmpeg') await fs.writeFile(args.at(-1)!, Buffer.alloc(1_920_000)); // one minute of 16 kHz mono
      return { stdout: '1\n' };
    };
    const heard: string[] = [];
    const whisper: Whisper = async (cfg, wav, onProgress) => {
      heard.push(`${cfg.WHISPER_MODEL} ${path.basename(wav)}`);
      for (const percent of [3, 5.2, 7, 50.9, 100]) onProgress(percent);
      return ' bonjour à tous ';
    };
    const lines: RunLine[] = [];
    const text = await captureLog(lines, () => transcribeVideo(path.join(dir, 'yt-x.webm'), dir, CFG, exec, whisper));
    expect(text).toBe('bonjour à tous');
    expect(heard).toEqual(['small yt-x.wav']);
    expect(lines.map((l) => `${l.msg} · ${l.detail}`.replace(/left=\d+ min/, 'left=N min').replace(/seconds=\d+/, 'seconds=N'))).toEqual([
      'whisper started · file=yt-x.webm · minutes=1',
      'whisper running · file=yt-x.webm · done=5 % · minutes=1 · left=N min',
      'whisper running · file=yt-x.webm · done=50 % · minutes=1 · left=N min',
      'whisper done · file=yt-x.webm · minutes=1 · seconds=N',
    ]);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('an unreadable file is an error, not a silent reel', async () => {
    const exec: Exec = async () => {
      throw new Error('moov atom not found');
    };
    await expect(hasAudioStream('/s/a.mp4', exec)).rejects.toThrow('moov atom');
  });
});
