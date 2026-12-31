import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

/**
 * src/index.ts uses import.meta and starts the server as soon as it loads, so it
 * cannot be imported here. It is compiled to CommonJS and run with stand-ins for
 * the transport, the QuickBase client and the relay (nothing is read from .env,
 * sent or spawned); its tool registration and dispatch are the real code.
 */
const client = {
  createRelationship: jest.fn(),
  createAdvancedRelationship: jest.fn(),
  createLookupField: jest.fn(),
  validateRelationship: jest.fn()
};

type CallTool = (request: unknown) => Promise<{ content: Array<{ text: string }> }>;

function loadServer(): CallTool {
  const handlers = new Map<unknown, CallTool>();
  const types = require('@modelcontextprotocol/sdk/types.js');
  const stubs: Record<string, unknown> = {
    '@modelcontextprotocol/sdk/server/index.js': {
      Server: class {
        setRequestHandler(schema: unknown, handler: CallTool) { handlers.set(schema, handler); }
        async connect() {}
      }
    },
    '@modelcontextprotocol/sdk/server/stdio.js': { StdioServerTransport: class {} },
    // Called with `new`: an object returned by a constructor function is what the server gets.
    './quickbase/client.js': { QuickBaseClient: function () { return { ...client, setRelayClient: () => {} }; } },
    './relay/daemonRuntime.js': { computeBuildInfo: () => ({}) },
    './relay/launcher.js': { ensureRelayDaemon: jest.fn() },
    './relay/remote.js': { RemoteRelayClient: class { async warmUp() {} } },
    './relay/secret.js': { ensureSecret: jest.fn(), resolveStateDir: () => 'unused' },
    './utils/env.js': { ...require('../src/utils/env'), loadDotenv: () => {} }
  };
  const load = (name: string) => {
    if (name in stubs) return stubs[name];
    return name.startsWith('./') ? require(`../src/${name.slice(2).replace(/\.js$/, '')}`) : require(name);
  };

  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf8')
    .replace(/^#!.*/, '')
    // Windows needs a drive letter in a file URL, so build one from a real path.
    .replace(/import\.meta\.url/g, JSON.stringify(pathToFileURL(path.join(__dirname, 'index.js')).href));
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  });
  new Function('require', 'module', 'exports', outputText)(load, { exports: {} }, {});
  return handlers.get(types.CallToolRequestSchema)!;
}

describe('relationship tools as the server registers them', () => {
  const savedEnv = { ...process.env };
  let callTool: CallTool;

  beforeAll(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    Object.assign(process.env, {
      QB_REALM: 'example.quickbase.com',
      QB_USER_TOKEN: 'not-used',
      QB_APP_regtest_NAME: 'Registration test',
      QB_APP_regtest_READONLY: 'false'
    });
    callTool = loadServer();
  });

  afterAll(() => {
    process.env = savedEnv;
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    Object.values(client).forEach(method => method.mockReset());
  });

  const call = (name: string, args: Record<string, unknown>) =>
    callTool({ params: { name, arguments: { appId: 'regtest', ...args } } });

  const ids = { parentTableId: 'bparent', childTableId: 'bchild' };

  it.each([
    ['quickbase_create_relationship', 'createRelationship', { confirm: true, ...ids }],
    ['quickbase_create_advanced_relationship', 'createAdvancedRelationship',
      { confirm: true, ...ids, referenceFieldLabel: 'Company' }],
    ['quickbase_create_lookup_field', 'createLookupField',
      { confirm: true, ...ids, referenceFieldId: 10, parentFieldId: 4, lookupFieldLabel: 'Name' }],
    ['quickbase_validate_relationship', 'validateRelationship', { ...ids, foreignKeyFieldId: 10 }]
  ] as const)('%s reaches the client', async (tool, method, args) => {
    client[method].mockResolvedValue({ id: 10 });

    await call(tool, args);

    expect(client[method]).toHaveBeenCalledTimes(1);
  });

  it('refuses quickbase_create_relationship without confirm before the client is called', async () => {
    await expect(call('quickbase_create_relationship', ids)).rejects.toThrow(/requires confirmation/);
    expect(client.createRelationship).not.toHaveBeenCalled();
  });
});
