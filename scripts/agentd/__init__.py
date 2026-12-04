"""agentd: the DevFlow agent session manager, slice 1 (contract v0.2).

Owns each agent's terminal (tmux as the holder), runs headless, can be opened as a real terminal, and reports state
events taken from the runtime's own transcript. Plan: SG-1/plans/herdr-terminal-runtime-plan.md, contract:
Session Manager contract documentation.
"""
PROTOCOL = "0.15"
