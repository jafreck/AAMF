SELECT r.id,r.upstream,r.reason,w.name origin,s.base,p.result,
  c.primary_request coalesced_primary,pr.requester coalesced_requester
FROM api_requests r
LEFT JOIN attempts a ON a.id=r.origin
LEFT JOIN work w ON w.id=a.work
LEFT JOIN assignments p ON p.attempt=r.origin AND p.role='implementer'
LEFT JOIN api_reservations s ON s.request=r.id
LEFT JOIN api_coalesced c ON c.request=r.id
LEFT JOIN api_requests pr ON pr.id=c.primary_request
WHERE r.generation=? AND r.requester=? AND r.plan_revision=?
ORDER BY r.id;
