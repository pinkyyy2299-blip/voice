import type { PipelineTimingSummary } from '../types';

export function formatDurationSecondsCompact(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    return '0.0s';
  }
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Formats real per-stage pipeline durations into a single compact Vietnamese status line, e.g.:
 * `Dịch: 3.2s · Tạo giọng: 6.8s · Mix & Xuất MP4: 1.9s · Tổng: 11.9s`
 */
export function formatPipelineTimingLine(summary: PipelineTimingSummary): string {
  const parts: string[] = [];

  if (typeof summary.translateMs === 'number' && Number.isFinite(summary.translateMs)) {
    parts.push(`Dịch: ${formatDurationSecondsCompact(summary.translateMs)}`);
  }

  if (typeof summary.ttsMs === 'number' && Number.isFinite(summary.ttsMs)) {
    parts.push(`Tạo giọng: ${formatDurationSecondsCompact(summary.ttsMs)}`);
  }

  const hasMix = typeof summary.mixMs === 'number' && Number.isFinite(summary.mixMs);
  const hasExport = typeof summary.exportMs === 'number' && Number.isFinite(summary.exportMs);

  if (hasMix && hasExport) {
    parts.push(
      `Mix & Xuất MP4: ${formatDurationSecondsCompact((summary.mixMs ?? 0) + (summary.exportMs ?? 0))}`
    );
  } else if (hasExport) {
    parts.push(`Xuất MP4: ${formatDurationSecondsCompact(summary.exportMs)}`);
  } else if (hasMix) {
    parts.push(`Trộn nhạc: ${formatDurationSecondsCompact(summary.mixMs)}`);
  }

  const computedTotal =
    typeof summary.totalMs === 'number' && Number.isFinite(summary.totalMs) && summary.totalMs >= 0
      ? summary.totalMs
      : (summary.translateMs ?? 0) +
        (summary.ttsMs ?? 0) +
        (summary.mixMs ?? 0) +
        (summary.exportMs ?? 0);

  parts.push(`Tổng: ${formatDurationSecondsCompact(computedTotal)}`);
  return parts.join(' · ');
}
