ALTER TABLE agent_sessions ADD COLUMN auto_renew BOOLEAN NOT NULL DEFAULT false,
 ADD COLUMN renewal_state TEXT, ADD COLUMN reminder_key TEXT;
CREATE TABLE session_renewals (
 id SERIAL PRIMARY KEY, agent_id INTEGER NOT NULL REFERENCES agent_apps(id),
 session_id INTEGER NOT NULL REFERENCES agent_sessions(id),
 period_end TIMESTAMPTZ NOT NULL, state TEXT NOT NULL,
 receipt TEXT, amount_usd DECIMAL(12,2) NOT NULL, fee_cny DECIMAL(12,2) NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX session_renewals_once ON session_renewals(session_id,period_end) WHERE state <> 'failed';
CREATE INDEX session_renewals_budget ON session_renewals(agent_id,created_at);
CREATE INDEX session_renewals_queue ON session_renewals(state);
