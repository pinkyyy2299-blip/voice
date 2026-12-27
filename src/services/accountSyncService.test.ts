import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getUserApiKeysStorageKey,
  getUserSettingsStorageKey,
  loadAccountVault,
  sanitizeAccountApiKeyState,
  syncAccountVault,
} from './accountSyncService';
import { DEFAULT_API_KEY_STATE, API_KEY_STORAGE_KEY } from '../utils/apiKeyManager';
import type { ApiKeyState } from '../types';
import type { StorageLike } from './authService';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

test('accountSyncService strictly isolates api_keys_<userId> & settings_<userId> between accounts and encrypts stored keys', async () => {
  const local = createMemoryStorage();
  const adapter = { local, forceMode: 'local' as const };

  const secretKeyA = 'AIzaSyAccountAlphaSecretKey111111111111';
  const secretKeyB = 'AIzaSyAccountBetaSecretKey2222222222222';

  const syncA = await syncAccountVault(
    'user_A',
    {
      ...DEFAULT_API_KEY_STATE,
      activeKeyId: 'kA1',
      keys: [
        {
          id: 'kA1',
          label: 'Key Alpha',
          key: secretKeyA,
          addedAt: '2026-12-12T00:00:00.000Z',
          status: 'ready',
        },
      ],
    },
    { analysisModel: 'gemini-4-hydrogen', autoAnalyzeOnDrop: true },
    adapter
  );
  assert.equal(syncA.ok, true);

  // Raw stored value MUST NOT contain plaintext API key
  const rawStoredA = local.getItem(getUserApiKeysStorageKey('user_A')) || '';
  assert.equal(rawStoredA.includes(secretKeyA), false);
  assert.equal(rawStoredA.includes('AIzaSy'), false);
  assert.ok(local.getItem(getUserSettingsStorageKey('user_A'))?.includes('gemini-4-hydrogen'));

  // Account B starts completely empty — NEVER sees Account A's keys
  const loadedBInitial = await loadAccountVault('user_B', adapter);
  assert.equal(loadedBInitial.apiKeyState.keys.length, 0);

  // Sync Account B with its own key
  await syncAccountVault(
    'user_B',
    {
      ...DEFAULT_API_KEY_STATE,
      activeKeyId: 'kB1',
      keys: [
        {
          id: 'kB1',
          label: 'Key Beta',
          key: secretKeyB,
          addedAt: '2026-12-12T00:01:00.000Z',
          status: 'ready',
        },
      ],
    },
    { analysisModel: 'auto', autoAnalyzeOnDrop: false },
    adapter
  );

  // Reload Account A -> still only sees Key Alpha
  const loadedA = await loadAccountVault('user_A', adapter);
  assert.equal(loadedA.apiKeyState.keys.length, 1);
  assert.equal(loadedA.apiKeyState.keys[0].key, secretKeyA);
  assert.equal(loadedA.settings.analysisModel, 'gemini-4-hydrogen');

  // Reload Account B -> still only sees Key Beta
  const loadedB = await loadAccountVault('user_B', adapter);
  assert.equal(loadedB.apiKeyState.keys.length, 1);
  assert.equal(loadedB.apiKeyState.keys[0].key, secretKeyB);
  assert.equal(loadedB.settings.autoAnalyzeOnDrop, false);
});

test('accountSyncService claims legacy unscoped keys once for first user and never leaks to second user', async () => {
  const local = createMemoryStorage();
  const adapter = { local, forceMode: 'local' as const };

  const legacySecret = 'AIzaSyLegacyUnscopedKeyBeforeAuthUpgrade123';
  local.setItem(
    API_KEY_STORAGE_KEY,
    JSON.stringify({
      ...DEFAULT_API_KEY_STATE,
      keys: [
        {
          id: 'legacy_1',
          label: 'Legacy Key',
          key: legacySecret,
          addedAt: '2026-12-01T00:00:00.000Z',
          status: 'ready',
        },
      ],
      activeKeyId: 'legacy_1',
    })
  );

  const firstUser = await loadAccountVault('first_user', adapter);
  assert.equal(firstUser.apiKeyState.keys.length, 1);
  assert.equal(firstUser.apiKeyState.keys[0].key, legacySecret);

  // Legacy unscoped storage key was cleaned up after claiming
  assert.equal(local.getItem(API_KEY_STORAGE_KEY), null);

  // Second user gets empty vault — zero leak!
  const secondUser = await loadAccountVault('second_user', adapter);
  assert.equal(secondUser.apiKeyState.keys.length, 0);
});

test('accountSyncService preserves and isolates settings.glossary per account', async () => {
  const local = createMemoryStorage();
  const adapter = { local, forceMode: 'local' as const };

  await syncAccountVault(
    'user_glossary_1',
    DEFAULT_API_KEY_STATE,
    {
      glossary: [
        {
          id: 'g1',
          source: 'Shop Hoa Mai',
          target: 'ហាង ហួ ម៉ៃ',
          enabled: true,
          note: 'Tên shop',
        },
        {
          id: 'g2',
          source: '199k',
          target: '១៩៩ ពាន់',
          enabled: false,
        },
      ],
    },
    adapter
  );

  const loaded1 = await loadAccountVault('user_glossary_1', adapter);
  assert.equal(loaded1.settings.glossary?.length, 2);
  assert.equal(loaded1.settings.glossary?.[0].source, 'Shop Hoa Mai');
  assert.equal(loaded1.settings.glossary?.[0].target, 'ហាង ហួ ម៉ៃ');
  assert.equal(loaded1.settings.glossary?.[1].enabled, false);

  const loaded2 = await loadAccountVault('user_glossary_2', adapter);
  assert.equal(loaded2.settings.glossary, undefined);
});

test('accountSyncService sanitizes and encrypts personal groqApiKey inside ApiKeyState Vault (never in plaintext settings)', async () => {
  const local = createMemoryStorage();
  const adapter = { local, forceMode: 'local' as const };
  const secretGroqKey = 'gsk_PersonalVaultEncryptedGroqKey9876543210';

  // Sanitization trims valid key and strips whitespace/newlines/oversized values
  assert.equal(
    sanitizeAccountApiKeyState({ groqApiKey: `  ${secretGroqKey}  ` }).groqApiKey,
    secretGroqKey
  );
  assert.equal(
    sanitizeAccountApiKeyState({ groqApiKey: 'gsk_has whitespace inside' }).groqApiKey,
    undefined
  );
  assert.equal(
    sanitizeAccountApiKeyState({ groqApiKey: 'gsk_line1\nline2' }).groqApiKey,
    undefined
  );
  assert.equal(
    sanitizeAccountApiKeyState({ groqApiKey: `gsk_${'a'.repeat(260)}` }).groqApiKey,
    undefined
  );

  // Sync & reload encrypted Vault with groqApiKey
  const syncRes = await syncAccountVault(
    'user_groq_1',
    {
      ...DEFAULT_API_KEY_STATE,
      groqApiKey: secretGroqKey,
    },
    { autoAnalyzeOnDrop: true },
    adapter
  );
  assert.equal(syncRes.ok, true);

  const rawEncryptedVault = local.getItem(getUserApiKeysStorageKey('user_groq_1')) || '';
  const rawSettings = local.getItem(getUserSettingsStorageKey('user_groq_1')) || '';
  assert.equal(rawEncryptedVault.includes(secretGroqKey), false, 'groqApiKey must be encrypted in Vault');
  assert.equal(rawEncryptedVault.includes('gsk_'), false, 'groqApiKey prefix must not leak in Vault');
  assert.equal(rawSettings.includes(secretGroqKey), false, 'groqApiKey must never be saved in plaintext settings');
  assert.equal(rawSettings.includes('groqApiKey'), false);

  const loaded = await loadAccountVault('user_groq_1', adapter);
  assert.equal(loaded.apiKeyState.groqApiKey, secretGroqKey);
});

test('Cloud Vault persists active daily modelCooldowns and auto-recovers expired cooldown keys to ready on load', async () => {
  const local = createMemoryStorage();
  const adapter = { local, forceMode: 'local' as const };
  const now = Date.now();
  const futureResetMs = now + 6 * 60 * 60 * 1000;
  const pastResetMs = now - 60_000;

  const stateToSync: ApiKeyState = {
    ...DEFAULT_API_KEY_STATE,
    activeKeyId: 'k_active',
    keys: [
      {
        id: 'k_active',
        label: 'Key Daily Cooldown',
        key: 'AIzaSyVaultModelCooldownKey001',
        addedAt: '2026-01-01',
        status: 'ready',
        modelCooldowns: {
          'gemini-3.8-flash-tts': futureResetMs,
          'gemini-3.5-flash-lite': pastResetMs, // expired -> must be pruned
        },
      },
      {
        id: 'k_expired',
        label: 'Key Recovered After Reset',
        key: 'AIzaSyVaultExpiredCooldownK002',
        addedAt: '2026-01-02',
        status: 'cooldown',
        cooldownUntil: pastResetMs,
        lastError: 'Hết quota ngày cũ',
      },
      {
        id: 'k_still_cooling',
        label: 'Key Still Cooling Until PT Midnight',
        key: 'AIzaSyVaultStillCoolingKey0003',
        addedAt: '2026-01-03',
        status: 'cooldown',
        cooldownUntil: futureResetMs,
        lastError: 'Hết quota ngày Gemini (RPD)',
      },
    ],
  };

  const syncRes = await syncAccountVault('user_rpd_vault', stateToSync, {}, adapter);
  assert.equal(syncRes.ok, true);

  const loaded = await loadAccountVault('user_rpd_vault', adapter);
  const kActive = loaded.apiKeyState.keys.find((k) => k.id === 'k_active');
  const kExpired = loaded.apiKeyState.keys.find((k) => k.id === 'k_expired');
  const kStillCooling = loaded.apiKeyState.keys.find((k) => k.id === 'k_still_cooling');

  assert.equal(kActive?.modelCooldowns?.['gemini-3.8-flash-tts'], Math.round(futureResetMs));
  assert.equal(kActive?.modelCooldowns?.['gemini-3.5-flash-lite'], undefined);
  assert.equal(kExpired?.status, 'ready', 'Expired cooldown key must auto-recover to ready on load');
  assert.equal(kExpired?.cooldownUntil, undefined);
  assert.equal(kStillCooling?.status, 'cooldown');
  assert.equal(kStillCooling?.cooldownUntil, futureResetMs);
});


