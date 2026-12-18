// The routine's fire URL and token for Claude mentions (LC-144). Optional Worker secrets the owner
// sets by hand, so they are declared here rather than in the generated worker-configuration.d.ts.
interface Env {
  ROUTINE_FIRE_URL?: string;
  ROUTINE_FIRE_TOKEN?: string;
}
