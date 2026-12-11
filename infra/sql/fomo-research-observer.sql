-- Held role rollout. Apply as the owner after migrations; set a separate password out of band.
-- The observer has no trading, authorizer, signer, enrollment or configuration write grants.
\set ON_ERROR_STOP on
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='fomo_research_observer') THEN
    CREATE ROLE fomo_research_observer LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT CONNECTION LIMIT 3;
  END IF;
END $$;
GRANT CONNECT ON DATABASE :"dbname" TO fomo_research_observer;
GRANT USAGE ON SCHEMA public TO fomo_research_observer;
REVOKE CREATE ON SCHEMA public FROM fomo_research_observer;
REVOKE TEMPORARY ON DATABASE :"dbname" FROM fomo_research_observer;
GRANT SELECT ON research_run,research_enrollment,research_match,outcome_quote_request TO fomo_research_observer;
GRANT SELECT ON research_observation,research_quote_attempt,research_quote_response TO fomo_research_observer;
GRANT INSERT(run_id,mint,label,due_at,latest_at) ON research_observation TO fomo_research_observer;
GRANT INSERT(id,run_id,mint,label,step,request) ON research_quote_attempt TO fomo_research_observer;
GRANT INSERT(attempt_id,status,http_status,body,quote) ON research_quote_response TO fomo_research_observer;
GRANT UPDATE(state,next_attempt_at,evidence) ON research_observation TO fomo_research_observer;
GRANT EXECUTE ON FUNCTION reserve_outcome_quote(integer,integer) TO fomo_research_observer;
REVOKE UPDATE,DELETE,TRUNCATE ON research_quote_attempt,research_quote_response FROM fomo_research_observer;
REVOKE DELETE,TRUNCATE ON research_observation FROM fomo_research_observer;
