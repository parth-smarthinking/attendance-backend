-- [P3] INT-03 HRMS sync run history.
CREATE TABLE "hrms_sync_runs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "source" VARCHAR(10) NOT NULL,
    "file_name" VARCHAR(255) NOT NULL,
    "status" VARCHAR(10) NOT NULL,
    "created" INTEGER NOT NULL DEFAULT 0,
    "updated" INTEGER NOT NULL DEFAULT 0,
    "deactivated" INTEGER NOT NULL DEFAULT 0,
    "reactivated" INTEGER NOT NULL DEFAULT 0,
    "error_count" INTEGER NOT NULL DEFAULT 0,
    "total_rows" INTEGER NOT NULL DEFAULT 0,
    "results" JSONB NOT NULL DEFAULT '[]',
    "error_message" TEXT,
    "actor_id" UUID,
    "api_client_id" UUID,
    "started_at" TIMESTAMPTZ(6) NOT NULL,
    "finished_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hrms_sync_runs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "hrms_sync_runs_started_at_idx" ON "hrms_sync_runs"("started_at" DESC);

CREATE TRIGGER hrms_sync_runs_set_updated_at BEFORE UPDATE ON hrms_sync_runs
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
