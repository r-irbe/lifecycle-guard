# EGM Contract: scripts

Sparse submodule manifest verifier, cone checkout, sync, and owner-commit bump utilities.

## Interface

- `[sparse_submodule.py:main]`: CLI supporting `init`, `sync`, `check`, `audit`, and `bump`, raising `[sparse_submodule.py:LifecycleError]` on manifest, gitlink, dirty-tree, or cone drift violations.
- `[sparse_submodule.py:verify]`: Validates `.sparse-submodules.json` (`[sparse_submodule.py:load_manifest]`), git config (`[sparse_submodule.py:config]`), index gitlink (`[sparse_submodule.py:index_entry]`), registration (`[sparse_submodule.py:registration]`), and clean state (`[sparse_submodule.py:require_clean]`).
- `[sparse_submodule.py:checkout_pin]` / `[sparse_submodule.py:sync]`: Checks out pinned owner SHA (`module_gitdir`, `initialized`) and restores sparse cone parity.
- `[sparse_submodule.py:bump]`: Stages updated `.sparse-submodules.json` and gitlink together (`[sparse_submodule.py:replace_index]`) at a published owner commit.
- `[sparse-submodule.sh]` & `[init-sparse-submodules.sh]`: POSIX `/bin/sh` wrappers setting `LC_ALL=C` and delegating to `sparse_submodule.py`.

## Invariants

- **Fail-closed on dirty or drifted submodules**: `require_clean` refuses to overwrite uncommitted or untracked content inside the submodule worktree.
- **Manifest-index parity**: `verify` fails whenever `.sparse-submodules.json` is missing, malformed, or disagrees with the git index gitlink.
- **Atomic bump staging**: `bump` updates and stages both the manifest and gitlink together.

## Side Effects

- `init` / `sync`: Configures sparse-checkout cones and updates submodule worktrees.
- `bump`: Modifies `.sparse-submodules.json` and stages the manifest + gitlink in the git index.
- `check` / `audit`: Read-only verification.

## Verification

```sh
node --test test/sparse-submodule.test.mjs
```
