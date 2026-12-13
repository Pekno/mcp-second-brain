import { describe, expect, it } from 'vitest';
import { hasAudioStream, transcribeVideo, type Exec } from '../src/transcribe.js';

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
    expect(await transcribeVideo('/s/a.mp4', '/s', '/models', 'small', exec)).toBe('');
    expect(calls).toEqual(['ffprobe']);
  });

  it('reel with audio still goes through ffmpeg, and its failure propagates', async () => {
    const { exec, calls } = fakeExec('1\n');
    await expect(transcribeVideo('/s/a.mp4', '/s', '/models', 'small', exec)).rejects.toThrow('ffmpeg ran');
    expect(calls).toEqual(['ffprobe', 'ffmpeg']);
  });

  it('an unreadable file is an error, not a silent reel', async () => {
    const exec: Exec = async () => {
      throw new Error('moov atom not found');
    };
    await expect(hasAudioStream('/s/a.mp4', exec)).rejects.toThrow('moov atom');
  });
});
