-- Backtest sandbox: saved chart state
-- Stores the chart a session was traded on (display timeframe, indicator
-- studies and drawings such as trend lines and fib retracements) so Review
-- shows the same picture. Validated and size-capped in backtestService.
-- NULL for sessions saved before this existed.

ALTER TABLE backtest_sessions ADD COLUMN IF NOT EXISTS chart_state JSONB;

COMMENT ON COLUMN backtest_sessions.chart_state IS 'Chart layout the session was traded on: { version, timeframe, studies[], drawings[] }. Validated server-side, capped at 64KB.';
