CREATE TABLE "evolution_credentials" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"instance_name" text NOT NULL,
	"instance_id" text,
	"phone_number" text,
	"profile_name" text,
	"owner_jid" text,
	"token_cipher" text NOT NULL,
	"token_iv" text NOT NULL,
	"token_tag" text NOT NULL,
	"webhook_secret_cipher" text NOT NULL,
	"webhook_secret_iv" text NOT NULL,
	"webhook_secret_tag" text NOT NULL,
	"status" text DEFAULT 'disconnected' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "evolution_credentials" ADD CONSTRAINT "evolution_credentials_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "evolution_credentials_org_uq" ON "evolution_credentials" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "evolution_credentials_instance_uq" ON "evolution_credentials" USING btree ("instance_name");