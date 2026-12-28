export type Checkpoint = (label: string) => Promise<void>;
export type Workload = (checkpoint: Checkpoint) => Promise<void>;

export type Scenario = {
  id: string;
  target: string;
} & (
  | {
      mode: "module" | "server";
      stabilizeMs?: number;
      env?: Record<string, string>;
    }
  | { mode: "workload"; load: () => Promise<Workload> }
);

// Keep application modules out of the parent process and the child's
// pre-import sample. Load only the selected workload in the child.
export const scenarios: Scenario[] = [
  {
    id: "server-all",
    mode: "server",
    target: "../bin/server.ts",
    stabilizeMs: 2000,
    env: { NODE_TYPE: "all", PORT: "0" },
  },
  {
    id: "server-web",
    mode: "server",
    target: "../bin/server.ts",
    stabilizeMs: 2000,
    env: { NODE_TYPE: "web", PORT: "0" },
  },
  {
    id: "server-worker",
    mode: "server",
    target: "../bin/server.ts",
    stabilizeMs: 2000,
    env: { NODE_TYPE: "worker", PORT: "0" },
  },
  {
    id: "module-text",
    mode: "module",
    target: "../src/text.ts",
  },
  {
    id: "module-storage",
    mode: "module",
    target: "../src/storage.ts",
  },
  {
    id: "module-index",
    mode: "module",
    target: "../src/index.tsx",
    stabilizeMs: 1500,
  },
  {
    id: "module-previewcard",
    mode: "module",
    target: "../src/previewcard.ts",
  },
  {
    id: "module-api-media",
    mode: "module",
    target: "../src/api/v1/media.ts",
  },
  {
    id: "module-federation-post",
    mode: "module",
    target: "../src/federation/post.ts",
  },
  {
    id: "module-page-login",
    mode: "module",
    target: "../src/pages/login.tsx",
  },
  {
    id: "module-page-auth",
    mode: "module",
    target: "../src/pages/auth.tsx",
  },
  {
    id: "module-page-setup",
    mode: "module",
    target: "../src/pages/setup/index.tsx",
  },
  {
    id: "reply-pagination-hollo",
    mode: "workload",
    target: "iterateCollection",
    load: async () => (await import("./workloads/reply-pagination")).hollo,
  },
  {
    id: "reply-pagination-fedify",
    mode: "workload",
    target: "traverseCollection",
    load: async () => (await import("./workloads/reply-pagination")).fedify,
  },
];
