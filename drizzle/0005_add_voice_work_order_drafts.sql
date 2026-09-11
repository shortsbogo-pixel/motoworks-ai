ALTER TABLE `service_orders` ADD `source_voice_draft_id` text;
--> statement-breakpoint
ALTER TABLE `service_orders` ADD `source_voice_draft_version` integer;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `idx_service_orders_voice_draft`
ON `service_orders` (`source_voice_draft_id`);
--> statement-breakpoint
CREATE TABLE `voice_work_order_drafts` (
  `id` text PRIMARY KEY NOT NULL,
  `organization_id` text NOT NULL,
  `shop_id` text NOT NULL,
  `vehicle_id` text NOT NULL,
  `customer_id` text,
  `created_by` text NOT NULL,
  `status` text DEFAULT 'review' NOT NULL
    CHECK (`status` IN ('review', 'consumed', 'expired', 'discarded')),
  `draft_version` integer DEFAULT 1 NOT NULL CHECK (`draft_version` >= 1),
  `schema_version` text NOT NULL,
  `draft_json` text NOT NULL,
  `uncertain_fields_json` text NOT NULL,
  `masked_transcript` text,
  `stt_provider` text NOT NULL,
  `stt_model` text NOT NULL,
  `extractor_provider` text NOT NULL,
  `extractor_model` text NOT NULL,
  `prompt_version` text NOT NULL,
  `audio_sha256` text NOT NULL,
  `expires_at` integer NOT NULL,
  `consumed_at` integer,
  `consumed_order_id` text,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  FOREIGN KEY (`organization_id`) REFERENCES `organizations` (`id`),
  FOREIGN KEY (`shop_id`) REFERENCES `shops` (`id`),
  FOREIGN KEY (`vehicle_id`) REFERENCES `vehicles` (`id`),
  FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`),
  FOREIGN KEY (`created_by`) REFERENCES `users` (`id`),
  FOREIGN KEY (`consumed_order_id`) REFERENCES `service_orders` (`id`)
);
--> statement-breakpoint
CREATE INDEX `idx_voice_drafts_owner_status`
ON `voice_work_order_drafts`
(`organization_id`, `shop_id`, `created_by`, `status`, `expires_at`);
--> statement-breakpoint
CREATE INDEX `idx_voice_drafts_vehicle`
ON `voice_work_order_drafts`
(`organization_id`, `shop_id`, `vehicle_id`, `created_at`);
