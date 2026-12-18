import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDubbedVideoFilename,
  classifyFsError,
  detectDirectoryPickerEnvironment,
  detectVideoExportMimeSupport,
  formatExportTimestamp,
  formatVideoFileSize,
  sanitizeVideoBaseName,
  verifyFolderPermission,
  writeBlobToDirectory,
  type FileSystemDirectoryHandleLike,
} from './autoSaveFolder';

test('formatExportTimestamp produces zero-padded YYYYMMDD_HHmmss', () => {
  const sample = new Date(2026, 3, 5, 8, 7, 9); // Apr 5 2026 08:07:09 local
  assert.equal(formatExportTimestamp(sample), '20260405_080709');
});

test('sanitizeVideoBaseName strips Vietnamese diacritics, extensions and unsafe chars', () => {
  assert.equal(sanitizeVideoBaseName('Quán Cà Phê Sáng!.mp4'), 'Quan_Ca_Phe_Sang');
  assert.equal(sanitizeVideoBaseName('review/test:video*1.mov'), 'review_test_video_1');
  assert.equal(sanitizeVideoBaseName('   '), 'video');
});

test('buildDubbedVideoFilename enforces collision-free timestamped format', () => {
  const t1 = new Date(2026, 11, 11, 20, 35, 10);
  const t2 = new Date(2026, 11, 11, 20, 35, 11);
  const f1 = buildDubbedVideoFilename({
    originalVideoName: 'Review Chợ Phnom Penh.mp4',
    extension: 'mp4',
    now: t1,
  });
  const f2 = buildDubbedVideoFilename({
    originalVideoName: 'Review Chợ Phnom Penh.mp4',
    extension: 'mp4',
    now: t2,
  });
  assert.equal(f1, 'khmer_dubbed_Review_Cho_Phnom_Penh_20261211_203510.mp4');
  assert.equal(f2, 'khmer_dubbed_Review_Cho_Phnom_Penh_20261211_203511.mp4');
  assert.notEqual(f1, f2);

  const webmName = buildDubbedVideoFilename({
    scriptTitle: 'Hội thoại bán xoài',
    extension: 'webm',
    now: t1,
  });
  assert.equal(webmName, 'khmer_dubbed_Hoi_thoai_ban_xoai_20261211_203510.webm');
});

test('buildDubbedVideoFilename strips duplicate khmer_dubbed_ prefixes and old trailing timestamps', () => {
  const now = new Date(2026, 11, 18, 9, 15, 22);
  const redubbed = buildDubbedVideoFilename({
    originalVideoName: 'khmer_dubbed_Mop_cu_20261217_171854.mp4',
    extension: 'mp4',
    now,
  });
  assert.equal(redubbed, 'khmer_dubbed_Mop_cu_20261218_091522.mp4');

  const multiPrefixed = buildDubbedVideoFilename({
    originalVideoName: 'khmer_dubbed_khmer_dubbed_Mop_cu_20261217_171854_20261217_180000.mp4',
    extension: 'mp4',
    now,
  });
  assert.equal(multiPrefixed, 'khmer_dubbed_Mop_cu_20261218_091522.mp4');
});

test('detectVideoExportMimeSupport prefers MP4 when available and falls back cleanly to WebM', () => {
  const mp4Result = detectVideoExportMimeSupport((m) => m.startsWith('video/mp4'));
  assert.equal(mp4Result.extension, 'mp4');
  assert.match(mp4Result.mimeType, /^video\/mp4/);

  const webmResult = detectVideoExportMimeSupport((m) => m === 'video/webm;codecs=vp9,opus');
  assert.equal(webmResult.extension, 'webm');
  assert.equal(webmResult.mimeType, 'video/webm;codecs=vp9,opus');
});

test('detectDirectoryPickerEnvironment detects standalone vs iframe environments', () => {
  const shared = {};
  assert.deepEqual(
    detectDirectoryPickerEnvironment({
      showDirectoryPicker: () => Promise.resolve(),
      self: shared,
      top: shared,
    }),
    { hasApi: true, inIframe: false, canPickFolder: true }
  );

  assert.deepEqual(
    detectDirectoryPickerEnvironment({
      showDirectoryPicker: () => Promise.resolve(),
      self: {},
      top: {},
    }),
    { hasApi: true, inIframe: true, canPickFolder: false }
  );

  assert.deepEqual(
    detectDirectoryPickerEnvironment({
      self: shared,
      top: shared,
    }),
    { hasApi: false, inIframe: false, canPickFolder: false }
  );
});

test('classifyFsError categorizes AbortError, SecurityError (iframe), and NotAllowedError', () => {
  assert.equal(classifyFsError({ name: 'AbortError', message: 'User cancelled' }), 'abort');
  assert.equal(
    classifyFsError({
      name: 'SecurityError',
      message: 'Cross origin sub frames aren\'t allowed to show a file picker.',
    }),
    'iframe_blocked'
  );
  assert.equal(
    classifyFsError({ name: 'NotAllowedError', message: 'Permission denied' }),
    'permission_denied'
  );
});

test('verifyFolderPermission queries handle state without prompting', async () => {
  let calledMode = '';
  const handle: FileSystemDirectoryHandleLike = {
    kind: 'directory',
    name: 'Video_Khmer_Output',
    queryPermission: async (desc) => {
      calledMode = desc?.mode || '';
      return 'prompt';
    },
    getFileHandle: async () => {
      throw new Error('unused');
    },
  };
  const state = await verifyFolderPermission(handle, 'readwrite');
  assert.equal(state, 'prompt');
  assert.equal(calledMode, 'readwrite');
});

test('writeBlobToDirectory writes blob and always closes/aborts writable stream in try/finally', async () => {
  let writtenBlob: Blob | null = null;
  let closeCount = 0;
  let requestedName = '';

  const okHandle: FileSystemDirectoryHandleLike = {
    kind: 'directory',
    name: 'Video_Khmer_Output',
    getFileHandle: async (name) => {
      requestedName = name;
      return {
        name,
        createWritable: async () => ({
          write: async (data) => {
            writtenBlob = data as Blob;
          },
          close: async () => {
            closeCount++;
          },
        }),
      };
    },
  };

  const sampleBlob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'video/mp4' });
  await writeBlobToDirectory(okHandle, 'khmer_dubbed_demo_20261211_203510.mp4', sampleBlob);
  assert.equal(requestedName, 'khmer_dubbed_demo_20261211_203510.mp4');
  assert.equal(writtenBlob, sampleBlob);
  assert.equal(closeCount, 1);

  // Verify stream cleanup runs even when write() rejects
  let aborted = false;
  const failHandle: FileSystemDirectoryHandleLike = {
    kind: 'directory',
    name: 'Video_Khmer_Output',
    getFileHandle: async (name) => ({
      name,
      createWritable: async () => ({
        write: async () => {
          throw new Error('Disk full');
        },
        close: async () => {
          closeCount++;
        },
        abort: async () => {
          aborted = true;
        },
      }),
    }),
  };

  await assert.rejects(
    () => writeBlobToDirectory(failHandle, 'broken.mp4', sampleBlob),
    /Disk full/
  );
  assert.equal(aborted, true);
});

test('formatVideoFileSize formats KB and MB cleanly', () => {
  assert.equal(formatVideoFileSize(512 * 1024), '512 KB');
  assert.equal(formatVideoFileSize(3.5 * 1024 * 1024), '3.5 MB');
});
