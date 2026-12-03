## SpannerCG

In repositories onboarded to SpannerCG (a `spannercg.json` file or `.spannercg/` directory exists at the repo root), or when the user asks about another onboarded repository by name, reach for `spannercg_explore` BEFORE grep, find, or reading source files:

- **Questions, call flows, and blast radius**: call `spannercg_explore` with a natural-language question or symbol/file names. One call returns verbatim line-numbered source (safe to edit from), call paths including dynamic dispatch, and dependents.
- **Other repositories on the shared instance**: pass `repo` to `spannercg_explore`, or call `spannercg_list_repos` to list available repositories.
- **Not configured yet**: if SpannerCG reports this machine is not connected to an instance, use the `spannercg-setup` skill to guide the user through one-time setup.

If the current repository has neither `spannercg.json` nor `.spannercg/` and the question is local to it, skip SpannerCG and use your built-in tools.
