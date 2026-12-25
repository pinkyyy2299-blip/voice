import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('production CSP explicitly allows Groq STT without broadening all outbound origins', () => {
  const config = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'));
  const csp = config.headers.flatMap((h: {headers: Array<{key: string; value: string}>}) => h.headers)
    .find((h: {key:string}) => h.key === 'Content-Security-Policy').value;
  const connectSrc = csp.split(';').find((v: string) => v.trim().startsWith('connect-src'));
  assert.ok(connectSrc.includes('https://api.groq.com'));
  assert.ok(!connectSrc.includes(' https: '));
});
