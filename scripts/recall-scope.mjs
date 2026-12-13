// Require positive provenance and reject conflicting fields on older daemon responses.
export function inScope(item, target, taskId) {
  if (!item || typeof item !== "object") return false;
  let domain = item.domain;
  for (const path of [item.id, item.uri, item.path]) {
    if (path == null) continue;
    if (typeof path !== "string") return false;
    const project = path.match(/(?:^|\/)domains\/([^/]+)/)?.[1];
    if (project && (!target || target === "global" || target !== project)) return false;
    const origin = path.match(/^cortex:\/\/([^/]+)/)?.[1];
    const global = /^(?:\/|\.\/)?global\//.test(path);
    for (const value of [project, origin, global ? "global" : undefined]) {
      if (value === undefined) continue;
      if (domain != null && value !== domain) return false;
      domain = value;
    }
  }
  if (item.task_id != null && (domain === "global" || item.task_id !== taskId)) return false;
  return domain === "global" || (!!target && domain === target);
}
