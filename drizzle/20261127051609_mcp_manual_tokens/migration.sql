CREATE TYPE "mcp_scope" AS ENUM('mcp:read', 'mcp:bookmarks', 'mcp:timelines');--> statement-breakpoint
CREATE TABLE "mcp_manual_tokens" (
	"id" uuid PRIMARY KEY,
	"hash" text NOT NULL UNIQUE,
	"name" varchar(128) NOT NULL,
	"account_owner_id" uuid NOT NULL,
	"scopes" "mcp_scope"[] NOT NULL,
	"created" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"expires" timestamp with time zone NOT NULL,
	"revoked" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "mcp_manual_tokens_account_owner_id_created_id_index" ON "mcp_manual_tokens" ("account_owner_id","created","id");--> statement-breakpoint
ALTER TABLE "mcp_manual_tokens" ADD CONSTRAINT "mcp_manual_tokens_account_owner_id_account_owners_id_fkey" FOREIGN KEY ("account_owner_id") REFERENCES "account_owners"("id") ON DELETE CASCADE;