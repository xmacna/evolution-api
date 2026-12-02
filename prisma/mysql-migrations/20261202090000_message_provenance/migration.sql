-- #1622. No backfill: legacy authorship is unknown. Coverage remains disabled.
ALTER TABLE `Instance` ADD COLUMN `outboundProvenanceSince` DATETIME(3) NULL;
-- Opaque provider IDs must not inherit the database's case-insensitive collation.
ALTER TABLE `Message` ADD COLUMN `providerMessageId` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  ADD COLUMN `outboundOrigin` VARCHAR(20) NULL,
  ADD COLUMN `outboundRemoteJid` VARCHAR(255) NULL,
  ADD COLUMN `outboundProvenanceEpoch` DATETIME(3) NULL;
CREATE UNIQUE INDEX `Message_instanceId_providerMessageId_key` ON `Message`(`instanceId`, `providerMessageId`);
