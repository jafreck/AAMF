import type { PlanPreview } from '../plan-preview.ts';

const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escape(value: string) {
  return value.replace(/[&<>"']/g, char => escapes[char]);
}

export function planPage(preview: PlanPreview) {
  const plan = preview.plan;
  const items = (values: readonly string[]) => values.map(value => `<li>${escape(value)}</li>`).join('');
  const units = plan.units.map(unit => `<section><h2>${escape(unit.id)}</h2><p>${escape(unit.contract)}</p>
    <p>Root: ${escape(unit.root)} · Mode: ${escape(unit.mode)}</p>
    <h3>Tasks</h3><ul>${unit.tasks.map(task => `<li><strong>${escape(task.id)}</strong> ${escape(task.description)}
      <p>Paths: ${escape(task.paths.join(', '))}</p></li>`).join('')}</ul></section>`).join('');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AAMF · Plan preview</title><body><h1>AAMF plan preview</h1><p>Unexecuted · ${escape(preview.path)}</p>
<p>${escape(plan.architecture)}</p><h2>Obligations</h2><ul>${plan.obligations.map(o => `<li><strong>${escape(o.id)}</strong> ${escape(o.description)}</li>`).join('')}</ul>
${units}<h2>Finalization</h2><h3>Tests</h3><ul>${items(plan.finalization.tests)}</ul><h3>Documentation</h3><ul>${items(plan.finalization.documentation)}</ul></body></html>`;
}
