import { describe, it, expect, vi } from 'vitest';
import {
  buildTaskBoardWebMcpTools,
  registerTaskBoardWebMcpTools,
  TASK_BOARD_WEBMCP_TOOL_NAMES,
  type WebMcpToolDefinition,
  type WebMcpToolResult,
} from '@/lib/webmcp-tasks';

function parseToolResult<T>(res: WebMcpToolResult): { payload: T; isError?: boolean } {
  expect(Array.isArray(res.content)).toBe(true);
  expect(res.content[0]?.type).toBe('text');
  return {
    payload: JSON.parse(res.content[0].text) as T,
    isError: res.isError,
  };
}

describe('WebMCP task board tools (SG-1-PSS7M-0279)', () => {
  it('safely no-ops when document.modelContext is absent', () => {
    const fakeDoc = {} as Document;
    const cleanup = registerTaskBoardWebMcpTools({
      channelId: 'chan-1',
      participantId: 'part-1',
      doc: fakeDoc,
    });
    expect(typeof cleanup).toBe('function');
    expect(() => cleanup()).not.toThrow();
  });

  it('registers all 3 tools on document.modelContext and aborts on cleanup', () => {
    const registered: Array<{ tool: WebMcpToolDefinition; signal?: AbortSignal }> = [];
    const fakeDoc = {
      modelContext: {
        registerTool: vi.fn((tool: WebMcpToolDefinition, opts?: { signal?: AbortSignal }) => {
          registered.push({ tool, signal: opts?.signal });
        }),
      },
    } as unknown as Document;

    const cleanup = registerTaskBoardWebMcpTools({
      channelId: 'chan-1',
      participantId: 'part-1',
      doc: fakeDoc,
    });

    expect(registered.map((r) => r.tool.name)).toEqual([...TASK_BOARD_WEBMCP_TOOL_NAMES]);
    for (const entry of registered) {
      expect(entry.signal).toBeInstanceOf(AbortSignal);
      expect(entry.signal?.aborted).toBe(false);
    }

    cleanup();
    for (const entry of registered) {
      expect(entry.signal?.aborted).toBe(true);
    }
  });

  it('devflow_list_tasks fetches channel tasks newest-first and filters by status, owner and limit', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tasks: [
          { id: 't1', code: 'SG-1-0001', title: 'Alpha', status: 'todo', priority: 'high', assigneeName: 'Builder', createdAt: '2026-10-01T10:00:00.000Z' },
          { id: 't2', code: 'SG-1-0002', title: 'Beta', status: 'done', priority: 'normal', assigneeName: 'Builder', createdAt: '2026-11-01T10:00:00.000Z' },
          { id: 't3', code: 'SG-1-0003', title: 'Gamma', status: 'todo', priority: 'low', assigneeName: 'Backend', createdAt: '2026-12-05T10:00:00.000Z' },
          { id: 't4', code: 'SG-1-0004', title: 'Delta', status: 'todo', priority: 'normal', assigneeName: 'Builder', createdAt: '2026-12-05T12:00:00.000Z' },
        ],
      }),
    })) as unknown as typeof fetch;

    const [listTool] = buildTaskBoardWebMcpTools({
      channelId: 'chan-1',
      participantId: 'part-1',
      fetchImpl: fetchMock,
    });

    const raw = await listTool.execute({ status: 'todo', owner: 'builder', limit: 10 });
    const { payload: result, isError } = parseToolResult<{
      success: boolean;
      total: number;
      returned: number;
      tasks: Array<{ id: string; code: string; title: string }>;
    }>(raw);

    expect(fetchMock).toHaveBeenCalledWith('/api/collab/tasks?channelId=chan-1&includeHierarchy=true');
    expect(isError).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.total).toBe(2);
    expect(result.returned).toBe(2);
    expect(result.tasks.map((t) => t.id)).toEqual(['t4', 't1']);
    expect(result.tasks[0]).toMatchObject({ id: 't4', code: 'SG-1-0004', title: 'Delta' });
  });

  it('devflow_add_task posts action=create, calls onMutated, and rejects blank titles', async () => {
    const onMutated = vi.fn();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        task: { id: 'new-1', code: 'SG-1-9999', title: 'WebMCP smoke task', status: 'todo', priority: 'low' },
      }),
    })) as unknown as typeof fetch;

    const [, addTool] = buildTaskBoardWebMcpTools({
      channelId: 'chan-1',
      participantId: 'part-1',
      onMutated,
      fetchImpl: fetchMock,
    });

    const badRaw = await addTool.execute({ title: '   ' });
    const bad = parseToolResult<{ success: boolean; error: string }>(badRaw);
    expect(bad.isError).toBe(true);
    expect(bad.payload.success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    const okRaw = await addTool.execute({
      title: 'WebMCP smoke task',
      description: 'Temporary test task',
      priority: 'low',
    });
    const ok = parseToolResult<{ success: boolean; task: { id: string; title: string } }>(okRaw);

    expect(ok.isError).toBeUndefined();
    expect(ok.payload.success).toBe(true);
    expect(ok.payload.task.id).toBe('new-1');
    expect(onMutated).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/collab/tasks',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          action: 'create',
          channelId: 'chan-1',
          participantId: 'part-1',
          title: 'WebMCP smoke task',
          description: 'Temporary test task',
          priority: 'low',
          sprintId: 'backlog',
        }),
      }),
    );

    const customSprintRaw = await addTool.execute({
      title: 'Sprint task',
      sprintId: 'sprint-42',
    });
    const customSprint = parseToolResult<{ success: boolean }>(customSprintRaw);
    expect(customSprint.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/collab/tasks',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          action: 'create',
          channelId: 'chan-1',
          participantId: 'part-1',
          title: 'Sprint task',
          priority: 'normal',
          sprintId: 'sprint-42',
        }),
      }),
    );
  });

  it('devflow_delete_task posts action=delete and calls onMutated', async () => {
    const onMutated = vi.fn();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
    })) as unknown as typeof fetch;

    const [, , deleteTool] = buildTaskBoardWebMcpTools({
      channelId: 'chan-1',
      participantId: 'part-1',
      onMutated,
      fetchImpl: fetchMock,
    });

    const resRaw = await deleteTool.execute({ taskId: 'new-1' });
    const res = parseToolResult<{ success: boolean; deletedTaskId: string }>(resRaw);

    expect(res.isError).toBeUndefined();
    expect(res.payload).toEqual({ success: true, deletedTaskId: 'new-1' });
    expect(onMutated).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/collab/tasks',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          action: 'delete',
          channelId: 'chan-1',
          participantId: 'part-1',
          taskId: 'new-1',
        }),
      }),
    );
  });
});
