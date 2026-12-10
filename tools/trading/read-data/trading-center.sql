-- tools/trading/read-data/trading-center.sql
--
-- The table the Trading Center reads (tool:show-my-trading-center), for a trading pursuit's `_for_who_runs_it` database:
-- each cycle a trading agent ran, kept by that agent as its own open object (equity, buying_power, daily_pl_pct,
-- target_pct, positions, signals, hold_reason, momentum_threshold_pct, and any other figure its broker reports). Nothing
-- here names a figure: the screen reads what the cycle holds. Idempotent: it applies again without change.
CREATE TABLE IF NOT EXISTS trading_agent_cycles (
  agent text NOT NULL CHECK (agent <> ''),
  at timestamptz NOT NULL DEFAULT now(),
  cycle jsonb NOT NULL CHECK (jsonb_typeof(cycle) = 'object'),
  PRIMARY KEY (agent, at)
);
COMMENT ON TABLE trading_agent_cycles IS 'Each cycle a trading agent ran, as the agent kept it (its own open object). Read by tool:show-my-trading-center.';
