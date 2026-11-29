// Isolated QA and build wrappers start children with an allowlisted
// environment, so the workflow-level NODE_OPTIONS heap limit never reached
// their `next build --webpack` / type-check workers. On the smaller private
// GitHub runners the default V8 heap (about a quarter of RAM) then runs out.
//
// Only the heap size is forwarded. Every other NODE_OPTIONS flag (for example
// `--require` or `--import`, which would load host code into the child) is
// dropped, so the children stay isolated from the host process.
//
// Callers pass the host value explicitly (no default parameter): an explicit
// `undefined` must mean "no NODE_OPTIONS", never "read this process's env".
const heapFlag = /^--max[-_]old[-_]space[-_]size=(\d{3,6})$/u;

export function heapOnlyNodeOptions(value) {
  if (typeof value !== "string") return undefined;
  let size;
  for (const token of value.trim().split(/\s+/u)) {
    const match = heapFlag.exec(token);
    if (match) size = Number(match[1]);
  }
  return size ? `--max-old-space-size=${size}` : undefined;
}

export function withHeapOnlyNodeOptions(environment, hostNodeOptions) {
  const nodeOptions = heapOnlyNodeOptions(hostNodeOptions);
  return nodeOptions ? { ...environment, NODE_OPTIONS: nodeOptions } : environment;
}
