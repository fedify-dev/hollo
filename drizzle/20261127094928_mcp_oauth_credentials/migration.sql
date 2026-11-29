CREATE TABLE "mcp_oauth_clients" (
	"id" uuid PRIMARY KEY,
	"name" varchar(128) NOT NULL,
	"redirect_uris" text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_oauth_grants" (
	"hash" text PRIMARY KEY,
	"client_id" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"resource" text NOT NULL,
	"challenge" text NOT NULL,
	"account_owner_id" uuid NOT NULL,
	"scopes" "mcp_scope"[] NOT NULL,
	"expires" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_oauth_tokens" (
	"hash" text PRIMARY KEY,
	"client_id" text NOT NULL,
	"resource" text NOT NULL,
	"account_owner_id" uuid NOT NULL,
	"scopes" "mcp_scope"[] NOT NULL,
	"expires" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "mcp_oauth_grants_account_owner_id_index" ON "mcp_oauth_grants" ("account_owner_id");--> statement-breakpoint
CREATE INDEX "mcp_oauth_grants_expires_index" ON "mcp_oauth_grants" ("expires");--> statement-breakpoint
CREATE INDEX "mcp_oauth_tokens_account_owner_id_index" ON "mcp_oauth_tokens" ("account_owner_id");--> statement-breakpoint
CREATE INDEX "mcp_oauth_tokens_expires_index" ON "mcp_oauth_tokens" ("expires");--> statement-breakpoint
ALTER TABLE "mcp_oauth_grants" ADD CONSTRAINT "mcp_oauth_grants_account_owner_id_account_owners_id_fkey" FOREIGN KEY ("account_owner_id") REFERENCES "account_owners"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mcp_oauth_tokens" ADD CONSTRAINT "mcp_oauth_tokens_account_owner_id_account_owners_id_fkey" FOREIGN KEY ("account_owner_id") REFERENCES "account_owners"("id") ON DELETE CASCADE;