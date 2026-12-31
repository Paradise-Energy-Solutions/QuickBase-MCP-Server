import axios, { AxiosError, InternalAxiosRequestConfig } from 'axios';
import { QuickBaseClient } from '../src/quickbase/client';

/**
 * A client whose network is a script: the nth send is answered with the nth
 * status (the last one repeats). The real axios instance and its interceptors run.
 * `data` is every answer's body, or a function of the send's number (from 0).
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
    const body = typeof data === 'function' ? data(sent.length) : data;
    sent.push(`${config.method?.toUpperCase()} ${config.url}`);
    const response = { data: body, status, statusText: '', headers: {}, config };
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

/** What a write answered with 502 or 503 must tell the caller. */
const MAY_HAVE_RUN = /may already have done the work.*check.*before trying again/;

const foreignKey = { id: 10, properties: { foreignKey: true, masterTableId: 'parent' } };
const newLookup = { id: 12, mode: 'lookup', properties: { lookupReferenceFieldId: 10, lookupTargetFieldId: 4 } };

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
      expect(error.message).toMatch(MAY_HAVE_RUN);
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
    expect(error.message).not.toMatch(MAY_HAVE_RUN);
  });

  it('does not say a write may have run when QuickBase refused it', async () => {
    const { client } = scripted([400]);

    const { error } = await settle(client.createRecord('t', { fields: {} }));

    expect(error?.response?.status).toBe(400);
    expect(error.message).not.toMatch(MAY_HAVE_RUN);
  });

  describe('in the multi-step tools', () => {
    const advanced = (client: any) =>
      client.createAdvancedRelationship('parent', 'child', 'Ref', [{ parentFieldId: 4, childFieldLabel: 'Name' }]);
    const lookup = (client: any) => client.createLookupField('child', 'parent', 10, 4, 'Name');
    const junction = (client: any) => client.createJunctionTable('J', 'one', 'two', 'One', 'Two');

    it('says so when the relationship of createAdvancedRelationship gets a 502', async () => {
      const { client, sent } = scripted([200, 502], [{ id: 4 }]);

      const { error } = await settle(advanced(client));

      expect(sent).toEqual(['GET /fields', 'POST /tables/child/relationship']);
      expect(error.message).toMatch(MAY_HAVE_RUN);
    });

    it('says so when adding the lookup of createLookupField gets a 502', async () => {
      const { client, sent } = scripted([200, 502], [foreignKey]);

      const { error } = await settle(lookup(client));

      expect(sent).toEqual(['GET /fields', 'POST /tables/child/relationship/10']);
      expect(error.message).toMatch(MAY_HAVE_RUN);
    });

    it('says so when the rename of createLookupField gets a 503', async () => {
      const { client, sent } = scripted(
        [200, 200, 200, 503],
        (n: number) => (n === 0 ? [foreignKey] : [foreignKey, newLookup])
      );

      const { error } = await settle(lookup(client));

      expect(sent[3]).toBe('POST /fields/12');
      expect(error.message).toMatch(/Lookup field 12 was created/);
      expect(error.message).toMatch(MAY_HAVE_RUN);
    });

    it.each([502, 503])('says the failed junction table step may have succeeded on HTTP %i', async status => {
      const { client, sent } = scripted([200, 200, 200, status], { id: 'j' });

      const { error } = await settle(junction(client));

      expect(sent[3]).toBe('POST /tables/j/relationship');
      expect(error.message).toMatch(MAY_HAVE_RUN);
      expect(error.message).toMatch(/failed step may have succeeded.*check the table before you finish the setup by hand/);
    });

    it('does not say so when the junction table step was refused', async () => {
      const { client } = scripted([200, 200, 200, 400], { id: 'j' });

      const { error } = await settle(junction(client));

      expect(error.message).toMatch(/left in place.*finish the setup by hand/);
      expect(error.message).not.toMatch(/may have succeeded|may already have/);
    });
  });
});

describe('a 502 or 503 from the legacy XML API (webhooks and notifications)', () => {
  const unavailable = () => {
    const config = { headers: {} } as InternalAxiosRequestConfig;
    const response = { data: '', status: 502, statusText: '', headers: {}, config };
    return new AxiosError('HTTP 502', AxiosError.ERR_BAD_RESPONSE, config, {}, response);
  };

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['createWebhook', (c: any) => c.createWebhook('t', { label: 'L', webhookUrl: 'https://example.com', webhookEvents: 'a' })],
    ['deleteWebhook', (c: any) => c.deleteWebhook('t', '1')],
    ['createNotification', (c: any) => c.createNotification('t', {
      label: 'L', notificationEvent: 'add', recipientEmail: 'a@example.com', messageSubject: 's', messageBody: 'b'
    })],
    ['deleteNotification', (c: any) => c.deleteNotification('t', '1')]
  ])('%s says the work may have been done', async (_name, run) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(axios, 'post').mockRejectedValue(unavailable());

    await expect(run(scripted([200]).client)).rejects.toThrow(MAY_HAVE_RUN);
  });

  it('does not say so for a read', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(axios, 'post').mockRejectedValue(unavailable());

    await expect(scripted([200]).client.getWebhook('t', '1')).rejects.toThrow(/^HTTP 502$/);
  });
});
