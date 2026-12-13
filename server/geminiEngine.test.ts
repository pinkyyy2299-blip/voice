import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AISTUDIO_BUILD_HTTP_OPTIONS,
  formatServerGeminiError,
  SERVER_MAX_INLINE_BYTES,
  serverAnalyzeMediaFileUpload,
  serverAnalyzeMediaInline,
  serverAutoCastCharacters,
  serverListAvailableAnalysisModels,
  serverSynthesizeSingleLineTts,
  serverTranslateVietnameseToKhmer,
  setServerGeminiClientFactoryForTesting,
} from './geminiEngine.ts';

test('formatServerGeminiError includes exact status, model, operation, redacts API keys, and preserves model-scoped 403', () => {
  const err404 = Object.assign(
    new Error('models/gemini-2.5-flash is not found for API version v1beta using AIzaSySecretKey1234567890'),
    { status: 404, modelAttempted: 'gemini-2.5-flash' }
  );
  const formatted404 = formatServerGeminiError(err404, {
    operation: 'analyzeMediaFileUpload',
    modelAttempted: 'gemini-2.5-flash',
    contextKind: 'analysis',
    usedCustomKey: true,
  });

  assert.equal(formatted404.status, 404);
  assert.equal(formatted404.modelAttempted, 'gemini-2.5-flash');
  assert.ok(formatted404.rawError.includes('[404 - gemini-2.5-flash]'));
  assert.ok(formatted404.rawError.includes('(analyzeMediaFileUpload)'));
  assert.equal(formatted404.rawError.includes('AIzaSySecretKey'), false);
  assert.ok(formatted404.rawError.includes('REDACTED'));

  const modelScoped403 = Object.assign(
    new Error('PERMISSION_DENIED: Your tier does not have access to model gemini-3.1-pro-preview'),
    { status: 403, modelAttempted: 'gemini-3.1-pro-preview' }
  );
  const formatted403 = formatServerGeminiError(modelScoped403, {
    operation: 'translateVietnameseToKhmer',
    modelAttempted: 'gemini-3.1-pro-preview',
    contextKind: 'analysis',
    usedCustomKey: true,
  });
  assert.equal(formatted403.status, 403);
  assert.equal(formatted403.isInvalidKey, false);
});

test('server Gemini clients always receive User-Agent: aistudio-build and fall back to process.env.GEMINI_API_KEY when no custom key is sent', async () => {
  const prevEnvKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'AIzaSyServerEnvKeyTest000001';

  const seenCalls: Array<{ apiKey: string; mode: string; userAgent?: string }> = [];
  setServerGeminiClientFactoryForTesting((apiKey, mode, httpOptions) => {
    seenCalls.push({
      apiKey,
      mode,
      userAgent: httpOptions.headers['User-Agent'],
    });
    return {
      models: {
        list: async () => ({
          async *[Symbol.asyncIterator]() {
            yield { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] };
            yield { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] };
          },
        }),
      },
    } as never;
  });

  try {
    const res = await serverListAvailableAnalysisModels(null);
    assert.deepEqual(res.models, ['gemini-2.5-pro', 'gemini-2.5-flash']);
    assert.equal(res.rawModels.length, 2);
    assert.deepEqual(seenCalls, [
      {
        apiKey: 'AIzaSyServerEnvKeyTest000001',
        mode: 'text',
        userAgent: AISTUDIO_BUILD_HTTP_OPTIONS.headers['User-Agent'],
      },
    ]);
    assert.equal(seenCalls[0].userAgent, 'aistudio-build');
  } finally {
    setServerGeminiClientFactoryForTesting(null);
    if (prevEnvKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = prevEnvKey;
    }
  }
});

test('serverSynthesizeSingleLineTts enforces strict TTS config (no systemInstruction) and recovers via Tier 2 on finishReason OTHER', async () => {
  const capturedCalls: Array<{
    model: string;
    text: string;
    configKeys: string[];
    voiceName: string;
    userAgent: string;
  }> = [];

  let callNum = 0;
  setServerGeminiClientFactoryForTesting((_apiKey, mode, httpOptions) => {
    assert.equal(mode, 'tts');
    return {
      models: {
        generateContent: async (req: {
          model: string;
          contents: Array<{ parts: Array<{ text: string }> }>;
          config: Record<string, unknown>;
        }) => {
          callNum += 1;
          const text = req.contents?.[0]?.parts?.[0]?.text ?? '';
          const speechCfg = req.config?.speechConfig as {
            voiceConfig?: { prebuiltVoiceConfig?: { voiceName?: string } };
          };
          capturedCalls.push({
            model: req.model,
            text,
            configKeys: Object.keys(req.config || {}),
            voiceName: speechCfg?.voiceConfig?.prebuiltVoiceConfig?.voiceName || '',
            userAgent: httpOptions.headers['User-Agent'],
          });

          if (callNum === 1) {
            return {
              candidates: [{ finishReason: 'OTHER', content: { parts: [] } }],
            };
          }

          return {
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    {
                      inlineData: {
                        data: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEA',
                        mimeType: 'audio/L16;codec=pcm;rate=24000',
                      },
                    },
                  ],
                },
              },
            ],
          };
        },
      },
    } as never;
  });

  try {
    const out = await serverSynthesizeSingleLineTts('AIzaSyServerTtsKey000001', {
      text: '**សួស្តី** [nhạc] "បងប្អូន"!',
      voiceName: 'BadVoiceName',
      gender: 'male',
      style: 'Long acting note that must NOT leak into gemini-2.5-flash-preview-tts',
      ttsModel: 'gemini-2.5-flash-preview-tts',
      strictModel: true,
    });

    assert.equal(callNum, 2);
    assert.equal(out.modelUsed, 'gemini-2.5-flash-preview-tts');
    assert.deepEqual(capturedCalls[0].configKeys.sort(), ['responseModalities', 'speechConfig']);
    assert.equal(capturedCalls[0].voiceName, 'Puck');
    assert.equal(capturedCalls[0].text, 'សួស្តី "បងប្អូន"!');
    assert.equal(capturedCalls[1].text, 'សួស្តី បងប្អូន');
    assert.equal(capturedCalls[0].userAgent, 'aistudio-build');
  } finally {
    setServerGeminiClientFactoryForTesting(null);
  }
});

test('serverSynthesizeSingleLineTts skips Gemini API and returns silent WAV for unpronounceable lines', async () => {
  let apiCalled = false;
  setServerGeminiClientFactoryForTesting(() => ({
    models: {
      generateContent: async () => {
        apiCalled = true;
        throw new Error('Should not call API for unpronounceable text');
      },
    },
  }) as never);

  try {
    const out = await serverSynthesizeSingleLineTts('AIzaSyServerSilenceSkip01', {
      text: '[nhạc nền] (cười) *** ...',
      voiceName: 'Kore',
    });
    assert.equal(apiCalled, false);
    assert.equal(out.modelUsed, 'silence_skip');
    assert.equal(out.mimeType, 'audio/wav');
    const wavBytes = Buffer.from(out.audioBase64, 'base64');
    assert.equal(wavBytes.subarray(0, 4).toString('ascii'), 'RIFF');
  } finally {
    setServerGeminiClientFactoryForTesting(null);
  }
});

test('serverAnalyzeMediaFileUpload uploads buffer to Gemini Files API, runs analysis, and cleans up remote file', async () => {
  const events: string[] = [];
  let deletedFileName: string | null = null;

  setServerGeminiClientFactoryForTesting((_apiKey, _mode, httpOptions) => {
    assert.equal(httpOptions.headers['User-Agent'], 'aistudio-build');
    return {
      files: {
        upload: async ({ config }: { file: string; config: { mimeType: string } }) => {
          events.push(`upload:${config.mimeType}`);
          return {
            name: 'files/server-upload-123',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/server-upload-123',
            mimeType: config.mimeType,
            state: 'ACTIVE',
          };
        },
        get: async () => ({
          name: 'files/server-upload-123',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/server-upload-123',
          mimeType: 'video/mp4',
          state: 'ACTIVE',
        }),
        delete: async ({ name }: { name: string }) => {
          deletedFileName = name;
          events.push(`delete:${name}`);
        },
      },
      models: {
        generateContent: async ({ model }: { model: string }) => {
          events.push(`generate:${model}`);
          return {
            text: JSON.stringify({
              detectedMode: 'single',
              speakerCount: 1,
              speakersSummary: 'Nam 25–35 tuổi',
              title: 'Server File Upload Test',
              detectedLanguage: 'Tiếng Việt',
              contextSummary: 'Thân thiện',
              characters: [
                { id: 'spk_1', name: 'Người nói 1', gender: 'male', ageGroup: 'young', voiceId: 'Fenrir' },
              ],
              segments: [
                {
                  speakerId: 'spk_1',
                  startTime: '00:00.0',
                  endTime: '00:03.0',
                  khmerText: 'សួស្តីបងប្អូន!',
                  vietnameseText: 'Xin chào mọi người!',
                  emotion: 'Vui vẻ',
                  actingNote: 'Tươi sáng',
                },
              ],
            }),
            candidates: [{ finishReason: 'STOP' }],
          };
        },
      },
    } as never;
  });

  try {
    const out = await serverAnalyzeMediaFileUpload('AIzaSyServerUploadKey0001', {
      buffer: Buffer.from([1, 2, 3, 4, 5, 6]),
      mimeInfo: { mimeType: 'video/mp4', ext: '.mp4' },
      context: 'daily_family',
      analysisModel: 'gemini-2.5-pro',
      strictModel: true,
    });

    assert.equal(out.modelUsed, 'gemini-2.5-pro');
    assert.equal(out.segments?.length, 1);
    assert.equal(deletedFileName, 'files/server-upload-123');
    assert.deepEqual(events, [
      'upload:video/mp4',
      'generate:gemini-2.5-pro',
      'delete:files/server-upload-123',
    ]);
  } finally {
    setServerGeminiClientFactoryForTesting(null);
  }
});

test('serverAnalyzeMediaInline auto-promotes payloads > 1.5MB to Files API, polls until ACTIVE, uses clean config, and deletes remote file', async () => {
  assert.equal(SERVER_MAX_INLINE_BYTES, Math.floor(1.5 * 1024 * 1024));
  const events: string[] = [];
  let getCount = 0;
  let capturedConfig: Record<string, unknown> | undefined;

  setServerGeminiClientFactoryForTesting(() => ({
    files: {
      upload: async ({ config }: { file: string; config: { mimeType: string } }) => {
        events.push(`upload:${config.mimeType}`);
        return {
          name: 'files/large-wav-456',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/large-wav-456',
          mimeType: config.mimeType,
          state: 'PROCESSING',
        };
      },
      get: async () => {
        getCount += 1;
        events.push(`poll:${getCount}`);
        return {
          name: 'files/large-wav-456',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/large-wav-456',
          mimeType: 'audio/wav',
          state: 'ACTIVE',
        };
      },
      delete: async ({ name }: { name: string }) => {
        events.push(`delete:${name}`);
      },
    },
    models: {
      generateContent: async (req: { model: string; config: Record<string, unknown> }) => {
        capturedConfig = req.config;
        events.push(`generate:${req.model}`);
        return {
          text: JSON.stringify({
            detectedMode: 'single',
            speakerCount: 1,
            title: 'Auto Promoted WAV',
            characters: [{ id: 'spk_1', name: 'Speaker 1', gender: 'male', ageGroup: 'young', voiceId: 'Puck' }],
            segments: [
              {
                speakerId: 'spk_1',
                startTime: '00:00.0',
                endTime: '00:02.0',
                khmerText: 'សួស្តី!',
                vietnameseText: 'Xin chào!',
              },
            ],
          }),
          candidates: [{ finishReason: 'STOP' }],
        };
      },
    },
  }) as never);

  try {
    const oversizedBuf = Buffer.alloc(SERVER_MAX_INLINE_BYTES + 1024, 1);
    const out = await serverAnalyzeMediaInline('AIzaSyAutoPromoteKey0001', {
      mediaBase64: oversizedBuf.toString('base64'),
      mimeType: 'audio/wav',
      analysisModel: 'gemini-2.5-pro',
      strictModel: true,
    });

    assert.equal(out.modelUsed, 'gemini-2.5-pro');
    assert.equal(out.segments?.length, 1);
    assert.deepEqual(events, [
      'upload:audio/wav',
      'poll:1',
      'generate:gemini-2.5-pro',
      'delete:files/large-wav-456',
    ]);
    assert.ok(capturedConfig);
    assert.equal('thinkingConfig' in capturedConfig, false);
    assert.equal('responseSchema' in capturedConfig, false);
    assert.equal(capturedConfig.responseMimeType, 'application/json');
  } finally {
    setServerGeminiClientFactoryForTesting(null);
  }
});

test('serverTranslateVietnameseToKhmer and serverAutoCastCharacters omit thinkingConfig and complex responseSchema', async () => {
  const seenConfigs: Array<Record<string, unknown>> = [];

  setServerGeminiClientFactoryForTesting(() => ({
    models: {
      generateContent: async (req: { config: Record<string, unknown> }) => {
        seenConfigs.push(req.config);
        if (seenConfigs.length === 1) {
          return {
            text: JSON.stringify({
              title: 'Test',
              contextSummary: 'Summary',
              characters: [{ name: 'A', gender: 'Nam', ageGroup: 'Thanh niên', voiceName: 'Puck' }],
              lines: [{ characterName: 'A', khmerText: 'សួស្តី!', vietnameseMeaning: 'Xin chào!', emotion: 'Vui vẻ' }],
            }),
          };
        }
        return {
          text: JSON.stringify({
            rationale: 'Good match',
            assignments: [{ characterId: 'char_1', voiceId: 'Puck', defaultTone: 'Vui vẻ', defaultActingNote: 'Tự nhiên' }],
          }),
        };
      },
    },
  }) as never);

  try {
    await serverTranslateVietnameseToKhmer('AIzaSyCleanCfgKey0001', {
      inputText: 'Xin chào mọi người',
      analysisModel: 'gemini-2.5-pro',
      strictModel: true,
    });
    await serverAutoCastCharacters('AIzaSyCleanCfgKey0001', {
      characterNames: ['A'],
      lines: [{ characterName: 'A', khmerText: 'សួស្តី!', vietnameseMeaning: 'Xin chào' }],
      analysisModel: 'gemini-2.5-pro',
      strictModel: true,
    });

    assert.equal(seenConfigs.length, 2);
    for (const cfg of seenConfigs) {
      assert.equal('thinkingConfig' in cfg, false);
      assert.equal('responseSchema' in cfg, false);
      assert.equal(cfg.responseMimeType, 'application/json');
    }
  } finally {
    setServerGeminiClientFactoryForTesting(null);
  }
});

test('serverSynthesizeSingleLineTts wraps raw headerless PCM audio with a 44-byte 24kHz WAV header', async () => {
  const rawPcm = Buffer.alloc(160, 0x12);
  setServerGeminiClientFactoryForTesting(() => ({
    models: {
      generateContent: async () => ({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [
                {
                  inlineData: {
                    data: rawPcm.toString('base64'),
                    mimeType: 'audio/L16;codec=pcm;rate=24000',
                  },
                },
              ],
            },
          },
        ],
      }),
    },
  }) as never);

  try {
    const out = await serverSynthesizeSingleLineTts('AIzaSyRawPcmWrapKey0001', {
      text: 'សួស្តីបងប្អូន!',
      voiceName: 'Kore',
      ttsModel: 'gemini-2.5-pro-preview-tts',
      strictModel: true,
    });

    assert.equal(out.mimeType, 'audio/wav');
    assert.equal(out.sampleRate, 24000);
    const decoded = Buffer.from(out.audioBase64, 'base64');
    assert.equal(decoded.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(decoded.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(decoded.readUInt32LE(24), 24000);
    assert.equal(decoded.length, 44 + rawPcm.length);
  } finally {
    setServerGeminiClientFactoryForTesting(null);
  }
});

test('serverAnalyzeMediaInline includes verbatim Google API error payload in rawApiError on HTTP 400', async () => {
  setServerGeminiClientFactoryForTesting(() => ({
    models: {
      generateContent: async () => {
        const err = Object.assign(
          new Error('Request contains an invalid argument.'),
          {
            status: 400,
            error: {
              code: 400,
              message: 'Unable to process input image/audio payload.',
              status: 'INVALID_ARGUMENT',
            },
          }
        );
        throw err;
      },
    },
  }) as never);

  try {
    await assert.rejects(
      () =>
        serverAnalyzeMediaInline('AIzaSyErrDetailKey0001', {
          mediaBase64: Buffer.alloc(64, 1).toString('base64'),
          mimeType: 'audio/wav',
          analysisModel: 'gemini-2.5-pro',
          strictModel: true,
        }),
      (err: unknown) => {
        const rec = err as { rawError?: string };
        assert.ok(typeof rec.rawError === 'string');
        const parsed = JSON.parse(rec.rawError) as Record<string, unknown>;
        assert.equal(parsed.apiFinishReason, 'HTTP_400');
        assert.equal(typeof parsed.rawApiError, 'string');
        assert.ok(String(parsed.rawApiError).includes('INVALID_ARGUMENT'));
        assert.ok(String(parsed.rawApiError).includes('Unable to process input image/audio payload.'));
        return true;
      }
    );
  } finally {
    setServerGeminiClientFactoryForTesting(null);
  }
});

