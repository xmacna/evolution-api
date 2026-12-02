import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { deleteMessagesAndRevokeCoverage, MESSAGE_PROVENANCE_SELECT, persistCanonicalMessage, persistHistoryBatch, persistOutgoingEcho, sendWithApiProvenance, VISIBLE_MESSAGE_WHERE } from '../src/api/integrations/channel/whatsapp/messageProvenance';
import { remoteJidQueryFilters } from '../src/api/integrations/channel/whatsapp/outgoingLid';

const NOW = Date.parse('2026-12-02T12:00:00Z');
const EPOCH = new Date(NOW - 60_000);
const JID = '123456789@s.whatsapp.net';

function fixture() {
  const rows = new Map<string, any>();
  let epoch: Date | null = EPOCH;
  let serial = 0;
  const repo = {
    message: {
      async create({ data }: any) {
        const k = `${data.instanceId}/${data.providerMessageId || `legacy-${++serial}`}`;
        if (rows.has(k)) throw new Error('unique');
        const row = { id: `row-${++serial}`, outboundOrigin: null, outboundProvenanceEpoch: null, ...structuredClone(data) };
        rows.set(k, row);
        return structuredClone(row);
      },
      async upsert({ where, create, update }: any) {
        const key = where.instanceId_providerMessageId;
        const k = `${key.instanceId}/${key.providerMessageId}`;
        if (!rows.has(k)) return this.create({ data: create });
        const row = { ...rows.get(k), ...structuredClone(update) };
        rows.set(k, row);
        return structuredClone(row);
      },
      async updateMany({ where, data }: any) {
        let count = 0;
        for (const [k, row] of rows) {
          if (row.instanceId !== where.instanceId || row.providerMessageId !== where.providerMessageId) continue;
          if (!where.outboundRemoteJid.in.includes(row.outboundRemoteJid)) continue;
          rows.set(k, { ...row, ...structuredClone(data) });
          count++;
        }
        return { count };
      },
      async findUniqueOrThrow({ where }: any) {
        const key = where.instanceId_providerMessageId;
        const row = rows.get(`${key.instanceId}/${key.providerMessageId}`);
        if (!row) throw new Error('row missing');
        return structuredClone(row);
      },
    },
    instance: { async findUnique() { return { outboundProvenanceSince: epoch }; } },
  };
  const data = (id = 'SYNTHETIC1622', instanceId = 'instance-a') => ({
    instanceId, key: { id, remoteJid: JID, fromMe: true },
    messageType: 'conversation', message: { conversation: 'synthetic only' },
    source: 'web', messageTimestamp: NOW / 1000,
  });
  return { repo, rows, data, setEpoch: (value: Date | null) => { epoch = value; } };
}

test('API preimage is committed before the socket echo, before receipt and before sinks', async () => {
  const { repo, rows, data } = fixture();
  const events: string[] = [];
  await sendWithApiProvenance(repo, 'instance-a', JID, 'SYNTHETIC1622', async () => {
    assert.equal(rows.get('instance-a/SYNTHETIC1622').outboundOrigin, 'api');
    events.push('socket');
    const echo = await persistOutgoingEcho(repo, data(), 'notify', true, NOW);
    events.push('echo-before-receipt');
    assert.equal(echo.outboundOrigin, 'api');
    assert.equal(rows.size, 1);
    return { key: data().key };
  });
  events.push('receipt');
  assert.deepEqual(events, ['socket', 'echo-before-receipt', 'receipt']);
  await persistCanonicalMessage(repo, { ...data(), outboundOrigin: 'device' });
  assert.equal(rows.get('instance-a/SYNTHETIC1622').outboundOrigin, 'api');
});

test('verified device reply is durable before dispatch; duplicate/history/inbox writes preserve origin', async () => {
  const { repo, rows, data } = fixture();
  const first = await persistOutgoingEcho(repo, data(), 'notify', true, NOW);
  assert.equal(first.outboundOrigin, 'device');
  assert.deepEqual(first.outboundProvenanceEpoch, EPOCH);
  await persistOutgoingEcho(repo, data(), 'append', true, NOW);
  await persistCanonicalMessage(repo, { ...data(), outboundOrigin: 'api', outboundProvenanceEpoch: null });
  assert.equal(rows.size, 1);
  assert.equal(rows.get('instance-a/SYNTHETIC1622').outboundOrigin, 'device');
});

test('no epoch, history-first, legacy, stale/future, protocol, inbound and missing IDs never invent device proof', async () => {
  for (const kind of ['disabled', 'history', 'legacy', 'boundary', 'stale', 'future', 'protocol', 'incoming', 'no-id']) {
    const { repo, rows, data, setEpoch } = fixture();
    const message: any = data();
    if (kind === 'disabled') setEpoch(null);
    if (kind === 'history' || kind === 'legacy') await persistCanonicalMessage(repo, message);
    if (kind === 'boundary') message.messageTimestamp = EPOCH.getTime() / 1000;
    if (kind === 'stale') message.messageTimestamp = EPOCH.getTime() / 1000 - 1;
    if (kind === 'future') message.messageTimestamp = NOW / 1000 + 61;
    if (kind === 'protocol') message.messageType = 'reactionMessage';
    if (kind === 'incoming') message.key.fromMe = false;
    if (kind === 'no-id') delete message.key.id;
    const result = await persistOutgoingEcho(repo, message, kind === 'history' ? 'append' : 'notify', true, NOW);
    assert.notEqual(result?.outboundOrigin, 'device', kind);
    for (const row of rows.values()) assert.notEqual(row.outboundOrigin, 'device', kind);
  }
});

test('SAVE_DATA off retains minimal authority without storing message content', async () => {
  const { repo, rows, data } = fixture();
  const result = await persistOutgoingEcho(repo, data(), 'notify', false, NOW);
  assert.equal(result.outboundOrigin, 'device');
  assert.deepEqual(rows.get('instance-a/SYNTHETIC1622').message, {});
});

test('reservation failures prevent socket I/O; uncertain sends retain marker and cannot resend same ID', async () => {
  const { repo, rows } = fixture();
  let sent = 0;
  const broken = { message: { ...repo.message, create: async () => { throw new Error('database unavailable'); } } };
  await assert.rejects(sendWithApiProvenance(broken, 'instance-a', JID, 'ID', async () => { sent++; return { key: { id: 'ID' } }; }), /database unavailable/);
  assert.equal(sent, 0);
  await assert.rejects(sendWithApiProvenance(repo, 'instance-a', JID, 'ID', async () => { sent++; throw new Error('uncertain'); }), /uncertain/);
  assert.equal(rows.get('instance-a/ID').outboundOrigin, 'api');
  await assert.rejects(sendWithApiProvenance(repo, 'instance-a', JID, 'ID', async () => { sent++; return { key: { id: 'ID' } }; }), /unique/);
  assert.equal(sent, 1);
});

test('a conflicting peer cannot materialize an API reservation, even with a forged mutable alias', async () => {
  for (const withAlias of [false, true]) {
    const { repo, rows, data } = fixture();
    await assert.rejects(sendWithApiProvenance(repo, 'instance-a', JID, 'SYNTHETIC1622', async () => { throw new Error('uncertain'); }), /uncertain/);
    const conflict: any = data();
    conflict.key.remoteJid = '999999999@s.whatsapp.net';
    if (withAlias) conflict.key.remoteJidAlt = JID;
    let rejected = false;
    try { await persistCanonicalMessage(repo, conflict); }
    catch (error: any) {
      assert.equal(error.name, 'MessageRecipientConflictError');
      assert.equal(error.message, 'message_provenance_recipient_conflict');
      rejected = true;
    }
    assert.equal(rows.get('instance-a/SYNTHETIC1622').status, 'PROVENANCE_RESERVED');
    assert.deepEqual(rows.get('instance-a/SYNTHETIC1622').key, {});
    assert.equal(rejected, true);
  }
});

test('provider ID mismatch is rejected and tenant identities remain separate', async () => {
  const { repo, rows, data } = fixture();
  await assert.rejects(sendWithApiProvenance(repo, 'instance-a', JID, 'ID', async () => ({ key: { id: 'OTHER' } })), /provider_id_mismatch/);
  await persistOutgoingEcho(repo, data('ID', 'instance-b'), 'notify', true, NOW);
  assert.equal(rows.get('instance-a/ID').outboundOrigin, 'api');
  assert.equal(rows.get('instance-b/ID').outboundOrigin, 'device');
});

test('deleting authority revokes instance coverage in the same transaction before any row disappears', async () => {
  const calls: string[] = [];
  const repository = { async $transaction(work: (tx: any) => Promise<any>) {
    calls.push('begin');
    const result = await work({
      instance: { async updateMany(args: any) {
        assert.deepEqual(args, { where: { id: 'instance-a' }, data: { outboundProvenanceSince: null } });
        calls.push('revoke');
      } },
      message: { async deleteMany(args: any) {
        assert.deepEqual(args.where, { id: 'row-a', instanceId: 'instance-a' });
        calls.push('delete');
        return { count: 1 };
      } },
    });
    calls.push('commit');
    return result;
  } };
  assert.deepEqual(await deleteMessagesAndRevokeCoverage(repository, 'instance-a', { id: 'row-a', instanceId: 'wrong' }), { count: 1 });
  assert.deepEqual(calls, ['begin', 'revoke', 'delete', 'commit']);
});

test('the real Baileys fetchMessages override publishes exact Message/Instance proof', async () => {
  const service = readFileSync('src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts', 'utf8');
  const method = service.slice(service.indexOf('  public async fetchMessages('), service.lastIndexOf('\n}'));
  const compiled = ts.transpileModule(`class Harness { ${method} }; module.exports = Harness;`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const context = { module: { exports: null as any }, MESSAGE_PROVENANCE_SELECT, VISIBLE_MESSAGE_WHERE, remoteJidQueryFilters };
  runInNewContext(compiled, context);
  const handler = new context.module.exports();
  let selected: any;
  handler.instanceId = 'instance-a';
  handler.prismaRepository = { message: {
    async count() { return 1; },
    async findMany(query: any) {
      assert.equal(query.where.instanceId, 'instance-a');
      assert.equal(query.take, 2);
      assert.equal(query.where.OR[1].status.not, 'PROVENANCE_RESERVED');
      selected = query.select;
      const row = { key: { id: 'ID', fromMe: true }, outboundOrigin: 'api', providerMessageId: 'ID',
        outboundRemoteJid: JID, Instance: { id: 'instance-a', name: 'synthetic-instance' } };
      return [Object.fromEntries(Object.keys(query.select).map((key) => [key, row[key]]))];
    },
  } };
  const result = await handler.fetchMessages({ where: { key: { id: 'ID', fromMe: true } }, offset: 2, page: 1 });
  assert.equal(selected.providerMessageId, true);
  assert.equal(selected.outboundOrigin, true);
  assert.equal(selected.outboundRemoteJid, true);
  assert.equal(selected.outboundProvenanceEpoch, true);
  assert.equal(selected.Instance.select.outboundProvenanceSince, true);
  assert.equal(result.messages.records[0].outboundOrigin, 'api');
});

test('a reservation alone is not an outbound receipt; real return/echo materializes it', async () => {
  const { repo, rows, data } = fixture();
  await sendWithApiProvenance(repo, 'instance-a', JID, 'SYNTHETIC1622', async () => {
    const intent = rows.get('instance-a/SYNTHETIC1622');
    assert.deepEqual(intent.key, {});
    assert.equal(intent.status, 'PROVENANCE_RESERVED');
    return { key: data().key };
  });
  const actual = await persistOutgoingEcho(repo, data(), 'append', true, NOW);
  assert.equal(actual.outboundOrigin, 'api');
  assert.equal(actual.status, 'PENDING');
  assert.equal(actual.key.fromMe, true);
});

test('recipient authority is immutable when a replay changes the provider key', async () => {
  const { repo, rows, data } = fixture();
  await persistOutgoingEcho(repo, data(), 'notify', true, NOW);
  const replay = data();
  replay.key.remoteJid = '999999999@s.whatsapp.net';
  await assert.rejects(persistCanonicalMessage(repo, replay), { name: 'MessageRecipientConflictError' });
  assert.equal(rows.get('instance-a/SYNTHETIC1622').outboundRemoteJid, JID);
  assert.equal(rows.get('instance-a/SYNTHETIC1622').key.remoteJid, JID);
});

test('only a trusted mapping can authorize PN/LID materialization in either direction', async () => {
  const lid = '987654321@lid';
  for (const [anchor, primary] of [[JID, lid], [lid, JID]]) {
    const { repo, rows, data } = fixture();
    await assert.rejects(sendWithApiProvenance(repo, 'instance-a', anchor, 'SYNTHETIC1622', async () => { throw new Error('uncertain'); }), /uncertain/);
    const actual: any = data();
    actual.key.remoteJid = primary;
    actual.key.remoteJidAlt = anchor;
    await assert.rejects(persistCanonicalMessage(repo, actual), { name: 'MessageRecipientConflictError' });
    assert.equal(rows.get('instance-a/SYNTHETIC1622').status, 'PROVENANCE_RESERVED');
    const accepted = await persistCanonicalMessage(repo, actual, undefined, async (jid) => jid === lid ? JID : undefined);
    assert.equal(accepted.outboundOrigin, 'api');
    assert.equal(accepted.outboundRemoteJid, anchor);
    assert.equal(accepted.key.remoteJid, primary);
    assert.equal(accepted.status, 'PENDING');
  }
});

test('history remains bulk for incoming rows and bounded for own rows; existing proof and reservations survive', async () => {
  const { repo: base, rows, data } = fixture();
  const calls = { bulk: 0, read: 0, upsert: 0, guard: 0, readOne: 0 };
  const repo = { ...base, message: {
    ...base.message,
    async createMany({ data: records, skipDuplicates }: any) {
      assert.equal(skipDuplicates, true);
      calls.bulk++;
      for (const record of records) {
        const key = `${record.instanceId}/${record.providerMessageId || `ordinary-${record.key.id}`}`;
        if (!rows.has(key)) rows.set(key, { id: key, ...structuredClone(record) });
      }
    },
    async findMany(query: any) {
      calls.read++;
      assert.ok(query.where.OR.length <= 100);
      return [...rows.values()].filter((row) => row.status === query.where.status
        && query.where.OR.some((identity: any) => identity.instanceId === row.instanceId && identity.providerMessageId === row.providerMessageId));
    },
    async upsert(args: any) { calls.upsert++; return base.message.upsert(args); },
    async updateMany(args: any) { calls.guard++; return base.message.updateMany(args); },
    async findUniqueOrThrow(args: any) { calls.readOne++; return base.message.findUniqueOrThrow(args); },
  } };
  const ordinary = Array.from({ length: 500 }, (_, i) => ({ ...data(`IN-${i}`), key: { ...data(`IN-${i}`).key, fromMe: false } }));
  await persistHistoryBatch(repo, ordinary);
  assert.deepEqual(calls, { bulk: 1, read: 0, upsert: 0, guard: 0, readOne: 0 });
  await assert.rejects(sendWithApiProvenance(repo, 'instance-a', JID, 'API', async () => { throw new Error('uncertain'); }), /uncertain/);
  await persistOutgoingEcho(repo, data('DEVICE'), 'notify', true, NOW);
  calls.bulk = calls.read = calls.upsert = calls.guard = calls.readOne = 0;
  await persistHistoryBatch(repo, [data('API'), data('DEVICE'), ...Array.from({ length: 101 }, (_, i) => data(`HISTORY-${i}`))]);
  assert.deepEqual(calls, { bulk: 2, read: 2, upsert: 1, guard: 1, readOne: 1 });
  assert.equal(rows.get('instance-a/API').outboundOrigin, 'api');
  assert.equal(rows.get('instance-a/API').status, 'PENDING');
  assert.equal(rows.get('instance-a/DEVICE').outboundOrigin, 'device');
  assert.equal(rows.get('instance-a/HISTORY-0').outboundOrigin, null);
});

test('all content emitters use the authority; remaining raw emits are edit/delete protocols', () => {
  const service = readFileSync('src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts', 'utf8');
  const contentStart = service.indexOf('private async sendMessageContent(');
  const contentEnd = service.indexOf('private async sendMessageWithTyping', contentStart);
  const withoutContent = service.slice(0, contentStart) + service.slice(contentEnd);
  const rawEmits = withoutContent.match(/this\.client\.sendMessage\([^;]+;/g) || [];
  assert.equal(rawEmits.length, 2);
  assert.ok(rawEmits.some((v) => v.includes('{ delete: del }')));
  assert.ok(rawEmits.some((v) => v.includes('edit: data.key')));
  assert.match(service, /this\.sendMessage\(\s*call\.from,\s*\{ conversation: settings\.msgCall \}/);
  assert.match(service, /sendWithApiProvenance\(this\.prismaRepository/);
  assert.ok(service.indexOf('await persistOutgoingEcho(') < service.indexOf('const claim = await this.inboundInbox.claim('));
  const inbox = readFileSync('src/api/integrations/channel/whatsapp/inboundInbox.ts', 'utf8');
  assert.equal((inbox.match(/persistCanonicalMessage\(\s*tx,\s*input\.messageData,\s*undefined,\s*this\.resolveProvenancePeer,?\s*\)/g) || []).length, 2);
  assert.doesNotMatch(inbox, /tx\.message\.create\(/);
  assert.doesNotMatch(service, /prismaRepository\.message\.create(?:Many)?\(/);
  for (const path of [
    'src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts',
    'src/api/services/monitor.service.ts',
    'src/api/integrations/chatbot/chatwoot/services/chatwoot.service.ts',
  ]) {
    assert.doesNotMatch(readFileSync(path, 'utf8'), /prismaRepository\.message\.delete(?:Many)?\(/);
  }
});
