SELECT a.result
FROM assignments a
JOIN attempts t ON t.id=a.attempt
WHERE t.work=? AND t.id<? AND a.role=? AND a.result IS NOT NULL AND t.outcome NOT IN ('error','interrupted')
ORDER BY t.id DESC, a.id DESC LIMIT 1;
