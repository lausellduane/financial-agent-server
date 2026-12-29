# OpenSpec

Plans for changes to this repo, written before the code.

- `changes/<change-id>/`: a proposed change, with `proposal.md`, `design.md`, `tasks.md` and `specs/`.
- `specs/`: what the app is agreed to do, filled in as changes are archived.

A change is approved when Duane merges the pull request that adds its folder. It is then built from its `tasks.md`, in a Claude Code session, and opened as a pull request of its own.

Small fixes do not need a change folder.

The folders are made and checked with the OpenSpec CLI (`openspec new change`, `openspec validate --strict`), version 2.
