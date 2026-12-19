SELECT r.id,r.upstream,r.reason,w.name origin,s.base,p.result
FROM api_requests r
LEFT JOIN attempts a ON a.id=r.origin
LEFT JOIN work w ON w.id=a.work
LEFT JOIN assignments p ON p.attempt=r.origin AND p.role='implementer'
LEFT JOIN api_reservations s ON s.request=r.id
WHERE r.generation=? AND r.requester=?
ORDER BY r.id;
