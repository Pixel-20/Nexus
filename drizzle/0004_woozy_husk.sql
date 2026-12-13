CREATE TABLE "ai_rate_windows" (
	"model" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "ai_rate_windows_model_window_start_pk" PRIMARY KEY("model","window_start")
);
