DROP INDEX IF EXISTS "coverage_targets_project_id_idx";--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "api_tokens_project_id_idx" ON "api_tokens" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "gap_suggestions_target_id_idx" ON "gap_suggestions" USING btree ("target_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "gap_suggestions_project_created_idx" ON "gap_suggestions" USING btree ("project_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issues_run_rule_scenario_idx" ON "issues" USING btree ("run_id","rule","scenario_name");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runs_created_at_idx" ON "runs" USING btree ("created_at" DESC NULLS LAST);
