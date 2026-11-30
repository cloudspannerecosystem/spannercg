/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { Worker } from 'worker_threads';
import * as path from 'path';
import { ansiColorsEnabled } from './color';
import { getGlyphs } from './glyphs';

const PHASE_NAMES: Record<string, string> = {
  scanning: 'Scanning files',
  parsing: 'Parsing code',
  storing: 'Storing data',
  'applying-scip': 'Applying compiler data (SCIP)',
  resolving: 'Connecting symbol references',
  linking: 'Linking indirect calls',
};

export interface IndexProgress {
  phase: string;
  current: number;
  total: number;
}

export interface ShimmerProgress {
  onProgress: (progress: IndexProgress) => void;
  stop: () => Promise<void>;
}

export function createShimmerProgress(): ShimmerProgress {
  // Piped/redirected stdout: `\r`-rewriting animation frames are garbage in a
  // log file — emit one plain line per phase instead (#1281).
  if (process.stdout.isTTY !== true) {
    return createPlainProgress();
  }

  const useColor = ansiColorsEnabled();
  const G = getGlyphs();
  const DM = useColor ? '\x1b[2m' : '';
  const GRN = useColor ? '\x1b[32m' : '';
  const RST = useColor ? '\x1b[0m' : '';

  let lastPhase = '';
  let lastPhaseName = '';
  let lastPercent = -1;
  let lastCount = 0;

  // The persistent "phase done" lines — the ones that stay in scrollback —
  // are printed HERE, on the main thread, not by the worker. process.stdout
  // reaches a Windows console through the wide-char API, so these lines can
  // carry the same Unicode glyphs @clack/prompts draws around them (#398);
  // the worker's raw fs.writeSync path can't (codepage mojibake, #168) and is
  // now used only for the transient, self-erasing animation frames. The main
  // thread is guaranteed alive here: phase changes arrive via its own
  // progress callback.
  const printPhaseDone = (): void => {
    if (!lastPhaseName) return;
    let detail = '';
    if (lastPercent >= 0) detail = ` ${G.dash} done`;
    else if (lastCount > 0) detail = ` ${G.dash} ${lastCount.toLocaleString()} found`;
    // Leading \r + erase clears the worker's in-flight animation line; one
    // atomic write so a worker frame can't interleave mid-line.
    process.stdout.write(
      `\r\x1b[K${DM}${G.rail}${RST}  ${GRN}${G.phaseDone}${RST} ${lastPhaseName}${detail}\n`
    );
    lastPhaseName = '';
    lastPercent = -1;
    lastCount = 0;
  };

  const workerPath = path.join(__dirname, 'shimmer-worker.js');
  const worker = new Worker(workerPath, {
    // colors:false keeps the animation (still an interactive TTY) but drops
    // the ANSI color codes, honoring NO_COLOR / --no-color (#1281).
    workerData: { startTime: Date.now(), colors: useColor },
  });

  return {
    onProgress(progress: IndexProgress) {
      const phaseName = PHASE_NAMES[progress.phase] || progress.phase;

      if (progress.phase !== lastPhase && lastPhase) {
        printPhaseDone();
      }
      lastPhase = progress.phase;
      lastPhaseName = phaseName;

      let percent = -1;
      let count = 0;
      if (progress.total > 0) {
        percent = Math.round((progress.current / progress.total) * 100);
      } else if (progress.current > 0) {
        count = progress.current;
      }
      lastPercent = percent;
      lastCount = count;

      worker.postMessage({
        type: 'update',
        phase: progress.phase,
        phaseName,
        percent,
        count,
      });
    },

    stop() {
      return new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          // Worker has cleared (or been terminated off) the animation line;
          // persist the final phase's done-line from the main thread.
          printPhaseDone();
          resolve();
        };

        const timeout = setTimeout(() => {
          worker.terminate().then(finish);
        }, 2000);

        worker.on('message', (msg: { type: string }) => {
          if (msg.type === 'stopped') {
            clearTimeout(timeout);
            worker.terminate().then(finish);
          }
        });

        worker.postMessage({ type: 'stop' });
      });
    },
  };
}

/**
 * Non-TTY fallback: one plain line per phase, no rewrites, no ANSI.
 * Completion details (counts, timings) are printed by the caller's result
 * summary, so phase starts are all that's worth logging here.
 */
function createPlainProgress(): ShimmerProgress {
  let lastPhase = '';
  let lastStep = -1;

  return {
    onProgress(progress: IndexProgress) {
      const phaseName = PHASE_NAMES[progress.phase] || progress.phase;
      if (progress.phase !== lastPhase) {
        lastPhase = progress.phase;
        lastStep = -1;
        process.stdout.write(`${phaseName}...\n`);
        return;
      }
      // Piped/CI logs used to go silent for the whole phase — a mega-repo
      // parse or SCIP overlay reads as hung for minutes. Print one line per
      // 10% step whenever the phase reports a known total (≤10 lines/phase).
      if (progress.total > 0 && progress.current > 0) {
        const step = Math.floor((progress.current / progress.total) * 10);
        if (step > lastStep) {
          lastStep = step;
          process.stdout.write(`${phaseName}... ${progress.current}/${progress.total}\n`);
        }
      }
    },

    stop() {
      return Promise.resolve();
    },
  };
}
