ALTER TABLE "admin_settings" ALTER COLUMN "mfa_enabled" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "admin_settings" ALTER COLUMN "mfa_enabled" SET DATA TYPE boolean USING (COALESCE("mfa_enabled", 'false') = 'true');--> statement-breakpoint
ALTER TABLE "admin_settings" ALTER COLUMN "mfa_enabled" SET DEFAULT false;--> statement-breakpoint
ALTER TABLE "admin_settings" ALTER COLUMN "mfa_enabled" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "admin_settings" ADD COLUMN IF NOT EXISTS "last_totp_step" bigint;