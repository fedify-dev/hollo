CREATE TABLE "mcp_post_observations" (
	"iri" text PRIMARY KEY,
	"suppressed" boolean NOT NULL,
	"started_at" timestamp with time zone NOT NULL
);
