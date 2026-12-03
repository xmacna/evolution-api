// Full source classes, following the isolated VM seam used by the instance-delete test.
// Socket construction/auth/persistence are boundaries; reload/connect/coalescing are real.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const ts = require('typescript');

const forbiddenIO = () => { throw new Error('Unexpected real I/O or timer in restart fixture'); };
class FixtureError extends Error {}
class FixtureLogger { info() {} error() {} warn() {} }
const unused = new Proxy({}, { get: (_, name) => {
  if (name === '__esModule') return false;
  throw new Error('Unexpected dependency access: ' + String(name));
} });
const integration = { WHATSAPP_BAILEYS: 'WHATSAPP-BAILEYS', WHATSAPP_BUSINESS: 'WHATSAPP-BUSINESS', EVOLUTION: 'EVOLUTION' };
const delays = [];
const stubs = {
  '@api/server.module': {},
  '@api/types/wa.types': { Events: {}, Integration: integration },
  '@config/logger.config': { Logger: FixtureLogger },
  '@config/env.config': {},
  '@exceptions': { BadRequestException: FixtureError, InternalServerErrorException: FixtureError, NotFoundException: FixtureError, UnauthorizedException: FixtureError },
  '@api/services/cache.service': { CacheService: class {} },
  '@cache/cacheengine': { CacheEngine: class { getEngine() { return {}; } } },
  'baileys': { delay: async (ms) => { delays.push(ms); }, DisconnectReason: { loggedOut: 401, forbidden: 403 } },
  'class-validator': unused,
  'uuid': unused,
  'crypto': require('node:crypto'),
  'path': require('node:path'),
  'os': unused,
  'stream': unused,
};
// These imports are declared but cannot be used by the exercised lifecycle path.
for (const name of [
  '@api/dto/chat.dto',
  '@api/integrations/chatbot/chatwoot/utils/chatwoot-import-helper',
  '@api/integrations/storage/s3/libs/minio.server', '@utils/createJid', '@utils/fetchLatestWaWebVersion',
  '@utils/makeProxyAgent', '@utils/onWhatsappCache', '@utils/renderStatus', '@utils/sendTelemetry',
  '@utils/use-multi-file-auth-state-prisma', '@utils/use-multi-file-auth-state-provider-files',
  '@utils/use-multi-file-auth-state-redis-db', '@ffmpeg-installer/ffmpeg', '@hapi/boom', '@paralleldrive/cuid2',
  '@prisma/client', 'axios', 'child_process', 'fluent-ffmpeg', 'form-data', 'long', 'mime-types',
  'node-cache', 'node-cron', 'pino', 'qrcode', 'qrcode-terminal', 'sharp',
  './baileysMessage.processor', './inboundIdentity', './inboundMediaUpload', './inboundSinkDispatch',
  './outgoingLid', './voiceCalls/useVoiceCallsBaileys',
  '@api/integrations/chatbot/chatwoot/services/chatwoot.service',
  '@api/integrations/chatbot/dify/services/dify.service', '@api/integrations/chatbot/openai/services/openai.service',
  '@api/integrations/chatbot/typebot/services/typebot.service',
]) stubs[name] = unused;

function load(file, bindings = {}, timers = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const result = ts.transpileModule(source, { fileName: file, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop: true } });
  assert.equal(result.diagnostics.filter((d) => d.category === ts.DiagnosticCategory.Error).length, 0);
  const module = { exports: {} };
  vm.runInNewContext(result.outputText, {
    module, exports: module.exports, Buffer,
    require(id) {
      assert.ok(Object.hasOwn(bindings, id) || Object.hasOwn(stubs, id), 'Unexpected import: ' + id);
      return Object.hasOwn(bindings, id) ? bindings[id] : stubs[id];
    },
    setTimeout: forbiddenIO, setInterval: forbiddenIO, clearTimeout: forbiddenIO, clearInterval: forbiddenIO,
    ...timers,
  }, { filename: file });
  return module.exports;
}
const inbox = load('src/api/integrations/channel/whatsapp/inboundInbox.ts');
const base = load('src/api/services/channel.service.ts', { './cache.service': stubs['@api/services/cache.service'] });
const Baileys = load('src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts', {
  '@api/services/channel.service': base, './inboundInbox': inbox,
}).BaileysStartupService;
const Controller = load('src/api/controllers/instance.controller.ts', {
  '@api/integrations/channel/whatsapp/inboundInbox': inbox,
}).InstanceController;

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
let serial = 0;
function fixture({ state = 'open', closeEvent = false, chatwoot = false } = {}) {
  const calls = [];
  const events = [];
  const gate = deferred();
  const service = Object.create(Baileys.prototype);
  service.instance = { name: 'synthetic-restart-' + ++serial, id: 'synthetic-id', integration: integration.WHATSAPP_BAILEYS, qrcode: { count: 0 }, inboundInboxMode: 'off' };
  service.stateConnection = { state };
  service.logger = new FixtureLogger();
  service.phoneNumber = 'synthetic-pairing-number';
  service.configService = { get: (name) => ({ CHATWOOT: { ENABLED: chatwoot }, INBOUND_INBOX: { MODE: 'off' } })[name] };
  service.prismaRepository = new Proxy({}, { get: forbiddenIO });
  service.loadChatwoot = () => calls.push('loadChatwoot');
  service.loadSettings = () => calls.push('loadSettings');
  service.loadWebhook = () => calls.push('loadWebhook');
  service.loadProxy = () => calls.push('loadProxy');
  service.clearCacheChatwoot = () => calls.push('clearCache');
  service.messageProcessor = { mount: () => calls.push('mount') };
  service.messageHandle = { 'messages.upsert': forbiddenIO };
  let closed = !closeEvent;
  const oldSocket = {
    ws: { close() {
      calls.push('close');
      if (!closed) {
        closed = true;
        const event = service.connectionUpdate({ connection: 'close' });
        event.catch(() => {});
        events.push(event);
      }
    } },
    end() { calls.push('end'); }, // Already closed: no connection.update is emitted.
  };
  const freshSocket = { ws: { close: forbiddenIO }, end: forbiddenIO };
  service.client = oldSocket;
  service.createClient = async (number) => {
    calls.push('create:' + number);
    await gate.promise;
    service.client = freshSocket;
    return freshSocket;
  };
  const other = { connectionStatus: { state: 'open' } };
  const monitor = { waInstances: { [service.instance.name]: service, other } };
  const controller = new Controller(monitor, service.configService, service.prismaRepository);
  const restart = () => controller.restartInstance({ instanceName: service.instance.name });
  return { service, other, monitor, controller, calls, gate, restart, oldSocket, freshSocket, events };
}
const creations = (f) => f.calls.filter((value) => value.startsWith('create:')).length;

for (const state of ['open', 'connecting']) {
  test('explicit restart recovers an already ended socket with stale ' + state, async () => {
    const f = fixture({ state, chatwoot: true });
    const request = f.restart();
    f.gate.resolve();
    const response = await request;
    assert.equal(creations(f), 1, 'restart must reach real reload/connect/createClient despite no close event');
    assert.equal(f.service.client, f.freshSocket);
    assert.deepEqual(f.calls.slice(0, 3), ['clearCache', 'close', 'end']);
    assert.equal(f.calls.includes('mount'), true);
    assert.equal(f.service.stateConnection.state, state, 'fixture does not fake a connection event');
    assert.equal(f.monitor.waInstances.other, f.other);
    if (state === 'open') assert.equal(response.instance.state, 'open');
    else assert.equal(response.count, 0);
  });
}

test('ordinary close event and explicit restart share the real in-flight connection', async () => {
  const f = fixture({ closeEvent: true });
  const first = f.restart();
  const second = f.restart();
  assert.equal(creations(f), 1);
  f.gate.resolve();
  const [response, whileClosed] = await Promise.all([first, second, ...f.events]);
  assert.equal(response.error, undefined);
  assert.equal(response.count, 0);
  assert.equal(whileClosed.error, true, 'a request that starts in close retains the existing rejection contract');
  assert.equal(creations(f), 1, 'close handler and explicit reload must coalesce');
  assert.equal(f.service.client, f.freshSocket);
});

test('concurrent explicit restarts without a close event coalesce within one instance', async () => {
  const f = fixture();
  const requests = [f.restart(), f.restart(), f.restart()];
  const started = creations(f);
  f.gate.resolve();
  const responses = await Promise.all(requests);
  for (const response of responses) {
    assert.equal(response.error, undefined);
    assert.equal(response.instance.state, 'open');
  }
  assert.equal(started, 1);
  assert.equal(creations(f), 1);
});

test('a second instance recovers independently of an in-flight restart', async () => {
  const a = fixture(), b = fixture();
  const first = a.restart(), second = b.restart();
  const startedA = creations(a), startedB = creations(b);
  b.gate.resolve();
  await second;
  assert.equal(a.service.client, a.oldSocket);
  assert.equal(b.service.client, b.freshSocket);
  a.gate.resolve();
  await first;
  assert.equal(startedA, 1);
  assert.equal(startedB, 1);
});

test('failed creation is explicit and the real coalescer permits a later retry', async () => {
  const f = fixture();
  const requests = [f.restart(), f.restart()];
  f.gate.promise.catch(() => {});
  f.gate.reject(new Error('synthetic socket construction failure'));
  for (const response of await Promise.all(requests)) {
    assert.equal(response.error, true);
    assert.match(response.message, /synthetic socket construction failure/);
  }
  assert.equal(creations(f), 1);
  f.service.createClient = async () => { f.calls.push('create:retry'); return f.freshSocket; };
  const retry = await f.restart();
  assert.equal(retry.error, undefined);
  assert.equal(creations(f), 2);
});

test('explicit restart reuses recovery already initiated by another service caller', async () => {
  const f = fixture();
  const existing = f.service.connectToWhatsapp(f.service.phoneNumber);
  const restarting = f.restart();
  assert.equal(creations(f), 1);
  f.gate.resolve();
  assert.equal(await existing, f.freshSocket);
  assert.equal((await restarting).instance.state, 'open');
  assert.equal(creations(f), 1);
});

test('a transition during recovery returns the current QR envelope instead of cached open', async () => {
  const f = fixture();
  const request = f.restart();
  f.service.stateConnection = { state: 'connecting' };
  f.service.instance.qrcode = { count: 1, code: 'synthetic-new-qr' };
  f.gate.resolve();
  const response = await request;
  assert.equal(response.instance, undefined);
  assert.equal(response.code, 'synthetic-new-qr');
  assert.equal(response.count, 1);
  assert.equal(creations(f), 1);
});

test('missing client still reaches canonical recovery', async () => {
  const f = fixture();
  f.service.client = undefined;
  const request = f.restart();
  f.gate.resolve();
  const response = await request;
  assert.equal(creations(f), 1);
  assert.equal(response.error, undefined);
});

test('missing and disconnected instances retain their error envelope', async () => {
  const f = fixture({ state: 'close' });
  assert.equal((await f.restart()).error, true);
  const missing = await f.controller.restartInstance({ instanceName: 'missing-synthetic-instance' });
  assert.equal(missing.error, true);
  assert.equal(creations(f), 0);
});

test('channels with a dedicated restart retain priority over reload', async () => {
  const f = fixture();
  let dedicated = 0;
  f.service.restart = async () => { dedicated++; };
  // The existing dedicated-channel two-second wait is controlled, not slept.
  // Reload throws if incorrectly dispatched before restart.
  f.service.reloadConnection = forbiddenIO;
  // This route is loaded separately with its existing timer boundary controlled.
  const DedicatedController = load('src/api/controllers/instance.controller.ts', {
    '@api/integrations/channel/whatsapp/inboundInbox': inbox,
  }, {
    setTimeout: (callback, ms) => { assert.equal(ms, 2000); callback(); },
  }).InstanceController;
  const controller = new DedicatedController(f.monitor, f.service.configService);
  const response = await controller.restartInstance({ instanceName: f.service.instance.name });
  assert.equal(dedicated, 1);
  assert.equal(response.instance.status, 'open');
  assert.equal(creations(f), 0);
});

for (const channel of [integration.WHATSAPP_BUSINESS, integration.EVOLUTION]) {
  test('non-Baileys fallback remains unchanged for ' + channel, async () => {
    const f = fixture();
    f.service.instance.integration = channel;
    f.service.reloadConnection = forbiddenIO;
    const response = await f.restart();
    assert.equal(response.instance.state, 'open');
    assert.equal(creations(f), 0);
    assert.deepEqual(f.calls, ['close', 'end']);
  });
}
