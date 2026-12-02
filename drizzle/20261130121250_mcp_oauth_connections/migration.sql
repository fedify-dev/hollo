CREATE TABLE "mcp_oauth_connections" (
	"id" uuid PRIMARY KEY,
	"account_owner_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	"client_name" text NOT NULL,
	"resource" text NOT NULL,
	"scopes" "mcp_scope"[] NOT NULL,
	"approved" timestamp with time zone NOT NULL,
	"idle_days" integer NOT NULL,
	"expires" timestamp with time zone NOT NULL,
	"absolute_expires" timestamp with time zone NOT NULL,
	CONSTRAINT "mcp_oauth_connection_idle_days" CHECK ("idle_days" > 0),
	CONSTRAINT "mcp_oauth_connection_deadlines" CHECK ("approved" < "expires" AND "expires" <= "absolute_expires")
);
--> statement-breakpoint
CREATE TABLE "mcp_oauth_refresh_tokens" (
	"hash" text PRIMARY KEY,
	"connection_id" uuid NOT NULL,
	"consumed" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "mcp_oauth_grants" ADD COLUMN "connection_policy" jsonb;--> statement-breakpoint
ALTER TABLE "mcp_oauth_grants" ADD COLUMN "approved" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mcp_oauth_tokens" ADD COLUMN "connection_id" uuid;--> statement-breakpoint
CREATE INDEX "mcp_oauth_connections_account_owner_id_index" ON "mcp_oauth_connections" ("account_owner_id");--> statement-breakpoint
CREATE INDEX "mcp_oauth_connections_expires_index" ON "mcp_oauth_connections" ("expires");--> statement-breakpoint
CREATE INDEX "mcp_oauth_refresh_tokens_connection_id_index" ON "mcp_oauth_refresh_tokens" ("connection_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_oauth_refresh_tokens_current_idx" ON "mcp_oauth_refresh_tokens" ("connection_id") WHERE "consumed" IS NULL;--> statement-breakpoint
CREATE INDEX "mcp_oauth_tokens_connection_id_index" ON "mcp_oauth_tokens" ("connection_id");--> statement-breakpoint
ALTER TABLE "mcp_oauth_connections" ADD CONSTRAINT "mcp_oauth_connections_account_owner_id_account_owners_id_fkey" FOREIGN KEY ("account_owner_id") REFERENCES "account_owners"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mcp_oauth_refresh_tokens" ADD CONSTRAINT "mcp_oauth_refresh_tokens_7paw41JMQcWn_fkey" FOREIGN KEY ("connection_id") REFERENCES "mcp_oauth_connections"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mcp_oauth_tokens" ADD CONSTRAINT "mcp_oauth_tokens_connection_id_mcp_oauth_connections_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "mcp_oauth_connections"("id") ON DELETE CASCADE;