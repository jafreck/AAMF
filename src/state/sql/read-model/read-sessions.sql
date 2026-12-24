SELECT id,started,ended,outcome,interruptedAt,error IS NOT NULL hasError FROM sessions ORDER BY started,rowid;
