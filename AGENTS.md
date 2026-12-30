# Agent Workflow Guidelines

## Git Worktree & Review Policy

1. **Always make changes in a new git worktree**: Do not edit files directly in the primary working tree when starting a code modification task. Create a dedicated worktree under `.worktree/<task-name>` on a new branch (e.g., `git worktree add -b <branch> .worktree/<task-name> main`).
2. **Ask the user whether to run an agent code review**: After finishing implementation and passing all relevant tests/checks inside the worktree, summarize the changes and explicitly ask the user whether they want the agent to perform a code review on the diff before merging.
3. **Only merge after review passes**: If the user requests a review, perform a thorough review (fixing any issues found and re-verifying) and only merge the worktree branch into `main` once the review passes and the user approves merging.
