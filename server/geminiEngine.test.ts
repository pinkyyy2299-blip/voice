import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_INPUT_LIMITS,
  AISTUDIO_BUILD_HTTP_OPTIONS,
  buildTrialTtsModelQueue,
  callGenerateContentWithThinkingFallback,
  formatServerGeminiError,
  GEMINI_INLINE_ANALYSIS_TIMEOUT_MS,
  GEMINI_REQUEST_TIMEOUT_MS,
  resetTrialTtsRoundRobinForTesting,
  sanitizeConfigForModel,
  SERVER_MAX_INLINE_BYTES,
  ServerGeminiEngineError,
  serverAnalyzeMediaFileUpload,
  serverAnalyzeMediaInline,
  serverAutoCastCharacters,
  serverDetectMediaSpeakersInline,
  serverListAvailableAnalysisModels,
  serverSynthesizeMultiSpeakerTts,
  serverSynthesizeSingleLineTts,
  serverTestGeminiApiKey,
  serverTranscribeMediaAudioInline,
  serverTranslateTranscriptToKhmer,
  serverTranslateVietnameseToKhmer,
  setServerGeminiClientFactoryForTesting,
  TRIAL_ANALYSIS_MODEL_QUEUE,
  TRIAL_TTS_MODEL_QUEUE,
  ZERO_CONFIG_DEFAULT_MODEL,
  ZERO_CONFIG_DEFAULT_TTS_MODEL,
} from './geminiEngine.ts';
import {
  countReadySystemPoolKeys,
  resetSystemKeyPoolStateForTesting,
} from './systemKeyPool.ts';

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
    assert.deepEqual(res.models, ['gemini-2.5-flash', 'gemini-2.5-pro']);
    assert.deepEqual(res.ttsModels, []);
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
    assert.deepEqual(capturedCalls[0].configKeys.sort(), [
      'abortSignal',
      'responseModalities',
      'speechConfig',
    ]);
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

test('serverAnalyzeMediaInline auto-promotes payloads > 12MB to Files API, polls until ACTIVE, uses clean config, and deletes remote file', async () => {
  assert.equal(SERVER_MAX_INLINE_BYTES, 12 * 1024 * 1024);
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
      assert.equal(cfg.maxOutputTokens, 8192);
    }
  } finally {
    setServerGeminiClientFactoryForTesting(null);
  }
});

test('serverAutoCastCharacters passes thinkingBudget=0 on gemini-2.5-flash and serverSynthesizeSingleLineTts falls back to gemini-3.8-flash-tts', async () => {
  const seenAutoCastConfigs: Array<{ model: string; config: Record<string, unknown> }> = [];
  const seenTtsModels: string[] = [];

  setServerGeminiClientFactoryForTesting((_apiKey, mode) => ({
    models: {
      generateContent: async (req: { model: string; config: Record<string, unknown> }) => {
        if (mode === 'text') {
          seenAutoCastConfigs.push({ model: req.model, config: req.config });
          return {
            text: JSON.stringify({
              rationale: 'Fast cast',
              assignments: [{ characterId: 'char_1', voiceId: 'Puck', defaultTone: 'Vui vẻ', defaultActingNote: 'Tự nhiên' }],
            }),
          };
        }
        seenTtsModels.push(req.model);
        if (req.model === 'gemini-2.5-flash-preview-tts') {
          throw Object.assign(new Error('Model not found'), { status: 404 });
        }
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: 'audio/L16;codec=pcm;rate=24000',
                      data: Buffer.alloc(64, 0).toString('base64'),
                    },
                  },
                ],
              },
            },
          ],
        };
      },
    },
  }) as never);

  try {
    await serverAutoCastCharacters('AIzaSyAutoCastFlash000001', {
      characterNames: ['A'],
      lines: [{ characterName: 'A', khmerText: 'សួស្តី!', vietnameseMeaning: 'Xin chào' }],
      analysisModel: 'gemini-2.5-flash',
      strictModel: true,
    });
    assert.equal(seenAutoCastConfigs.length, 1);
    assert.equal(seenAutoCastConfigs[0].model, 'gemini-2.5-flash');
    assert.equal(seenAutoCastConfigs[0].config.maxOutputTokens, 8192);
    assert.deepEqual(seenAutoCastConfigs[0].config.thinkingConfig, { thinkingBudget: 0 });

    const ttsOut = await serverSynthesizeSingleLineTts('AIzaSyTtsFallbackKey00001', {
      text: 'សួស្តីបងប្អូន',
      voiceName: 'Kore',
      ttsModel: 'gemini-2.5-flash-preview-tts',
      strictModel: false,
    });
    assert.equal(ttsOut.modelUsed, 'gemini-3.8-flash-tts');
    assert.deepEqual(seenTtsModels, ['gemini-2.5-flash-preview-tts', 'gemini-3.8-flash-tts']);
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

test('serverTranscribeMediaAudioInline (Stage 1A) uses thinkingBudget=0 on gemini-2.5-flash, strips thought parts, and serverTranslateTranscriptToKhmer (Stage 1B) omits thinkingConfig on gemini-2.5-pro', async () => {
  const captured: Array<{
    model: string;
    thinkingConfig?: unknown;
    maxOutputTokens?: unknown;
    userAgent: string;
  }> = [];

  setServerGeminiClientFactoryForTesting((_apiKey, _mode, httpOptions) => ({
    models: {
      generateContent: async (req: { model: string; config?: Record<string, unknown> }) => {
        captured.push({
          model: req.model,
          thinkingConfig: req.config?.thinkingConfig,
          maxOutputTokens: req.config?.maxOutputTokens,
          userAgent: httpOptions.headers['User-Agent'],
        });

        if (req.model === 'gemini-2.5-flash') {
          return {
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    { text: 'internal reasoning to strip', thought: true },
                    {
                      text: JSON.stringify({
                        detectedMode: 'single',
                        speakerCount: 1,
                        speakersSummary: 'Nữ trẻ',
                        detectedLanguage: 'Tiếng Việt',
                        ch: [{ id: 'spk_1', n: 'MC', g: 'female', a: 'young', v: 'Zephyr' }],
                        seg: [
                          {
                            p: 'spk_1',
                            s: '00:00.0',
                            e: '00:03.2',
                            v: 'Xin chào cả nhà hôm nay mình đi chợ nhé!',
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          };
        }

        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      title: 'Đi chợ cùng cả nhà',
                      contextSummary: 'Thân thiện',
                      seg: [
                        {
                          p: 'spk_1',
                          s: '00:00.0',
                          e: '00:03.2',
                          k: 'សួស្តីបងប្អូន ថ្ងៃនេះខ្ញុំទៅផ្សារណា!',
                          v: 'Xin chào cả nhà hôm nay mình đi chợ nhé!',
                          m: 'Vui vẻ',
                          n: 'Tươi sáng',
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        };
      },
    },
  }) as never);

  try {
    const transcript = await serverTranscribeMediaAudioInline('AIzaSyTwoStageServerKey001', {
      mediaBase64: Buffer.from('RIFF0000WAVEfmt data1234').toString('base64'),
      mimeType: 'audio/wav',
      analysisModel: 'gemini-2.5-flash',
      strictModel: true,
    });

    assert.equal(transcript.modelUsed, 'gemini-2.5-flash');
    assert.equal(transcript.segments.length, 1);
    assert.equal(transcript.segments[0].v, 'Xin chào cả nhà hôm nay mình đi chợ nhé!');

    const translated = await serverTranslateTranscriptToKhmer('AIzaSyTwoStageServerKey001', {
      transcript,
      context: 'daily_family',
      analysisModel: 'gemini-2.5-pro',
      strictModel: true,
    });

    assert.equal(translated.modelUsed, 'gemini-2.5-pro');
    assert.equal(translated.segments?.length, 1);
    assert.equal(translated.segments?.[0].khmerText, 'សួស្តីបងប្អូន ថ្ងៃនេះខ្ញុំទៅផ្សារណា!');

    assert.deepEqual(captured, [
      {
        model: 'gemini-2.5-flash',
        thinkingConfig: { thinkingBudget: 0 },
        maxOutputTokens: 8192,
        userAgent: 'aistudio-build',
      },
      {
        model: 'gemini-2.5-pro',
        thinkingConfig: undefined,
        maxOutputTokens: 8192,
        userAgent: 'aistudio-build',
      },
    ]);
  } finally {
    setServerGeminiClientFactoryForTesting(null);
  }
});

test('serverAnalyzeMediaInline surfaces isEmptyModelResponse and candidatesCount on empty response (502)', async () => {
  setServerGeminiClientFactoryForTesting(() => ({
    models: {
      generateContent: async () => ({
        candidates: [{ finishReason: 'UNKNOWN', content: { parts: [] } }],
      }),
    },
  }) as never);

  try {
    await assert.rejects(
      () =>
        serverAnalyzeMediaInline('AIzaSyEmptyRespKey000001', {
          mediaBase64: Buffer.alloc(64, 1).toString('base64'),
          mimeType: 'audio/wav',
          analysisModel: 'gemini-2.5-flash',
          purpose: 'analyze_short_combined',
          strictModel: true,
        }),
      (err: unknown) => {
        const rec = err as { status?: number; isEmptyModelResponse?: boolean; candidatesCount?: number };
        assert.equal(rec.status, 502);
        assert.equal(rec.isEmptyModelResponse, true);
        assert.equal(rec.candidatesCount, 1);
        return true;
      }
    );
  } finally {
    setServerGeminiClientFactoryForTesting(null);
  }
});

test('serverAnalyzeMediaInline omits thinkingConfig on gemini-3.0-flash and auto-recovers when Google 404 suggests models/gemini-3.0-flash', async () => {
  const seenCalls: Array<{ model: string; hasThinkingConfig: boolean }> = [];

  setServerGeminiClientFactoryForTesting(() => ({
    models: {
      generateContent: async (req: { model: string; config?: Record<string, unknown> }) => {
        seenCalls.push({
          model: req.model,
          hasThinkingConfig: Boolean(req.config && 'thinkingConfig' in req.config),
        });
        if (req.model === 'gemini-2.5-pro') {
          const err = new Error(
            'This model models/gemini-2.5-pro is no longer available to new users. Please update your code to use models/gemini-3.0-flash for the latest features and improvements.'
          ) as Error & { status?: number };
          err.status = 404;
          throw err;
        }
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      title: 'Recovered 3.0 Flash',
                      detectedLanguage: 'Tiếng Việt',
                      characters: [{ id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Kore' }],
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
                  },
                ],
              },
            },
          ],
        };
      },
    },
  }) as never);

  try {
    const result = await serverAnalyzeMediaInline('AIzaSyGemini3Recovery00001', {
      mediaBase64: Buffer.alloc(64, 2).toString('base64'),
      mimeType: 'audio/wav',
      analysisModel: 'gemini-2.5-pro',
      purpose: 'analyze_short_combined',
      strictModel: false,
    });

    assert.equal(result.modelUsed, 'gemini-3.0-flash');
    assert.equal(result.segments?.length, 1);
    assert.deepEqual(seenCalls, [
      { model: 'gemini-2.5-pro', hasThinkingConfig: false },
      { model: 'gemini-3.0-flash', hasThinkingConfig: false },
    ]);
  } finally {
    setServerGeminiClientFactoryForTesting(null);
  }
});

test('serverSynthesizeSingleLineTts accepts newly discovered dynamic *-tts models like gemini-3.0-flash-tts', async () => {
  const seenModels: string[] = [];

  setServerGeminiClientFactoryForTesting(() => ({
    models: {
      generateContent: async (req: { model: string }) => {
        seenModels.push(req.model);
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: 'audio/L16;codec=pcm;rate=24000',
                      data: Buffer.alloc(64, 0).toString('base64'),
                    },
                  },
                ],
              },
            },
          ],
        };
      },
    },
  }) as never);

  try {
    const out = await serverSynthesizeSingleLineTts('AIzaSyDynamicTtsModel00001', {
      text: 'សួស្តីបងប្អូន',
      voiceName: 'Kore',
      ttsModel: 'gemini-3.0-flash-tts',
      strictModel: true,
    });

    assert.equal(out.modelUsed, 'gemini-3.0-flash-tts');
    assert.deepEqual(seenModels, ['gemini-3.0-flash-tts']);
  } finally {
    setServerGeminiClientFactoryForTesting(null);
  }
});

test('sanitizeConfigForModel prevents thinkingLevel/thinkingBudget cross-model 400 errors and preserves abortSignal everywhere', () => {
  const controller = new AbortController();
  const baseCfg = {
    temperature: 0.2,
    responseMimeType: 'application/json',
    maxOutputTokens: 8192,
    abortSignal: controller.signal,
  };

  // gemini-3.*-flash (including gemini-3.8-flash and gemini-3.5-flash-lite): keeps ONLY valid thinkingLevel, strips thinkingBudget, keeps abortSignal
  const g3Flash = sanitizeConfigForModel('gemini-3.8-flash', {
    ...baseCfg,
    thinkingConfig: { thinkingLevel: 'MINIMAL', thinkingBudget: 0 },
  });
  assert.deepEqual(g3Flash?.thinkingConfig, { thinkingLevel: 'LOW' });
  assert.equal(g3Flash?.abortSignal, controller.signal);

  const g35FlashLite = sanitizeConfigForModel('gemini-3.5-flash-lite', {
    ...baseCfg,
    thinkingConfig: { thinkingLevel: 'LOW', thinkingBudget: 1024 },
  });
  assert.deepEqual(g35FlashLite?.thinkingConfig, { thinkingLevel: 'LOW' });
  assert.equal(g35FlashLite?.abortSignal, controller.signal);

  const g35FlashLiteBudgetOnly = sanitizeConfigForModel('gemini-3.5-flash-lite', {
    ...baseCfg,
    thinkingConfig: { thinkingBudget: 0 },
  });
  assert.equal('thinkingConfig' in (g35FlashLiteBudgetOnly || {}), false);
  assert.equal(g35FlashLiteBudgetOnly?.abortSignal, controller.signal);

  // gemini-2.5-flash: strips thinkingLevel and auto-converts to { thinkingBudget: 0 } on fallback from 3.* -> 2.5
  const g25FlashFrom3 = sanitizeConfigForModel('gemini-2.5-flash', {
    ...baseCfg,
    thinkingConfig: { thinkingLevel: 'MINIMAL' },
  });
  assert.deepEqual(g25FlashFrom3?.thinkingConfig, { thinkingBudget: 0 });
  assert.equal(g25FlashFrom3?.abortSignal, controller.signal);

  // gemini-2.5-pro, gemini-2.0-flash, *-tts: strips thinkingConfig completely while preserving abortSignal
  const g25Pro = sanitizeConfigForModel('gemini-2.5-pro', {
    ...baseCfg,
    thinkingConfig: { thinkingLevel: 'MINIMAL' },
  });
  assert.equal('thinkingConfig' in (g25Pro || {}), false);
  assert.equal(g25Pro?.abortSignal, controller.signal);

  const g20Flash = sanitizeConfigForModel('gemini-2.0-flash', {
    ...baseCfg,
    thinkingConfig: { thinkingBudget: 0 },
  });
  assert.equal('thinkingConfig' in (g20Flash || {}), false);
  assert.equal(g20Flash?.abortSignal, controller.signal);

  const gTts = sanitizeConfigForModel('gemini-2.5-pro-preview-tts', {
    ...baseCfg,
    thinkingConfig: { thinkingLevel: 'MINIMAL' },
    responseModalities: ['AUDIO'],
  });
  assert.equal('thinkingConfig' in (gTts || {}), false);
  assert.equal('responseMimeType' in (gTts || {}), false);
  assert.equal(gTts?.abortSignal, controller.signal);
});

test('callGenerateContentWithThinkingFallback retries once without thinkingConfig on HTTP 400 thinking error (even under strictModel) and does NOT retry API_KEY_INVALID', async () => {
  const seenConfigs: Array<Record<string, unknown> | undefined> = [];
  const fakeClient = {
    models: {
      generateContent: async (req: { model: string; config?: Record<string, unknown> }) => {
        seenConfigs.push(req.config);
        if (seenConfigs.length === 1) {
          throw Object.assign(
            new Error('INVALID_ARGUMENT: thinkingLevel is not supported for this model'),
            { status: 400 }
          );
        }
        return { text: '{"ok":true}' };
      },
    },
  } as never;

  const res = await callGenerateContentWithThinkingFallback(fakeClient, {
    model: 'gemini-3.6-flash',
    contents: 'hello',
    config: {
      maxOutputTokens: 8192,
      thinkingConfig: { thinkingLevel: 'MINIMAL' },
    },
  });

  assert.equal((res as unknown as { text: string }).text, '{"ok":true}');
  assert.equal(seenConfigs.length, 2);
  assert.deepEqual(seenConfigs[0]?.thinkingConfig, { thinkingLevel: 'MINIMAL' });
  assert.equal('thinkingConfig' in (seenConfigs[1] || {}), false);
  assert.equal(seenConfigs[1]?.maxOutputTokens, 8192);

  // Must NOT retry when HTTP 400 is API_KEY_INVALID or PROXY_GENERATION_DISABLED
  let invalidKeyCalls = 0;
  const fakeInvalidClient = {
    models: {
      generateContent: async () => {
        invalidKeyCalls += 1;
        throw Object.assign(new Error('API_KEY_INVALID: thinking'), { status: 400 });
      },
    },
  } as never;
  await assert.rejects(() =>
    callGenerateContentWithThinkingFallback(fakeInvalidClient, {
      model: 'gemini-3.6-flash',
      contents: 'hello',
      config: { thinkingConfig: { thinkingLevel: 'MINIMAL' } },
    })
  );
  assert.equal(invalidKeyCalls, 1);
});

test('callGenerateContentWithThinkingFallback streams non-TTS models, keeps unary generateContent for TTS, and retries HTTP 400 thinkingConfig on stream', async () => {
  // 1. Non-TTS model uses generateContentStream and concatenates chunks + finishReason + promptFeedback
  let unaryCalls = 0;
  let streamCalls = 0;
  const streamClient = {
    models: {
      generateContent: async () => {
        unaryCalls += 1;
        return { text: 'should-not-be-used' };
      },
      generateContentStream: async () => {
        streamCalls += 1;
        return (async function* () {
          yield { text: '{"ch":[],' };
          yield {
            candidates: [
              {
                content: { parts: [{ text: 'internal', thought: true }, { text: '"seg":[]}' }] },
                finishReason: 'STOP',
              },
            ],
            promptFeedback: { blockReason: undefined },
          };
        })();
      },
    },
  } as never;

  const streamed = await callGenerateContentWithThinkingFallback(streamClient, {
    model: 'gemini-3.6-flash',
    contents: 'analyze',
    config: { maxOutputTokens: 8192, thinkingConfig: { thinkingLevel: 'MINIMAL' } },
  });
  assert.equal(streamCalls, 1);
  assert.equal(unaryCalls, 0);
  assert.equal((streamed as unknown as { text: string }).text, '{"ch":[],"seg":[]}');
  assert.equal(streamed.candidates?.[0]?.finishReason, 'STOP');

  // 2. TTS model MUST strictly use unary generateContent (never generateContentStream)
  let ttsUnaryCalls = 0;
  let ttsStreamCalls = 0;
  const ttsClient = {
    models: {
      generateContent: async () => {
        ttsUnaryCalls += 1;
        return {
          candidates: [
            { content: { parts: [{ inlineData: { data: 'AAAA', mimeType: 'audio/L16;rate=24000' } }] } },
          ],
        };
      },
      generateContentStream: async () => {
        ttsStreamCalls += 1;
        throw new Error('TTS must never call generateContentStream');
      },
    },
  } as never;

  const ttsRes = await callGenerateContentWithThinkingFallback(ttsClient, {
    model: 'gemini-2.5-flash-preview-tts',
    contents: 'សួស្តី',
    config: { responseModalities: ['AUDIO'] },
  });
  assert.equal(ttsUnaryCalls, 1);
  assert.equal(ttsStreamCalls, 0);
  assert.equal(
    ttsRes.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data,
    'AAAA'
  );

  // 3. Streaming HTTP 400 thinkingConfig error retries once without thinkingConfig via generateContentStream
  const seenStreamConfigs: Array<Record<string, unknown> | undefined> = [];
  const retryStreamClient = {
    models: {
      generateContent: async () => {
        throw new Error('Unary should not be used when generateContentStream exists');
      },
      generateContentStream: async (req: { config?: Record<string, unknown> }) => {
        seenStreamConfigs.push(req.config);
        if (seenStreamConfigs.length === 1) {
          throw Object.assign(
            new Error('INVALID_ARGUMENT: thinkingLevel is not supported for this model'),
            { status: 400 }
          );
        }
        return (async function* () {
          yield { text: '{"retried":true}', candidates: [{ finishReason: 'STOP' }] };
        })();
      },
    },
  } as never;

  const retriedRes = await callGenerateContentWithThinkingFallback(retryStreamClient, {
    model: 'gemini-3.6-flash',
    contents: 'analyze',
    config: { maxOutputTokens: 8192, thinkingConfig: { thinkingLevel: 'MINIMAL' } },
  });
  assert.equal(seenStreamConfigs.length, 2);
  assert.deepEqual(seenStreamConfigs[0]?.thinkingConfig, { thinkingLevel: 'MINIMAL' });
  assert.equal('thinkingConfig' in (seenStreamConfigs[1] || {}), false);
  assert.equal((retriedRes as unknown as { text: string }).text, '{"retried":true}');

  // 4. Streaming chunk whose `.text` getter throws is safely caught while preserving fallback parts & blockReason
  const throwingGetterClient = {
    models: {
      generateContent: async () => {
        throw new Error('Should use stream');
      },
      generateContentStream: async () =>
        (async function* () {
          yield {
            get text() {
              throw new Error('Getter failed on metadata chunk');
            },
            candidates: [{ content: { parts: [{ text: '{"safe":1}' }] }, finishReason: 'SAFETY' }],
            promptFeedback: { blockReason: 'SAFETY' },
          };
        })(),
    },
  } as never;

  const safeStreamRes = await callGenerateContentWithThinkingFallback(throwingGetterClient, {
    model: 'gemini-2.5-flash',
    contents: 'analyze',
    config: { maxOutputTokens: 8192 },
  });
  assert.equal((safeStreamRes as unknown as { text: string }).text, '{"safe":1}');
  assert.equal(safeStreamRes.candidates?.[0]?.finishReason, 'SAFETY');
  assert.equal(
    (safeStreamRes as unknown as { promptFeedback?: { blockReason?: string } }).promptFeedback?.blockReason,
    'SAFETY'
  );
});

test('serverTranslateVietnameseToKhmer rejects inputText exceeding AI_INPUT_LIMITS.MAX_TRANSLATE_CHARS with HTTP 400', async () => {
  let clientInvoked = false;
  setServerGeminiClientFactoryForTesting(() => {
    clientInvoked = true;
    throw new Error('Gemini client must not be called for oversized inputText');
  });

  try {
    const oversizedText = 'a'.repeat(AI_INPUT_LIMITS.MAX_TRANSLATE_CHARS + 1);
    await assert.rejects(
      () =>
        serverTranslateVietnameseToKhmer('test-key', {
          inputText: oversizedText,
        }),
      (err: unknown) => {
        assert.ok(err instanceof ServerGeminiEngineError);
        assert.equal(err.status, 400);
        assert.ok(err.message.includes('quá dài'));
        return true;
      }
    );
    assert.equal(clientInvoked, false);
  } finally {
    setServerGeminiClientFactoryForTesting(null);
  }
});

test('Trial mode (empty customApiKey) runs Model-Outer Key-Inner: tries all keys on primary model before falling back, does not poison keys on secondary 429, and preserves retryAfterSec', async () => {
  const prevEnvKey = process.env.GEMINI_API_KEY;
  const prevEnvKeys = process.env.GEMINI_API_KEYS;
  resetSystemKeyPoolStateForTesting();
  resetTrialTtsRoundRobinForTesting();

  assert.equal(ZERO_CONFIG_DEFAULT_MODEL, 'gemini-3.8-flash');
  assert.equal(ZERO_CONFIG_DEFAULT_TTS_MODEL, 'gemini-3.8-flash-tts');
  assert.deepEqual(
    [...TRIAL_ANALYSIS_MODEL_QUEUE],
    [
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-3.6-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.5-flash',
    ]
  );

  const k1 = 'AIzaSyTrialOuterKeyOne000001';
  const k2 = 'AIzaSyTrialOuterKeyTwo000002';
  const k3 = 'AIzaSyTrialOuterKeyThree0003';
  delete process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEYS = `${k1},${k2},${k3}`;

  const analysisCalls: Array<{ key: string; model: string }> = [];
  const ttsCalls: Array<{ key: string; model: string }> = [];

  setServerGeminiClientFactoryForTesting((apiKey) => ({
    models: {
      generateContent: async (req: { model: string }) => {
        if (req.model.includes('-tts')) {
          ttsCalls.push({ key: apiKey, model: req.model });
          // All 3 keys hit 429 on requested gemini-2.5-flash-preview-tts -> only THEN switch to gemini-3.8-flash-tts
          if (req.model === 'gemini-2.5-flash-preview-tts') {
            throw Object.assign(new Error('429 RESOURCE_EXHAUSTED retry in 30s'), {
              status: 429,
              retryAfterSec: 30,
            });
          }
          return {
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: 'audio/L16;codec=pcm;rate=24000',
                        data: Buffer.alloc(64, 0).toString('base64'),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }

        analysisCalls.push({ key: apiKey, model: req.model });
        // All 3 keys hit 429 on primary gemini-3.8-flash -> only THEN should it switch to gemini-3.5-flash-lite
        if (req.model === 'gemini-3.8-flash') {
          throw Object.assign(new Error('429 RESOURCE_EXHAUSTED retry in 30s'), {
            status: 429,
            retryAfterSec: 30,
          });
        }
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      title: 'Model-Outer Key-Inner OK',
                      detectedLanguage: 'Tiếng Việt',
                      characters: [
                        { id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Kore' },
                      ],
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
                  },
                ],
              },
            },
          ],
        };
      },
    },
  }) as never);

  try {
    // 1. Analysis tries ALL 3 keys on gemini-3.8-flash BEFORE ever calling gemini-3.5-flash-lite
    const analysisRes = await serverAnalyzeMediaInline(null, {
      mediaBase64: Buffer.alloc(64, 1).toString('base64'),
      mimeType: 'audio/wav',
      analysisModel: 'gemini-3.8-flash',
      strictModel: true,
    });
    assert.equal(analysisRes.modelUsed, 'gemini-3.5-flash-lite');
    assert.equal(analysisRes.autoFallbackUsed, true);
    assert.equal(analysisCalls.length, 4);
    assert.deepEqual(
      analysisCalls.slice(0, 3).map((c) => c.model),
      ['gemini-3.8-flash', 'gemini-3.8-flash', 'gemini-3.8-flash']
    );
    assert.equal(new Set(analysisCalls.slice(0, 3).map((c) => c.key)).size, 3);
    assert.equal(analysisCalls[3].model, 'gemini-3.5-flash-lite');

    // 2. TTS tries ALL 3 keys on gemini-2.5-flash-preview-tts BEFORE calling gemini-3.8-flash-tts
    //    AND because text & tts buckets are isolated, all 3 keys are still ready for TTS!
    assert.equal(countReadySystemPoolKeys([{ key: k1 }, { key: k2 }, { key: k3 }], Date.now(), 'tts').ready, 3);
    const ttsRes = await serverSynthesizeSingleLineTts(null, {
      text: 'សួស្តីបងប្អូន',
      voiceName: 'Kore',
      ttsModel: 'gemini-2.5-flash-preview-tts',
      strictModel: true,
    });
    assert.equal(ttsRes.modelUsed, 'gemini-3.8-flash-tts');
    assert.equal(ttsRes.autoFallbackUsed, true);
    assert.equal(ttsCalls.length, 4);
    assert.deepEqual(
      ttsCalls.slice(0, 3).map((c) => c.model),
      [
        'gemini-2.5-flash-preview-tts',
        'gemini-2.5-flash-preview-tts',
        'gemini-2.5-flash-preview-tts',
      ]
    );
    assert.equal(new Set(ttsCalls.slice(0, 3).map((c) => c.key)).size, 3);
    assert.equal(ttsCalls[3].model, 'gemini-3.8-flash-tts');

    // 3. Secondary model 429 (limit: 0) MUST NOT poison healthy keys' cooldowns when primary fails with 404
    resetSystemKeyPoolStateForTesting();
    setServerGeminiClientFactoryForTesting(() => ({
      models: {
        generateContent: async (req: { model: string }) => {
          if (req.model === 'gemini-3.8-flash') {
            throw Object.assign(new Error('404 NOT_FOUND'), { status: 404 });
          }
          throw Object.assign(new Error('429 RESOURCE_EXHAUSTED limit: 0'), { status: 429 });
        },
      },
    }) as never);

    await assert.rejects(() =>
      serverTranslateVietnameseToKhmer(null, { inputText: 'Xin chào cả nhà' })
    );
    assert.equal(
      countReadySystemPoolKeys([{ key: k1 }, { key: k2 }, { key: k3 }], Date.now(), 'text').ready,
      3,
      'Secondary model 429 limit:0 must NEVER poison primary text bucket cooldowns'
    );

    // 4. formatServerGeminiError preserves retryAfterSec from SYSTEM_POOL_RATE_LIMITED
    const pool429 = Object.assign(new Error('Kho API dùng thử đang bận'), {
      code: 'SYSTEM_POOL_RATE_LIMITED',
      status: 429,
      isRateLimit: true,
      retryAfterSec: 19,
    });
    const formatted = formatServerGeminiError(pool429, {
      operation: 'synthesizeSingleLineTts',
      contextKind: 'tts',
      usedCustomKey: false,
    });
    assert.equal(formatted.status, 429);
    assert.equal(formatted.isRateLimit, true);
    assert.equal(formatted.retryAfterSec, 19);
  } finally {
    resetSystemKeyPoolStateForTesting();
    resetTrialTtsRoundRobinForTesting();
    setServerGeminiClientFactoryForTesting(null);
    if (prevEnvKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = prevEnvKey;
    }
    if (prevEnvKeys === undefined) {
      delete process.env.GEMINI_API_KEYS;
    } else {
      process.env.GEMINI_API_KEYS = prevEnvKeys;
    }
  }
});

test('Trial mode 1-key pool preserves 4-model fallback (3.8-flash -> 3.5-flash-lite -> 3.1-flash-lite -> 3.6-flash) and propagates sanitized poolDiag without short retryAfterSec on pure RPD/limit:0', async () => {
  const prevEnvKey = process.env.GEMINI_API_KEY;
  const prevEnvKeys = process.env.GEMINI_API_KEYS;
  resetSystemKeyPoolStateForTesting();

  const singleKey = 'AIzaSySingleTrialKey00000001';
  delete process.env.GEMINI_API_KEYS;
  process.env.GEMINI_API_KEY = singleKey;

  const triedModels: string[] = [];
  setServerGeminiClientFactoryForTesting(() => ({
    models: {
      generateContent: async (req: { model: string }) => {
        triedModels.push(req.model);
        if (
          req.model === 'gemini-3.8-flash' ||
          req.model === 'gemini-3.5-flash-lite' ||
          req.model === 'gemini-3.1-flash-lite' ||
          req.model === 'gemini-3.6-flash' ||
          req.model === 'gemini-2.5-flash-lite'
        ) {
          throw Object.assign(new Error('429 RESOURCE_EXHAUSTED limit: 0'), { status: 429 });
        }
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      title: 'Fallback 2.5 Flash OK',
                      detectedLanguage: 'Tiếng Việt',
                      characters: [
                        { id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Kore' },
                      ],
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
                  },
                ],
              },
            },
          ],
        };
      },
    },
  }) as never);

  try {
    const res = await serverAnalyzeMediaInline(null, {
      mediaBase64: Buffer.alloc(64, 1).toString('base64'),
      mimeType: 'audio/wav',
      analysisModel: 'gemini-3.8-flash',
      strictModel: true,
    });
    assert.equal(res.modelUsed, 'gemini-2.5-flash');
    assert.equal(res.autoFallbackUsed, true);
    assert.deepEqual(triedModels, [
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-3.6-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.5-flash',
    ]);

    // formatServerGeminiError propagates sanitized poolDiag and omits retryAfterSec on pure per-day 429
    const pureRpdError = Object.assign(new Error('Kho API dùng thử đã hết lượt ngày'), {
      code: 'SYSTEM_POOL_RATE_LIMITED',
      status: 429,
      isRateLimit: true,
      retryAfterSec: 12,
      poolDiag: {
        totalKeys: 15,
        attemptedKeys: 15,
        rateLimitPerDayCount: 15,
        rateLimitPerMinuteCount: 0,
        invalidCount: 0,
        scope: 'gemini-3.8-flash',
      },
    });
    const formattedRpd = formatServerGeminiError(pureRpdError, {
      operation: 'analyzeMediaInline',
      contextKind: 'analysis',
      usedCustomKey: false,
    });
    assert.equal(formattedRpd.status, 429);
    assert.equal(formattedRpd.isRateLimit, true);
    assert.equal(formattedRpd.retryAfterSec, undefined);
    assert.equal(formattedRpd.poolDiag?.rateLimitPerDayCount, 15);
    assert.equal(formattedRpd.poolDiag?.rateLimitPerMinuteCount, 0);
  } finally {
    resetSystemKeyPoolStateForTesting();
    setServerGeminiClientFactoryForTesting(null);
    if (prevEnvKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = prevEnvKey;
    }
    if (prevEnvKeys === undefined) {
      delete process.env.GEMINI_API_KEYS;
    } else {
      process.env.GEMINI_API_KEYS = prevEnvKeys;
    }
  }
});

test('Trial mode NEVER lets a secondary 404 overwrite an earlier 429 (preserves retryAfterSec & poolDiag) and auto-recovers via 404-suggested replacement model', async () => {
  const prevEnvKey = process.env.GEMINI_API_KEY;
  const prevEnvKeys = process.env.GEMINI_API_KEYS;
  resetSystemKeyPoolStateForTesting();

  const k1 = 'AIzaSyKeep429Over404Key00001';
  delete process.env.GEMINI_API_KEYS;
  process.env.GEMINI_API_KEY = k1;

  try {
    // Part A: Primary 3.8-flash hits 429 (retryAfterSec=17), secondary models hit 404 -> MUST still throw 429 (NOT 404!)
    const triedPartA: string[] = [];
    setServerGeminiClientFactoryForTesting(() => ({
      models: {
        generateContent: async (req: { model: string }) => {
          triedPartA.push(req.model);
          if (req.model === 'gemini-3.8-flash') {
            throw Object.assign(new Error('429 RESOURCE_EXHAUSTED retry in 17s'), {
              status: 429,
              retryAfterSec: 17,
            });
          }
          throw Object.assign(new Error(`models/${req.model} is not found for API version v1beta`), {
            status: 404,
          });
        },
      },
    }) as never);

    await assert.rejects(
      () =>
        serverAnalyzeMediaInline(null, {
          mediaBase64: Buffer.alloc(64, 1).toString('base64'),
          mimeType: 'audio/wav',
          analysisModel: 'gemini-3.8-flash',
          strictModel: true,
        }),
      (err: unknown) => {
        assert.ok(err instanceof ServerGeminiEngineError);
        assert.equal(err.status, 429, `Expected 429 preserved over secondary 404, got ${err.status}`);
        assert.equal(err.isRateLimit, true);
        assert.equal(err.retryAfterSec, 17);
        assert.ok(err.poolDiag);
        assert.equal(err.poolDiag.rateLimitPerMinuteCount, 1);
        return true;
      }
    );
    assert.deepEqual(triedPartA, [
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-3.6-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.5-flash',
    ]);

    // Part B: Primary hits 429, second model returns 404 suggesting models/gemini-3.9-flash -> auto-inserts & succeeds!
    resetSystemKeyPoolStateForTesting();
    const triedPartB: string[] = [];
    setServerGeminiClientFactoryForTesting(() => ({
      models: {
        generateContent: async (req: { model: string }) => {
          triedPartB.push(req.model);
          if (req.model === 'gemini-3.8-flash') {
            throw Object.assign(new Error('429 RESOURCE_EXHAUSTED retry in 17s'), {
              status: 429,
              retryAfterSec: 17,
            });
          }
          if (req.model === 'gemini-3.5-flash-lite') {
            throw Object.assign(
              new Error(
                'This model models/gemini-3.5-flash-lite is no longer available. Please update your code to use models/gemini-3.9-flash for the latest features.'
              ),
              { status: 404 }
            );
          }
          return {
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        title: 'Suggested Replacement OK',
                        detectedLanguage: 'Tiếng Việt',
                        characters: [
                          { id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Kore' },
                        ],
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
                    },
                  ],
                },
              },
            ],
          };
        },
      },
    }) as never);

    const recovered = await serverAnalyzeMediaInline(null, {
      mediaBase64: Buffer.alloc(64, 1).toString('base64'),
      mimeType: 'audio/wav',
      analysisModel: 'gemini-3.8-flash',
      strictModel: true,
    });
    assert.equal(recovered.modelUsed, 'gemini-3.9-flash');
    assert.equal(recovered.autoFallbackUsed, true);
    assert.deepEqual(triedPartB, ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.9-flash']);
  } finally {
    resetSystemKeyPoolStateForTesting();
    setServerGeminiClientFactoryForTesting(null);
    if (prevEnvKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = prevEnvKey;
    }
    if (prevEnvKeys === undefined) {
      delete process.env.GEMINI_API_KEYS;
    } else {
      process.env.GEMINI_API_KEYS = prevEnvKeys;
    }
  }
});

test('TRIAL_TTS_MODEL_QUEUE rotates 3-way (0->1->2->0) across all 3 Flash TTS models, prioritizes flash-lite-tts for short lines, excludes pro-preview-tts in Trial mode, never sends speechMetadata, and falls back on empty TTS audio (502)', async () => {
  assert.deepEqual(
    [...TRIAL_TTS_MODEL_QUEUE],
    ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts']
  );

  // Verify 3-way round-robin rotation (0 -> 1 -> 2 -> 0) across auto/empty calls
  resetTrialTtsRoundRobinForTesting();
  assert.deepEqual(buildTrialTtsModelQueue('auto'), [
    'gemini-3.8-flash-tts',
    'gemini-3.8-flash-lite-tts',
    'gemini-2.5-flash-preview-tts',
  ]);
  assert.deepEqual(buildTrialTtsModelQueue(undefined), [
    'gemini-3.8-flash-lite-tts',
    'gemini-2.5-flash-preview-tts',
    'gemini-3.8-flash-tts',
  ]);
  assert.deepEqual(buildTrialTtsModelQueue(''), [
    'gemini-2.5-flash-preview-tts',
    'gemini-3.8-flash-tts',
    'gemini-3.8-flash-lite-tts',
  ]);
  assert.deepEqual(buildTrialTtsModelQueue('auto'), [
    'gemini-3.8-flash-tts',
    'gemini-3.8-flash-lite-tts',
    'gemini-2.5-flash-preview-tts',
  ]);

  // Explicit gemini-3.8-flash-lite-tts (short exclamations) prioritizes lite -> 3.8-flash -> 2.5-flash
  assert.deepEqual(buildTrialTtsModelQueue('gemini-3.8-flash-lite-tts'), [
    'gemini-3.8-flash-lite-tts',
    'gemini-3.8-flash-tts',
    'gemini-2.5-flash-preview-tts',
  ]);

  // Explicit gemini-2.5-pro-preview-tts in Trial mode MUST NOT waste quota on limit:0 Pro TTS
  const trialProAttempt = buildTrialTtsModelQueue('gemini-2.5-pro-preview-tts');
  assert.equal(trialProAttempt.includes('gemini-2.5-pro-preview-tts'), false);
  assert.equal(trialProAttempt.length, 3);

  resetSystemKeyPoolStateForTesting();
  resetTrialTtsRoundRobinForTesting();
  const prevEnvKey = process.env.GEMINI_API_KEY;
  const prevEnvKeys = process.env.GEMINI_API_KEYS;
  delete process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEYS = 'AIzaSyTtsEmptyFallbackKey0000000001';

  const capturedPayloads: Array<{ model: string; contents: unknown; config: unknown }> = [];

  setServerGeminiClientFactoryForTesting(() => ({
    models: {
      generateContent: async (req: { model: string; contents: unknown; config: unknown }) => {
        capturedPayloads.push(req);
        // Simulate finishReason: OTHER with empty audio on gemini-3.8-flash-tts (first model in auto round-robin #0)
        if (req.model === 'gemini-3.8-flash-tts') {
          return {
            candidates: [
              {
                finishReason: 'OTHER',
                content: { parts: [] },
              },
            ],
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
                      mimeType: 'audio/L16;codec=pcm;rate=24000',
                      data: Buffer.alloc(64, 0).toString('base64'),
                    },
                  },
                ],
              },
            },
          ],
        };
      },
    },
  }) as never);

  try {
    // 1. Single-line Trial TTS (auto #0 starts on gemini-3.8-flash-tts): empty audio falls back to gemini-3.8-flash-lite-tts
    const singleRes = await serverSynthesizeSingleLineTts(null, {
      text: 'សួស្តីបងប្អូនទាំងអស់គ្នា!',
      voiceName: 'Fenrir',
      gender: 'Nam',
      style: 'Rõ ràng, năng động',
      ttsModel: 'auto',
    });
    assert.equal(singleRes.modelUsed, 'gemini-3.8-flash-lite-tts');
    assert.equal(singleRes.autoFallbackUsed, true);
    assert.ok(singleRes.audioBase64.length > 0);

    // 2. Multi-speaker TTS with auto #1 starts on gemini-3.8-flash-lite-tts (round-robin #1)
    const multiRes1 = await serverSynthesizeMultiSpeakerTts(null, {
      lines: [
        { speaker: 'Nam', text: 'សួស្តី!', style: 'Vui vẻ' },
        { speaker: 'Nu', text: 'ចាស៎ សួស្តី!', style: 'Thân thiện' },
      ],
      speakers: [
        { speaker: 'Nam', voiceName: 'Fenrir', gender: 'Nam' },
        { speaker: 'Nu', voiceName: 'Zephyr', gender: 'Nữ' },
      ],
      ttsModel: 'auto',
    });
    assert.equal(multiRes1.modelUsed, 'gemini-3.8-flash-lite-tts');
    assert.equal(multiRes1.autoFallbackUsed, false);
    assert.ok(multiRes1.audioBase64.length > 0);

    // 3. Single-line TTS with auto #2 starts directly on gemini-2.5-flash-preview-tts (round-robin #2)
    const singleRes2 = await serverSynthesizeSingleLineTts(null, {
      text: 'អរគុណច្រើនណា!',
      voiceName: 'Zephyr',
      gender: 'Nữ',
      ttsModel: 'auto',
    });
    assert.equal(singleRes2.modelUsed, 'gemini-2.5-flash-preview-tts');
    assert.equal(singleRes2.autoFallbackUsed, false);
    assert.ok(singleRes2.audioBase64.length > 0);

    // Assert single-line TTS NEVER sends speechMetadata, while Gemini 3.x multi-speaker sends per-part speechMetadata.speaker (no style)
    const gemini38Payloads = capturedPayloads.filter((p) => p.model === 'gemini-3.8-flash-tts');
    const gemini38LitePayloads = capturedPayloads.filter((p) => p.model === 'gemini-3.8-flash-lite-tts');
    assert.ok(gemini38Payloads.length >= 1, 'Expected single-line #0 request to hit gemini-3.8-flash-tts first');
    assert.ok(gemini38LitePayloads.length >= 2, 'Expected fallback + round-robin #1 on gemini-3.8-flash-lite-tts');
    for (const payload of capturedPayloads) {
      const serialized = JSON.stringify(payload.contents);
      const isMultiSpeaker = Boolean((payload.config as Record<string, unknown> | undefined)?.speechConfig &&
        ((payload.config as Record<string, unknown>).speechConfig as Record<string, unknown>).multiSpeakerVoiceConfig);
      if (isMultiSpeaker && payload.model.startsWith('gemini-3.')) {
        assert.equal(
          serialized.includes('"speechMetadata":{"speaker":'),
          true,
          `Multi-speaker TTS payload for ${payload.model} must include speechMetadata.speaker per part: ${serialized}`
        );
        assert.equal(
          serialized.includes('"style":'),
          false,
          `Multi-speaker TTS speechMetadata for ${payload.model} must omit style: ${serialized}`
        );
      } else {
        assert.equal(
          serialized.includes('speechMetadata'),
          false,
          `Single-line / 2.5 TTS payload for ${payload.model} must never contain speechMetadata: ${serialized}`
        );
      }
    }
  } finally {
    resetSystemKeyPoolStateForTesting();
    resetTrialTtsRoundRobinForTesting();
    setServerGeminiClientFactoryForTesting(null);
    if (prevEnvKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = prevEnvKey;
    }
    if (prevEnvKeys === undefined) {
      delete process.env.GEMINI_API_KEYS;
    } else {
      process.env.GEMINI_API_KEYS = prevEnvKeys;
    }
  }
});

test('serverTestGeminiApiKey probes gemini-3.8-flash and falls back to models.list({ pageSize: 1 }) on 404', async () => {
  const probedGetModels: string[] = [];
  let listPageSizeSeen: number | undefined;
  let simulate404 = false;

  setServerGeminiClientFactoryForTesting(() => ({
    models: {
      get: async (req: { model: string }) => {
        probedGetModels.push(req.model);
        if (simulate404) {
          throw Object.assign(new Error(`models/${req.model} is not found`), { status: 404 });
        }
        return { name: `models/${req.model}` };
      },
      list: async (req?: { config?: { pageSize?: number } }) => {
        listPageSizeSeen = req?.config?.pageSize;
        return (async function* () {
          yield { name: 'models/gemini-3.8-flash' };
        })();
      },
    },
  }) as never);

  try {
    // 1. Happy path probes gemini-3.8-flash directly
    const okRes = await serverTestGeminiApiKey('AIzaSyTestKeyProbe38Flash001');
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, 200);
    assert.deepEqual(probedGetModels, ['gemini-3.8-flash']);
    assert.equal(listPageSizeSeen, undefined);

    // 2. 404 on gemini-3.8-flash falls back cleanly to models.list({ config: { pageSize: 1 } })
    simulate404 = true;
    const fallbackRes = await serverTestGeminiApiKey('AIzaSyTestKeyProbe38Flash002');
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.status, 200);
    assert.deepEqual(probedGetModels, ['gemini-3.8-flash', 'gemini-3.8-flash']);
    assert.equal(listPageSizeSeen, 1);
  } finally {
    setServerGeminiClientFactoryForTesting(null);
  }
});

test('serverTranscribeMediaAudioInline (Stage 1A Pro) embeds default single-speaker and anti-hallucination rules in prompt', async () => {
  const capturedPrompts: string[] = [];

  setServerGeminiClientFactoryForTesting(() => ({
    models: {
      generateContent: async (req: { contents?: unknown }) => {
        capturedPrompts.push(JSON.stringify(req.contents));
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      detectedMode: 'single',
                      speakerCount: 1,
                      speakersSummary: '1 giọng nữ',
                      detectedLanguage: 'Tiếng Việt',
                      title: 'Stage 1A Single',
                      contextSummary: 'Review 1 người nói',
                      rel: 'Độc thoại',
                      ch: [
                        {
                          id: 'spk_1',
                          n: 'Người thuyết minh',
                          g: 'female',
                          a: 'young',
                          ar: '22-28 tuổi',
                          r: 'Reviewer',
                          v: 'Zephyr',
                          t: 'Tươi sáng',
                        },
                      ],
                      seg: [{ s: '00:00.2', e: '00:02.0', p: 'spk_1', v: 'Xin chào mọi người!' }],
                    }),
                  },
                ],
              },
            },
          ],
        };
      },
    },
  }) as never);

  try {
    const res = await serverTranscribeMediaAudioInline('AIzaSyStage1ATestKey000001', {
      mediaBase64: Buffer.alloc(64, 2).toString('base64'),
      mimeType: 'audio/wav',
    });
    assert.equal(res.detectedMode, 'single');
    assert.equal(capturedPrompts.length, 1);
    const promptJson = capturedPrompts[0];
    assert.ok(
      promptJson.includes('MẶC ĐỊNH LÀ \\"single\\"'),
      'Stage 1A prompt must enforce default "single" speaker rule'
    );
    assert.ok(
      promptJson.includes('CHỐNG ẢO GIÁC HÌNH ẢNH & NHẠC NỀN'),
      'Stage 1A prompt must include anti-visual/BGM hallucination rules from SPEAKER_DETECTION_STRICT_RULES'
    );
  } finally {
    setServerGeminiClientFactoryForTesting(null);
  }
});

test('serverAnalyzeMediaInline with analysisModel="auto" attaches LOW thinking on gemini-3.8-flash and thinkingBudget=0 on gemini-2.5-flash, and exposes 25s inline vs 50s upload timeout', async () => {
  assert.equal(GEMINI_INLINE_ANALYSIS_TIMEOUT_MS, 25_000);
  assert.equal(GEMINI_REQUEST_TIMEOUT_MS, 50_000);

  const prevEnvKeys = process.env.GEMINI_API_KEYS;
  process.env.GEMINI_API_KEYS = 'AIzaSyAutoThinkTrialKey0001';
  resetSystemKeyPoolStateForTesting();

  const seenCalls: Array<{ model: string; thinkingConfig: unknown }> = [];
  let failByokPrimaryModels = false;

  setServerGeminiClientFactoryForTesting(() => ({
    models: {
      generateContent: async (req: { model: string; config?: Record<string, unknown> }) => {
        seenCalls.push({
          model: req.model,
          thinkingConfig: req.config?.thinkingConfig,
        });
        // For the BYOK fallback sub-case: make 3.8-flash & 3.5-flash-lite 404 so it falls through to gemini-2.5-flash-lite
        if (
          failByokPrimaryModels &&
          (req.model === 'gemini-3.8-flash' || req.model === 'gemini-3.5-flash-lite')
        ) {
          const err = new Error(`models/${req.model} is not found`) as Error & { status?: number };
          err.status = 404;
          throw err;
        }
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      detectedMode: 'single',
                      speakerCount: 1,
                      title: 'Fast Auto Thinking Test',
                      characters: [
                        { id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Kore' },
                      ],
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
                  },
                ],
              },
            },
          ],
        };
      },
    },
  }) as never);

  try {
    // 1) Trial mode (customApiKey = null, analysisModel = 'auto') -> gemini-3.8-flash with thinkingLevel: 'MINIMAL'
    const trialRes = await serverAnalyzeMediaInline(null, {
      mediaBase64: Buffer.alloc(64, 3).toString('base64'),
      mimeType: 'audio/wav',
      analysisModel: 'auto',
      purpose: 'analyze_short_combined',
    });
    assert.equal(trialRes.modelUsed, 'gemini-3.8-flash');
    assert.deepEqual(seenCalls[0], {
      model: 'gemini-3.8-flash',
      thinkingConfig: { thinkingLevel: 'LOW' },
    });

    // 2) BYOK mode (analysisModel = 'auto') -> 3.8-flash (404) -> 3.5-flash-lite (404) -> gemini-2.5-flash-lite with thinkingBudget: 0
    seenCalls.length = 0;
    failByokPrimaryModels = true;
    const byokRes = await serverAnalyzeMediaInline('AIzaSyAutoThinkByokKey0001', {
      mediaBase64: Buffer.alloc(64, 4).toString('base64'),
      mimeType: 'audio/wav',
      analysisModel: 'auto',
      purpose: 'analyze_short_combined',
    });
    assert.equal(byokRes.modelUsed, 'gemini-2.5-flash-lite');
    assert.deepEqual(seenCalls, [
      { model: 'gemini-3.8-flash', thinkingConfig: { thinkingLevel: 'LOW' } },
      { model: 'gemini-3.5-flash-lite', thinkingConfig: { thinkingLevel: 'MINIMAL' } },
      { model: 'gemini-2.5-flash-lite', thinkingConfig: { thinkingBudget: 0 } },
    ]);
  } finally {
    setServerGeminiClientFactoryForTesting(null);
    if (prevEnvKeys === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = prevEnvKeys;
    resetSystemKeyPoolStateForTesting();
  }
});

test('serverDetectMediaSpeakersInline with analysisModel=auto locks minimal/zero thinkingConfig on Trial & BYOK, and serverTranscribeMediaAudioInline logs actual transcribeModelUsed on zero segments', async () => {
  resetSystemKeyPoolStateForTesting();
  const prevEnvKeys = process.env.GEMINI_API_KEYS;
  process.env.GEMINI_API_KEYS = 'AIzaSyQuickScanThinkingTestKey0001';

  const seenCalls: Array<{ model: string; thinkingConfig?: unknown }> = [];
  let failByokPrimaryModels = false;

  setServerGeminiClientFactoryForTesting(() => ({
    models: {
      generateContent: async (req: { model: string; config?: Record<string, unknown> }) => {
        seenCalls.push({
          model: req.model,
          thinkingConfig: req.config?.thinkingConfig,
        });
        if (
          failByokPrimaryModels &&
          (req.model === 'gemini-3.8-flash' || req.model === 'gemini-3.5-flash-lite')
        ) {
          const err = new Error(`models/${req.model} is not found`) as Error & { status?: number };
          err.status = 404;
          throw err;
        }
        return {
          text: JSON.stringify({
            detectedMode: 'single',
            speakerCount: 1,
            confidence: 'high',
            summary: '1 người thuyết minh',
            speakers: [{ id: 'spk_1', gender: 'female', ageGroup: 'young' }],
          }),
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      detectedMode: 'single',
                      speakerCount: 1,
                      confidence: 'high',
                      summary: '1 người thuyết minh',
                      speakers: [{ id: 'spk_1', gender: 'female', ageGroup: 'young' }],
                    }),
                  },
                ],
              },
            },
          ],
        };
      },
    },
  }) as never);

  try {
    // 1) Trial mode (analysisModel = 'auto') -> gemini-3.8-flash gets { thinkingLevel: 'MINIMAL' }
    const trialScan = await serverDetectMediaSpeakersInline(null, {
      mediaBase64: Buffer.alloc(64, 5).toString('base64'),
      mimeType: 'audio/wav',
      analysisModel: 'auto',
    });
    assert.equal(trialScan.modelUsed, 'gemini-3.8-flash');
    assert.deepEqual(seenCalls[0], {
      model: 'gemini-3.8-flash',
      thinkingConfig: { thinkingLevel: 'LOW' },
    });

    // 2) BYOK mode (analysisModel = 'auto') -> 3.8-flash (404) -> 3.5-flash-lite (404) -> gemini-2.5-flash-lite gets { thinkingBudget: 0 }
    seenCalls.length = 0;
    failByokPrimaryModels = true;
    const byokScan = await serverDetectMediaSpeakersInline('AIzaSyQuickScanByokKey0002', {
      mediaBase64: Buffer.alloc(64, 6).toString('base64'),
      mimeType: 'audio/wav',
      analysisModel: 'auto',
    });
    assert.equal(byokScan.modelUsed, 'gemini-2.5-flash-lite');
    assert.deepEqual(seenCalls, [
      { model: 'gemini-3.8-flash', thinkingConfig: { thinkingLevel: 'LOW' } },
      { model: 'gemini-3.5-flash-lite', thinkingConfig: { thinkingLevel: 'MINIMAL' } },
      { model: 'gemini-2.5-flash-lite', thinkingConfig: { thinkingBudget: 0 } },
    ]);

    // 3) serverTranscribeMediaAudioInline zero-segment error logs transcribeModelUsed (gemini-3.8-flash), not initial fallback model
    setServerGeminiClientFactoryForTesting(() => ({
      models: {
        generateContent: async () => ({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [{ text: JSON.stringify({ detectedMode: 'single', segments: [] }) }],
              },
            },
          ],
        }),
      },
    }) as never);

    await assert.rejects(
      () =>
        serverTranscribeMediaAudioInline(null, {
          mediaBase64: Buffer.alloc(64, 7).toString('base64'),
          mimeType: 'audio/wav',
          analysisModel: 'auto',
        }),
      (err: unknown) => {
        assert.ok(err instanceof ServerGeminiEngineError);
        assert.equal(err.modelAttempted, 'gemini-3.8-flash');
        assert.match(err.detail || '', /gemini-3\.8-flash/);
        assert.match(err.rawError || '', /gemini-3\.8-flash/);
        return true;
      }
    );
  } finally {
    setServerGeminiClientFactoryForTesting(null);
    if (prevEnvKeys === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = prevEnvKeys;
    resetSystemKeyPoolStateForTesting();
  }
});



