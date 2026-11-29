// FFmpeg's segment muxer writes one WebVTT file per cue and nothing for the
// silences between cues, so its subtitle playlist timeline is much shorter than
// the video's. Players place subtitle segments by summing EXTINF durations, so
// the cues land at the wrong time and are never shown. Instead, serve a
// subtitle playlist that mirrors the served video playlist segment for segment,
// where subs<N>.vtt holds the cues that start inside video segment N.

export type Cue = { start: number; end: number; block: string };

/**
 * One ffmpeg run's place on the session timeline, in seconds. Its cue files
 * are numbered from `firstCueFile` until the next span's first file.
 */
export type CueSpan = { firstCueFile: number; start: number; end: number };

export const SubtitleWindowRegex = /^subs(\d+)\.vtt$/;

const SegmentLineRegex = /\D+(\d+)\.(ts|mp4)$/;
const Timestamp = String.raw`(?:\d+:)?\d+:\d+(?:\.\d+)?`;
const CueTimingRegex = new RegExp(
  `^(${Timestamp})(\\s+-->\\s+)(${Timestamp})`,
  'm',
);

export function subtitlePlaylistFromVideo(videoPlaylist: string): string {
  return videoPlaylist
    .split('\n')
    .map((line) =>
      line.startsWith('#')
        ? line
        : line.replace(/[^/]*?(\d+)\.(ts|mp4)$/, 'subs$1.vtt'),
    )
    .join('\n');
}

/**
 * Start and end, in seconds from session start, of every segment in the
 * on-disk playlist. `startOffset` is the session time of the first entry.
 */
export function segmentWindows(
  videoPlaylist: string,
  startOffset = 0,
): Map<number, [number, number]> {
  const windows = new Map<number, [number, number]>();
  let time = startOffset;
  let duration: number | undefined;
  for (const line of videoPlaylist.split('\n')) {
    if (line.startsWith('#EXTINF:')) {
      duration = parseFloat(line.slice('#EXTINF:'.length));
      continue;
    }
    const match = line.match(SegmentLineRegex);
    if (match?.[1] === undefined || duration === undefined) {
      continue;
    }
    windows.set(parseInt(match[1]), [time, time + duration]);
    time += duration;
    duration = undefined;
  }
  return windows;
}

function parseTimestamp(timestamp: string) {
  return timestamp
    .split(':')
    .reduce((total, part) => total * 60 + parseFloat(part), 0);
}

function formatTimestamp(seconds: number) {
  const ms = Math.floor(seconds * 1000);
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`;
}

export function parseCues(vtt: string): Cue[] {
  const cues: Cue[] = [];
  for (const block of vtt.split(/\r?\n\r?\n/)) {
    const timing = block.match(CueTimingRegex);
    if (timing?.[1] === undefined || timing[3] === undefined) {
      continue;
    }
    cues.push({
      start: parseTimestamp(timing[1]),
      end: parseTimestamp(timing[3]),
      block: block.trim(),
    });
  }
  return cues;
}

/**
 * The cues each ffmpeg run may show. A run cut with -t still writes a cue that
 * starts before the cut with its full source end, so end every cue where its
 * own span ends, which is never after the next span starts. Drop cues that
 * start past that point.
 */
export function retainedCues(
  cueFiles: Map<number, Cue[]>,
  spans: CueSpan[],
): Cue[] {
  return [...cueFiles].flatMap(([file, cues]) => {
    const index = spans.findLastIndex((span) => span.firstCueFile <= file);
    const span = spans[index];
    if (!span) {
      return cues;
    }
    // A next span that starts no later than this one restarted the clock
    // (its offset probe failed), so it cannot bound this span.
    const next = spans[index + 1]?.start ?? Infinity;
    const end = Math.min(span.end, next > span.start ? next : Infinity);
    return cues
      .filter((cue) => cue.start < end)
      .map((cue) =>
        cue.end <= end
          ? cue
          : {
              ...cue,
              end,
              block: cue.block.replace(
                CueTimingRegex,
                (_, start: string, arrow: string) =>
                  `${start}${arrow}${formatTimestamp(end)}`,
              ),
            },
      );
  });
}

export function subtitleWindowVtt(cues: Cue[], start: number, end: number) {
  const blocks = cues
    .filter((cue) => cue.start >= start && cue.start < end)
    .sort((a, b) => a.start - b.start)
    .map((cue) => cue.block);
  return ['WEBVTT', '', ...blocks.map((block) => `${block}\n`)].join('\n');
}

/** Lowest cue file number that still has a cue starting at or after `from`. */
export function firstNeededCueFile(
  cueFiles: Map<number, Cue[]>,
  from: number,
): number | undefined {
  const needed = [...cueFiles]
    .filter(([, cues]) => cues.some((cue) => cue.start >= from))
    .map(([number]) => number);
  return needed.length > 0 ? Math.min(...needed) : undefined;
}
