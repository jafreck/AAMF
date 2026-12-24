SELECT q.upstream,r.base,r.certificate
FROM api_requests q
JOIN api_reservations r ON r.request=q.id
JOIN work w ON w.generation=q.generation
WHERE w.id=? AND q.requester=?
  AND q.plan_revision=coalesce(
    (SELECT max(f.plan_revision) FROM unit_forks f WHERE f.generation=w.generation AND f.unit=q.requester), 1
  );
