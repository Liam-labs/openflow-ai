'use client';

import { useEffect, useState } from 'react';
import { Target, X } from 'lucide-react';
import { callGoal, goalMessage, goalProblem, MAX_GOAL_CHARS, rememberGoal, type GoalOp } from '@/lib/agent-goal-client';

// "Set goal" for one agent (task 770e0a1d). A signed-in person writes the condition, DevFlow types `/goal <condition>` into the agent's terminal.
// Clear and Show are in the same box. The answer is shown as it came back, in plain words, and nothing is claimed that the agent did not confirm.
export function AgentGoalDialog({ channelId, agentName, startOp = 'set', onClose }: { channelId: string; agentName: string; startOp?: GoalOp; onClose: () => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<GoalOp | null>(null);
  const [answer, setAnswer] = useState<{ ok: boolean; text: string } | null>(null);

  const run = async (op: GoalOp) => {
    if (op === 'set') { const p = goalProblem(text); if (p) { setAnswer({ ok: false, text: p }); return; } }
    setBusy(op); setAnswer(null);
    const r = await callGoal({ channelId, agentName, op, ...(op === 'set' ? { condition: text.trim() } : {}) });
    setBusy(null);
    setAnswer(goalMessage(op, r));
    if (r.reachable && r.data.ok) {
      if (op === 'set') rememberGoal(channelId, agentName, r.data.condition || text.trim());      // what was really typed: DevFlow may have added the 'Blocked on:' clause
      else if (op === 'clear') rememberGoal(channelId, agentName, null);
      else rememberGoal(channelId, agentName, r.data.active && r.data.condition ? r.data.condition : null);
    }
  };
  // Show and Clear from the menu run at once; Set waits for the text.
  useEffect(() => { if (startOp !== 'set') void run(startOp); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose} data-a="goal-dialog">
      <div className="mg-scope mg-menu mg-menu--float" style={{ position: 'static', width: 'min(32rem, 100%)', padding: 16 }} role="dialog" aria-label={`Goal for ${agentName}`} onClick={e => e.stopPropagation()}>
        <div className="mg-menu__head"><b><Target size={14} aria-hidden /> Goal for {agentName}</b><button type="button" className="mg-tool" onClick={onClose} aria-label="Close"><X size={14} /></button></div>
        <p className="mg-more">Claude Code keeps working until this is true. It is typed into {agentName}&apos;s terminal as <code>/goal</code>, and only when {agentName} is idle.</p>
        <p className="mg-more" data-a="goal-rule">Word it so {agentName} can finish it alone. Anything owed by someone else goes in a &apos;Blocked on:&apos; line in the task, not in the goal.</p>
        <textarea value={text} onChange={e => setText(e.target.value)} rows={3} maxLength={MAX_GOAL_CHARS + 50} placeholder="For example: every task on the Sprint 4 board is done and the build passes" aria-label="The goal" style={{ width: '100%' }} className="mg-ask__text" data-a="goal-text" />
        {answer && <p role={answer.ok ? 'status' : 'alert'} className="mg-more" data-a="goal-answer">{answer.text}</p>}
        <div className="mg-ask__btns" style={{ marginTop: 10 }}>
          <button type="button" className="mg-ask__btn mg-ask__btn--primary" disabled={busy !== null} onClick={() => void run('set')} data-a="goal-set">{busy === 'set' ? 'Setting…' : 'Set goal'}</button>
          <button type="button" className="mg-ask__btn" disabled={busy !== null} onClick={() => void run('clear')} data-a="goal-clear">{busy === 'clear' ? 'Clearing…' : 'Clear goal'}</button>
          <button type="button" className="mg-ask__btn" disabled={busy !== null} onClick={() => void run('show')} data-a="goal-show">{busy === 'show' ? 'Reading…' : 'Show goal'}</button>
        </div>
      </div>
    </div>
  );
}
