import { AxiosError, InternalAxiosRequestConfig } from 'axios';
import { QuickBaseClient } from '../src/quickbase/client';

/**
 * A client whose network is a script: the nth send is answered with the nth
 * status (the last one repeats). The real axios instance and its interceptors run.
 */
function scripted(statuses: number[], data: unknown = {}) {
  const client = new QuickBaseClient({
    realm: 'example.quickbase.com',
    userToken: 'not-used',
    appId: 'app',
    timeout: 1000,
    maxRetries: 2
  });
  const sent: string[] = [];
  (client as any).axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const status = statuses[Math.min(sent.length, statuses.length - 1)];
    sent.push(`${config.method?.toUpperCase()} ${config.url}`);
    const response = { data, status, statusText: '', headers: {}, config };
    if (status < 300) return response;
    throw new AxiosError(`HTTP ${status}`, AxiosError.ERR_BAD_RESPONSE, config, {}, response);
  };
  // `any`, so that the tests do not depend on each method's argument list.
  return { client: client as any, sent };
}

/** Run a call to completion without waiting out the real back-off delays. */
async function settle(call: Promise<unknown>) {
  const outcome = call.then(
    value => ({ value, error: undefined as any }),
    error => ({ value: undefined, error })
  );
  await jest.runAllTimersAsync();
  return outcome;
}

type Call = [name: string, request: string, run: (client: any) => Promise<unknown>];

const writes: Call[] = [
  ['createRecord', 'POST /records', c => c.createRecord('t', { fields: {} })],
  ['createRecords', 'POST /records', c => c.createRecords('t', [{ fields: {} }])],
  ['updateRecord', 'POST /records', c => c.updateRecord('t', 1, {})],
  ['upsertRecords', 'POST /records', c => c.upsertRecords('t', 6, [{ keyValue: 'k', data: {} }])],
  ['deleteRecord', 'DELETE /records', c => c.deleteRecord('t', 1)],
  ['createTable', 'POST /tables', c => c.createTable({ name: 'Things' })],
  ['updateTable', 'POST /tables/t', c => c.updateTable('t', {})],
  ['deleteTable', 'DELETE /tables/t', c => c.deleteTable('t')],
  ['createField', 'POST /fields', c => c.createField('t', { label: 'L', fieldType: 'text' })],
  ['updateField', 'POST /fields/7', c => c.updateField('t', 7, {})],
  ['deleteField', 'DELETE /fields/7', c => c.deleteField('t', 7)],
  ['createRelationship', 'POST /tables/child/relationship', c => c.createRelationship('parent', 'child')]
];

const reads: Call[] = [
  ['getAppInfo', 'GET /apps/app', c => c.getAppInfo()],
  ['getRecords', 'POST /records/query', c => c.getRecords('t')],
  ['getRecord', 'POST /records/query', c => c.getRecord('t', 1)],
  ['searchRecords', 'POST /records/query', c => c.searchRecords('t', 'x')],
  ['runReport', 'POST /records/query', c => c.runReport('1', 't')]
];

describe('retry of transient errors', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  describe.each([502, 503])('HTTP %i', status => {
    it.each(writes)('%s is not sent again, because it may have run', async (_name, request, run) => {
      const { client, sent } = scripted([status, 200]);

      const { error } = await settle(run(client));

      expect(error?.response?.status).toBe(status);
      expect(sent).toEqual([request]);
    });

    it.each(reads)('%s is sent again', async (_name, request, run) => {
      const { client, sent } = scripted([status, 200], { data: [] });

      const { error } = await settle(run(client));

      expect(error).toBeUndefined();
      expect(sent).toEqual([request, request]);
    });
  });

  it.each(writes)('%s is sent again on HTTP 429', async (_name, request, run) => {
    const { client, sent } = scripted([429, 200], { id: 1 });

    const { error } = await settle(run(client));

    expect(error).toBeUndefined();
    expect(sent).toEqual([request, request]);
  });

  it('stops re-sending a write once a 429 retry is answered with 502', async () => {
    const { client, sent } = scripted([429, 502, 200]);

    const { error } = await settle(client.createRecord('t', { fields: {} }));

    expect(error?.response?.status).toBe(502);
    expect(sent).toHaveLength(2);
  });

  it('gives up on a read after maxRetries', async () => {
    const { client, sent } = scripted([503]);

    const { error } = await settle(client.getRecords('t'));

    expect(error?.response?.status).toBe(503);
    expect(sent).toHaveLength(3);
  });
});
