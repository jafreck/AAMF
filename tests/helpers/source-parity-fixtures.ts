export function extractSourceParityAssignments(prompt: string) {
  const section = prompt.split('### Assigned Obligation Records\n\n')[1]?.split(/\n###? /)[0];
  return [...(section?.matchAll(/^-\s+`(stage4-parity:[^`]+)` \(stage4-source-parity,[^\n]+\): ([^\n]+)\n([\s\S]*?)(?=^- `|(?![\s\S]))/gm) ?? [])]
    .map(([, id, path, context]) => ({
      id: id!, path: path!,
      sourceRef: context?.match(/Mapped upstream references: ([^,\n]+)/)?.[1]
        ?? context?.match(/^`(contract:[^`]+)`:/m)?.[1],
    }));
}
