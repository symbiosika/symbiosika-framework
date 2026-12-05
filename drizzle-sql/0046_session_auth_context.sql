ALTER TABLE "base_sessions" ADD COLUMN "auth_method" text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE "base_sessions" ADD COLUMN "authenticated_at" timestamp;--> statement-breakpoint
ALTER TABLE "base_sessions" ADD COLUMN "passkey_verified_at" timestamp;