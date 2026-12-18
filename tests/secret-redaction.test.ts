/**
 * Tests for secret masking of Pipelines relay output.
 *
 * Every credential below is made up. Each fixture is shaped like what the
 * Pipelines endpoints return (YAML export, designer tree, step config,
 * activity log) so the masking is exercised offline, without the relay.
 */
import axios from 'axios';
import {
  REDACTED,
  RedactingRelayTransport,
  isSecretName,
  redactSecrets,
  redactSecretsInText,
  withSecretRedaction,
} from '../src/utils/secretRedaction';
import { QuickBaseClient } from '../src/quickbase/client';
import type { RelayResult, RelayTransport } from '../src/relay/types';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const FAKE_KEY = 'FAKEkey0123456789abcdefFAKE';
const FAKE_TOKEN = 'faketoken_0123456789ABCDEFfake';
const FAKE_PASSWORD = 'Not-A-Real-Pass-42';

/** True when none of the fake credentials survives anywhere in `output`. */
function leaksNothing(output: unknown): boolean {
  const text = typeof output === 'string' ? output : JSON.stringify(output);
  return ![FAKE_KEY, FAKE_TOKEN, FAKE_PASSWORD].some((secret) => text.includes(secret));
}

// ─── isSecretName ────────────────────────────────────────────────────────────

describe('isSecretName', () => {
  it.each([
    'X-API-Key', 'x-api-key', 'api_key', 'apiKey', 'Authorization', 'Proxy-Authorization',
    'access_token', 'refreshToken', 'client_secret', 'password', 'passwd', 'X-Hub-Signature',
    'X-Webhook-Secret', 'Cookie', 'credentials', 'secretKey', 'privateKey', 'sig', 'sessionid',
    'Ocp-Apim-Subscription-Key', 'x-functions-key', 'oauth', 'auth',
  ])('treats %s as a secret', (name) => {
    expect(isSecretName(name)).toBe(true);
  });

  it.each([
    'key', 'name', 'value', 'author', 'authorId', 'tableId', 'fieldId', 'keyFieldId', 'primaryKey',
    'stepKey', 'Content-Type', 'url', 'token_type', 'auth_url', 'tokenExpiresIn', 'password_field',
    'apiKeyId', 'description', 'header',
  ])('leaves %s alone in a property name', (name) => {
    expect(isSecretName(name)).toBe(false);
  });

  it('fails closed on any name containing "key" in a header or query string', () => {
    expect(isSecretName('Key', 'header')).toBe(true);
    expect(isSecretName('key', 'query')).toBe(true);
    expect(isSecretName('Idempotency-Key', 'header')).toBe(false);
    expect(isSecretName('X-Custom-Key-Value', 'header')).toBe(true);
  });
});

// ─── Text (YAML export, header blocks, URLs) ─────────────────────────────────

describe('redactSecretsInText', () => {
  it('masks a header in a YAML headers block and keeps its name', () => {
    const yaml = [
      '- WEBHOOKS make_request -> b:',
      '    inputs-meta:',
      '      url: https://flow.example.test/api/contacts',
      '      method: POST',
      '      headers:',
      `        X-API-Key: ${FAKE_KEY}`,
      '        Content-Type: application/json',
    ].join('\n');
    const out = redactSecretsInText(yaml);
    expect(out).toContain(`        X-API-Key: ${REDACTED}`);
    expect(out).toContain('        Content-Type: application/json');
    expect(out).toContain('url: https://flow.example.test/api/contacts');
    expect(leaksNothing(out)).toBe(true);
  });

  it('masks quoted YAML values and keeps the quotes', () => {
    const out = redactSecretsInText(`password: '${FAKE_PASSWORD}'\napi_key: "${FAKE_KEY}"`);
    expect(out).toBe(`password: '${REDACTED}'\napi_key: "${REDACTED}"`);
  });

  it('masks the value of a key/value header pair split over YAML lines, in either order', () => {
    const yaml = [
      '      headers:',
      '        - key: X-API-Key',
      `          value: ${FAKE_KEY}`,
      '        - value: application/json',
      '          key: Content-Type',
      `        - value: ${FAKE_TOKEN}`,
      '          name: Authorization',
    ].join('\n');
    const out = redactSecretsInText(yaml);
    expect(out).toContain('- key: X-API-Key');
    expect(out).toContain(`          value: ${REDACTED}`);
    expect(out).toContain('- value: application/json');
    expect(out).toContain(`        - value: ${REDACTED}`);
    expect(leaksNothing(out)).toBe(true);
  });

  it('masks a header pair split over pretty-printed JSON lines', () => {
    const json = JSON.stringify({ headers: [{ key: 'X-API-Key', value: FAKE_KEY }] }, null, 2);
    const out = redactSecretsInText(json);
    expect(out).toContain('"key": "X-API-Key"');
    expect(out).toContain(`"value": "${REDACTED}"`);
    expect(JSON.parse(out)).toEqual({ headers: [{ key: 'X-API-Key', value: REDACTED }] });
  });

  it('masks headers held as a one-line JSON string inside YAML', () => {
    const yaml = `      headers: '[{"key":"Content-Type","value":"application/json"},{"key":"X-API-Key","value":"${FAKE_KEY}"}]'`;
    const out = redactSecretsInText(yaml);
    expect(out).toContain('{"key":"Content-Type","value":"application/json"}');
    expect(out).toContain(`{"key":"X-API-Key","value":"${REDACTED}"}`);
    expect(leaksNothing(out)).toBe(true);
  });

  it('masks a JSON request body held as a string, including escaped quotes', () => {
    const body = `      body: '{"apikey": "${FAKE_KEY}", "contact_id": "{{a.id}}", "table": "bq1234abc"}'`;
    const out = redactSecretsInText(body);
    expect(out).toContain(`"apikey": "${REDACTED}"`);
    expect(out).toContain('"contact_id": "{{a.id}}"');
    expect(out).toContain('"table": "bq1234abc"');

    const escaped = `{\\"token\\":\\"${FAKE_TOKEN}\\",\\"id\\":7}`;
    expect(redactSecretsInText(escaped)).toBe(`{\\"token\\":\\"${REDACTED}\\",\\"id\\":7}`);
  });

  it('masks secret query parameters and keeps the host, path and other parameters', () => {
    const url = `url: https://api.example.test/v2/items?api_key=${FAKE_KEY}&recordId=42&token=${FAKE_TOKEN}&sig=abc123def`;
    const out = redactSecretsInText(url);
    expect(out).toBe(
      `url: https://api.example.test/v2/items?api_key=${REDACTED}&recordId=42&token=${REDACTED}&sig=${REDACTED}`
    );
    expect(redactSecretsInText(`https://maps.example.test/geo?key=${FAKE_KEY}&q=x`))
      .toBe(`https://maps.example.test/geo?key=${REDACTED}&q=x`);
  });

  it('leaves template references alone: they name a value, they are not one', () => {
    const yaml = 'api_key: "{{a.api_key}}"\nurl: https://x.example.test/?token={{b.token}}';
    expect(redactSecretsInText(yaml)).toBe(yaml);
  });

  it('masks Authorization headers whatever the scheme', () => {
    expect(redactSecretsInText(`Authorization: Bearer ${FAKE_TOKEN}`)).toBe(`Authorization: ${REDACTED}`);
    expect(redactSecretsInText(`{"Authorization": "Token ${FAKE_TOKEN}"}`)).toBe(`{"Authorization": "${REDACTED}"}`);
    expect(redactSecretsInText(`sent with authorization=Token ${FAKE_TOKEN} today`))
      .toBe(`sent with authorization=${REDACTED} today`);
    expect(redactSecretsInText(`QB-USER-TOKEN ${FAKE_TOKEN}`)).toBe(`QB-USER-TOKEN ${REDACTED}`);
  });

  it('masks bearer and basic credentials found anywhere in prose', () => {
    expect(redactSecretsInText(`curl -H "x: Bearer ${FAKE_TOKEN}"`)).not.toContain(FAKE_TOKEN);
    expect(redactSecretsInText('use Basic dXNlcjpwYXNz here')).toBe(`use Basic ${REDACTED} here`);
    expect(redactSecretsInText('Basic authentication is required')).toBe('Basic authentication is required');
  });

  it('masks a password in a URL and keeps the user and host', () => {
    expect(redactSecretsInText(`ftp://svc_user:${FAKE_PASSWORD}@files.example.test/in`))
      .toBe(`ftp://svc_user:${REDACTED}@files.example.test/in`);
  });

  it('masks credentials recognisable by shape', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.ZmFrZXNpZ25hdHVyZQ';
    expect(redactSecretsInText(`note ${jwt} end`)).toBe(`note ${REDACTED} end`);
    expect(redactSecretsInText('https://hooks.slack.com/services/T0FAKE/B0FAKE/fakefakefakefake'))
      .toBe(`https://hooks.slack.com/services/T0FAKE/B0FAKE/${REDACTED}`);
    expect(redactSecretsInText('-----BEGIN PRIVATE KEY-----\nFAKEFAKE\n-----END PRIVATE KEY-----'))
      .toBe(`-----BEGIN PRIVATE KEY-----${REDACTED}-----END PRIVATE KEY-----`);
  });

  it('masks a YAML block scalar under a secret name', () => {
    const yaml = ['client_secret: |', `  ${FAKE_KEY}`, `  ${FAKE_TOKEN}`, 'next: value'].join('\n');
    expect(redactSecretsInText(yaml)).toBe(['client_secret: |', `  ${REDACTED}`, `  ${REDACTED}`, 'next: value'].join('\n'));
  });

  it('keeps Windows line endings', () => {
    expect(redactSecretsInText(`X-API-Key: ${FAKE_KEY}\r\nAccept: */*\r\n`))
      .toBe(`X-API-Key: ${REDACTED}\r\nAccept: */*\r\n`);
  });

  it('leaves ordinary pipeline content untouched', () => {
    const yaml = [
      '# Pipeline Create Zoho Contact',
      '- META:',
      '    name: Create Zoho Contact',
      '    author: someone',
      '- QUICKBASE[abc] record_created -> a:',
      '    inputs-meta:',
      '      table: bq1234abc',
      '      key_field_id: 3',
      '      fields: [6, 7, 8]',
      '      url: https://realm.quickbase.example.test/db/bq1234abc?a=dr&rid=12',
      '      description: Basic flow for new contacts',
    ].join('\n');
    expect(redactSecretsInText(yaml)).toBe(yaml);
  });

  it('is idempotent and handles empty input', () => {
    const once = redactSecretsInText(`X-API-Key: ${FAKE_KEY}`);
    expect(redactSecretsInText(once)).toBe(once);
    expect(redactSecretsInText('')).toBe('');
  });
});

// ─── Structured data (designer tree, step config, activity) ─────────────────

describe('redactSecrets', () => {
  it('masks secret-named properties and header pairs, keeping structure and IDs', () => {
    const tree = {
      id: 4784743953580032,
      name: 'Create Zoho Contact',
      steps: [
        {
          stepId: 'b',
          tableId: 'bq1234abc',
          fieldId: 6,
          config: {
            url: `https://flow.example.test/api?apikey=${FAKE_KEY}`,
            headers: [
              { key: 'X-API-Key', value: FAKE_KEY },
              { name: 'Content-Type', value: 'application/json' },
            ],
            password: FAKE_PASSWORD,
            requiresAuth: true,
            body: `{"token":"${FAKE_TOKEN}"}`,
          },
        },
      ],
    };
    const out = redactSecrets(tree);
    expect(out.id).toBe(4784743953580032);
    expect(out.steps[0].tableId).toBe('bq1234abc');
    expect(out.steps[0].fieldId).toBe(6);
    expect(out.steps[0].config.headers).toEqual([
      { key: 'X-API-Key', value: REDACTED },
      { name: 'Content-Type', value: 'application/json' },
    ]);
    expect(out.steps[0].config.password).toBe(REDACTED);
    expect(out.steps[0].config.requiresAuth).toBe(true);
    expect(out.steps[0].config.url).toBe(`https://flow.example.test/api?apikey=${REDACTED}`);
    expect(out.steps[0].config.body).toBe(`{"token":"${REDACTED}"}`);
    expect(leaksNothing(out)).toBe(true);
  });

  it('treats every name under a headers object as a header name', () => {
    const out = redactSecrets({ requestHeaders: { Key: FAKE_KEY, Accept: 'application/json' } });
    expect(out).toEqual({ requestHeaders: { Key: REDACTED, Accept: 'application/json' } });
  });

  it('masks numeric secrets but leaves empty values, booleans and nulls', () => {
    expect(redactSecrets({ pin_password: 1234, token: '', secret: null, apiKey: false }))
      .toEqual({ pin_password: REDACTED, token: '', secret: null, apiKey: false });
  });

  it('recurses into a secret-named object instead of hiding it', () => {
    expect(redactSecrets({ auth: { type: 'bearer', token: FAKE_TOKEN } }))
      .toEqual({ auth: { type: 'bearer', token: REDACTED } });
  });

  it('does not modify its input', () => {
    const input = { headers: { 'X-API-Key': FAKE_KEY } };
    redactSecrets(input);
    expect(input.headers['X-API-Key']).toBe(FAKE_KEY);
  });

  it('passes non-objects through', () => {
    expect(redactSecrets(42)).toBe(42);
    expect(redactSecrets(null)).toBeNull();
    expect(redactSecrets(undefined)).toBeUndefined();
  });
});

// ─── The relay seam ─────────────────────────────────────────────────────────

function fakeTransport(answer: RelayResult | Error): jest.Mocked<RelayTransport> {
  return {
    request: jest.fn().mockImplementation(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    }),
    isActive: true,
    currentUser: 'realm.example.test',
    acquireExclusive: jest.fn().mockResolvedValue(undefined),
    releaseExclusive: jest.fn().mockResolvedValue(undefined),
  } as unknown as jest.Mocked<RelayTransport>;
}

describe('RedactingRelayTransport', () => {
  it('masks data and error text, and forwards the exact call', async () => {
    const inner = fakeTransport({ status: 500, data: { apiKey: FAKE_KEY }, error: `bad Authorization: Bearer ${FAKE_TOKEN}` });
    const relay = new RedactingRelayTransport(inner);
    const result = await relay.request('/api/x', 'GET');
    expect(inner.request).toHaveBeenCalledWith('/api/x', 'GET');
    expect(result).toEqual({ status: 500, data: { apiKey: REDACTED }, error: `bad Authorization: ${REDACTED}` });
  });

  it('does not add an error field the relay did not send', async () => {
    const relay = new RedactingRelayTransport(fakeTransport({ status: 200, data: 'ok' }));
    expect(await relay.request('/api/x', 'GET')).toEqual({ status: 200, data: 'ok' });
    expect('error' in (await relay.request('/api/x', 'GET'))).toBe(false);
  });

  it('masks the message of an error the transport throws', async () => {
    const relay = new RedactingRelayTransport(fakeTransport(new Error(`failed ?token=${FAKE_TOKEN}`)));
    await expect(relay.request('/api/x', 'GET')).rejects.toThrow(`failed ?token=${REDACTED}`);
  });

  it('delegates state and the impersonation lock', async () => {
    const inner = fakeTransport({ status: 200, data: null });
    const relay = new RedactingRelayTransport(inner);
    expect(relay.isActive).toBe(true);
    expect(relay.currentUser).toBe('realm.example.test');
    await relay.acquireExclusive();
    await relay.releaseExclusive();
    expect(inner.acquireExclusive).toHaveBeenCalledTimes(1);
    expect(inner.releaseExclusive).toHaveBeenCalledTimes(1);
  });

  it('tolerates a transport without the optional lock methods', async () => {
    const relay = new RedactingRelayTransport({ request: jest.fn(), isActive: false, currentUser: null });
    await expect(relay.acquireExclusive()).resolves.toBeUndefined();
    await expect(relay.releaseExclusive()).resolves.toBeUndefined();
  });

  it('withSecretRedaction does not wrap twice', () => {
    const once = withSecretRedaction(fakeTransport({ status: 200, data: null }));
    expect(withSecretRedaction(once)).toBe(once);
  });
});

// ─── End to end through QuickBaseClient ──────────────────────────────────────

describe('QuickBaseClient pipeline methods return masked relay data', () => {
  function makeClient(answer: (path: string) => RelayResult): QuickBaseClient {
    mockedAxios.create.mockReturnValue({
      get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn(),
      interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
      defaults: { headers: { post: {}, put: {}, patch: {} } },
    } as any);
    const client = new QuickBaseClient({
      realm: 'realm.example.test', userToken: 'not-used', appId: 'app', timeout: 1000, maxRetries: 0,
    });
    client.setRelayClient({
      request: jest.fn().mockImplementation(async (path: string) => answer(path)),
      isActive: true,
      currentUser: 'realm.example.test',
    });
    return client;
  }

  const yaml = ['- WEBHOOKS make_request -> b:', '    headers:', `      X-API-Key: ${FAKE_KEY}`].join('\n');
  const tree = {
    trigger: { tableId: 'bq1234abc', webhookSecret: FAKE_TOKEN },
    steps: [{ headers: [{ key: 'X-API-Key', value: FAKE_KEY }] }],
  };

  it('getPipelineYaml', async () => {
    const client = makeClient(() => ({ status: 200, data: yaml }));
    const out = await client.getPipelineYaml('4784743953580032');
    expect(out).toContain(`X-API-Key: ${REDACTED}`);
    expect(leaksNothing(out)).toBe(true);
  });

  it('getPipelineDetail and getPipelineTriggerSummary', async () => {
    const client = makeClient(() => ({ status: 200, data: tree }));
    const detail = await client.getPipelineDetail('1');
    expect(detail._trigger).toEqual({ tableId: 'bq1234abc', webhookSecret: REDACTED });
    expect(leaksNothing(detail)).toBe(true);
    expect(leaksNothing(await client.getPipelineTriggerSummary('1'))).toBe(true);
  });

  it('getPipelineStepConfig and batchGetPipelineSteps', async () => {
    const client = makeClient(() => ({ status: 200, data: { config: { api_key: FAKE_KEY } } }));
    expect(leaksNothing(await client.getPipelineStepConfig('1', 'b'))).toBe(true);
    expect(leaksNothing(await client.batchGetPipelineSteps([{ pipelineId: '1', stepId: 'b' }]))).toBe(true);
  });

  it('getPipelineActivity and listPipelines', async () => {
    const client = makeClient(() => ({
      status: 200,
      data: { items: [{ request: `GET https://x.example.test/?token=${FAKE_TOKEN}` }], pipelines: [] },
    }));
    expect(leaksNothing(await client.getPipelineActivity('1'))).toBe(true);
    expect(leaksNothing(await client.listPipelines())).toBe(true);
  });

  it('error messages built from a relay answer', async () => {
    const client = makeClient(() => ({ status: 400, data: { echo: { password: FAKE_PASSWORD } } }));
    const err = await client.getPipelineDetail('1').catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(REDACTED);
    expect(leaksNothing((err as Error).message)).toBe(true);
  });
});
