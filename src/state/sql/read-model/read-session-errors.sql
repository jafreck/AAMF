SELECT id,outcome,error,interruptedAt FROM sessions WHERE error IS NOT NULL OR outcome IN ('failed','blocked','interrupted') ORDER BY rowid;
