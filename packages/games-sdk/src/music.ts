import { useCallback, useEffect, useRef, useState } from 'react';
import { useSound } from './SoundContext.js';

const endpoint = 'https://mcp.progamestore.online/v1/music/clips';
const clipIdPattern = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

/** One licensed loop from the PGS Music Library. Games store only its id. */
export interface MusicClip {
  id: string;
  title: string;
  moods: string[];
  bpm: number;
  bars: number;
  durationSeconds: number;
  loopStartSeconds: number;
  loopEndSeconds: number;
  format: 'opus';
  bytes: number;
  sha256: string;
  url: string;
  licence: string;
  credit: string;
  source: string;
}

export interface MusicFilter {
  mood?: string;
}

/** Stable public URL for a clip id; ids survive hosting changes. */
export function musicClipUrl(clipId: string): string {
  if (!clipIdPattern.test(clipId)) throw new Error('Invalid music clip id');
  return `${endpoint}/${clipId}.opus`;
}

/** List library clips, optionally filtered by mood tag (e.g. "k-pop", "chill"). */
export async function listMusicClips(
  filter: MusicFilter = {},
  options: { signal?: AbortSignal } = {},
): Promise<MusicClip[]> {
  const url = new URL(endpoint);
  if (filter.mood) url.searchParams.set('mood', filter.mood);
  const response = await fetch(url, { signal: options.signal ?? null, credentials: 'omit' });
  if (!response.ok) throw new Error('Music library unavailable');
  const body = (await response.json()) as { clips?: MusicClip[] };
  return body.clips ?? [];
}

export interface UseMusicResult {
  /** Start looping a clip. Call from a user gesture; no-op while muted. */
  play: (clipId: string) => void;
  stop: () => void;
  /** Currently playing clip id, or null. */
  playing: string | null;
  muted: boolean;
  toggle: () => void;
}

/**
 * Background music from the PGS Music Library, built on useSound() so the
 * platform mute toggle and AUDIO_MUTE_POLICY are satisfied by construction.
 * Muted by default; single clip at a time; loops until stop() or mute.
 * Call inside GameShell (SoundProvider).
 */
export function useMusic(volume = 0.5): UseMusicResult {
  const { muted, toggle } = useSound();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);

  const stop = useCallback(() => {
    audioRef.current?.pause();
    audioRef.current = null;
    setPlaying(null);
  }, []);

  const play = useCallback(
    (clipId: string) => {
      if (muted) return;
      const url = musicClipUrl(clipId);
      audioRef.current?.pause();
      const audio = new Audio(url);
      audio.loop = true;
      audio.volume = Math.min(1, Math.max(0, volume));
      audioRef.current = audio;
      setPlaying(clipId);
      void audio.play().catch(() => {
        if (audioRef.current === audio) stop();
      });
    },
    [muted, stop, volume],
  );

  useEffect(() => {
    if (muted) stop();
  }, [muted, stop]);

  useEffect(() => stop, [stop]);

  return { play, stop, playing, muted, toggle };
}
