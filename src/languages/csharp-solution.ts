export function renderCSharpSolution(projects: readonly { id: string; name: string; path: string }[]): string {
  const entries = projects.map(({ id, name, path }) => ({ name, path, guid: `{${pseudoGuid(id)}}` }));
  const configurations = ['Debug|Any CPU', 'Release|Any CPU'];
  const slnProjects = entries.map(({ name, path, guid }) =>
    `Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "${name}", "${path}", "${guid}"\nEndProject`).join('\n');
  const slnConfigs = configurations.map(config => `\t\t${config} = ${config}`).join('\n');
  const projectConfigs = entries.flatMap(({ guid }) => configurations.flatMap(config => [
    `\t\t${guid}.${config}.ActiveCfg = ${config}`,
    `\t\t${guid}.${config}.Build.0 = ${config}`,
  ])).join('\n');

  return `Microsoft Visual Studio Solution File, Format Version 12.00
${slnProjects}
Global
\tGlobalSection(SolutionConfigurationPlatforms) = preSolution
${slnConfigs}
\tEndGlobalSection
\tGlobalSection(ProjectConfigurationPlatforms) = postSolution
${projectConfigs}
\tEndGlobalSection
EndGlobal
`;
}

/** Preserve deterministic project IDs across repeated scaffolds. */
function pseudoGuid(input: string): string {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = ((hash << 5) - hash + input.charCodeAt(i)) | 0;
  }
  const hex = Math.abs(hash).toString(16).padStart(8, '0');
  return `${hex.slice(0, 8)}-0000-0000-0000-${hex.padEnd(12, '0').slice(0, 12)}`.toUpperCase();
}
