import type { CueSpan } from './HlsSubtitlePlaylist.ts';
import {
  firstNeededCueFile,
  parseCues,
  retainedCues,
  segmentWindows,
  subtitlePlaylistFromVideo,
  subtitleWindowVtt,
} from './HlsSubtitlePlaylist.ts';

const video = [
  '#EXTM3U',
  '#EXT-X-VERSION:6',
  '#EXT-X-TARGETDURATION:4',
  '#EXT-X-MEDIA-SEQUENCE:0',
  '#EXTINF:4.004000,',
  '#EXT-X-PROGRAM-DATE-TIME:2026-09-29T08:00:00.000-0400',
  '/stream/sessions/abc/hls/data000000.ts',
  '#EXTINF:3.500000,',
  '#EXT-X-PROGRAM-DATE-TIME:2026-09-29T08:00:04.004-0400',
  '/stream/sessions/abc/hls/data000001.ts',
  '#EXT-X-DISCONTINUITY',
  '#EXTINF:4.000000,',
  '#EXT-X-PROGRAM-DATE-TIME:2026-09-29T08:00:07.504-0400',
  '/stream/sessions/abc/hls/data000002.ts',
].join('\n');

// Every cue served from cue files 0, 1, ... written by the given ffmpeg spans.
function served(spans: CueSpan[], ...cueFiles: string[]) {
  const files = new Map(cueFiles.map((vtt, n) => [n, parseCues(vtt)]));
  return subtitleWindowVtt(retainedCues(files, spans), 0, Infinity);
}

describe('HlsSubtitlePlaylist', () => {
  test('mirrors every video segment so the subtitle timeline has no gaps', () => {
    const subs = subtitlePlaylistFromVideo(video).split('\n');
    expect(subs).toContain('/stream/sessions/abc/hls/subs000000.vtt');
    expect(subs).toContain('/stream/sessions/abc/hls/subs000002.vtt');
    expect(subs).toContain('#EXT-X-DISCONTINUITY');
    expect(subs).toContain('#EXTINF:3.500000,');
    expect(subs.some((line) => line.endsWith('.ts'))).toBe(false);
  });

  test('computes each segment window from session start', () => {
    const windows = segmentWindows(video);
    expect(windows.get(0)).toEqual([0, 4.004]);
    expect(windows.get(1)).toEqual([4.004, 7.504]);
    expect(windows.get(2)?.[0]).toBeCloseTo(7.504);
  });

  test('keeps windows on session time after the playlist is trimmed', () => {
    const lines = video.split('\n');
    const trimmed = [
      ...lines.slice(0, 3),
      '#EXT-X-MEDIA-SEQUENCE:1',
      ...lines.slice(7),
    ].join('\n');

    const before = segmentWindows(video);
    const after = segmentWindows(trimmed, 4.004);
    expect(after.has(0)).toBe(false);
    expect(after.get(1)).toEqual(before.get(1));
    expect(after.get(2)).toEqual(before.get(2));
  });

  test('puts each cue in the window where it starts', () => {
    const cues = parseCues(
      'WEBVTT\n\n00:04.500 --> 00:06.000\nHello\n\n01:00:05.000 --> 01:00:06.000\nLater\n',
    );
    expect(cues.map((cue) => cue.start)).toEqual([4.5, 3605]);

    const vtt = subtitleWindowVtt(cues, 4.004, 7.504);
    expect(vtt).toContain('00:04.500 --> 00:06.000\nHello');
    expect(vtt).not.toContain('Later');
    expect(vtt.startsWith('WEBVTT\n')).toBe(true);
  });

  test('keeps cue files from the oldest window still being served', () => {
    const files = new Map([
      [3, parseCues('WEBVTT\n\n00:01.000 --> 00:02.000\nOld\n')],
      [4, parseCues('WEBVTT\n\n00:09.000 --> 00:10.000\nEdge\n')],
      [5, parseCues('WEBVTT\n\n00:20.000 --> 00:21.000\nNew\n')],
    ]);
    expect(firstNeededCueFile(files, 8)).toBe(4);
    expect(firstNeededCueFile(files, 30)).toBeUndefined();
  });

  describe('cues across program spans', () => {
    test('drops an outgoing cue that starts past its span cut', () => {
      const vtt = served(
        [
          { firstCueFile: 0, start: 0, end: 4 },
          { firstCueFile: 1, start: 4, end: 8 },
        ],
        'WEBVTT\n\n00:04.200 --> 00:05.000\nCredits\n',
        'WEBVTT\n\n00:04.500 --> 00:05.000\nIncoming\n',
      );
      expect(vtt).not.toContain('Credits');
      expect(vtt).toContain('00:04.500 --> 00:05.000\nIncoming');
    });

    test('keeps the full time of a cue crossing transport segments', () => {
      const vtt = served(
        [{ firstCueFile: 0, start: 0, end: 30 }],
        'WEBVTT\n\n00:03.000 --> 00:09.000\nLong line\n',
      );
      expect(vtt).toContain('00:03.000 --> 00:09.000\nLong line');
    });

    test('ends a span where the next starts when ffmpeg stops early', () => {
      const vtt = served(
        [
          { firstCueFile: 0, start: 0, end: 30 },
          { firstCueFile: 1, start: 10, end: 40 },
        ],
        'WEBVTT\n\n00:09.000 --> 00:12.000\nCut short\n',
      );
      expect(vtt).toContain('00:09.000 --> 00:00:10.000\nCut short');
    });

    test('keeps each file on its own span after a cue-free span and another skip', () => {
      const vtt = served(
        [
          { firstCueFile: 0, start: 0, end: 4 },
          // Wrote no cue file, so the next span starts at the same number.
          { firstCueFile: 1, start: 4, end: 8 },
          { firstCueFile: 1, start: 8, end: 12 },
          { firstCueFile: 2, start: 12, end: 20 },
        ],
        'WEBVTT\n\n00:03.000 --> 00:05.000\nFirst\n',
        'WEBVTT\n\n00:09.000 --> 00:13.000\nThird\n',
        'WEBVTT\n\n00:12.500 --> 00:14.000\nFourth\n',
      );
      expect(vtt).toContain('00:03.000 --> 00:00:04.000\nFirst');
      expect(vtt).toContain('00:09.000 --> 00:00:12.000\nThird');
      expect(vtt).toContain('00:12.500 --> 00:14.000\nFourth');
    });

    test('ignores a next span whose clock restarted at zero', () => {
      const vtt = served(
        [
          { firstCueFile: 0, start: 4, end: 8 },
          { firstCueFile: 1, start: 0, end: 4 },
        ],
        'WEBVTT\n\n00:05.000 --> 00:07.500\nKept\n',
      );
      expect(vtt).toContain('00:05.000 --> 00:07.500\nKept');
    });
  });
});
