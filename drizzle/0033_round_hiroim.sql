CREATE TABLE "whatsapp_outbound_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"provider_kind" text NOT NULL,
	"evolution_credential_id" text,
	"evolution_generation_id" text,
	"evolution_instance_id" text,
	"client_idempotency_key" text,
	"origin" text NOT NULL,
	"operation_kind" text NOT NULL,
	"payload_hash" text NOT NULL,
	"media_asset_id" text,
	"message_id" text,
	"wa_message_id" text,
	"dispatch_id" text,
	"status" text DEFAULT 'pending_send' NOT NULL,
	"error_code" text,
	"error_message" text,
	"http_status" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"resolved_at" timestamp,
	CONSTRAINT "woa_resolved_at_ck" CHECK (("whatsapp_outbound_attempts"."status" IN ('persisted', 'failed_definitive', 'reconciled_by_webhook') AND "whatsapp_outbound_attempts"."resolved_at" IS NOT NULL) OR ("whatsapp_outbound_attempts"."status" IN ('pending_send', 'sending', 'accepted', 'uncertain') AND "whatsapp_outbound_attempts"."resolved_at" IS NULL)),
	CONSTRAINT "woa_wa_message_ck" CHECK ("whatsapp_outbound_attempts"."status" NOT IN ('accepted', 'persisted', 'reconciled_by_webhook') OR "whatsapp_outbound_attempts"."wa_message_id" IS NOT NULL),
	CONSTRAINT "woa_evo_gen_ck" CHECK ("whatsapp_outbound_attempts"."provider_kind" <> 'evolution' OR "whatsapp_outbound_attempts"."evolution_generation_id" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "whatsapp_outbound_attempts" ADD CONSTRAINT "whatsapp_outbound_attempts_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_outbound_attempts" ADD CONSTRAINT "whatsapp_outbound_attempts_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_outbound_attempts" ADD CONSTRAINT "whatsapp_outbound_attempts_evolution_credential_id_evolution_credentials_id_fk" FOREIGN KEY ("evolution_credential_id") REFERENCES "public"."evolution_credentials"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_outbound_attempts" ADD CONSTRAINT "whatsapp_outbound_attempts_media_asset_id_media_asset_id_fk" FOREIGN KEY ("media_asset_id") REFERENCES "public"."media_asset"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_outbound_attempts" ADD CONSTRAINT "whatsapp_outbound_attempts_message_id_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."message"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "woa_org_conv_idemp_uq" ON "whatsapp_outbound_attempts" USING btree ("organization_id","conversation_id","client_idempotency_key") WHERE "whatsapp_outbound_attempts"."client_idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "woa_org_wa_message_uq" ON "whatsapp_outbound_attempts" USING btree ("organization_id","wa_message_id") WHERE "whatsapp_outbound_attempts"."wa_message_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "woa_org_conv_status_idx" ON "whatsapp_outbound_attempts" USING btree ("organization_id","conversation_id","status","created_at");--> statement-breakpoint
CREATE INDEX "woa_org_gen_wa_idx" ON "whatsapp_outbound_attempts" USING btree ("organization_id","evolution_generation_id","wa_message_id");--> statement-breakpoint
CREATE INDEX "woa_org_msg_idx" ON "whatsapp_outbound_attempts" USING btree ("organization_id","message_id");