import type { PipelineTimingSummary } from '../types';

export function formatDurationSecondsCompact(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    return '0.0s';
  }
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Formats real per-stage pipeline durations & API call savings into a single compact Vietnamese summary line, e.g.:
 * `Hoàn tất trong 14.2s (Dịch: 3.1s · Tạo giọng: 8.9s · Mix & Xuất MP4: 2.2s) · Đã dùng 9 lượt API (tiết kiệm 11 lượt nhờ gộp câu & Cache)`
 */
export function formatPipelineTimingLine(summary: PipelineTimingSummary): string {
  const stageParts: string[] = [];

  if (typeof summary.translateMs === 'number' && Number.isFinite(summary.translateMs)) {
    stageParts.push(`Dịch: ${formatDurationSecondsCompact(summary.translateMs)}`);
  }

  if (typeof summary.ttsMs === 'number' && Number.isFinite(summary.ttsMs)) {
    stageParts.push(`Tạo giọng: ${formatDurationSecondsCompact(summary.ttsMs)}`);
  }

  const hasMix = typeof summary.mixMs === 'number' && Number.isFinite(summary.mixMs);
  const hasExport = typeof summary.exportMs === 'number' && Number.isFinite(summary.exportMs);

  if (hasMix && hasExport) {
    stageParts.push(
      `Mix & Xuất MP4: ${formatDurationSecondsCompact((summary.mixMs ?? 0) + (summary.exportMs ?? 0))}`
    );
  } else if (hasExport) {
    stageParts.push(`Xuất MP4: ${formatDurationSecondsCompact(summary.exportMs)}`);
  } else if (hasMix) {
    stageParts.push(`Trộn nhạc: ${formatDurationSecondsCompact(summary.mixMs)}`);
  }

  const computedTotal =
    typeof summary.totalMs === 'number' && Number.isFinite(summary.totalMs) && summary.totalMs >= 0
      ? summary.totalMs
      : (summary.translateMs ?? 0) +
        (summary.ttsMs ?? 0) +
        (summary.mixMs ?? 0) +
        (summary.exportMs ?? 0);

  const segments: string[] = [
    stageParts.length > 0
      ? `Hoàn tất trong ${formatDurationSecondsCompact(computedTotal)} (${stageParts.join(' · ')})`
      : `Hoàn tất trong ${formatDurationSecondsCompact(computedTotal)}`,
  ];

  const hasApiStats =
    typeof summary.apiCallsUsed === 'number' || typeof summary.apiCallsSaved === 'number';
  if (hasApiStats) {
    const used = Math.max(0, Math.round(summary.apiCallsUsed ?? 0));
    const saved = Math.max(0, Math.round(summary.apiCallsSaved ?? 0));
    if (saved > 0) {
      const reasons: string[] = [];
      if ((summary.savedByMerge ?? 0) > 0) reasons.push('gộp câu');
      if ((summary.savedByCache ?? 0) > 0 || summary.analysisCacheHit) reasons.push('Cache');
      if ((summary.savedBySkipEmpty ?? 0) > 0 && reasons.length === 0) reasons.push('lọc câu rỗng');
      const reasonText = reasons.length > 0 ? reasons.join(' & ') : 'gộp câu & Cache';
      segments.push(`Đã dùng ${used} lượt API (tiết kiệm ${saved} lượt nhờ ${reasonText})`);
    } else {
      segments.push(`Đã dùng ${used} lượt API`);
    }
  }

  return segments.join(' · ');
}
