/**
 * #1622: Message is the authority for locally emitted provider IDs. A reservation
 * commits before socket I/O, including when NEW_MESSAGE payload storage is off.
 * No provider-ID prefix, device heuristic, missing receipt or fromMe flag proves
 * a device reply. Device attribution additionally requires a durable cutover.
 */
export const DEVICE_REPLY_TYPES = new Set([
  'conversation',
  'extendedTextMessage',
  'imageMessage',
  'videoMessage',
  'audioMessage',
  'documentMessage',
  'stickerMessage',
  'contactMessage',
  'contactsArrayMessage',
  'locationMessage',
]);

export const MESSAGE_PROVENANCE_SELECT = {
  status: true,
  providerMessageId: true,
  outboundOrigin: true,
  outboundRemoteJid: true,
  outboundProvenanceEpoch: true,
  Instance: { select: { id: true, name: true, integration: true, outboundProvenanceSince: true } },
} as const;

/** An intent is not an accepted/sent message. Null legacy statuses remain visible. */
export const VISIBLE_MESSAGE_WHERE = {
  OR: [{ status: null }, { status: { not: 'PROVENANCE_RESERVED' } }],
};

type MessageData = Record<string, any>;
type Repository = {
  message: {
    create(args: any): Promise<any>;
    upsert(args: any): Promise<any>;
    updateMany(args: any): Promise<{ count: number }>;
    findUniqueOrThrow(args: any): Promise<any>;
  };
  instance?: { findUnique(args: any): Promise<any> };
};

export type ProvenancePeerResolver = (jid: string) => Promise<string | null | undefined>;

export class MessageRecipientConflictError extends Error {
  constructor() {
    super('message_provenance_recipient_conflict');
    this.name = 'MessageRecipientConflictError';
  }
}

function identity(data: MessageData) {
  const providerMessageId = data.key?.fromMe === true && typeof data.key?.id === 'string' ? data.key.id : null;
  if (!data.instanceId) throw new Error('message_provenance_instance_required');
  return providerMessageId;
}

/** Payload writes never overwrite an established origin, including null legacy origin. */
export async function persistCanonicalMessage(
  repository: Repository,
  data: MessageData,
  proof?: { origin: 'device'; epoch: Date },
  resolvePeer?: ProvenancePeerResolver,
) {
  const providerMessageId = identity(data);
  const payload = { ...data };
  delete payload.outboundOrigin;
  delete payload.outboundProvenanceEpoch;
  delete payload.providerMessageId;
  delete payload.outboundRemoteJid;
  if (!providerMessageId) return repository.message.create({ data: payload });
  const primary = payload.key?.remoteJid;
  if (typeof primary !== 'string' || !primary) throw new MessageRecipientConflictError();
  if (!payload.status) payload.status = 'PENDING';
  const messageIdentity = { instanceId: data.instanceId, providerMessageId };
  const where = { instanceId_providerMessageId: messageIdentity };
  const canonical = await repository.message.upsert({
    where,
    create: {
      ...payload,
      providerMessageId,
      outboundRemoteJid: payload.key?.remoteJid ?? null,
      outboundOrigin: proof?.origin ?? null,
      outboundProvenanceEpoch: proof?.epoch ?? null,
    },
    // A conflicting peer must never publish an existing intent as a receipt.
    update: {},
  });
  const peers = [primary];
  const anchor = canonical.outboundRemoteJid;
  if (resolvePeer && typeof anchor === 'string' && anchor !== primary) {
    try {
      // Only a trusted backend mapping may establish PN/LID equivalence. A
      // mutable key.remoteJidAlt is never proof of recipient identity.
      if ((await resolvePeer(primary)) === anchor || (await resolvePeer(anchor)) === primary) peers.push(anchor);
    } catch {
      // No mapping proof: the SQL guard below must reject the materialization.
    }
  }
  const updated = await repository.message.updateMany({
    where: { ...messageIdentity, outboundRemoteJid: { in: peers } },
    data: payload,
  });
  if (updated.count !== 1) throw new MessageRecipientConflictError();
  const result = await repository.message.findUniqueOrThrow({ where });
  if (!peers.includes(result.outboundRemoteJid)) throw new MessageRecipientConflictError();
  return result;
}

/** Keep the common incoming history path bulk, without losing API preimages. */
export async function persistHistoryBatch(
  repository: Repository & {
    message: {
      createMany(args: any): Promise<any>;
      findMany(args: any): Promise<any[]>;
    };
  },
  messages: MessageData[],
  resolvePeer?: ProvenancePeerResolver,
) {
  const ordinary = messages.filter((message) => !identity(message));
  if (ordinary.length) await repository.message.createMany({ data: ordinary, skipDuplicates: true });
  const own = messages.filter((message) => identity(message));
  const chunkSize = 100;
  for (let offset = 0; offset < own.length; offset += chunkSize) {
    const chunk = own.slice(offset, offset + chunkSize);
    // createMany skips an existing canonical identity, preserving its origin.
    const rows = chunk.map((message) => ({
      ...message,
      providerMessageId: identity(message),
      outboundOrigin: null,
      outboundProvenanceEpoch: null,
      outboundRemoteJid: message.key.remoteJid ?? null,
      status: message.status || 'PENDING',
    }));
    await repository.message.createMany({ data: rows, skipDuplicates: true });
    const reserved = await repository.message.findMany({
      where: {
        OR: chunk.map((message) => ({ instanceId: message.instanceId, providerMessageId: identity(message) })),
        status: 'PROVENANCE_RESERVED',
      },
      select: { instanceId: true, providerMessageId: true },
    });
    const reservations = new Set(
      reserved.map((message) => JSON.stringify([message.instanceId, message.providerMessageId])),
    );
    // Only outstanding API intents need an update. History never promotes unknown
    // to device; bounded chunks avoid N sequential reads/writes for ordinary rows.
    for (const message of chunk) {
      if (reservations.has(JSON.stringify([message.instanceId, identity(message)]))) {
        await persistCanonicalMessage(repository, message, undefined, resolvePeer);
      }
    }
  }
}

/** Failure to reserve prevents I/O; failure after I/O retains the API marker. */
export async function sendWithApiProvenance<T extends { key?: { id?: string | null } }>(
  repository: Repository,
  instanceId: string,
  remoteJid: string,
  providerMessageId: string,
  send: () => Promise<T>,
): Promise<T> {
  if (!instanceId || !remoteJid || !providerMessageId) throw new Error('message_provenance_identity_required');
  // create, not upsert: an unexpected provider-ID collision must fail before send.
  await repository.message.create({
    data: {
      instanceId,
      providerMessageId,
      outboundOrigin: 'api',
      outboundRemoteJid: remoteJid,
      // Intention only: ordinary outbound lookups must not mistake it for a receipt.
      key: {},
      status: 'PROVENANCE_RESERVED',
      message: {},
      messageType: 'unknown',
      source: 'unknown',
      messageTimestamp: Math.floor(Date.now() / 1000),
    },
  });
  const result = await send();
  if (result?.key?.id !== providerMessageId) throw new Error('message_provenance_provider_id_mismatch');
  return result;
}

/**
 * Epoch is null until a separately reviewed cutover has drained old emitters and
 * enabled complete coverage for this instance. History/append, protocols, stale,
 * future-dated and legacy messages remain unknown. Same-second boundary is unknown.
 */
export async function persistOutgoingEcho(
  repository: Repository,
  data: MessageData,
  upsertType: string,
  savePayload: boolean,
  nowMs = Date.now(),
  resolvePeer?: ProvenancePeerResolver,
) {
  if (!identity(data)) return null;
  const instance = await repository.instance!.findUnique({
    where: { id: data.instanceId },
    select: { outboundProvenanceSince: true },
  });
  const epoch = instance?.outboundProvenanceSince;
  const epochMs = epoch instanceof Date ? epoch.getTime() : Number.NaN;
  const timestampMs = Number(data.messageTimestamp) * 1000;
  const device =
    upsertType === 'notify' &&
    DEVICE_REPLY_TYPES.has(data.messageType) &&
    Number.isFinite(epochMs) &&
    epochMs <= nowMs &&
    Number.isFinite(timestampMs) &&
    timestampMs > epochMs &&
    timestampMs <= nowMs + 60_000;
  const payload = savePayload
    ? data
    : {
        instanceId: data.instanceId,
        key: data.key,
        source: data.source,
        messageTimestamp: data.messageTimestamp,
        messageType: data.messageType,
        status: data.status,
        message: {},
      };
  return persistCanonicalMessage(repository, payload, device ? { origin: 'device', epoch } : undefined, resolvePeer);
}

/** Losing authority rows revokes negative-evidence coverage atomically. */
export async function deleteMessagesAndRevokeCoverage(
  repository: { $transaction: (work: (tx: any) => Promise<any>) => Promise<any> },
  instanceId: string,
  where: Record<string, unknown>,
) {
  if (!instanceId) throw new Error('message_provenance_instance_required');
  return repository.$transaction(async (tx) => {
    await tx.instance.updateMany({ where: { id: instanceId }, data: { outboundProvenanceSince: null } });
    return tx.message.deleteMany({ where: { ...where, instanceId } });
  });
}
