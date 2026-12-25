SELECT i.id,a.attempt,t.session,a.role,i.model,i.started,i.ended,i.error IS NOT NULL hasError,
  i.input,i.output,i.cacheRead,i.cacheWrite,i.cost,i.assignment,
  json_extract(i.usage,'$.coverage') coverage,json_extract(i.usage,'$.costSource') costSource,
  json_extract(i.usage,'$.observedModel') observedModel,json_extract(i.usage,'$.byModel') byModel,
  json_extract(i.usage,'$.simulated') simulated
FROM invocations i JOIN assignments a ON a.id=i.assignment JOIN attempts t ON t.id=a.attempt
ORDER BY i.rowid;
