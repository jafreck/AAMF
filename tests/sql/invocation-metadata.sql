SELECT i.cacheRead,i.cacheWrite,i.prefix,i.metadata->>'sharedPrefix' shared,
  i.metadata->>'retry' retry,a.role,a.input->>'attempt' attempt,i.metadata->>'backend' backend,
  i.metadata->>'job' job,i.model
FROM invocations i
JOIN assignments a ON i.assignment=a.id;
