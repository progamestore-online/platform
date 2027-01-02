// PGS Music Library catalogue v1. Canonical data: data/music/catalogue.v1.json.
// Every clip is an original loop for ProGameStore; licence/credit/source are
// mandatory per clip. Stable IDs are never reused.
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

export const musicCatalogueVersion = 1;

export const musicClips: MusicClip[] = [
  {
    id: 'kpop-sparkle-beat',
    title: 'Sparkle Beat',
    moods: ['k-pop', 'upbeat', 'dance'],
    bpm: 128,
    bars: 2,
    durationSeconds: 3.75,
    loopStartSeconds: 0,
    loopEndSeconds: 3.75,
    format: 'opus',
    bytes: 35284,
    url: 'https://mcp.progamestore.online/v1/music/clips/kpop-sparkle-beat.opus',
    licence: 'Original work for ProGameStore \u2014 free for all PGS games',
    credit: 'Original loop composed for the PGS Music Library',
    source: 'pgs-music-library-seed-v1',
    sha256: 'b56f11d9fa8975f9d51a2ca1ebeb8cf4747ee1b67c0ad92e72a5a8c36a1c4a4c',
  },
  {
    id: 'cute-bubble-pop',
    title: 'Bubble Pop',
    moods: ['cute', 'happy', 'pet'],
    bpm: 112,
    bars: 2,
    durationSeconds: 4.29,
    loopStartSeconds: 0,
    loopEndSeconds: 4.29,
    format: 'opus',
    bytes: 36810,
    url: 'https://mcp.progamestore.online/v1/music/clips/cute-bubble-pop.opus',
    licence: 'Original work for ProGameStore \u2014 free for all PGS games',
    credit: 'Original loop composed for the PGS Music Library',
    source: 'pgs-music-library-seed-v1',
    sha256: '4e024f9c367f8f625f3e90c96c14beb0ec916dae7991b04589c8fdc6a301bdb7',
  },
  {
    id: 'chill-garden-rain',
    title: 'Garden Rain',
    moods: ['chill', 'calm', 'lofi'],
    bpm: 76,
    bars: 2,
    durationSeconds: 6.32,
    loopStartSeconds: 0,
    loopEndSeconds: 6.32,
    format: 'opus',
    bytes: 37643,
    url: 'https://mcp.progamestore.online/v1/music/clips/chill-garden-rain.opus',
    licence: 'Original work for ProGameStore \u2014 free for all PGS games',
    credit: 'Original loop composed for the PGS Music Library',
    source: 'pgs-music-library-seed-v1',
    sha256: 'dd8cac67a97a781a1fa34c4d62c561b7ce25d465b0b262dcddf09ea065ae68f0',
  },
  {
    id: 'dramatic-reveal',
    title: 'The Reveal',
    moods: ['dramatic', 'comeback', 'epic'],
    bpm: 92,
    bars: 2,
    durationSeconds: 5.22,
    loopStartSeconds: 0,
    loopEndSeconds: 5.22,
    format: 'opus',
    bytes: 45401,
    url: 'https://mcp.progamestore.online/v1/music/clips/dramatic-reveal.opus',
    licence: 'Original work for ProGameStore \u2014 free for all PGS games',
    credit: 'Original loop composed for the PGS Music Library',
    source: 'pgs-music-library-seed-v1',
    sha256: '9feb9c4030b1b103cb0bf5d1409d957cfa7e675b0dd74810b6c78f2858204b03',
  },
  {
    id: 'quiz-show-buzz',
    title: 'Quiz Buzz',
    moods: ['quiz', 'game-show', 'funny'],
    bpm: 132,
    bars: 2,
    durationSeconds: 3.64,
    loopStartSeconds: 0,
    loopEndSeconds: 3.64,
    format: 'opus',
    bytes: 35203,
    url: 'https://mcp.progamestore.online/v1/music/clips/quiz-show-buzz.opus',
    licence: 'Original work for ProGameStore \u2014 free for all PGS games',
    credit: 'Original loop composed for the PGS Music Library',
    source: 'pgs-music-library-seed-v1',
    sha256: '2ed82c87bbd12d5927bcd0e62639931680aa8c32342083e327dd7be78453bbac',
  },
  {
    id: 'romantic-fan-meet',
    title: 'Fan Meet',
    moods: ['romantic', 'sweet', 'slow'],
    bpm: 84,
    bars: 2,
    durationSeconds: 5.71,
    loopStartSeconds: 0,
    loopEndSeconds: 5.71,
    format: 'opus',
    bytes: 41474,
    url: 'https://mcp.progamestore.online/v1/music/clips/romantic-fan-meet.opus',
    licence: 'Original work for ProGameStore \u2014 free for all PGS games',
    credit: 'Original loop composed for the PGS Music Library',
    source: 'pgs-music-library-seed-v1',
    sha256: 'd6c7e55777d56b5720f456dbd241475d6767900d44d85a7b8085b87319bfe5df',
  },
  {
    id: 'funny-sneaky-steps',
    title: 'Sneaky Steps',
    moods: ['funny', 'sneaky', 'pet'],
    bpm: 104,
    bars: 2,
    durationSeconds: 4.62,
    loopStartSeconds: 0,
    loopEndSeconds: 4.62,
    format: 'opus',
    bytes: 36236,
    url: 'https://mcp.progamestore.online/v1/music/clips/funny-sneaky-steps.opus',
    licence: 'Original work for ProGameStore \u2014 free for all PGS games',
    credit: 'Original loop composed for the PGS Music Library',
    source: 'pgs-music-library-seed-v1',
    sha256: 'bf34be767c1c76e126672cfe363220c7c8ee23825336495db0a5b8f3165e7fbf',
  },
  {
    id: 'epic-stage-lights',
    title: 'Stage Lights',
    moods: ['epic', 'stage', 'dance'],
    bpm: 140,
    bars: 2,
    durationSeconds: 3.43,
    loopStartSeconds: 0,
    loopEndSeconds: 3.43,
    format: 'opus',
    bytes: 31569,
    url: 'https://mcp.progamestore.online/v1/music/clips/epic-stage-lights.opus',
    licence: 'Original work for ProGameStore \u2014 free for all PGS games',
    credit: 'Original loop composed for the PGS Music Library',
    source: 'pgs-music-library-seed-v1',
    sha256: 'd85f78e0cbbc29f6832436bc17506bf6aaccdccb488bc9da41a610562aa4f905',
  },
];
