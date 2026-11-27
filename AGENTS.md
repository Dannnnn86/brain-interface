# Brain Interface — agent guide

`D:\projects\44-brain-interface` is a **project brain** kept outside the vault. See `Home.md`
for what the project is, its status and its goals.

## This project (auto-detected 2026-11-21)

- **Stack:** Node.js
- **Top-level:** `data/`, `docs/`, `inbox/`, `knowledge/`, `notes/`, `outputs/`, `plugin/`, `projects/`, `scripts/`, `server/`, `shared/`, `web/`
- **README:** **A 3D neural visualization of your [opencode](https://opencode.ai) AI coding system — live sessions, architecture, replay, and analytics in one immersive in...

It mirrors the second-brain scaffold, so the `note`, `ingest`, `query` and
`compile` skills work here exactly as they do in the vault.

## Layout

- `Home.md` — project dashboard: status, goals, links to everything below.
- `log.md` — capture / compile log.
- `notes/` — working notes and fleeting ideas.
- `inbox/` — external captures awaiting processing.
- `knowledge/` — evergreen project knowledge (one concept per note).
- `outputs/` — saved answers, syntheses, deliverables.
- `projects/` — sub-projects (rare).
- source dirs (`firmware/`, `app/`, `pipeline/`, ...) — the actual code / hardware.
- `.project-meta/` — isolation layer: per-project `.opencode/` config + `memory/`.
  Never copied when the project is shared or exported.

## Working here

- **Project-specific** material goes in this brain (`note`), not the vault.
  **Personal / global** facts go to global memory (`remember`).
- Keep `Home.md` and the folder indexes current; connect notes with `[[wikilinks]]`.
- Version control is the git repo at the project root — commit project work
  there; never touch the vault's git from this folder.
- This is project **44** in `D:\projects\`.

## External Target Rule

Whenever you are instructed to work in a folder **outside the current working
directory** (another project in `D:\projects\`, `D:\documents\3rd_year_1st_sem\`, ...),
**always** check for and read `<target-folder>\AGENTS.md` (and its `.opencode\memory\`
if present) **before** reading or editing any other files there.

## Cross-project pointers

- **Global agent memory** (branch router — facts, preferences, tooling): `C:\Users\danhe\.config\opencode\memory\index.md`
- **Vault typed entity graph** (people / projects / tech / hardware): `D:\documents\personal\main_vault\brain\`
- **Vault entry point**: `D:\documents\personal\main_vault\Home.md`

## Global rules (read on demand — do not duplicate them here)

- Core execution rules: `~/.config/opencode/AGENTS.md`.
- Agent-memory router (branch map; not auto-loaded): `~/.config/opencode/memory/index.md`.
- Never edit originals — copy first · no new installs · heavy renders run remote ·
  Telegram is the delivery channel · verify with evidence, not claims.
