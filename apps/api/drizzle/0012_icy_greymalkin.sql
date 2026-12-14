DELETE FROM "admin_settings" WHERE "id" NOT IN (SELECT "id" FROM "admin_settings" ORDER BY "updated_at" DESC LIMIT 1);--> statement-breakpoint
DELETE FROM "api_tokens" a USING "api_tokens" b WHERE a."token_hash" = b."token_hash" AND a."ctid" < b."ctid";--> statement-breakpoint
DELETE FROM "coverage_targets" a USING "coverage_targets" b WHERE a."project_id" = b."project_id" AND a."verb" = b."verb" AND a."path" = b."path" AND a."ctid" < b."ctid";--> statement-breakpoint
DELETE FROM "ignores" a USING "ignores" b WHERE a."project_id" = b."project_id" AND a."fingerprint" = b."fingerprint" AND a."ctid" < b."ctid";--> statement-breakpoint
DELETE FROM "project_docs" a USING "project_docs" b WHERE a."project_id" = b."project_id" AND a."filename" = b."filename" AND a."ctid" < b."ctid";--> statement-breakpoint
ALTER TABLE "admin_settings" ADD COLUMN "singleton" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "api_tokens_token_hash_uidx" ON "api_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "coverage_targets_project_id_idx" ON "coverage_targets" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "gap_suggestions_project_target_idx" ON "gap_suggestions" USING btree ("project_id","target_id");--> statement-breakpoint
CREATE INDEX "issues_run_id_idx" ON "issues" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "run_endpoints_run_id_idx" ON "run_endpoints" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "runs_project_created_idx" ON "runs" USING btree ("project_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runs_project_branch_created_idx" ON "runs" USING btree ("project_id","branch","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "scenario_runs_run_id_idx" ON "scenario_runs" USING btree ("run_id");--> statement-breakpoint
ALTER TABLE "admin_settings" ADD CONSTRAINT "admin_settings_singleton_unique" UNIQUE("singleton");--> statement-breakpoint
ALTER TABLE "coverage_targets" ADD CONSTRAINT "coverage_targets_project_verb_path_uq" UNIQUE("project_id","verb","path");--> statement-breakpoint
ALTER TABLE "ignores" ADD CONSTRAINT "ignores_project_fingerprint_uq" UNIQUE("project_id","fingerprint");--> statement-breakpoint
ALTER TABLE "project_docs" ADD CONSTRAINT "project_docs_project_filename_uq" UNIQUE("project_id","filename");--> statement-breakpoint
ALTER TABLE "admin_settings" ADD CONSTRAINT "admin_settings_singleton_chk" CHECK ("admin_settings"."singleton" = 1);