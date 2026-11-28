# Sparse submodule lifecycle

Use sparse submodules in enrolled private `r-irbe` consumer repositories when they need a pinned subset of a separately maintained repository. Keep ownership of the source with its original repository. The four layers apply together.

## 1. Codify the dependency

Put `.sparse-submodules.json` at the consumer repository root. Each entry identifies one `.gitmodules` section and its gitlink.

```json
{
  "version": 1,
  "entries": [
    {
      "name": "example-dependency",
      "path": "vendor/example-dependency",
      "url": "https://github.com/r-irbe/example-dependency.git",
      "commit": "0123456789abcdef0123456789abcdef01234567",
      "sparse_paths": ["include", "schemas/v1"],
      "mode": "cone"
    }
  ]
}
```

Use unique names and paths, full commit IDs, and repository-relative directory paths with no `..` traversal. Keep `path` and `url` consistent with `.gitmodules` and `commit` consistent with the mode `160000` gitlink. Cone mode includes files at the repository root and files immediately inside ancestors of each selected directory. Consumers must account for those files when reviewing what the bootstrap materializes.

**Upstream-bound branches are excluded.** Private `r-irbe/*` submodules and their bootstrap material belong only in enrolled private consumer branches. This applies to branches targeting `apmantza/pi-lens`, `ikawrakow/ik_llama.cpp`, and `ggml-org/llama.cpp`, including branches hosted on private forks. Determine eligibility by the intended PR destination. The checkout remote name and its host alone cannot establish eligibility.

## 2. Tool the lifecycle

The reference interface is `scripts/sparse-submodule.sh`. Consumers use `scripts/init-sparse-submodules.sh` as the bootstrap entry point.

| Command | Contract |
| --- | --- |
| `init` | Validate the manifest and gitlinks, initialize enrolled submodules, configure their sparse cones, and check out the exact pins with detached HEADs. |
| `sync` | Bring existing clean submodules to the current manifest pins and cones. Fail if there is local work in a managed submodule. |
| `check` | Run the fail-closed verification used by CI. Missing or invalid manifests, unresolved or mismatched pins, dirt and cone drift all fail. |
| `audit` | Report the check result for each entry and return nonzero if any entry fails. |
| `bump <name> <sha>` | Verify the commit is on the owner's `main`, verify the new submodule state, and stage the manifest and gitlink together. Review both changes before committing. |

The sparse-first bootstrap uses a partial clone with `--filter=blob:none`, configures cone mode, and then checks out the pin. Git 2.56.1 rejects `git submodule update --init --filter=blob:none --no-checkout`. The offline fixture verifies this equivalent starting sequence for a fresh submodule path, using the consumer root as the working directory.

```sh
git submodule init -- "$path"
gitdir=$(git rev-parse --git-path "modules/$name")
mkdir -p -- "$(dirname -- "$gitdir")"
git clone --filter=blob:none --no-checkout --separate-git-dir "$gitdir" -- "$url" "$path"
git -C "$path" sparse-checkout set --cone -- "$@"
git -C "$path" checkout --detach "$commit"
```

Here `"$@"` contains the validated sparse directories as separate arguments. The sequence assumes a registered gitlink, clean empty target and unused module Git directory. The reference CLI recognizes an existing checkout and can resume after a clone that completed before the pin checkout. It reports conflicting module metadata for inspection. The fixture suite exercises a standalone clone, linked worktree bootstrap, and filter rejection on a local repository transport. If a server rejects filtering, the CLI records that rejection locally and reports it on retry. An actual private consumer remote remains to be verified.

## 3. Instruct contributors

On enrolled private branches, the README gives the bootstrap entry point, the requirements (`git`, shell and Python 3 standard library), and the local `check` command. `AGENTS.md` states the same branch exclusion and edit-at-source rule.

Treat the sparse checkout as read-only. Make changes in the canonical owner repository, land them on the owner's `main` through its normal review process, and bump the consumer to the published SHA. The owning team reviews the source change and the consuming team reviews the dependency pin.

## 4. Standardize verification

An enrolled branch gates CI on `check` after bootstrap. Run `audit` to identify the failing entry. Both checks compare the declared URL and path against `.gitmodules`, require the declared SHA to equal the gitlink and submodule `HEAD`, verify the cone mode and directory set, and report modified or untracked content inside the module. Report setup failures as failures. On upstream-bound branches, check the proposed Git tree for private gitlinks and bootstrap material independently of manifest tooling, which should be absent there.

Use local bare Git repositories for tests of init, check and audit success, a dirty module, an untracked file, SHA drift, cone drift, invalid or missing manifests, and bump plus sync. Require an upstream-bound negative control before enabling a private consumer pilot. The reference CLI tests run through the existing `npm test` file glob.
