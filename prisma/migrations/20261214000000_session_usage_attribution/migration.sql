ALTER TABLE "agent_sessions" ADD COLUMN "confirmed_provisioning_usd" DECIMAL(12, 2);
ALTER TABLE "agent_telemetry"
  ADD COLUMN "task_id" VARCHAR(100),
  ADD COLUMN "reported_bytes" BIGINT,
  ADD COLUMN "reported_cost_usd" DECIMAL(16, 6);
CREATE INDEX "agent_telemetry_session_id_task_id_idx" ON "agent_telemetry"("session_id", "task_id");
