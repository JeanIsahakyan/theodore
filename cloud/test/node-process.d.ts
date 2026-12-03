// The slice of node:process the deploy-config test uses (no @types/node).
declare module 'node:process' {
  export function cwd(): string;
}
