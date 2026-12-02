-- #1622. No backfill: legacy authorship is unknown. Coverage remains disabled.
ALTER TABLE "Instance" ADD COLUMN "outboundProvenanceSince" TIMESTAMP(3);
ALTER TABLE "Message" ADD COLUMN "providerMessageId" VARCHAR(255),
  ADD COLUMN "outboundOrigin" VARCHAR(20),
  ADD COLUMN "outboundRemoteJid" VARCHAR(255),
  ADD COLUMN "outboundProvenanceEpoch" TIMESTAMP(3);
CREATE UNIQUE INDEX "Message_instanceId_providerMessageId_key" ON "Message"("instanceId", "providerMessageId");
