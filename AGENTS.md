# Sparse submodules

Only enroll private `r-irbe` consumer branches in the sparse submodule lifecycle.
Determine branch eligibility from the intended PR destination, including when a
branch is hosted on a private fork. Keep private `r-irbe/*` gitlinks and sparse
bootstrap material out of branches intended for upstream PRs, including
`apmantza/pi-lens`, `ikawrakow/ik_llama.cpp`, and `ggml-org/llama.cpp`.

Run `scripts/init-sparse-submodules.sh` after cloning an enrolled consumer and
`scripts/sparse-submodule.sh check` before accepting its state. Use `audit` to
locate drift or local modifications.

Edit dependency files in the canonical owner repository. Once the change is on
the owner's `main`, use `scripts/sparse-submodule.sh bump <name> <sha>` in the
consumer and review the staged manifest and gitlink. Leave the checked-out
submodule alone when it contains local work. See the
[lifecycle standard](docs/SPARSE-SUBMODULE-LIFECYCLE.md).
