ALTER TABLE "agent_sessions"
  ADD COLUMN "continuity" VARCHAR(10) NOT NULL DEFAULT 'observe',
  ADD COLUMN "exit_ip" VARCHAR(45),
  ADD COLUMN "exit_change_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "exit_changed_at" TIMESTAMPTZ,
  ADD COLUMN "exit_checked_at" TIMESTAMPTZ,
  ADD COLUMN "exit_probe_error" VARCHAR(50),
  ADD COLUMN "exit_continuity_lost" BOOLEAN NOT NULL DEFAULT false;
