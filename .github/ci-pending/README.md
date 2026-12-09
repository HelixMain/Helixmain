# CI workflow waiting to be activated

`ci.yml` here is the baseline GitHub Actions workflow from HM-1.
GitHub only lets a token with the `workflow` permission create files under
`.github/workflows/`, and the agent's token does not have it, so the file is
parked here. To turn CI on, move it (one command, from a machine where the
GitHub login has the `workflow` scope):

    git mv .github/ci-pending/ci.yml .github/workflows/ci.yml

or run `gh auth refresh -h github.com -s workflow` on the agent box and ask
HelixMain Core to move it. Delete this folder afterwards.
