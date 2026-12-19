SELECT w.name,d.work,d.stream,d.version,v.name dependency
FROM dependencies d JOIN work w ON w.id=d.work JOIN decisions v ON v.id=d.version
ORDER BY w.rowid,d.stream;
