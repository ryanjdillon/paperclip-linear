# 0001. Linear is the source of truth; Paperclip executes

- Status: Accepted. Amended by [0009](0009-owner-items-to-linear.md), [0010](0010-mirror-rules-team-items.md)
- Date: 2026-11-10

## Context

Work is planned in Linear. Paperclip runs agents, budgets, and approvals. Two systems that both own tasks drift apart.

## Decision

Linear owns which work exists and its fields. Paperclip owns execution. The plugin brings delegated Linear issues into Paperclip and reports progress back. Nothing created only in Paperclip goes to Linear. Exceptions: issues that agents assign to the owner (ADR 0009), and issues that agents label for a team in the allowlist (ADR 0010).

## Alternatives considered

- **Full two-way sync.** Blurs ownership and needs conflict handling.
- **Intake only.** Leaves results visible only in Paperclip.

## Consequences

Agents that create follow-up work do it in Linear (ADR 0004).
