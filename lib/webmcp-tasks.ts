/**
 * WebMCP tool registration for the DevFlow task board (SG-1-PSS7M-0279).
 *
 * Uses the standard `document.modelContext.registerTool` entry point
 * (Chromium 149+ / Chrome 158 with `chrome://flags/#enable-webmcp-testing`).
 * Safely no-ops on browsers without `document.modelContext` and cleans up
 * registered tools via `AbortController` on unmount or channel change.
 */

export interface WebMcpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface WebMcpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface WebMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: WebMcpToolAnnotations;
  execute: (args: Record<string, unknown>) => Promise<WebMcpToolResult> | WebMcpToolResult;
}

function toToolResult(payload: Record<string, unknown>, isError = false): WebMcpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  };
}

export interface WebMcpRegisterOptions {
  signal?: AbortSignal;
}

export interface DocumentModelContext {
  registerTool: (
    tool: WebMcpToolDefinition,
    options?: WebMcpRegisterOptions,
  ) => Promise<void> | void;
}

interface DocumentWithModelContext extends Document {
  modelContext?: DocumentModelContext;
}

export interface TaskBoardWebMcpOptions {
  channelId: string;
  participantId: string;
  onMutated?: () => void;
  fetchImpl?: typeof fetch;
  doc?: Document;
}

export const TASK_BOARD_WEBMCP_TOOL_NAMES = [
  'devflow_list_tasks',
  'devflow_add_task',
  'devflow_delete_task',
] as const;

interface RawTaskSummary {
  id: string;
  code?: string;
  taskCode?: string;
  title: string;
  status: string;
  priority?: string;
  assigneeName?: string;
  assigneeId?: string;
  sprintId?: string;
  createdAt?: string;
}

function getModelContext(doc?: Document): DocumentModelContext | null {
  const target = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (!target) return null;
  const ctx = (target as DocumentWithModelContext).modelContext;
  if (!ctx || typeof ctx.registerTool !== 'function') return null;
  return ctx;
}

function summarizeTask(task: RawTaskSummary) {
  return {
    id: task.id,
    code: task.code || task.taskCode || null,
    title: task.title,
    status: task.status,
    priority: task.priority || 'normal',
    assignee: task.assigneeName || task.assigneeId || null,
    sprintId: task.sprintId || null,
  };
}

export function buildTaskBoardWebMcpTools(
  options: Pick<TaskBoardWebMcpOptions, 'channelId' | 'participantId' | 'onMutated' | 'fetchImpl'>,
): WebMcpToolDefinition[] {
  const { channelId, participantId, onMutated } = options;
  const doFetch = options.fetchImpl ?? fetch;

  const listTasksTool: WebMcpToolDefinition = {
    name: 'devflow_list_tasks',
    description:
      'List tasks on the current DevFlow channel task board (newest first), optionally filtered by status or owner.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['todo', 'in_progress', 'done', 'cancelled'],
          description: 'Optional task status filter.',
        },
        owner: {
          type: 'string',
          description: 'Optional case-insensitive substring match on task assignee name or ID.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum number of tasks to return (default 25).',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    execute: async (rawArgs = {}) => {
      const status = typeof rawArgs.status === 'string' ? rawArgs.status.trim() : '';
      const owner = typeof rawArgs.owner === 'string' ? rawArgs.owner.trim().toLowerCase() : '';
      const rawLimit = typeof rawArgs.limit === 'number' && Number.isFinite(rawArgs.limit)
        ? Math.floor(rawArgs.limit)
        : 25;
      const limit = Math.max(1, Math.min(100, rawLimit));

      const res = await doFetch(
        `/api/collab/tasks?channelId=${encodeURIComponent(channelId)}&includeHierarchy=true`,
      );
      if (!res.ok) {
        return toToolResult({ success: false, error: `Failed to list tasks (HTTP ${res.status})` }, true);
      }

      const data = await res.json();
      const allTasks: RawTaskSummary[] = Array.isArray(data?.tasks) ? data.tasks : [];
      const filtered = allTasks
        .filter((t) => {
          if (status && t.status !== status) return false;
          if (owner) {
            const hay = `${t.assigneeName || ''} ${t.assigneeId || ''}`.toLowerCase();
            if (!hay.includes(owner)) return false;
          }
          return true;
        })
        .sort((a, b) => {
          const ta = a.createdAt ? Date.parse(a.createdAt) : Number.NaN;
          const tb = b.createdAt ? Date.parse(b.createdAt) : Number.NaN;
          const aValid = Number.isFinite(ta);
          const bValid = Number.isFinite(tb);
          if (aValid && bValid && tb !== ta) return tb - ta;
          if (bValid && !aValid) return 1;
          if (aValid && !bValid) return -1;
          return 0;
        });

      return toToolResult({
        success: true,
        channelId,
        total: filtered.length,
        returned: Math.min(filtered.length, limit),
        tasks: filtered.slice(0, limit).map(summarizeTask),
      });
    },
  };

  const addTaskTool: WebMcpToolDefinition = {
    name: 'devflow_add_task',
    description: 'Create a new task on the current DevFlow channel task board.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          minLength: 1,
          maxLength: 240,
          description: 'Short title for the new task.',
        },
        description: {
          type: 'string',
          description: 'Optional task description or acceptance notes.',
        },
        priority: {
          type: 'string',
          enum: ['low', 'normal', 'high'],
          description: 'Optional priority (defaults to normal).',
        },
        sprintId: {
          type: 'string',
          description: 'Optional sprint ID. Omit to add the task to the channel Backlog sprint.',
        },
      },
      required: ['title'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (rawArgs = {}) => {
      const title = typeof rawArgs.title === 'string' ? rawArgs.title.trim() : '';
      if (!title) {
        return toToolResult({ success: false, error: 'title is required' }, true);
      }
      const description = typeof rawArgs.description === 'string' ? rawArgs.description.trim() : undefined;
      const priority =
        rawArgs.priority === 'low' || rawArgs.priority === 'normal' || rawArgs.priority === 'high'
          ? rawArgs.priority
          : 'normal';
      const sprintId = typeof rawArgs.sprintId === 'string' && rawArgs.sprintId.trim()
        ? rawArgs.sprintId.trim()
        : 'backlog';

      const res = await doFetch('/api/collab/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'create',
          channelId,
          participantId,
          title,
          ...(description ? { description } : {}),
          priority,
          sprintId,
        }),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success || !data?.task) {
        return toToolResult(
          {
            success: false,
            error: data?.error || `Failed to create task (HTTP ${res.status})`,
          },
          true,
        );
      }

      onMutated?.();
      return toToolResult({
        success: true,
        task: summarizeTask(data.task as RawTaskSummary),
      });
    },
  };

  const deleteTaskTool: WebMcpToolDefinition = {
    name: 'devflow_delete_task',
    description: 'Delete a task by ID from the current DevFlow channel task board.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          minLength: 1,
          description: 'Exact task ID to delete (from devflow_list_tasks or devflow_add_task).',
        },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    execute: async (rawArgs = {}) => {
      const taskId = typeof rawArgs.taskId === 'string' ? rawArgs.taskId.trim() : '';
      if (!taskId) {
        return toToolResult({ success: false, error: 'taskId is required' }, true);
      }

      const res = await doFetch('/api/collab/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'delete',
          channelId,
          participantId,
          taskId,
        }),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        return toToolResult(
          {
            success: false,
            error: data?.error || `Failed to delete task (HTTP ${res.status})`,
          },
          true,
        );
      }

      onMutated?.();
      return toToolResult({
        success: true,
        deletedTaskId: taskId,
      });
    },
  };

  return [listTasksTool, addTaskTool, deleteTaskTool];
}

/**
 * Registers the 3 DevFlow task board tools with `document.modelContext`.
 * Returns a cleanup callback that aborts registration when the board hides or unmounts.
 */
export function registerTaskBoardWebMcpTools(options: TaskBoardWebMcpOptions): () => void {
  const ctx = getModelContext(options.doc);
  if (!ctx) return () => {};

  const controller = new AbortController();
  const tools = buildTaskBoardWebMcpTools(options);

  for (const tool of tools) {
    try {
      const maybePromise = ctx.registerTool(tool, { signal: controller.signal });
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
        void (maybePromise as Promise<void>).catch((err) => {
          if (!controller.signal.aborted) {
            console.warn(`[WebMCP] Failed to register ${tool.name}:`, err);
          }
        });
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        console.warn(`[WebMCP] Failed to register ${tool.name}:`, err);
      }
    }
  }

  return () => {
    controller.abort();
  };
}
