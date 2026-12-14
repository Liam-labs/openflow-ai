'use client';

/**
 * CancelledTasks - greyed list of tasks that were cancelled, each with its reason.
 * Cancelled work leaves the columns (it will not be done) but stays visible here.
 */

import React from 'react';
import { Ban } from 'lucide-react';
import type { CollabTask } from '@/lib/types';

interface CancelledTasksProps {
  tasks: CollabTask[];
  onTaskClick?: (task: CollabTask) => void;
}

export function CancelledTasks({ tasks, onTaskClick }: CancelledTasksProps) {
  if (tasks.length === 0) return null;
  return (
    <details className="mt-3 group" style={{ gridColumn: "1 / -1" }} data-testid="cancelled-tasks">
      <summary className="flex items-center gap-1.5 cursor-pointer text-[11px] text-white/50 hover:text-white/75 select-none">
        <Ban className="w-3 h-3" aria-hidden="true" />
        Cancelled ({tasks.length})
      </summary>
      <ul className="mt-2 space-y-1.5">
        {tasks.map(task => (
          <li
            key={task.id}
            onClick={onTaskClick ? () => onTaskClick(task) : undefined}
            className="px-3 py-2 rounded-lg border border-white/[0.05] bg-white/[0.02] opacity-60 cursor-pointer hover:opacity-80 transition-opacity"
          >
            <div className="text-xs text-white/75 line-through">{task.title}</div>
            <div className="mt-0.5 text-[11px] text-white/50">{task.cancelReason || 'No reason recorded'}</div>
          </li>
        ))}
      </ul>
    </details>
  );
}
